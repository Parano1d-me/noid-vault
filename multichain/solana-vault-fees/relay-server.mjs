// Isolated vault-paid Solana relay. Only the operating SOL key is held here.
// User recovery material and proof-generation secrets never leave the browser.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomBytes,createHash} from 'node:crypto';
import {PublicKey,Keypair} from '@solana/web3.js';
import {getBytes,hexlify} from 'ethers';
import {MAIN,PARAMS,JOB_BYTES,TOKEN,vaultAddress,tokenAddress,snapshot,quote as costs,digest,streamPlan,runStream} from './web/sol-fee-core.mjs';
import {migrations} from './migration-service.mjs';
const R=path.dirname(fileURLToPath(import.meta.url)),config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const profile=config.profile,port=config.port||8798,STATE=config.state;
if(!profile||!['mainnet','devnet'].includes(config.network))throw Error('Explicit network profile required');
if(profile.genesis!==(config.network==='mainnet'?MAIN.genesis:'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'))throw Error('Wrong genesis profile');
process.umask(0o077);fs.mkdirSync(STATE,{recursive:true,mode:0o700});
const exec=promisify(execFile),python='/root/NOID/source/experiments/native-vault/.build/python/bin/python';
const relayer=config.relayer;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function atomic(file,obj){fs.writeFileSync(file+'.new',JSON.stringify(obj),{mode:0o600});fs.renameSync(file+'.new',file);}
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const idOK=s=>typeof s==='string'&&/^[a-f0-9]{32}$/.test(s);
const commitment=s=>{if(typeof s!=='string'||! /^(0x)?[a-f0-9]{64}$/.test(s))throw Error('Invalid vault');return s.startsWith('0x')?s:'0x'+s;};
const jobDir=id=>{if(!idOK(id))throw Error('Invalid withdrawal identifier');return path.join(STATE,id);};
const pubkey=s=>new PublicKey(s).toBase58();
function privateKey(file,json=false){
  const b=json?Uint8Array.from(read(file)):new Uint8Array(fs.readFileSync(file));
  const k=Keypair.fromSecretKey(b);
  const secret=k.secretKey.slice(0,32);b.fill(0);
  return {address:k.publicKey.toBase58(),secret,destroy(){secret.fill(0);k.secretKey.fill(0);}};
}
let nextRPCAt=0,rpcQueue=Promise.resolve();
async function paceRPC(){
  if(!config.rpcSpacingMs)return;
  const step=rpcQueue.then(async()=>{await delay(Math.max(0,nextRPCAt-Date.now()));nextRPCAt=Date.now()+config.rpcSpacingMs;});
  rpcQueue=step.catch(()=>{});await step;
}
export async function rpc(method,params=[]){
  for(let i=0;i<5;i++){
    await paceRPC();
    const response=await fetch(config.rpc,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(25000)});
    if([429,502,503,504].includes(response.status)){
      const retry=Number(response.headers.get('retry-after'));
      await delay(Math.min(60000,Math.max(Number.isFinite(retry)?retry*1000:0,1000*2**i)));continue;
    }
    if(!response.ok)throw Error('Solana RPC temporarily unavailable');
    const v=await response.json();if(v.error)throw Error('Solana RPC: '+String(v.error.message).slice(0,140));return v.result;
  }throw Error('Solana RPC temporarily busy');
}
let cached,checkedAt=0,working=null;
async function availability(){
  if(!cached||Date.now()-checkedAt>30000){
    if(await rpc('getGenesisHash',[])!==profile.genesis)throw Error('Wrong Solana network');
    const loader=new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
    const data=PublicKey.findProgramAddressSync([new PublicKey(profile.program).toBuffer()],loader)[0].toBase58();
    const list=(await rpc('getMultipleAccounts',[[profile.program,data,profile.mint],{encoding:'base64',commitment:'finalized'}])).value;
    const [p,d,m]=list,bytes=x=>x?Buffer.from(x.data[0],'base64'):Buffer.alloc(0),pd=bytes(d);
    const hash=createHash('sha256').update(pd.subarray(45)).digest('hex');
    const valid=!!p&&p.executable&&p.owner===loader.toBase58()&&bytes(p).equals(Buffer.concat([Buffer.from([2,0,0,0]),new PublicKey(data).toBuffer()]))&&
      d?.owner===loader.toBase58()&&pd.length>45&&pd.subarray(0,4).equals(Buffer.from([3,0,0,0]))&&pd[12]===0&&hash===config.elfSHA256&&
      m?.owner===TOKEN.toBase58()&&bytes(m)[44]===6&&bytes(m)[45]===1;
    cached={programReady:valid,program:profile.program};checkedAt=Date.now();
  }
  const balance=(await rpc('getBalance',[relayer,{commitment:'confirmed'}])).value;
  const buffer=await rpc('getMinimumBalanceForRentExemption',[JOB_BYTES]);
  return {...cached,ready:cached.programReady&&balance>=buffer+4000000,status:!cached.programReady?'Deployment pending':balance<buffer+4000000?'Relay funding pending':'Ready',
    relayer,feesFromVault:true,userPaysGas:true,serverHoldsGasKey:true,bufferBytes:JOB_BYTES,chain:profile.chain};
}
async function info(c){
  const st=await snapshot(rpc,commitment(c),profile);
  return {...st,chain:profile.chain,factoryReady:(await availability()).programReady,expiry:String(await rpc('getSlot',[{commitment:'confirmed'}])+60000)};
}
async function makeQuote(d){
  if(!(await availability()).ready)throw Error('The relay is not funded or deployed yet. Your vault funds have not moved.');
  const c=commitment(d.commitment),st=await snapshot(rpc,c,profile),to=pubkey(d.to),asset=d.asset;
  if(!['SOL','USDC'].includes(asset)||[st.vault,relayer].includes(to)||d.vault!==st.vault)throw Error('Check the asset, recipient and vault');
  const q=await costs(rpc,st,relayer,to,asset,profile);
  // Fixed quote, disclosed before proof generation. Reusable buffer rent is NOT a user fee.
  const fee=BigInt(q.maxFees+q.tokenSetup+q.vaultSetup);
  let amount;
  if(d.amount==='max')amount=BigInt(st.balances[asset])-(asset==='SOL'?fee:0n);
  else {if(!/^[0-9]{1,20}$/.test(d.amount))throw Error('Invalid amount');amount=BigInt(d.amount);}
  if(amount<=0n||amount>=1n<<64n||amount>BigInt(st.balances[asset])||fee+(asset==='SOL'?amount:0n)>BigInt(st.balances.SOL))throw Error('Not enough SOL in the vault for this payment and its fee.');
  if(asset==='SOL'&&amount<BigInt(q.minimumRecipientLamports))throw Error('The recipient needs at least '+q.minimumRecipientLamports/1e9+' SOL for its account minimum.');
  const id=randomBytes(16).toString('hex');
  const r={id,version:2,commitment:c,vault:st.vault,initialized:st.initialized,nonce:st.nonce,asset,to,amount:String(amount),
    expiry:String(await rpc('getSlot',[{commitment:'confirmed'}])+60000),feeLamports:String(fee),account:relayer,quote:q,createdAt:Date.now(),profile};
  Object.assign(r,digest(r,profile));
  fs.mkdirSync(jobDir(id),{mode:0o700});atomic(path.join(jobDir(id),'quote.json'),r);
  return r;
}
async function pack(d,dir){
  if(typeof d.proof!=='string'||d.proof.length>2500000)throw Error('Invalid public proof');
  const proof=JSON.parse(d.proof);if(!proof||Array.isArray(proof))throw Error('Invalid public proof');
  fs.writeFileSync(path.join(dir,'native-proof.json'),JSON.stringify({request_id:Array.from(getBytes(d.request))}));
  // Preserve integer literals exactly. Some proof values exceed JavaScript's
  // safe-integer range; parsing and reserializing would corrupt the transcript.
  fs.writeFileSync(path.join(dir,'evm-export.json'),d.proof);
  try{await exec(python,['/root/NOID/reserve-mainnet/ops/prepare-proof.py',dir],{timeout:45000,maxBuffer:100000});}
  catch{throw Error('The NOID proof could not be prepared. No transaction was submitted.');}
  const b=n=>fs.readFileSync(path.join(dir,n)).toString('base64');
  return {base:b('stream-base.bin'),deltas:Array.from({length:64},(_,i)=>b('stream-delta-'+String(i).padStart(2,'0')+'.bin'))};
}
const save=j=>atomic(path.join(jobDir(j.id),'journal.json'),j);
function publicStatus(j){return {id:j.id,stage:j.stage,progress:j.progress,error:j.error||null,signature:j.signature||null,
  reviewed:j.reviewed,done:j.done,includedAt:j.includedAt,finalizedAt:j.finalizedAt,networkStartedAt:j.networkStartedAt,
  feeLamports:j.feeLamports??null,feeReconciliationPending:j.feeReconciliationPending===true};}
const reconciling=new Set();
async function reconcileFees(id){
  if(reconciling.has(id))return;reconciling.add(id);
  let j=read(path.join(jobDir(id),'journal.json'));
  try{
    if(j.stage!=='complete')return;
    let fees=0;j.feeReceipts??={};
    for(const row of j.done){
      if(j.feeReceipts[row.signature]!==undefined){fees+=j.feeReceipts[row.signature];continue;}
      const t=await rpc('getTransaction',[row.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
      if(!t||t.meta.err||t.transaction.message.accountKeys[0]!==relayer)throw Error('Final fee receipts are pending');
      j.feeReceipts[row.signature]=t.meta.fee;fees+=t.meta.fee;save(j);
    }
    j.feeLamports=fees;j.feeReconciliationPending=false;save(j);
  }catch{
    j.feeReconciliationPending=true;save(j);
    setTimeout(()=>void reconcileFees(id),30000).unref();
  }finally{reconciling.delete(id);}
}
async function perform(id,parent=null){
  const dir=jobDir(id),file=path.join(dir,'journal.json');let j=read(file);
  if(j.stage==='complete')return publicStatus(j);
  if(j.migration!==parent&&j.migration)throw Error('Resume the complete migration approval');
  if(working&&working!==(parent||id))throw Error('Another withdrawal is being processed. Please retry shortly.');
  working=parent||id;
  try{
    if(!(await availability()).ready)throw Error('Relay funding is pending. Your approved request is saved.');
    if(!j.preflightPassed){
      j.stage='checking';save(j);
      const steps=streamPlan(j.reviewed,j.packed,j.job,j.reviewed.profile);
      const encoded=steps.map(s=>s.instructions.map(i=>({
        program:i.programId.toBase58(),data:i.data.toString('base64'),
        keys:i.keys.map(k=>({key:k.pubkey.toBase58(),write:k.isWritable,sign:k.isSigner})),
      })));
      atomic(path.join(dir,'instructions.json'),encoded);
      try{await exec(python,[path.join(R,'preflight.py'),process.argv[2],dir],{timeout:90000,maxBuffer:100000});}
      catch{throw Error('The complete proof or payment failed local verification. No withdrawal transaction was submitted.');}
      j.preflightPassed=true;save(j);
    }
    const payer=privateKey(config.payerKey,config.payerKeyJSON),job=privateKey(path.join(dir,'job-key'));
    if(payer.address!==relayer||job.address!==j.job){payer.destroy();job.destroy();throw Error('Relay configuration mismatch');}
    const emit=async raw=>{
      const response=await fetch(config.transport,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({raw}),signal:AbortSignal.timeout(25000)});
      if(!response.ok)throw Error('Transport temporarily unavailable');return response.json();
    };
    await runStream({rpc,emit,payerKey:payer,jobKey:job,journal:j,save,profile:j.reviewed.profile,progress:s=>{j.stage=s.stage;j.progress=s;save(j);}});
    // runStream has already checked the finalized payout, refund and every
    // signature. Optional network-cost bookkeeping must not delay success.
    j.stage='complete';j.error=null;j.feeReconciliationPending=j.feeLamports==null;save(j);
    if(j.feeReconciliationPending)void reconcileFees(id);
  }catch(e){j.stage=j.preflightPassed?'paused':'rejected';j.error=e.message;save(j);}
  finally{if(!parent)working=null;}
  return publicStatus(j);
}
async function submit(d){
  const dir=jobDir(d.id),q=read(path.join(dir,'quote.json')),file=path.join(dir,'journal.json');
  if(q.migration)throw Error('Submit both migration approvals together');
  if(fs.existsSync(file))return publicStatus(read(file));
  if(Date.now()-q.createdAt>30*60*1000||d.request!==q.request||d.context!==q.context)throw Error('Review a fresh withdrawal quote.');
  if(working)throw Error('Relay is busy. Keep this approval and retry shortly.');
  for(const name of fs.readdirSync(STATE)){
    const p=path.join(STATE,name,'journal.json');if(!idOK(name)||!fs.existsSync(p))continue;
    const j=read(p);if(j.stage!=='rejected'&&j.reviewed.vault===q.vault&&j.reviewed.nonce===q.nonce)throw Error('A withdrawal for this vault is already saved. Resume it first.');
  }
  working=d.id;
  let handed=false;
  try{
    const st=await snapshot(rpc,q.commitment,profile);if(st.nonce!==q.nonce)throw Error('Vault changed. Review again.');
    const packed=await pack(d,dir),key=Keypair.generate();
    fs.writeFileSync(path.join(dir,'job-key'),key.secretKey,{mode:0o600});
    const j={version:2,id:q.id,reviewed:q,job:key.publicKey.toBase58(),packed,done:[],pending:null,stage:'queued'};
    key.secretKey.fill(0);streamPlan(q,packed,j.job,profile);save(j);
    handed=true;void perform(j.id);return publicStatus(j);
  }finally{if(!handed&&working===d.id)working=null;}
}
const reads=new Set(['getGenesisHash','getMultipleAccounts','getAccountInfo','getBalance','getMinimumBalanceForRentExemption','getLatestBlockhash','getFeeForMessage','getSlot','getBlockHeight','getSignatureStatuses','getTransaction']);
const migration=migrations({config,rpc,profile,STATE,atomic,read,jobDir,save,pack,perform,publicStatus,availability,commitment,
  acquire:id=>{if(working)return false;working=id;return true;},release:id=>{if(working===id)working=null;},
  assertNoPending:(q,bundle)=>{for(const id of fs.readdirSync(STATE)){
    const f=path.join(STATE,id,'journal.json');if(!idOK(id)||!fs.existsSync(f))continue;
    const j=read(f);if(j.migration===bundle)continue;
    if(!['complete','rejected'].includes(j.stage)&&j.reviewed.vault===q.vault&&j.reviewed.nonce===q.nonce)throw Error('Resume the existing withdrawal before migrating');
  }},
  checkLegacy:async()=>{
    const p=config.legacy?.profile;if(!p||p.genesis!==profile.genesis||p.mint!==profile.mint||p.program===profile.program)throw Error('Invalid original program configuration');
    const loader=new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
    const data=PublicKey.findProgramAddressSync([new PublicKey(p.program).toBuffer()],loader)[0].toBase58();
    const [a,b]=(await rpc('getMultipleAccounts',[[p.program,data],{encoding:'base64',commitment:'finalized'}])).value;
    const bytes=x=>x?Buffer.from(x.data[0],'base64'):Buffer.alloc(0),d=bytes(b);
    if(!a?.executable||a.owner!==loader.toBase58()||!bytes(a).equals(Buffer.concat([Buffer.from([2,0,0,0]),new PublicKey(data).toBuffer()]))||
      b?.owner!==loader.toBase58()||d[12]!==0||createHash('sha256').update(d.subarray(45)).digest('hex')!==config.legacy.elfSHA256)throw Error('Original immutable verifier could not be verified');
  },
  preflightBundle:async b=>{
    const groups=b.children.map(id=>{const j=read(path.join(jobDir(id),'journal.json'));return streamPlan(j.reviewed,j.packed,j.job,j.reviewed.profile).map(s=>s.instructions.map(i=>({
      program:i.programId.toBase58(),data:i.data.toString('base64'),keys:i.keys.map(k=>({key:k.pubkey.toBase58(),write:k.isWritable,sign:k.isSigner}))
    })));});
    atomic(path.join(jobDir(b.id),'instructions.json'),groups);
    try{await exec(python,[path.join(R,'migration-preflight.py'),process.argv[2],jobDir(b.id)],{timeout:180000,maxBuffer:100000});}
    catch{throw Error('Both migration proofs must pass before funds move. Nothing was submitted.');}
  }
});
async function dispatch(mode,d){
  if(d.chain!==profile.chain)throw Error('Wrong network');
  if(mode.startsWith('legacy-')){
    const action=mode.slice(7);if(!config.legacyService||!['rpc','pack','submit','info','availability'].includes(action))throw Error('Original wallet service unavailable');
    const url=new URL(config.legacyService);if(url.hostname!=='127.0.0.1')throw Error('Invalid original service');
    const response=await fetch(url.origin+'/api/'+profile.chain+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d),signal:AbortSignal.timeout(60000)});
    const data=await response.json();if(!response.ok)throw Error(data.error||'Original wallet service unavailable');return data;
  }
  if(mode.startsWith('migration-'))return migration.dispatch(mode,d);
  if(mode==='availability')return availability();
  if(mode==='info')return info(d.commitment);
  if(mode==='quote')return makeQuote(d);
  if(mode==='withdraw')return submit(d);
  if(mode==='status'||mode==='resume'){
    const file=path.join(jobDir(d.id),'journal.json');if(!fs.existsSync(file))throw Error('Withdrawal not found');
    if(mode==='resume'&&!working&&read(file).stage!=='rejected'&&!read(file).migration)void perform(d.id);
    return publicStatus(read(file));
  }
  if(mode==='rpc'){
    if(!reads.has(d.method)||!Array.isArray(d.params)||JSON.stringify(d.params).length>16000)throw Error('Unsupported read');
    if(['getMultipleAccounts','getSignatureStatuses'].includes(d.method)&&(!Array.isArray(d.params[0])||d.params[0].length>160))throw Error('Too many reads');
    return rpc(d.method,d.params);
  }
  throw Error('Unsupported action');
}
const allowed=new Set(['vault.parano1d.me','noid-devnet.157-173-103-136.sslip.io','127.0.0.1:'+port,'localhost:'+port]);
let requests=0;
http.createServer(async(req,res)=>{
  let out,status=200;
  const host=req.headers.host,origin=req.headers.origin;
  if(req.method!=='POST'||!allowed.has(host)||(origin&&origin!=='https://'+host&&origin!=='http://'+host)||!['same-origin','none',undefined].includes(req.headers['sec-fetch-site'])){res.writeHead(403);res.end();return;}
  if(++requests>8){requests--;res.writeHead(503);res.end();return;}
  try{
    const mode=req.url.split('/').at(-1);if(req.url!=='/api/'+profile.chain+'/'+mode||req.headers['content-type']!=='application/json')throw Error('Invalid request');
    const limit=mode==='migration-submit'?6000000:['withdraw','legacy-pack'].includes(mode)?3000000:20000;let size=0,chunks=[];
    for await(const chunk of req){size+=chunk.length;if(size>limit)throw Error('Request too large');chunks.push(chunk);}
    out=await dispatch(mode,JSON.parse(Buffer.concat(chunks).toString('utf8')));
  }catch(e){status=400;out={error:typeof e.message==='string'&&!/ENOENT|secret|private|fetch failed|ECONN/.test(e.message)?e.message.slice(0,180):'Relay temporarily unavailable. Your funds have not moved without an approved proof.'};}
  finally{requests--;}
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(out));
}).listen(port,'127.0.0.1',()=>console.log('Isolated '+config.network+' vault-paid relay listening on '+port));
// Resume durable approved jobs serially after a process restart.
void(async()=>{for(const name of fs.readdirSync(STATE)){
  const bundle=path.join(STATE,name,'migration.json');
  if(idOK(name)&&fs.existsSync(bundle)){if(!['review','complete','rejected'].includes(read(bundle).stage))await migration.run(name);continue;}
  const file=path.join(STATE,name,'journal.json');if(!idOK(name)||!fs.existsSync(file))continue;
  const j=read(file);
  if(!j.migration&&!['complete','rejected'].includes(j.stage))await perform(name);
  else if(j.stage==='complete'&&j.feeReconciliationPending)void reconcileFees(name);
}})();
