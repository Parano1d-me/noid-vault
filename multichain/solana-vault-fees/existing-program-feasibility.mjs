// Private-VM feasibility only. Reuse the exact deployed original mainnet binary.
// This is not connected to the live website and cannot submit to public networks.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createHash,randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {Keypair} from '@solana/web3.js';
import {getBytes} from 'ethers';
import {restore} from '/root/NOID/reserve-mainnet/src/device.js';
import {prove} from '/root/NOID/reserve-mainnet/src/prove.js';
import {LEGACY_MAIN,snapshot,quote,digest,runStream} from './web/sol-fee-core.mjs';
const R=path.dirname(fileURLToPath(import.meta.url)),dir=R+'/migration-vm-guard';
const c=JSON.parse(fs.readFileSync(dir+'/config.json')),f=JSON.parse(fs.readFileSync(dir+'/public.json'));
assert.equal(c.rpc,'http://127.0.0.1:8877');assert.equal(c.transport,'http://127.0.0.1:8877/transport');
assert.equal(c.legacy.profile.program,LEGACY_MAIN.program);
assert.equal(createHash('sha256').update(fs.readFileSync(c.legacy.elf)).digest('hex'),'ed6714a71eb83971afcc2ae5a99821b70e47f0189840ea6e1b39511566d66516');
const rpc=async(method,params=[])=>{const r=await fetch(c.rpc,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({method,params})});const v=await r.json();if(v.error)throw Error(JSON.stringify(v.error));return v.result;};
const emit=async raw=>{const r=await fetch(c.transport,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({raw})});return r.json();};
const compiled=await WebAssembly.compile(fs.readFileSync('/root/NOID/reserve-mainnet/site/prover.wasm'));
const domain=createHash('sha256').update('NOID-Reserve/v2/network/SOL/'+LEGACY_MAIN.genesis).digest('hex');
const rows=[];process.umask(0o077);
function localKey(raw){const k=Keypair.fromSecretKey(raw);return {address:k.publicKey.toBase58(),secret:k.secretKey.slice(0,32),destroy(){this.secret.fill(0);k.secretKey.fill(0);}};}
for(const asset of ['SOL','USDC']){
  const before=await snapshot(rpc,f.commitment,LEGACY_MAIN),q=await quote(rpc,before,c.relayer,f.recipient,asset,LEGACY_MAIN);
  const fee=String(q.maxFees*2+q.tokenSetup+q.vaultSetup),start=Date.now(),root=await restore(fs.readFileSync(dir+'/recovery','utf8'));
  const approvals=[{kind:'withdraw',to:f.recipient,amount:asset==='SOL'?'1000000':'1000',asset,nonce:before.nonce,initialized:before.initialized},
    {kind:'migration-fee',to:c.relayer,amount:fee,asset:'SOL',nonce:String(BigInt(before.nonce)+1n),initialized:true}];
  const jobs=[];
  try{for(const a of approvals){
    const r={...a,account:c.relayer,vault:before.vault,commitment:f.commitment,quote:q,expiry:'60100',profile:LEGACY_MAIN};Object.assign(r,digest(r,LEGACY_MAIN));
    const id=randomBytes(16).toString('hex'),work=R+'/existing-program-vm/'+id;fs.mkdirSync(work,{recursive:true});
    const p=await prove(root,domain,r.request.slice(2),compiled,r.context.slice(2));
    fs.writeFileSync(work+'/native-proof.json',JSON.stringify({request_id:Array.from(getBytes(r.request))}));fs.writeFileSync(work+'/evm-export.json',p.proof);
    execFileSync('/root/NOID/source/experiments/native-vault/.build/python/bin/python',['/root/NOID/reserve-mainnet/ops/prepare-proof.py',work],{stdio:'ignore'});
    const b=name=>fs.readFileSync(work+'/'+name).toString('base64');
    const packed={base:b('stream-base.bin'),deltas:Array.from({length:64},(_,i)=>b('stream-delta-'+String(i).padStart(2,'0')+'.bin'))};
    const key=Keypair.generate();jobs.push({key:key.secretKey.slice(),j:{id,reviewed:r,job:key.publicKey.toBase58(),packed,done:[],pending:null}});key.secretKey.fill(0);
  }}finally{root.fill(0);}
  for(const {key,j} of jobs)await runStream({rpc,emit,payerKey:localKey(fs.readFileSync(c.payerKey)),jobKey:localKey(key),journal:j,save:()=>{},progress:()=>{},profile:LEGACY_MAIN});
  const after=await snapshot(rpc,f.commitment,LEGACY_MAIN);
  assert.equal(BigInt(before.balances.SOL)-BigInt(after.balances.SOL),BigInt(fee)+(asset==='SOL'?1000000n:0n));
  if(asset==='USDC')assert.equal(BigInt(before.balances.USDC)-BigInt(after.balances.USDC),1000n);
  assert.equal(after.vault,before.vault);assert.equal(BigInt(after.nonce),BigInt(before.nonce)+2n);
  rows.push({asset,passed:true,environment:'private VM only',existingImmutableProgram:LEGACY_MAIN.program,exactProductionELF:true,sameVaultAddress:true,newDeploymentRequired:false,
    proofs:2,queriesPerProof:64,paymentThenFee:true,feeAndPaymentAtomic:false,temporaryBufferFrontedByRelayer:true,feeLamports:fee,transactions:jobs.map(x=>x.j.done.length),vmMilliseconds:Date.now()-start});
}
fs.writeFileSync(R+'/results/existing-program-feasibility.json',JSON.stringify(rows,null,2));console.log(JSON.stringify(rows));
