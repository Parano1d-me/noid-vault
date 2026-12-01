// Reuse the original immutable verifier: payout first, fee second, two proofs.
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {Keypair} from '@solana/web3.js';
import {snapshot,quote as costs,digest,streamPlan} from './web/sol-fee-core.mjs';
import {inspectResolution,isResolved} from './resolve-withdrawal.mjs';
export function withdrawals(h){
  const {config,rpc,profile,STATE,atomic,read,jobDir,save,pack,perform,publicStatus,preflightBundle,availability}=h;
  const file=id=>path.join(jobDir(id),'bundle.json');
  const status=b=>({...b,children:b.children.map(id=>{
    const f=path.join(jobDir(id),'journal.json');return fs.existsSync(f)?publicStatus(read(f)):null;
  })});
  function pending(c){
    const out=[];
    for(const name of fs.readdirSync(STATE)){
      if(!/^[a-f0-9]{32}$/.test(name))continue;
      const f=file(name);if(!fs.existsSync(f))continue;const b=read(f);
      if(b.commitment===c&&!['review','complete','rejected'].includes(b.stage)&&!isResolved(b))out.push(status(b));
    }
    return out.sort((a,b)=>a.createdAt-b.createdAt);
  }
  async function quote(d){
    const service=await availability();
    if(!service.ready)throw Error(service.status==='Processing withdrawal'?'Another withdrawal is processing. Please try again when it finishes.':'The withdrawal relay needs reusable SOL liquidity. Your vault funds have not moved.');
    const c=h.commitment(d.commitment),st=await snapshot(rpc,c,profile),to=h.pubkey(d.to),asset=d.asset;
    if(!['SOL','USDC'].includes(asset)||[st.vault,config.relayer].includes(to)||d.vault!==st.vault)throw Error('Check the asset, recipient and vault');
    if(pending(c).length)throw Error('Resume the saved withdrawal before reviewing another.');
    const q=await costs(rpc,st,config.relayer,to,asset,profile);
    if(q.balance<q.required+q.maxFees)throw Error('Relay liquidity is temporarily insufficient. Your vault funds have not moved.');
    // Two complete proof sequences. Reusable buffer rent remains the relay's.
    const fee=BigInt(q.maxFees*2+q.tokenSetup+q.vaultSetup);
    if(d.amount!=='max'&&!/^[0-9]{1,20}$/.test(d.amount))throw Error('Invalid amount');
    const amount=d.amount==='max'?BigInt(st.balances[asset])-(asset==='SOL'?fee:0n):BigInt(d.amount);
    if(amount<=0n||amount>=1n<<64n||amount>BigInt(st.balances[asset])||fee+(asset==='SOL'?amount:0n)>BigInt(st.balances.SOL))throw Error('Not enough SOL in the vault for this payment and its fee.');
    if(asset==='SOL'&&amount<BigInt(q.minimumRecipientLamports))throw Error('The recipient needs at least '+q.minimumRecipientLamports/1e9+' SOL for its account minimum.');
    // New approvals have the shorter lifetime chosen by the owner. Existing bundle files
    // retain their recorded expiry when resumed.
    const id=randomBytes(16).toString('hex'),createdAt=Date.now(),expiry=String(await rpc('getSlot',[{commitment:'confirmed'}])+15000);
    const make=(i)=>{
      const r={id:randomBytes(16).toString('hex'),version:3,commitment:c,vault:st.vault,initialized:i?true:st.initialized,
        nonce:String(BigInt(st.nonce)+BigInt(i)),asset:i?'SOL':asset,to:i?config.relayer:to,amount:String(i?fee:amount),expiry,
        account:config.relayer,quote:{...q,tokenSetup:i?0:q.tokenSetup,vaultSetup:i?0:q.vaultSetup},createdAt,profile,
        kind:i?'migration-fee':'withdraw',bundle:id};
      Object.assign(r,digest(r,profile));fs.mkdirSync(jobDir(r.id),{mode:0o700});atomic(path.join(jobDir(r.id),'quote.json'),r);return r;
    };
    const approvals=[make(0),make(1)];
    const b={id,version:3,stage:'review',commitment:c,asset,vault:st.vault,to,amount:String(amount),feeLamports:String(fee),createdAt,
      quote:q,approvals,children:approvals.map(r=>r.id)};
    fs.mkdirSync(jobDir(id),{mode:0o700});atomic(file(id),b);return b;
  }
  async function run(id,reserved=false){
    const b=read(file(id));if(b.stage==='complete'||isResolved(b))return status(b);
    if(b.stage==='resolved')throw Error('Invalid saved resolution; operator review is required');
    if(!reserved&&!h.acquire(id))throw Error('Another withdrawal is being processed');
    try{
      if(!b.preflightPassed){
        b.stage='checking';atomic(file(id),b);await preflightBundle(b);b.preflightPassed=true;atomic(file(id),b);
        for(const child of b.children){const j=read(path.join(jobDir(child),'journal.json'));j.preflightPassed=true;save(j);}
      }
      for(let i=0;i<2;i++){
        b.stage=i?'paying-fee':'paying-recipient';atomic(file(id),b);
        const result=await perform(b.children[i],id);
        if(result.stage!=='complete')throw Error(result.error||'Withdrawal paused. Resume the saved approval.');
      }
      b.stage='complete';b.error=null;b.completedAt=Date.now();atomic(file(id),b);
    }catch(e){
      b.stage=b.preflightPassed?'paused':'rejected';b.error=e.message;atomic(file(id),b);
      if(!b.preflightPassed)for(const child of b.children){const j=read(path.join(jobDir(child),'journal.json'));j.stage='rejected';j.error=b.error;save(j);}
    }finally{h.release(id);}
    return status(b);
  }
  async function resolve(id){
    const b=read(file(id));if(b.stage!=='paused')return status(b);
    if(!Array.isArray(h.recoveryRpcs)||h.recoveryRpcs.length!==2)return status(b);
    if(!h.acquire(id))return status(b);
    try{
      const journals=b.children.map(child=>read(path.join(jobDir(child),'journal.json')));
      const before=JSON.stringify(b),parts=journals.map(j=>JSON.stringify(j));
      const resolution=await inspectResolution({bundle:b,journals,rpcs:h.recoveryRpcs,relayer:config.relayer,profile});
      if(!resolution)return status(b);
      if(JSON.stringify(read(file(id)))!==before||b.children.some((child,i)=>JSON.stringify(read(path.join(jobDir(child),'journal.json')))!==parts[i]))
        throw Error('Saved withdrawal changed during recovery; try Resume again');
      // One atomic parent write is the commit point. Children, proofs, signatures
      // and prior errors are retained verbatim; resolved never means paid/rejected.
      b.stage='resolved';b.resolution=resolution;b.resolvedAt=resolution.checkedAt;
      b.error='Both approvals can no longer execute and their proof buffers are absent. Payment and fee receipts must be checked separately.';
      atomic(file(id),b);return status(b);
    }finally{h.release(id);}
  }
  function reject(b,error){
    b.stage='rejected';b.error=error;atomic(file(b.id),b);
    for(const child of b.children){const f=path.join(jobDir(child),'journal.json');if(fs.existsSync(f)){const j=read(f);j.stage='rejected';j.error=error;save(j);}}
  }
  async function submit(d){
    const b=read(file(d.id));if(b.stage!=='review')return status(b);
    if(Date.now()-b.createdAt>30*60*1000||!Array.isArray(d.proofs)||d.proofs.length!==2)throw Error('Review a fresh withdrawal');
    if(!h.acquire(b.id))throw Error('Relay busy. Keep this approval and retry.');
    let handed=false;
    try{
      const st=await snapshot(rpc,b.commitment,profile);if(st.nonce!==b.approvals[0].nonce)throw Error('Vault changed. Review withdrawal again.');
      h.assertNoPending(b.approvals[0],b.id);
      for(let i=0;i<2;i++){
        const q=b.approvals[i],proof=d.proofs[i];if(proof.request!==q.request||proof.context!==q.context)throw Error('Proof does not match the reviewed withdrawal');
        const dir=jobDir(q.id);let packed;
        // M4: a proof that does not prepare closes this approval; the same bundle cannot be sent again.
        // A local failure (timeout, missing tool) leaves it open for a retry.
        try{packed=await pack(proof,dir);}catch(e){if(e.invalid)reject(b,e.message);throw e;}
        const key=Keypair.generate();
        fs.writeFileSync(path.join(dir,'job-key'),key.secretKey,{mode:0o600});
        const j={version:3,id:q.id,reviewed:q,job:key.publicKey.toBase58(),packed,done:[],pending:null,stage:'queued',bundle:b.id};
        key.secretKey.fill(0);streamPlan(q,packed,j.job,profile);save(j);
      }
      // Only a withdrawal whose proofs prepared counts toward the limit for all users together.
      h.admit?.();
      b.stage='queued';atomic(file(b.id),b);handed=true;void run(b.id,true);return status(b);
    }finally{if(!handed)h.release(b.id);}
  }
  async function dispatch(mode,d){
    if(mode==='quote')return quote(d);
    if(mode==='withdraw')return submit(d);
    if(mode==='pending')return pending(h.commitment(d.commitment));
    if(mode==='status'||mode==='resume'){
      let b=read(file(d.id));
      if(mode==='resume'&&b.stage==='paused'){
        await resolve(b.id);b=read(file(d.id));
      }
      if(mode==='resume'&&!['review','rejected','complete','resolved'].includes(b.stage))void run(b.id).catch(()=>{});
      return status(b);
    }
    throw Error('Unsupported withdrawal action');
  }
  return {dispatch,run};
}
