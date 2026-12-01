import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {restore} from '/root/NOID/reserve-mainnet/src/device.js';
import {prove} from '/root/NOID/reserve-mainnet/src/prove.js';
import {digest,verifyPayout} from './web/sol-fee-core.mjs';
const R=path.dirname(fileURLToPath(import.meta.url)),dir=process.argv[2]||R+'/api-test',config=JSON.parse(fs.readFileSync(dir+'/config.json')),fixture=JSON.parse(fs.readFileSync(dir+'/public.json'));
const base='http://127.0.0.1:'+config.port+'/api/'+config.profile.chain+'/';
let transportRetries=0;
const post=async(mode,d={})=>{let r;for(let i=0;i<30;i++){try{r=await fetch(base+mode,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chain:config.profile.chain,...d})});break;}catch(e){if(!process.env.RESUME_TEST||i===29)throw e;transportRetries++;await new Promise(r=>setTimeout(r,500));}}const v=await r.json();if(!r.ok)throw Error(v.error);return v;};
const rpc=(method,params=[])=>post('rpc',{method,params});
assert.equal((await post('availability')).ready,true);
const compiled=await WebAssembly.compile(fs.readFileSync('/root/NOID/reserve-mainnet/site/prover.wasm'));
const domain=createHash('sha256').update('NOID-Reserve/v2/network/SOL/'+config.profile.genesis).digest('hex');
const results=[];
for(const asset of (process.env.ASSET?[process.env.ASSET]:['SOL','USDC'])){
  const before=await post('info',{commitment:fixture.commitment});
  const q=await post('quote',{commitment:fixture.commitment,vault:fixture.vault,asset,to:fixture.recipient,amount:asset==='SOL'?'1000000':'1000'});
  assert.deepEqual(digest(q,config.profile),{request:q.request,context:q.context});
  assert.equal(q.account,config.relayer);assert.equal(q.quote.bufferRent>0,true);
  const relayerBefore=(await rpc('getBalance',[config.relayer])).value;
  await assert.rejects(()=>post('withdraw',{id:q.id,request:q.request,context:q.context,proof:'{}'}),/could not be prepared/);
  assert.equal((await rpc('getBalance',[config.relayer])).value,relayerBefore);
  const root=await restore(fs.readFileSync(dir+'/recovery','utf8')),started=Date.now();
  const p=await prove(root,domain,q.request.slice(2),compiled,q.context.slice(2));root.fill(0);const proofMs=Date.now()-started;
  await assert.rejects(()=>post('withdraw',{id:q.id,request:'0x'+'00'.repeat(32),context:q.context,proof:p.proof}),/fresh withdrawal quote/);
  await post('withdraw',{id:q.id,request:q.request,context:q.context,proof:p.proof});
  let s;for(let i=0;i<1200;i++){
    s=await post('status',{id:q.id});
    if(s.stage==='complete')break;
    if(['paused','rejected'].includes(s.stage))throw Error(s.error);
    await new Promise(r=>setTimeout(r,1000));
  }
  assert.equal(s.stage,'complete');
  for(let i=0;s.feeLamports==null&&i<800;i++){await new Promise(r=>setTimeout(r,1000));s=await post('status',{id:q.id});}
  assert.equal(Number.isSafeInteger(s.feeLamports),true);
  const after=await post('info',{commitment:fixture.commitment});
  assert.equal(BigInt(before.balances.SOL)-BigInt(after.balances.SOL),BigInt(q.feeLamports)+(asset==='SOL'?BigInt(q.amount):0n));
  if(asset==='USDC')assert.equal(BigInt(before.balances.USDC)-BigInt(after.balances.USDC),BigInt(q.amount));
  const tx=await rpc('getTransaction',[s.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
  const j=JSON.parse(fs.readFileSync(config.state+'/'+q.id+'/journal.json'));
  assert.equal(verifyPayout(tx,q,j.job,config.profile),true);
  // A lost response/retry returns the same finished payment, not another debit.
  const duplicate=await post('withdraw',{id:q.id,request:q.request,context:q.context,proof:p.proof});
  assert.equal(duplicate.signature,s.signature);
  results.push({asset,passed:true,environment:config.rpc.startsWith('http://127.')?'private LiteSVM through real HTTP relay':'public devnet',
    transactions:s.done.length,quotedFeeLamports:q.feeLamports,actualNetworkFeesLamports:s.feeLamports,bufferRentNotCharged:q.quote.bufferRent,
    proofMs,totalMs:s.includedAt-started,feeReceiptReconciledMs:Date.now()-started,payout:s.signature,vaultPaidFee:true,noUserGasAccount:true,retryDidNotDuplicate:true,malformedProofSpentNothing:true,transportRetries});
  console.log(JSON.stringify(results.at(-1)));
}
fs.mkdirSync(R+'/results',{recursive:true});fs.writeFileSync(R+'/results/api-'+(config.rpc.startsWith('http://127.')?'vm':'devnet')+(process.env.RESUME_TEST?'-resume':'')+(process.env.ASSET?'-'+process.env.ASSET:'')+'.json',JSON.stringify(results,null,2));
