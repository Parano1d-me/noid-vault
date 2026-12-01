// Read-only mainnet validation: no signing, key loading, or broadcast.
import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {accountBytes,vaultAddress} from './web/sol-fee-core.mjs';
import {quoteUSDCSetup,verifyUSDCSetupReceipt} from './web/sol-deposit.mjs';
const payer='AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
const existingVault='7cYYWYgR4afQU433zm6kMFnw8RXxSCG9xLyrFUc3jDzs';
const setupSignature='5nzBSsHCM543koewwboDHsb3is8dFU3D95mxsUtpiHu8ooshvSzSBdL2VeCC894MT6k2kjE7xhMDqCsXAv9fQqxR';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function rpc(method,params=[]){
  if(!/^(get|simulateTransaction)/.test(method))throw Error('Read-only validation');
  for(let n=0;n<5;n++){
    await wait(400+n*500);
    const r=await fetch('https://api.mainnet-beta.solana.com',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    const j=await r.json();if(r.status===429)continue;if(j.error)throw Error(JSON.stringify(j.error));return j.result;
  }throw Error('RPC rate limit');
}
const a=(await rpc('getAccountInfo',[existingVault,{encoding:'base64',commitment:'confirmed'}])).value;
const existing=await quoteUSDCSetup(rpc,{commitment:accountBytes(a).subarray(8,40).toString('hex'),vault:existingVault,sender:payer});
if(!existing.ready||existing.transaction||existing.setupLamports!==0)throw Error('Existing account must not create another transaction');
const receipt=await rpc('getTransaction',[setupSignature,{encoding:'jsonParsed',commitment:'finalized',maxSupportedTransactionVersion:1}]);
verifyUSDCSetupReceipt(receipt,{...existing,sender:payer,signature:setupSignature});
const commitment=randomBytes(32).toString('hex'),vault=vaultAddress('0x'+commitment);
const quote=await quoteUSDCSetup(rpc,{commitment,vault,sender:payer});
if(quote.ready||!quote.canAfford||quote.transaction.instructions.length!==1)throw Error('Expected unfunded fresh token account');
const raw=quote.transaction.serialize({requireAllSignatures:false,verifySignatures:false}).toString('base64');
const sim=await rpc('simulateTransaction',[raw,{encoding:'base64',sigVerify:false,replaceRecentBlockhash:true,commitment:'confirmed',accounts:{encoding:'base64',addresses:[quote.destination,payer]}}]);
if(sim.value.err)throw Error('Setup simulation failed: '+JSON.stringify(sim.value));
const created=sim.value.accounts[0];
if(!created||accountBytes(created).length!==165||accountBytes(created).readBigUInt64LE(64)!==0n)throw Error('Unexpected simulated USDC account');
const after=(await rpc('getAccountInfo',[quote.destination,{encoding:'base64',commitment:'confirmed'}])).value;
if(after)throw Error('Simulation should not create an on-chain account');
const result={passed:true,network:'mainnet',recordedAt:new Date().toISOString(),existingVault,existingReceivingAccount:existing.destination,
  alreadyReadyNoSetupTransaction:true,previousRealSetupReceiptVerified:setupSignature,
  freshAccountSetupSimulation:true,setupLamports:quote.setupLamports,networkFeeLamports:quote.feeLamports,totalLamports:quote.totalLamports,
  simulatedUSDCBalance:'0',oneCreationInstructionOnly:true,unitsConsumed:sim.value.unitsConsumed,noKeysLoaded:true,noTransactionSubmitted:true};
fs.writeFileSync('results/usdc-setup-mainnet-simulation.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
