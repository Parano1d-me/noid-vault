// Isolated vault-paid Solana relay. Only the operating SOL key is held here.
// User recovery material and proof-generation secrets never leave the browser.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {PublicKey,Keypair} from '@solana/web3.js';
import {getBytes} from 'ethers';
import {MAIN,JOB_BYTES,TOKEN,snapshot,digest,streamPlan,runStream} from './web/sol-fee-core.mjs';
import {withdrawals} from './split-service.mjs';
import {isResolved} from './resolve-withdrawal.mjs';
import {clientIp,limiter} from '../../ops/client-limit.mjs';
const R=path.dirname(fileURLToPath(import.meta.url)),config=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const profile=config.profile,port=config.port||8798,STATE=config.state;
if(!profile||!['mainnet','devnet'].includes(config.network))throw Error('Explicit network profile required');
if(profile.genesis!==(config.network==='mainnet'?MAIN.genesis:'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'))throw Error('Wrong genesis profile');
if(profile.program!==(config.network==='mainnet'?'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP':'DZXnDzgM3wW9yXfjewvoX4RFF4zNWoqwysvWf6tESkTz'))throw Error('Only the existing verifier is supported');
process.umask(0o077);fs.mkdirSync(STATE,{recursive:true,mode:0o700});
const exec=promisify(execFile),python=process.env.NOID_PYTHON||'/root/NOID/source/experiments/native-vault/.build/python/bin/python';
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
// Recovery must not silently fall back to the relay's one provider. This second
// read-only source is also used by the app; no signing or transport route is exposed.
const recoveryRpcs=[rpc];
if(config.recoveryWitnessRpc){
  const url=new URL(config.recoveryWitnessRpc),primary=new URL(config.rpc);
  if(url.protocol!=='https:'||url.username||url.password||url.hash||url.origin===primary.origin)
    throw Error('Invalid independent recovery provider configuration');
  recoveryRpcs.push(async(method,params=[])=>{
    if(!['getGenesisHash','getMultipleAccounts','getSignatureStatuses','getBlockHeight','getSlot'].includes(method))throw Error('Unsupported recovery read');
    let response,value;
    try{
      response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),redirect:'error',signal:AbortSignal.timeout(25000)});
      if(!response.ok)throw Error();
      let bytes=0;const chunks=[];
      for await(const chunk of response.body){bytes+=chunk.length;if(bytes>512*1024)throw Error();chunks.push(chunk);}
      value=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }catch{throw Error('Independent recovery provider unavailable');}
    if(value?.error||!Object.hasOwn(value??{},'result'))throw Error('Independent recovery provider returned an invalid response');
    return value.result;
  });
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
  return {...cached,ready:cached.programReady&&!working&&balance>=buffer+4000000,status:!cached.programReady?'Deployment pending':working?'Processing withdrawal':balance<buffer+4000000?'Relay funding pending':'Ready',
    relayer,feesFromVault:true,userPaysGas:true,serverHoldsGasKey:true,bufferBytes:JOB_BYTES,chain:profile.chain};
}
async function info(c){
  const st=await snapshot(rpc,commitment(c),profile);
  return {...st,chain:profile.chain,factoryReady:(await availability()).programReady,expiry:String(await rpc('getSlot',[{commitment:'confirmed'}])+60000)};
}
// M4: invalid=true means the proof itself is bad (the caller closes the approval). Anything else
// (timeout, kill, missing interpreter, prepare-proof.py exit 75 for local trouble) may be retried.
const invalidProof=()=>Object.assign(Error('Invalid public proof'),{invalid:true});
async function pack(d,dir){
  if(typeof d.proof!=='string'||d.proof.length>2500000)throw invalidProof();
  let proof;try{proof=JSON.parse(d.proof);}catch{throw invalidProof();}
  if(!proof||typeof proof!=='object'||Array.isArray(proof))throw invalidProof();
  fs.writeFileSync(path.join(dir,'native-proof.json'),JSON.stringify({request_id:Array.from(getBytes(d.request))}));
  // Preserve integer literals exactly. Some proof values exceed JavaScript's
  // safe-integer range; parsing and reserializing would corrupt the transcript.
  fs.writeFileSync(path.join(dir,'evm-export.json'),d.proof);
  try{await exec(python,[process.env.NOID_PREPARE_PROOF||'/root/NOID/reserve-mainnet/ops/prepare-proof.py',dir],{timeout:45000,maxBuffer:100000});}
  catch(e){throw Object.assign(Error('The NOID proof could not be prepared. No transaction was submitted.'),{invalid:e.code===1&&!e.killed&&!e.signal});}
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
  if(j.bundle!==parent&&j.bundle)throw Error('Resume the complete withdrawal approval');
  if(working&&working!==(parent||id))throw Error('Another withdrawal is being processed. Please retry shortly.');
  working=parent||id;
  try{
    if(!(await availability()).programReady)throw Error('Verifier unavailable. Your approved request is saved.');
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
      const response=await fetch(config.transport,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({raw}),signal:AbortSignal.timeout(45000)});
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
const reads=new Set(['getGenesisHash','getMultipleAccounts','getAccountInfo','getBalance','getMinimumBalanceForRentExemption','getLatestBlockhash','getFeeForMessage','getSlot','getBlockHeight','getSignatureStatuses','getTransaction']);
// Only withdraw can spend relay SOL: at most 20 a minute for all users together, counted once its proofs prepared.
const withdrawAll=limiter(Infinity,20);
const tooMany=()=>Object.assign(Error('Too many requests. Try again shortly.'),{status:429});
const split=withdrawals({config,rpc,recoveryRpcs,profile,STATE,atomic,read,jobDir,save,pack,perform,publicStatus,availability,commitment,pubkey,
  admit:()=>{if(withdrawAll('all'))throw tooMany();},
  acquire:id=>{if(working)return false;working=id;return true;},release:id=>{if(working===id)working=null;},
  assertNoPending:(q,bundle)=>{for(const id of fs.readdirSync(STATE)){
    const f=path.join(STATE,id,'journal.json');if(!idOK(id)||!fs.existsSync(f))continue;
    const j=read(f);if(j.bundle===bundle)continue;
    if(j.bundle){const parent=path.join(jobDir(j.bundle),'bundle.json');if(fs.existsSync(parent)){const b=read(parent);if(['review','rejected'].includes(b.stage)||isResolved(b))continue;}}
    if(!['complete','rejected'].includes(j.stage)&&j.reviewed.vault===q.vault&&j.reviewed.nonce===q.nonce)throw Error('Resume the existing withdrawal before reviewing another');
  }},
  preflightBundle:async b=>{
    const groups=b.children.map(id=>{const j=read(path.join(jobDir(id),'journal.json'));return streamPlan(j.reviewed,j.packed,j.job,j.reviewed.profile).map(s=>s.instructions.map(i=>({
      program:i.programId.toBase58(),data:i.data.toString('base64'),keys:i.keys.map(k=>({key:k.pubkey.toBase58(),write:k.isWritable,sign:k.isSigner}))
    })));});
    atomic(path.join(jobDir(b.id),'instructions.json'),groups);
    try{await exec(python,[path.join(R,'bundle-preflight.py'),process.argv[2],jobDir(b.id)],{timeout:180000,maxBuffer:100000});}
    catch{throw Error('Both withdrawal proofs must pass before funds move. Nothing was submitted.');}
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
  if(['quote','withdraw','status','resume','pending'].includes(mode))return split.dispatch(mode,d);
  if(mode==='availability')return availability();
  if(mode==='info')return info(d.commitment);
  if(mode==='rpc'){
    if(!reads.has(d.method)||!Array.isArray(d.params)||JSON.stringify(d.params).length>16000)throw Error('Unsupported read');
    if(['getMultipleAccounts','getSignatureStatuses'].includes(d.method)&&(!Array.isArray(d.params[0])||d.params[0].length>160))throw Error('Too many reads');
    return rpc(d.method,d.params);
  }
  throw Error('Unsupported action');
}
// Public app routes, limited per minute (SVC-03). A request is counted only once it looks real, per
// client IP, or per withdrawal when it names an existing one (users behind one carrier NAT address
// do not share that quota). Only withdraw can spend relay SOL, so only withdraw has a global ceiling
// (withdrawAll above). Solana reads are paced (rpcSpacingMs), not refused.
const early=limiter(600);  // per IP, every public request before its body is read; above nginx's per-IP total for carrier NAT
const limits={
  status:limiter(60),        // per withdrawal: the signer asks every 3 s; local files only
  resume:limiter(10),        // per withdrawal: the signer nudges a paused job 3 times
  pending:limiter(120),      // per IP: local files only; several users can share one address
  availability:limiter(20),  // per IP: the signer checks about once a minute; 2 paced Solana reads
  quote:limiter(6),          // per IP: one per review; about 6 paced Solana reads
  withdraw:limiter(6),       // per withdrawal: counted after the bundle and approvals match
};
// The key a public request is counted under, or '' for junk. Junk is not counted: it goes on to the
// normal checks, which refuse it as before.
function limitKey(mode,d,ip){
  if(d?.chain!==profile.chain)return '';
  if(mode==='availability')return ip;
  if(mode==='pending')return typeof d.commitment==='string'&&/^(0x)?[a-f0-9]{64}$/.test(d.commitment)?ip:'';
  if(mode==='quote'){
    // The quote's own input checks, run before its Solana reads so junk costs no RPC.
    commitment(d.commitment);pubkey(d.to);
    if(!['SOL','USDC'].includes(d.asset))throw Error('Check the asset, recipient and vault');
    if(d.amount!=='max'&&!/^[0-9]{1,20}$/.test(d.amount))throw Error('Invalid amount');
    return ip;
  }
  const file=idOK(d.id)&&path.join(STATE,d.id,'bundle.json');
  if(!file||!fs.existsSync(file))return '';
  if(mode!=='withdraw')return 'id:'+d.id;
  const b=read(file);
  return b.stage==='review'&&Array.isArray(b.approvals)&&Array.isArray(d.proofs)&&d.proofs.length===2&&b.approvals.every((q,i)=>d.proofs[i]?.request===q.request&&d.proofs[i]?.context===q.context)?'id:'+d.id:'';
}
const allowed=new Set(['vault.parano1d.me','noid-devnet.157-173-103-136.sslip.io','127.0.0.1:'+port,'localhost:'+port]);
let requests=0;
http.createServer(async(req,res)=>{
  let out,status=200;
  const host=req.headers.host,origin=req.headers.origin;
  if(req.method!=='POST'||!allowed.has(host)||(origin&&origin!=='https://'+host&&origin!=='http://'+host)||!['same-origin','none',undefined].includes(req.headers['sec-fetch-site'])){res.writeHead(403);res.end();return;}
  // status/pending only read local files: they never take one of the 8 slots, so a quote flood cannot hide a running withdrawal.
  const slot=!['status','pending'].includes(req.url.split('/').at(-1));
  if(slot&&++requests>8){requests--;res.writeHead(503);res.end();return;}
  try{
    const mode=req.url.split('/').at(-1);if(req.url!=='/api/'+profile.chain+'/'+mode||req.headers['content-type']!=='application/json')throw Error('Invalid request');
    const limited=Object.hasOwn(limits,mode),ip=clientIp(req);
    if(limited&&early(ip))throw tooMany();
    const limit=mode==='withdraw'?6000000:mode==='legacy-pack'?3000000:20000;let size=0,chunks=[];
    for await(const chunk of req){size+=chunk.length;if(size>limit)throw Error('Request too large');chunks.push(chunk);}
    const d=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const key=limited&&limitKey(mode,d,ip);
    if(key&&limits[mode](key))throw tooMany();
    out=await dispatch(mode,d);
  }catch(e){status=e.status===429?429:400;out={error:typeof e.message==='string'&&!/ENOENT|secret|private|fetch failed|ECONN/.test(e.message)?e.message.slice(0,180):'Relay temporarily unavailable. Your funds have not moved without an approved proof.'};}
  finally{if(slot)requests--;}
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(out));
}).listen(port,'127.0.0.1',()=>console.log('Isolated '+config.network+' vault-paid relay listening on '+port));
// Resume durable approved jobs serially after a process restart.
void(async()=>{for(const name of fs.readdirSync(STATE)){
  const bundle=path.join(STATE,name,'bundle.json');
  if(idOK(name)&&fs.existsSync(bundle)){const b=read(bundle);if(!['review','complete','rejected'].includes(b.stage)&&!isResolved(b))await split.run(name);continue;}
  const file=path.join(STATE,name,'journal.json');if(!idOK(name)||!fs.existsSync(file))continue;
  const j=read(file);
  if(!j.bundle&&!['complete','rejected'].includes(j.stage))await perform(name);
  else if(j.stage==='complete'&&j.feeReconciliationPending)void reconcileFees(name);
}})();
