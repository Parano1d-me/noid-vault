// Read-only recovery of a paused two-proof withdrawal. This module never signs,
// closes buffers, submits transactions, or treats a missing receipt as a failed payment.
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { hexlify } from 'ethers';
import { PARAMS, accountBytes, digest, vaultAddress } from './web/sol-fee-core.mjs';

const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) < (1n << 64n);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function approvals(bundle, relayer, profile) {
  const b = bundle, a = b?.approvals;
  if (!id(b?.id) || !Array.isArray(b.children) || b.children.length !== 2 || new Set(b.children).size !== 2 ||
      !b.children.every(id) || !Array.isArray(a) || a.length !== 2) throw Error('Invalid saved withdrawal');
  for (const [i, r] of a.entries()) {
    if (!r || r.id !== b.children[i] || r.bundle !== b.id || r.commitment !== b.commitment || r.vault !== b.vault ||
        r.account !== relayer || !uint(r.nonce) || !uint(r.expiry) || !uint(r.amount) || r.amount === '0' ||
        r.vault !== vaultAddress(r.commitment, profile)) throw Error('Invalid saved withdrawal approval');
    const h = digest(r, profile);
    if (r.request !== h.request || r.context !== h.context) throw Error('Saved withdrawal approval digest differs');
  }
  if (a[0].kind !== 'withdraw' || a[1].kind !== 'migration-fee' || a[0].asset !== b.asset || a[0].to !== b.to ||
      a[0].amount !== b.amount || a[1].asset !== 'SOL' || a[1].to !== relayer || a[1].amount !== b.feeLamports ||
      a[0].expiry !== a[1].expiry || BigInt(a[1].nonce) !== BigInt(a[0].nonce) + 1n)
    throw Error('Saved withdrawal parts do not match');
  return a;
}

// Only a complete, bound resolution marker is terminal. Malformed partial writes
// remain blocking. The service's protected state is the trust boundary here.
export function isResolved(b) {
  const r = b?.resolution;
  return b?.stage === 'resolved' && r?.version === 1 && r.bothApprovalsUnusable === true && r.buffersAbsent === true &&
    Number.isSafeInteger(r.checkedAt) && Array.isArray(r.observations) && r.observations.length === 2 &&
    ['expired', 'counters-used'].includes(r.reason) && Array.isArray(b.approvals) && b.approvals.length === 2 && b.approvals.every(a=>a&&typeof a==='object') &&
    Array.isArray(r.approvals) && same(r.approvals, b.approvals.map(a => ({ id: a.id, request: a.request, context: a.context }))) &&
    Array.isArray(r.buffers) && r.buffers.length === 2 && new Set(r.buffers).size === 2 &&
    uint(b.approvals[1]?.nonce) && uint(b.approvals[1]?.expiry) &&
    r.observations.every(o => uint(o?.nonce) && uint(o?.slot) && o.buffersAbsent === true &&
      (BigInt(o.nonce) > BigInt(b.approvals[1].nonce) || BigInt(o.slot) > BigInt(b.approvals[1].expiry))) &&
    r.observations[0].nonce === r.observations[1].nonce;
}

export async function inspectResolution({ bundle, journals, rpcs, relayer, profile }) {
  if (bundle?.stage !== 'paused') return null;
  if (!Array.isArray(rpcs) || rpcs.length !== 2 || rpcs.some(rpc => typeof rpc !== 'function') || rpcs[0] === rpcs[1])
    throw Error('Two recovery providers are required; the withdrawal stays paused');
  const a = approvals(bundle, relayer, profile);
  if (!Array.isArray(journals) || journals.length !== 2) throw Error('Missing saved withdrawal parts');
  const buffers = journals.map((j, i) => {
    if (!j || j.id !== a[i].id || j.bundle !== bundle.id || !same(j.reviewed, a[i]) ||
        !['paused', 'complete', 'queued'].includes(j.stage)) throw Error('Saved withdrawal part changed');
    try { if (new PublicKey(j.job).toBase58() !== j.job) throw Error(); }
    catch { throw Error('Invalid saved proof buffer'); }
    return j.job;
  });
  if (new Set(buffers).size !== 2) throw Error('Repeated saved proof buffer');
  const signed=[];
  for(const j of journals){
    if(!Array.isArray(j.done)||j.done.length>256)throw Error('Invalid saved transaction history');
    // A complete child was already checked through finalization by runStream.
    // Paused children can include observed-but-not-final open/frame transactions.
    const rows=[...(j.stage==='complete'?[]:j.done),...(j.pending?[j.pending]:[])];
    for(const row of rows){
      if(!row||typeof row.signature!=='string'||!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(row.signature))
        throw Error('Invalid saved recovery transaction');
      if(row.lastHeight!==undefined&&(!Number.isSafeInteger(row.lastHeight)||row.lastHeight<0))
        throw Error('Invalid saved transaction expiry');
      signed.push({signature:row.signature,lastHeight:row.lastHeight});
    }
  }
  const observe = async rpc => {
    if (await rpc('getGenesisHash', []) !== profile.genesis) throw Error('Recovery provider is on another network');
    let minContextSlot;const transactions=[];
    if(signed.length){
      const answer=await rpc('getSignatureStatuses',[signed.map(s=>s.signature),{searchTransactionHistory:true}]);
      if(!Array.isArray(answer?.value)||answer.value.length!==signed.length)throw Error('Invalid recovery signature response');
      let height;
      for(const [i,status] of answer.value.entries()){
        if(status?.confirmationStatus==='finalized'){
          transactions.push({signature:signed[i].signature,outcome:status.err?'finalized-failure':'finalized',...(Number.isSafeInteger(status.slot)?{slot:status.slot}:{})});
          continue;
        }
        if(status!==null)throw Error('A saved transaction is not finalized; the withdrawal stays paused');
        if(signed[i].lastHeight===undefined)throw Error('An older signed transaction lacks finality or expiry evidence; operator review is required');
        height??=await rpc('getBlockHeight',[{commitment:'finalized'}]);
        if(!Number.isSafeInteger(height)||height<0)throw Error('Invalid finalized block height');
        if(height<=signed[i].lastHeight)throw Error('A saved transaction can still execute; the withdrawal stays paused');
        transactions.push({signature:signed[i].signature,outcome:'expired',lastHeight:signed[i].lastHeight,finalizedBlockHeight:height});
      }
      minContextSlot=await rpc('getSlot',[{commitment:'finalized'}]);
      if(!Number.isSafeInteger(minContextSlot)||minContextSlot<0)throw Error('Invalid finalized recovery slot');
    }
    const response = await rpc('getMultipleAccounts', [[bundle.vault, ...buffers], { encoding: 'base64', commitment: 'finalized',...(minContextSlot===undefined?{}:{minContextSlot}) }]);
    const slot = response?.context?.slot, list = response?.value;
    if (!Number.isSafeInteger(slot) || slot < 0 || (minContextSlot!==undefined&&slot<minContextSlot) || !Array.isArray(list) || list.length !== 3)
      throw Error('Invalid finalized recovery response');
    const [vault, ...open] = list;
    // Missing is allowed only as a genuinely uninitialized vault. A malformed or
    // different program account cannot be used to infer an unused counter.
    let nonce;
    if (vault === null) nonce = '0';
    else {
      const v = accountBytes(vault);
      if (vault.executable) throw Error('Unexpected recovery vault');
      if (vault.owner === SystemProgram.programId.toBase58() && v.length === 0) nonce = '0';
      else if (vault.owner === profile.program && v.length === 80 && v.subarray(0, 8).toString('latin1') === 'BANKv001' &&
          hexlify(v.subarray(8, 40)) === bundle.commitment && hexlify(v.subarray(48)) === PARAMS)
        nonce = v.readBigUInt64LE(40).toString();
      else throw Error('Unexpected recovery vault');
    }
    if (BigInt(nonce) < BigInt(a[0].nonce)) throw Error('Recovery provider is behind the withdrawal');
    return { nonce, slot: String(slot), buffersAbsent: open.every(value => value === null),transactions };
  };
  const observations = [];
  for (const rpc of rpcs) observations.push(await observe(rpc));
  if (observations[0].nonce !== observations[1].nonce) throw Error('Recovery providers disagree about the vault counter');
  const dead = observations.every(o => BigInt(o.slot) > BigInt(a[1].expiry) || BigInt(o.nonce) > BigInt(a[1].nonce));
  if (!dead || observations.some(o => !o.buffersAbsent)) return null;
  // Re-read both sources after all observations. A regressing counter or changed
  // account invalidates this attempt rather than silently releasing the vault.
  for (const [i, rpc] of rpcs.entries()) {
    const fresh = await observe(rpc);
    if (fresh.nonce !== observations[i].nonce || BigInt(fresh.slot) < BigInt(observations[i].slot) || !fresh.buffersAbsent)
      throw Error('Recovery evidence changed; the withdrawal stays paused');
    observations[i] = fresh;
  }
  return { version: 1, checkedAt: Date.now(), bothApprovalsUnusable: true, buffersAbsent: true,
    reason: observations.every(o => BigInt(o.slot) > BigInt(a[1].expiry)) ? 'expired' : 'counters-used',
    observations, approvals: a.map(r => ({ id: r.id, request: r.request, context: r.context })), buffers };
}
