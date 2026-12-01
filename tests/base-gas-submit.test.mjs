import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Wallet,Transaction} from 'ethers';
import {submitBaseGasJournal} from '../multichain/phone/base-gas-submit.mjs';
const wallet = Wallet.createRandom();
async function fixture() {
 const entries=[];
 for(let nonce=0;nonce<7;nonce++) {
   const raw=await wallet.signTransaction({chainId:8453,nonce,to:'0x1111111111111111111111111111111111111111',value:0,gasLimit:21000,gasPrice:1,type:0});
   entries.push({raw,hash:Transaction.from(raw).hash,nonce});
 }
 return {chainId:8453,account:wallet.address,transactions:entries};
}
function provider() {
 const known=new Map();
 return {known,getNetwork:async()=>({chainId:8453n}),getTransactionReceipt:async h=>known.get(h)||null,getTransaction:async h=>known.has(h)?{hash:h}:null,
 broadcastTransaction:async raw=>{const t=Transaction.from(raw);known.set(t.hash,{hash:t.hash,status:1,blockNumber:t.nonce+1,blockHash:'block'+t.nonce});return {hash:t.hash}},
 waitForTransaction:async h=>known.get(h),getBlock:async n=>({hash:'block'+(n-1)})};
}
test('persists before sending, retries confirmed stages without resubmitting',async()=>{
 const journal=await fixture(),rpc=provider(),snapshots=[],progress=[];
 await submitBaseGasJournal(journal,rpc,async j=>{snapshots.push(j.transactions.filter(t=>t.blockHash).length)},(i,n)=>progress.push([i,n]));
 assert.deepEqual(snapshots,[0,1,2,3,4,5,6,7]);
 assert.equal(rpc.known.size,7);
 await submitBaseGasJournal(journal,rpc,async()=>{});
 assert.equal(rpc.known.size,7);
 assert.deepEqual(progress.at(-1),[7,7]);
});
test('rejects altered journal and wrong network before broadcasting',async()=>{
 const journal=await fixture(),rpc=provider();
 journal.transactions[0].hash='0x'+'99'.repeat(32);
 await assert.rejects(()=>submitBaseGasJournal(journal,rpc,async()=>{}),/inconsistent/);
 assert.equal(rpc.known.size,0);
 const clean=await fixture();rpc.getNetwork=async()=>({chainId:1n});
 await assert.rejects(()=>submitBaseGasJournal(clean,rpc,async()=>{}),/network/);
});
test('persists before preflight and does not broadcast when preflight fails',async()=>{
 const journal=await fixture(),rpc=provider();let saved=0,checked=0;
 await assert.rejects(()=>submitBaseGasJournal(journal,rpc,async()=>{saved++},()=>{},
   {beforeBroadcast:async()=>{checked++;throw Error('synthetic preflight failure')}}),/preflight failure/);
 assert.equal(saved,1);assert.equal(checked,1);assert.equal(rpc.known.size,0);
});
