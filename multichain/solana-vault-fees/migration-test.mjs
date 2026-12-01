import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {restore} from '/root/NOID/reserve-mainnet/src/device.js';
import {prove} from '/root/NOID/reserve-mainnet/src/prove.js';
import {verifyPayout} from './web/sol-fee-core.mjs';
import {checkMigration} from './web/sol-migration-ui.js';
const R=path.dirname(fileURLToPath(import.meta.url)),dir=process.argv[2]||R+'/migration-vm';
const config=JSON.parse(fs.readFileSync(dir+'/config.json')),f=JSON.parse(fs.readFileSync(dir+'/public.json'));
const endpoint='http://127.0.0.1:'+config.port+'/api/'+config.profile.chain+'/';
const post=async(mode,d={})=>{const r=await fetch(endpoint+mode,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chain:config.profile.chain,...d})});const data=await r.json();if(!r.ok)throw Error(data.error);return data;};
const rpc=(method,params)=>post('rpc',{method,params});
const compiled=await WebAssembly.compile(fs.readFileSync('/root/NOID/reserve-mainnet/site/prover.wasm'));
const domain=createHash('sha256').update('NOID-Reserve/v2/network/SOL/'+config.profile.genesis).digest('hex');
const out=[];
for(const asset of ['SOL','USDC']){
  const checkpoint=dir+'/test-'+asset+'.json';let b,started,proofMs;
  const before=await post('migration-info',{commitment:f.commitment});
  if(fs.existsSync(checkpoint)){({b,started,proofMs}=JSON.parse(fs.readFileSync(checkpoint)));await Promise.all(Array.from({length:5},()=>post('migration-resume',{id:b.id})));}
  else{
    b=await post('migration-quote',{commitment:f.commitment,oldVault:f.oldVault,vault:f.vault,asset});
    checkMigration(b,f.commitment,asset,config.profile,config.legacy.profile,config.relayer);
    const changed=structuredClone(b);changed.approvals[0].to=f.recipient;assert.throws(()=>checkMigration(changed,f.commitment,asset,config.profile,config.legacy.profile,config.relayer));
    const proofs=[],root=await restore(fs.readFileSync(dir+'/recovery','utf8'));started=Date.now();
    try{for(const q of b.approvals){const proof=await prove(root,domain,q.request.slice(2),compiled,q.context.slice(2));proofs.push({request:q.request,context:q.context,proof:proof.proof});}}
    finally{root.fill(0);}
    proofMs=Date.now()-started;
    await assert.rejects(()=>post('withdraw',{id:b.children[0],...proofs[0]}),/both migration/);
    // Persist before submission, so an interrupted test never starts another transfer.
    fs.writeFileSync(checkpoint,JSON.stringify({b,started,proofMs,before,proofs}));
    await post('migration-submit',{id:b.id,proofs});
  }
  const checkpointData=JSON.parse(fs.readFileSync(checkpoint));
  let s=await post('migration-status',{id:b.id});
  if(s.stage==='review')await post('migration-submit',{id:b.id,proofs:checkpointData.proofs});
  for(let i=0;i<1800;i++){
    s=await post('migration-status',{id:b.id});if(s.stage==='complete')break;
    if(['paused','rejected'].includes(s.stage))throw Error(s.error);
    await new Promise(r=>setTimeout(r,1000));
  }
  assert.equal(s.stage,'complete');
  const after=await post('migration-info',{commitment:f.commitment}),initial=checkpointData.before;
  assert.equal(BigInt(after.old.balances[asset]),0n);
  assert.equal(BigInt(after.next.vaultLamports)-BigInt(initial.next.vaultLamports),(asset==='SOL'?BigInt(b.amount):0n)-BigInt(b.feeLamports));
  if(asset==='USDC')assert.equal(BigInt(after.next.balances.USDC)-BigInt(initial.next.balances.USDC),BigInt(b.amount));
  for(let i=0;i<2;i++){
    const c=s.children[i],j=JSON.parse(fs.readFileSync(config.state+'/'+c.id+'/journal.json'));
    const tx=await rpc('getTransaction',[c.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
    assert.equal(verifyPayout(tx,b.approvals[i],j.job,i===0?config.legacy.profile:config.profile),true);
  }
  const duplicate=await post('migration-submit',{id:b.id,proofs:[]});assert.deepEqual(duplicate.children.map(x=>x.signature),s.children.map(x=>x.signature));
  const row={asset,passed:true,environment:config.rpc.startsWith('http://127.')?'private VM':'public devnet',oldVault:f.oldVault,newVault:f.vault,
    amount:b.amount,vaultFeeLamports:b.feeLamports,proofMs,totalMs:s.completedAt-started,payouts:s.children.map(x=>x.signature),transactions:s.children.map(x=>x.done.length),
    bothProofsValidatedBeforeSending:true,feeFromNewVault:true,duplicateNoSecondTransfer:true};
  out.push(row);console.log(JSON.stringify(row));fs.writeFileSync(R+'/results/migration-'+(config.rpc.startsWith('http://127.')?'vm':'devnet')+(process.env.RESUME_TEST?'-resume':'')+'.json',JSON.stringify(out,null,2));
  delete checkpointData.proofs;fs.writeFileSync(checkpoint,JSON.stringify(checkpointData));
}
