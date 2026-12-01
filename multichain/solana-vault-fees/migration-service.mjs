// Two explicit authorizations: old vault -> same owner's new vault, then a
// fixed SOL fee from the new vault. Both proofs are checked before either runs.
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {Keypair} from '@solana/web3.js';
import {snapshot,quote as costs,digest,streamPlan} from './web/sol-fee-core.mjs';

export function migrations(h){
  const {config,rpc,profile,STATE,atomic,read,jobDir,save,pack,perform,publicStatus,preflightBundle,availability}=h;
  const legacy=config.legacy?.profile;
  const file=id=>path.join(jobDir(id),'migration.json');
  const publicBundle=b=>({...b,children:b.children.map(id=>{
    const f=path.join(jobDir(id),'journal.json');return fs.existsSync(f)?publicStatus(read(f)):null;
  })});
  async function info(commitment){
    if(!legacy)throw Error('Migration is not configured');
    const c=commitment.startsWith('0x')?commitment:'0x'+commitment;
    const [old,next]=await Promise.all([snapshot(rpc,c,legacy),snapshot(rpc,c,profile)]);
    return {old,next};
  }
  async function quote(d){
    if(!legacy||!(await availability()).ready)throw Error('Migration is not ready');
    await h.checkLegacy();
    const c=h.commitment(d.commitment),{old,next}=await info(c),asset=d.asset;
    if(!['SOL','USDC'].includes(asset)||d.oldVault!==old.vault||d.vault!==next.vault)throw Error('Migration addresses do not match this recovery');
    const amount=BigInt(old.balances[asset]);if(amount<=0n)throw Error('No '+asset+' remains in the original vault');
    const fromCosts=await costs(rpc,old,config.relayer,next.vault,asset,legacy);
    const future={...next,vaultLamports:next.vaultLamports+(asset==='SOL'?Number(amount):0)};
    const feeCosts=await costs(rpc,future,config.relayer,config.relayer,'SOL',profile);
    const fee=BigInt(fromCosts.maxFees+fromCosts.tokenSetup+fromCosts.vaultSetup+feeCosts.maxFees+feeCosts.vaultSetup);
    const available=BigInt(future.vaultLamports)-BigInt(next.rentLamports);
    if(available<fee)throw Error('Move SOL first, or add enough SOL to the new vault for the displayed migration fee.');
    const id=randomBytes(16).toString('hex'),createdAt=Date.now(),expiry=String(await rpc('getSlot',[{commitment:'confirmed'}])+60000);
    const make=(st,to,a,n,kind,p,q)=>{
      const r={id:randomBytes(16).toString('hex'),version:2,commitment:c,vault:st.vault,initialized:st.initialized,nonce:st.nonce,
        asset:a,to,amount:String(n),expiry,account:config.relayer,quote:q,createdAt,profile:p,kind,migration:id};
      Object.assign(r,digest(r,p));fs.mkdirSync(jobDir(r.id),{mode:0o700});atomic(path.join(jobDir(r.id),'quote.json'),r);return r;
    };
    const move=make(old,next.vault,asset,amount,'migration-transfer',legacy,fromCosts);
    const repay=make(next,config.relayer,'SOL',fee,'migration-fee',profile,feeCosts);
    const b={id,version:1,stage:'review',commitment:c,asset,oldVault:old.vault,vault:next.vault,amount:String(amount),feeLamports:String(fee),
      oldRentLamports:old.rentLamports,newRentLamports:next.rentLamports,createdAt,children:[move.id,repay.id],approvals:[move,repay]};
    fs.mkdirSync(jobDir(id),{mode:0o700});atomic(file(id),b);return b;
  }
  async function run(id,reserved=false){
    const b=read(file(id));if(b.stage==='complete')return publicBundle(b);
    if(!reserved&&!h.acquire(id))throw Error('Another withdrawal is being processed');
    try{
      if(!b.preflightPassed){
        b.stage='checking';atomic(file(id),b);
        await preflightBundle(b);b.preflightPassed=true;atomic(file(id),b);
        for(const child of b.children){const j=read(path.join(jobDir(child),'journal.json'));j.preflightPassed=true;save(j);}
      }
      for(let i=0;i<b.children.length;i++){
        b.stage=i===0?'moving':'paying-fee';atomic(file(id),b);
        const result=await perform(b.children[i],id);
        if(result.stage!=='complete')throw Error(result.error||'Migration is paused. Resume the saved approval.');
      }
      b.stage='complete';b.error=null;b.completedAt=Date.now();atomic(file(id),b);
    }catch(e){b.stage=b.preflightPassed?'paused':'rejected';b.error=e.message;atomic(file(id),b);
      if(!b.preflightPassed)for(const child of b.children){const j=read(path.join(jobDir(child),'journal.json'));j.stage='rejected';j.error=b.error;save(j);}
    }
    finally{h.release(id);}
    return publicBundle(b);
  }
  async function submit(d){
    const b=read(file(d.id));if(b.stage!=='review')return publicBundle(b);
    if(Date.now()-b.createdAt>30*60*1000||!Array.isArray(d.proofs)||d.proofs.length!==2)throw Error('Review a fresh migration');
    if(!h.acquire(b.id))throw Error('Relay busy. Keep this approval and retry.');
    let handed=false;
    try{
      for(const q of b.approvals){
        const st=await snapshot(rpc,q.commitment,q.profile);if(st.nonce!==q.nonce)throw Error('A vault changed. Review migration again.');
        h.assertNoPending(q,b.id);
      }
      for(let i=0;i<2;i++){
        const q=b.approvals[i],dproof=d.proofs[i];if(dproof.request!==q.request||dproof.context!==q.context)throw Error('Migration proof does not match the review');
        const dir=jobDir(q.id),packed=await pack(dproof,dir),key=Keypair.generate();
        fs.writeFileSync(path.join(dir,'job-key'),key.secretKey,{mode:0o600});
        const j={version:2,id:q.id,reviewed:q,job:key.publicKey.toBase58(),packed,done:[],pending:null,stage:'queued',migration:b.id};
        key.secretKey.fill(0);streamPlan(q,packed,j.job,q.profile);save(j);
      }
      b.stage='queued';atomic(file(b.id),b);handed=true;void run(b.id,true);return publicBundle(b);
    }finally{if(!handed)h.release(b.id);}
  }
  async function dispatch(mode,d){
    if(mode==='migration-info')return info(h.commitment(d.commitment));
    if(mode==='migration-quote')return quote(d);
    if(mode==='migration-submit')return submit(d);
    if(mode==='migration-status'||mode==='migration-resume'){
      const b=read(file(d.id));if(mode==='migration-resume'&&!['review','rejected','complete'].includes(b.stage))void run(b.id).catch(()=>{});
      return publicBundle(b);
    }
    throw Error('Unsupported migration action');
  }
  return {dispatch,run};
}
