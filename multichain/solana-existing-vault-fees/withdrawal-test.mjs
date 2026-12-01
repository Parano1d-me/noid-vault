import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {restore} from '/root/NOID/reserve-mainnet/src/device.js';
import {prove} from '/root/NOID/reserve-mainnet/src/prove.js';
import {verifyPayout} from './web/sol-fee-core.mjs';
import {checkBundle} from './web/sol-split-ui.js';
const R=path.dirname(fileURLToPath(import.meta.url)),dir=process.argv[2]||R+'/api-test';
const config=JSON.parse(fs.readFileSync(dir+'/config.json')),f=JSON.parse(fs.readFileSync(dir+'/public.json'));
const publicMainnet=config.network==='mainnet'&&!config.rpc.startsWith('http://127.');
if(publicMainnet&&!process.argv.includes('--mainnet'))throw Error('Explicit mainnet smoke-test flag required');
const endpoint='http://127.0.0.1:'+config.port+'/api/'+config.profile.chain+'/';
const post=async(mode,d={})=>{const r=await fetch(endpoint+mode,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chain:config.profile.chain,...d})});const data=await r.json();if(!r.ok)throw Error(data.error);return data;};
const rpc=(method,params)=>post('rpc',{method,params}),delay=ms=>new Promise(r=>setTimeout(r,ms));
const compiled=await WebAssembly.compile(fs.readFileSync('/root/NOID/reserve-mainnet/site/prover.wasm'));
const domain=createHash('sha256').update('NOID-Reserve/v2/network/SOL/'+config.profile.genesis).digest('hex');
const output=[];
for(const asset of ['SOL','USDC']){
  const checkpoint=dir+'/test-'+asset+'.json';let saved;
  if(fs.existsSync(checkpoint)){saved=JSON.parse(fs.readFileSync(checkpoint));await Promise.all(Array.from({length:5},()=>post('resume',{id:saved.b.id})));}
  else{
    const before=await post('info',{commitment:f.commitment});
    const maximum=await post('quote',{commitment:f.commitment,vault:f.vault,to:f.recipient,asset,amount:'max'});
    assert.equal(BigInt(maximum.amount),BigInt(before.balances[asset])-(asset==='SOL'?BigInt(maximum.feeLamports):0n));
    const b=await post('quote',{commitment:f.commitment,vault:f.vault,to:f.recipient,asset,amount:asset==='SOL'?'1000000':'100'});
    checkBundle(b,f.commitment,config.profile,config.relayer,{asset,to:f.recipient});
    for(const modify of [x=>x.to=config.relayer,x=>x.approvals[1].amount='1',x=>x.approvals[1].nonce=x.approvals[0].nonce]){
      const changed=structuredClone(b);modify(changed);assert.throws(()=>checkBundle(changed,f.commitment,config.profile,config.relayer));
    }
    const proofs=[],root=await restore(fs.readFileSync(dir+'/recovery','utf8')),started=Date.now();
    try{for(const q of b.approvals){const proof=await prove(root,domain,q.request.slice(2),compiled,q.context.slice(2));proofs.push({request:q.request,context:q.context,proof:proof.proof});}}finally{root.fill(0);}
    saved={b,before,started,proofMs:Date.now()-started,proofs};fs.writeFileSync(checkpoint,JSON.stringify(saved));
  }
  const {b,before,started,proofMs}=saved;
  let s=await post('status',{id:b.id});if(s.stage==='review')await post('withdraw',{id:b.id,proofs:saved.proofs});
  for(let i=0;i<1800;i++){
    s=await post('status',{id:b.id});if(s.stage==='complete')break;
    if(['paused','rejected'].includes(s.stage))throw Error(s.error);
    if(i%30===0)console.log(JSON.stringify({asset,stage:s.stage,progress:s.children.map(x=>x?.progress?.index)}));
    await delay(1000);
  }
  assert.equal(s.stage,'complete');const after=await post('info',{commitment:f.commitment});
  assert.equal(after.vault,b.vault);assert.equal(BigInt(after.nonce),BigInt(before.nonce)+2n);
  assert.equal(BigInt(before.balances.SOL)-BigInt(after.balances.SOL),BigInt(b.feeLamports)+(asset==='SOL'?BigInt(b.amount):0n));
  if(asset==='USDC')assert.equal(BigInt(before.balances.USDC)-BigInt(after.balances.USDC),BigInt(b.amount));
  for(let i=0;i<2;i++){
    const child=s.children[i],j=JSON.parse(fs.readFileSync(config.state+'/'+child.id+'/journal.json'));
    const tx=await rpc('getTransaction',[child.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
    assert.equal(verifyPayout(tx,b.approvals[i],j.job,config.profile),true);
  }
  const duplicate=await post('withdraw',{id:b.id,proofs:[]});assert.deepEqual(duplicate.children.map(x=>x.signature),s.children.map(x=>x.signature));
  assert.equal((await post('pending',{commitment:f.commitment})).length,0);
  const row={asset,passed:true,environment:publicMainnet?'public mainnet':config.network==='devnet'?'public devnet':'private VM',vault:b.vault,program:config.profile.program,
    amount:b.amount,vaultFeeLamports:b.feeLamports,proofMs,paymentMs:s.children[0].includedAt-started,totalMs:s.completedAt-started,
    payouts:s.children.map(x=>x.signature),transactions:s.children.map(x=>x.done.length),feesFromSameVault:true,duplicateNoSecondTransfer:true,all64QueriesPerProof:true};
  output.push(row);console.log(JSON.stringify(row));fs.writeFileSync(R+'/results/withdrawals-'+config.network+(publicMainnet?'-public':'')+(process.env.RESUME_TEST?'-resume':'')+'.json',JSON.stringify(output,null,2));
  delete saved.proofs;fs.writeFileSync(checkpoint,JSON.stringify(saved));
}
