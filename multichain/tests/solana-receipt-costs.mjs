// Compute fees across each contiguous proof job, including open and close. Read the
// fee payer's balances on either side and separate unrelated transactions explicitly.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {rpc} from './network-snapshot.mjs';
const url='https://api.devnet.solana.com';
assert.equal(await rpc(url,'getGenesisHash',[]),'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
const s=JSON.parse(readFileSync('evidence/solana-devnet-live.json'));
assert.notEqual(s.payer,s.recipient);
const tx=async sig=>{
  // Leave space for other read-back jobs sharing the devnet RPC method quota.
  await delay(2500);
  const res=await rpc(url,'getTransaction',[sig,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
  assert(res && !res.meta.err,'Receipt must be finalized: '+sig);
  return res;
};
function payerBalances(r){
  const index=r.transaction.message.accountKeys.indexOf(s.payer);
  assert(index>=0);
  return {pre:r.meta.preBalances[index],post:r.meta.postBalances[index]};
}
const summary={asOf:new Date().toISOString(),network:s.network,withdrawals:[]};
for(const [asset,a] of Object.entries(s.assets)){
  for(const [i,p] of a.payments.entries()){
    const prefix=asset+'-'+(i+1)+'-';
    const open=s.transactions[prefix+'open'].signature,close=p.closeSignature;
    const first=await tx(open);
    const last=await tx(close);
    const steps=Object.entries(s.transactions).filter(([key])=>key.startsWith(prefix)).map(([,v])=>v.signature);
    assert.equal(steps.length,p.frames+2);
    const between=await rpc(url,'getSignaturesForAddress',[s.payer,{before:close,until:open,limit:1000,commitment:'finalized'}]);
    assert(between.length<1000);
    const ids=new Set([open,...between.map(t=>t.signature),close]);
    for(const id of steps)assert(ids.has(id),'Missing entry in public account history: '+id);
    const owned=new Set(steps);
    let unrelatedChange=0;
    const unrelated=between.filter(t=>!owned.has(t.signature));
    for(const row of unrelated){
      const t=await tx(row.signature);
      const {pre,post}=payerBalances(t);unrelatedChange+=post-pre;
    }
    const initial=payerBalances(first),final=payerBalances(last);
    assert.equal(initial.pre-initial.post,p.bufferRentLamports+first.meta.fee);
    assert.equal(final.post-final.pre,p.bufferRentLamports-last.meta.fee);
    const fee=initial.pre-final.post+unrelatedChange;
    assert(fee>=first.meta.fee+last.meta.fee);
    summary.withdrawals.push({asset,units:p.units,signature:p.signature,transactions:steps.length,proofFrames:p.frames,feeLamports:fee,
      secondsFromOpenToClose:last.blockTime-first.blockTime,refundedRentLamports:p.bufferRentLamports,unrelatedTransactionsAccountedFor:unrelated.map(t=>t.signature)});
  }
}
const dest='evidence/solana-public-costs.json';
writeFileSync(dest+'.new',JSON.stringify(summary,null,2)+'\n');renameSync(dest+'.new',dest);
console.log('Costed public withdrawals:',summary.withdrawals.length);
