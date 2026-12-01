import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {restore} from '/root/NOID/reserve-mainnet/src/device.js';
import {prove} from '/root/NOID/reserve-mainnet/src/prove.js';
const dir=process.argv[2],c=JSON.parse(fs.readFileSync(dir+'/config.json')),f=JSON.parse(fs.readFileSync(dir+'/public.json'));
const post=async(mode,d={})=>{const r=await fetch('http://127.0.0.1:'+c.port+'/api/'+c.profile.chain+'/'+mode,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chain:c.profile.chain,...d})});const x=await r.json();if(!r.ok)throw Error(x.error);return x;};
const state=()=>post('migration-info',{commitment:f.commitment});
const balance=()=>post('rpc',{method:'getBalance',params:[c.relayer]});
const before=await state(),payer=await balance();
const b=await post('migration-quote',{commitment:f.commitment,oldVault:f.oldVault,vault:f.vault,asset:'SOL'});
const root=await restore(fs.readFileSync(dir+'/recovery','utf8'));
const domain=createHash('sha256').update('NOID-Reserve/v2/network/SOL/'+c.profile.genesis).digest('hex');
const compiled=await WebAssembly.compile(fs.readFileSync('/root/NOID/reserve-mainnet/site/prover.wasm'));
let proof;try{proof=await prove(root,domain,b.approvals[0].request.slice(2),compiled,b.approvals[0].context.slice(2));}finally{root.fill(0);}
// Valid transfer proof paired with a proof for the wrong fee approval must not
// move assets or consume the operator's on-chain fees.
await post('migration-submit',{id:b.id,proofs:b.approvals.map(q=>({request:q.request,context:q.context,proof:proof.proof}))});
let s;for(let i=0;i<90;i++){s=await post('migration-status',{id:b.id});if(s.stage==='rejected')break;await new Promise(r=>setTimeout(r,1000));}
assert.equal(s.stage,'rejected');assert(s.children.every(x=>x.done.length===0));
assert.deepEqual(await state(),before);assert.deepEqual(await balance(),payer);
const fresh=await post('migration-quote',{commitment:f.commitment,oldVault:f.oldVault,vault:f.vault,asset:'SOL'});assert.notEqual(fresh.id,b.id);
const result={passed:true,validTransferWithWrongFeeProofRejectedBeforeBroadcast:true,originalAndNewBalancesUnchanged:true,operatorSOLUnchanged:true,freshReviewAvailable:true};
fs.writeFileSync(new URL('./results/migration-guard.json',import.meta.url),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
