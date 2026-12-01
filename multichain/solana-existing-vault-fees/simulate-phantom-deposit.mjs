// Read-only mainnet validation. No key files, signing, or sendTransaction calls.
import fs from 'node:fs';
import {quoteDeposit} from './web/sol-deposit.mjs';
import {accountBytes} from './web/sol-fee-core.mjs';
const vault='7cYYWYgR4afQU433zm6kMFnw8RXxSCG9xLyrFUc3jDzs',sender='AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function rpc(method,params=[]){
  if(!/^(get|simulateTransaction)/.test(method))throw Error('Read-only validation');
  for(let n=0;n<5;n++){
    await wait(400+n*500);
    const r=await fetch('https://api.mainnet-beta.solana.com',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const j=await r.json();if(r.status===429)continue;if(j.error)throw Error(JSON.stringify(j.error));return j.result;
  }throw Error('RPC rate limit');
}
const original=(await rpc('getAccountInfo',[vault,{encoding:'base64',commitment:'confirmed'}])).value;
const commitment=accountBytes(original).subarray(8,40).toString('hex');
const q=await quoteDeposit(rpc,{commitment,vault,sender,amount:'0.1'});
const raw=q.transaction.serialize({requireAllSignatures:false,verifySignatures:false}).toString('base64');
const sim=await rpc('simulateTransaction',[raw,{encoding:'base64',sigVerify:false,replaceRecentBlockhash:true,commitment:'confirmed'}]);
if(sim.value.err)throw Error('Deposit simulation failed: '+JSON.stringify(sim.value));
const after=(await rpc('getAccountInfo',[q.destination,{encoding:'base64',commitment:'confirmed'}])).value;
const result={passed:true,network:'mainnet',vault,USDCAccount:q.destination,setupLamports:q.setupLamports,networkFeeLamports:q.feeLamports,
  simulatedUSDC:'0.1',unitsConsumed:sim.value.unitsConsumed,receivingAccountExistsAfterSimulation:!!after,noKeysLoaded:true,noTransactionSubmitted:true};
fs.writeFileSync('results/phantom-deposit-mainnet-simulation.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
