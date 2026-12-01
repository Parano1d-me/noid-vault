// Read previously published receipts, fee quotes and staging funding on contabo2.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,statSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {keccak256} from 'ethers';
import {rpc} from './network-snapshot.mjs';
const prior='/root/NOID/reserve-mainnet/';
const read=name=>JSON.parse(readFileSync(name));
const solDev='https://api.devnet.solana.com';
const base='https://mainnet.base.org';
const baseTest='https://sepolia.base.org';
const solPayer='3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v';
const evmPayer='0xB2141AE95333e474E0f0ad9EBEAE1B4CB7bf7880';
assert.equal(await rpc(solDev,'getGenesisHash',[]),'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
assert.equal(Number(await rpc(baseTest,'eth_chainId',[])),84532);
assert.equal(Number(await rpc(base,'eth_chainId',[])),8453);
const legacy=read('/root/NOID/reserve-devnet/solana-devnet-mobile.json');
const sigs=[legacy.deposit,legacy.withdrawal,legacy.webkitWithdrawal];
const statuses=await rpc(solDev,'getSignatureStatuses',[sigs,{searchTransactionHistory:true}]);
const solReceipts=statuses.value.map((row,i)=>{
  assert.equal(row?.confirmationStatus,'finalized');assert.equal(row.err,null);
  return {signature:sigs[i],slot:row.slot,confirmation:row.confirmationStatus};
});
const baseDeploy=read(prior+'src/base-deployment.json');
const baseContracts={};
for(const name of ['verifier','factory']){
  const {address,hash}=baseDeploy[name];
  const code=await rpc(base,'eth_getCode',[address,'latest']);
  assert.equal(keccak256(code),hash);baseContracts[name]={address,hash};
}
const deposit=await rpc(base,'eth_getTransactionReceipt',[read(prior+'deposit-smoke.json').hash]);
assert.equal(Number(deposit.status),1);
const baseBench=read('evidence/base-v1.json').assets[0];
const balance=BigInt(await rpc(base,'eth_getBalance',['0x0D84a9908E9a9f42801540b6bE00F37A27cbAb6e','latest']));
const quote=BigInt(baseBench.executionFeeAtSampleWei)+BigInt(baseBench.l1DataFeeEstimateWei);
const services=Object.fromEntries(['noid-reserve-devnet','noid-reserve-prototype'].map(service=>
  [service,execFileSync('systemctl',['is-active',service],{encoding:'utf8'}).trim()]));
const bytes=statSync('evidence/temp/sol-devnet/parano1dx_vault_solana.so').size;
const rent=size=>rpc(solDev,'getMinimumBalanceForRentExemption',[size]);
const programRent=await rent(bytes+45)+await rent(36);
const buffers=read('evidence/sol-devnet-vm.json').assets;
const maxBufferSpace=Math.max(...buffers.map(a=>a.proofAccountBytes));
const bufferRent=await rent(maxBufferSpace);
const staging={baseSepolia:{chainId:84532,payer:evmPayer,balanceWei:BigInt(await rpc(baseTest,'eth_getBalance',[evmPayer,'latest'])).toString()},
  solanaDevnet:{payer:solPayer,balanceLamports:(await rpc(solDev,'getBalance',[solPayer,{commitment:'confirmed'}])).value,
  programBytes:bytes,programRentLamports:programRent,proofBufferRentLamports:bufferRent,
  sampleFundingLamports:programRent+bufferRent+5000000, feeAndSetupAllowanceLamports:5000000}};
const record={readAt:new Date().toISOString(),services,legacySolana:{solReceipts,previousBrowserRecovery:legacy.cleanProfileRecovered,
  restoredSameVault:legacy.vault===legacy.restoredVault && legacy.vault===legacy.webkitRestoredVault},
  legacyBase:{baseContracts,depositHash:deposit.transactionHash,block:Number(deposit.blockNumber),
  payerBalanceWei:balance.toString(),sampleWithdrawalEstimateWei:quote.toString(),sampleHeadroomWei:(balance-quote).toString()},staging};
writeFileSync('evidence/baseline.json',JSON.stringify(record,null,2)+'\n');
console.log(JSON.stringify(staging));
