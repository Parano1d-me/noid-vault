import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyPayout} from './web/sol-fee-core.mjs';
const R=path.dirname(fileURLToPath(import.meta.url)),C=JSON.parse(fs.readFileSync(R+'/public-devnet/config.json'));
const id='bbf9bb11a8bd115aa2692e5216f461ab';
const api=async(mode,data={})=>{const r=await fetch('http://127.0.0.1:8798/api/solana-devnet/'+mode,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chain:'solana-devnet',...data})});const o=await r.json();if(!r.ok)throw Error(o.error);return o;};
let s;for(let i=0;i<800;i++){
 s=await api('status',{id});if(s.stage==='complete')break;
 if(s.stage==='paused'){await api('resume',{id});await new Promise(r=>setTimeout(r,3000));}
 if(i%20===0)console.log(JSON.stringify({stage:s.stage,done:s.done.length}));
 await new Promise(r=>setTimeout(r,1000));
}
if(s.stage!=='complete')throw Error('Final reconciliation pending');
const j=JSON.parse(fs.readFileSync(C.state+'/'+id+'/journal.json'));
const tx=await api('rpc',{method:'getTransaction',params:[s.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]});
verifyPayout(tx,j.reviewed,j.job,C.profile);
const result={asset:'SOL',passed:true,environment:'public devnet',quotedFeeLamports:j.reviewed.feeLamports,actualNetworkFeesLamports:s.feeLamports,
 bufferRentNotCharged:j.reviewed.quote.bufferRent,transactions:s.done.length,payout:s.signature,networkMs:s.includedAt-s.networkStartedAt,
 proofMs:null,totalMs:null,timingNote:'Initial server proof generation timing was not persisted; the separate desktop browser test measures the full flow.',vaultPaidFee:true,noUserGasAccount:true,finalized:true};
fs.writeFileSync(R+'/results/api-devnet-SOL.json',JSON.stringify([result],null,2));console.log(JSON.stringify(result));
