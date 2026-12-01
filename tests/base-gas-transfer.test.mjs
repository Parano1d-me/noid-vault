import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AbiCoder,Transaction} from 'ethers';
import {baseGasAccount} from '../multichain/phone/base-gas-account.mjs';
import {signBaseGasTransfer,submitBaseGasTransfer} from '../multichain/phone/base-gas-transfer.mjs';
const root=new Uint8Array(32).fill(19), account=await baseGasAccount(root), to='0x2222222222222222222222222222222222222222';
const review={account:account.address,to,value:'1000',gasLimit:'21000',gasPrice:'1',maxExecutionFeeWei:'21000',maxL1FeeWei:'100'};
function mock(){
 let receipt;
 return {getNetwork:async()=>({chainId:8453n}),getBalance:async()=>1000000n,getTransactionCount:async()=>0,call:async()=>AbiCoder.defaultAbiCoder().encode(['uint256'],[1]),getTransactionReceipt:async()=>receipt,getTransaction:async()=>null,broadcastTransaction:async raw=>{const tx=Transaction.from(raw);receipt={hash:tx.hash,status:1,blockNumber:1,blockHash:'ok'};return {hash:tx.hash}},getBlock:async()=>({hash:'ok'})};
}
test('gas-account ETH transfer signs, persists and submits exactly once',async()=>{
 const provider=mock(), journal=await signBaseGasTransfer(root,review,provider);
 assert.equal(Transaction.from(journal.raw).from,account.address);
 let persisted=0;await submitBaseGasTransfer(journal,provider,async()=>{persisted++});
 await submitBaseGasTransfer(journal,provider,async()=>{persisted++});
 assert.equal(persisted,2);
});
test('rejects changed account, insufficient balance and altered journal',async()=>{
 const provider=mock();await assert.rejects(()=>signBaseGasTransfer(root,{...review,account:to},provider),/account/);
 provider.getBalance=async()=>1n;await assert.rejects(()=>signBaseGasTransfer(root,review,provider),/balance/);
 const ok=mock(),journal=await signBaseGasTransfer(root,review,ok);
 await assert.rejects(()=>submitBaseGasTransfer({...journal,to:account.address},ok,async()=>{}),/inconsistent/);
});
