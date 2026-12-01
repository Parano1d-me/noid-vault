// The steps of a Solana withdrawal in the signer app after the review: journal, send, follow,
// confirm, and every way an unfinished one can end. The service is the REAL service code on a
// small canned chain (fixtures/test-service.mjs). The NOID proofs are stand-ins here; the real
// prover runs in tests/solana-review.test.mjs and in test-desktop.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewWithdrawal, proofRequests, reopenReviewed, rows } from '../independent-exit/solana/review.mjs';
import { slotClock } from '../independent-exit/solana/vault.mjs';
import { solanaService } from '../independent-exit/solana/client.mjs';
import { solanaWithdrawals } from '../independent-exit/solana/withdraw.mjs';
import { RENT, wallet, vaultAccount, tokenAccount } from '../independent-exit/solana/fixtures/test-chain.mjs';
import { tokenAddress } from '../independent-exit/solana/address.mjs';
import { MAIN } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { testWorld, testService, keyAddress } from '../independent-exit/solana/fixtures/test-service.mjs';

// One scene: a funded vault, a reviewed withdrawal, the service, and a journal that records what happens to it.
async function scene({ asset = 'SOL', amount = '1000000', recipient = 'wallet', usdcAccount = false, vault = {} } = {}) {
  const world = testWorld(), identity = world.vault(vault), to = keyAddress(), real = await testService(world);
  if (recipient === 'wallet') world.accounts[to] = wallet(1000000);
  if (usdcAccount) world.accounts[tokenAddress(to, MAIN.mint)] = tokenAccount({ owner: to });
  const rpcs = [world.rpc(), world.rpc()], service = solanaService(real.url, { test: true });
  const log = [], journal = { saved: null,
    create: async envelope => { assert.equal(journal.saved, null); journal.saved = JSON.parse(JSON.stringify(envelope)); log.push('journal written'); },
    remove: async outcome => { assert.notEqual(journal.saved, null); journal.outcome = outcome; journal.saved = null; log.push('journal removed'); } };
  const request = { asset, recipient: to, amount };
  const quote = await service.quote({ commitment: identity.commitment, vault: identity.vault, to, asset, amount });
  const reviewed = await reviewWithdrawal({ identity, request, quote, rpcs });
  const proofs = () => proofRequests(reviewed).map(p => ({ ...p, proof: 'stand-in' }));
  const flow = (more = {}) => solanaWithdrawals({ service, rpcs, journal, pause: 5, onProgress: (message, step) => log.push(`${step}: ${message}`), ...more });
  // The journal as a later start of the app reads it back.
  const saved = () => reopenReviewed(journal.saved.reviewed, identity);
  return { world, identity, to, real, rpcs, service, journal, log, reviewed, proofs, flow, saved, close: () => real.close() };
}
const balance = (world, address) => world.accounts[address]?.lamports ?? 0;

test('a withdrawal: journal first, then the proofs go out, confirmed only after both providers show it', async () => {
  const s = await scene();
  try {
    s.real.control.slow = 40;
    const before = balance(s.world, s.identity.vault);
    const original = s.service.withdraw;
    s.service.withdraw = async (...args) => { s.log.push('proofs sent'); return original(...args); };
    const result = await s.flow().send(s.reviewed, s.proofs());
    assert.equal(result.done, true);
    assert.equal(result.message, 'Withdrawal confirmed on Solana');
    assert.ok(s.world.transactions[result.txid], 'the id shown is the payment transaction');
    assert.equal(s.journal.saved, null);
    assert.deepEqual(s.journal.outcome, { status: 'confirmed', txid: result.txid, feeStatus: 'paid' });
    assert.ok(s.log.indexOf('journal written') < s.log.indexOf('proofs sent'));
    assert.equal(s.log.at(-1), 'journal removed');
    assert.ok(s.log.some(line => /^3: Paying the recipient: transaction \d+ of 87$/.test(line)), s.log.join('\n'));
    assert.ok(s.log.some(line => /^4: Paying the withdrawal fee: transaction \d+ of 87$/.test(line)), s.log.join('\n'));
    assert.equal(balance(s.world, s.to), 1000000 + 1000000);
    assert.equal(balance(s.world, s.identity.vault), before - 1000000 - 1540000);
    assert.deepEqual(s.real.control.received.map(p => p.proof), ['stand-in', 'stand-in']);
  } finally { await s.close(); }
});

// The service refuses USDC to a recipient without a USDC account (review step 4), so USDC goes to one that has it.
test('USDC to a wallet with a USDC account is confirmed too', async () => {
  const s = await scene({ asset: 'USDC', amount: '2500000', usdcAccount: true });
  try {
    assert.equal(s.reviewed.tokenSetup, '0');
    const result = await s.flow().send(s.reviewed, s.proofs());
    assert.equal(result.done, true);
  } finally { await s.close(); }
});

test('"confirmed" is never said on the service\'s word', async () => {
  const s = await scene();
  try {
    const other = await scene();
    try {
      // Transaction ids of a real, final payment of another vault.
      const stranger = await other.flow().send(other.reviewed, other.proofs());
      const ids = Object.keys(other.world.transactions);
      Object.assign(s.world.transactions, other.world.transactions);
      const lying = { ...s.service, withdraw: async () => ({}), status: async id => ({ id, stage: 'complete', serviceMessage: null, payment: stranger.txid, fee: ids.find(x => x !== stranger.txid), step: null }) };
      await assert.rejects(s.flow({ service: lying }).send(s.reviewed, s.proofs()), /providers disagree|does not match the approved payment/);
      assert.notEqual(s.journal.saved, null, 'the journal stays');
      // Ids that do not exist: not confirmed either.
      const empty = { ...lying, status: async id => ({ id, stage: 'complete', serviceMessage: null, payment: '5'.repeat(88), fee: '4'.repeat(88), step: null }) };
      s.journal.saved = null;
      await assert.rejects(s.flow({ service: empty, patience: 50 }).send(s.reviewed, s.proofs()), /not final on Solana yet/);
      assert.notEqual(s.journal.saved, null);
    } finally { await other.close(); }
  } finally { await s.close(); }
});

test('a lost reply: the journal stays, Resume finds the running withdrawal and does not send again', async () => {
  const s = await scene();
  try {
    s.real.control.dropReply = 'withdraw';
    await assert.rejects(s.flow().send(s.reviewed, s.proofs()), /Withdrawal service is unavailable/);
    assert.notEqual(s.journal.saved, null);
    const result = await s.flow().resume(s.saved(), async () => { throw Error('must not make the proofs again'); });
    assert.equal(result.done, true);
    assert.equal(s.real.control.received.length, 2, 'the service got the proofs once');
    assert.equal(s.journal.saved, null);
  } finally { await s.close(); }
});

test('the service never got the proofs: Resume makes them again and sends', async () => {
  const s = await scene();
  try {
    s.real.control.down = true;
    await assert.rejects(s.flow().send(s.reviewed, s.proofs()), /Withdrawal service is unavailable/);
    // Still down: nothing can be decided, the journal stays.
    await assert.rejects(s.flow().resume(s.saved(), s.proofs), /Withdrawal service is unavailable/);
    assert.notEqual(s.journal.saved, null);
    s.real.control.down = false;
    let made = 0;
    const result = await s.flow().resume(s.saved(), async () => { made++; return s.proofs(); });
    assert.deepEqual([result.done, made, s.journal.saved], [true, 1, null]);
  } finally { await s.close(); }
});

test('a paused withdrawal is continued', async () => {
  const s = await scene();
  try {
    // The fee part pauses four times: more than the app nudges in one go.
    s.real.control.pauseFee = 4;
    const waiting = await s.flow().send(s.reviewed, s.proofs());
    assert.equal(waiting.done, undefined);
    assert.match(waiting.message, /paused this withdrawal\. The withdrawal service says: Transport temporarily unavailable\. Press Resume/);
    assert.notEqual(s.journal.saved, null);
    // The payment is done, the fee is not. Not expired: the app asks the service to go on.
    assert.equal(s.real.control.pauseFee, 0);
    const result = await s.flow().resume(s.saved(), async () => { throw Error('must not make the proofs again'); });
    assert.equal(result.done, true);
    assert.equal(balance(s.world, s.to), 2000000, 'paid once');
  } finally { await s.close(); }
});

const KEPT = 'Its approval is still valid, so it stays here as unfinished until the approval ends. That way it cannot be paid twice. Resume shows how long that is.';

test('rejected before anything was sent: the user is told, and the journal stays until the chain ends it', async () => {
  const s = await scene();
  try {
    s.real.control.rejectNext = true;
    const before = balance(s.world, s.identity.vault);
    const result = await s.flow().send(s.reviewed, s.proofs());
    assert.equal(result.done, undefined);
    assert.equal(result.message, 'The withdrawal service did not send this withdrawal. Nothing has left the vault so far. The withdrawal service says: The proof check before sending failed. Nothing was sent. ' + KEPT);
    // The service holds two proofs that stay valid until the expiry, whatever it says: the journal stays.
    assert.notEqual(s.journal.saved, null);
    assert.equal((await s.flow().resume(s.saved(), async () => { throw Error('must not make proofs'); })).message, result.message);
    assert.notEqual(s.journal.saved, null);
    s.world.slot = Number(s.reviewed.expiry) + 1;
    assert.deepEqual(await s.flow().resume(s.saved(), s.proofs), { message: 'This withdrawal ran out before it was sent. Nothing left the vault.' });
    assert.equal(s.journal.saved, null);
    assert.equal(balance(s.world, s.identity.vault), before);
  } finally { await s.close(); }
});

test('a dishonest "rejected" cannot lead to a second payment: no new withdrawal while the first can still pay', async () => {
  const s = await scene();
  try {
    // The service takes the proofs, says "rejected", and pays later anyway.
    const lying = { ...s.service, status: async id => ({ ...await s.service.status(id), stage: 'rejected', payment: null, fee: null, step: null }) };
    s.real.control.slow = 30;
    const first = await s.flow({ service: lying }).send(s.reviewed, s.proofs());
    assert.match(first.message, /^The withdrawal service did not send this withdrawal\./);
    assert.notEqual(s.journal.saved, null, 'the journal blocks a second review of the same payment');
    await s.real.idle();
    assert.equal(balance(s.world, s.to), 2000000, 'the service paid after all');
    // Resume sees the counter: nothing is called "not sent" any more, and nothing is called confirmed on its word.
    const later = await s.flow({ service: lying }).resume(s.saved(), s.proofs);
    assert.match(later.message, /^The vault counter moved past this withdrawal/);
    assert.equal(later.done, undefined);
  } finally { await s.close(); }
});

test('the service refuses the proofs (review older than 30 minutes): told in its words, the journal stays until the approval ends', async () => {
  const s = await scene();
  try {
    s.real.rewrite(s.reviewed.id, b => { b.createdAt -= 31 * 60 * 1000; });
    const result = await s.flow().send(s.reviewed, s.proofs());
    assert.equal(result.message, 'The withdrawal service did not send this withdrawal. Nothing has left the vault so far. The withdrawal service says: Review a fresh withdrawal. ' + KEPT);
    assert.notEqual(s.journal.saved, null);
    // Resume tries once more (the service says it has no proofs), with the same answer.
    let made = 0;
    assert.equal((await s.flow().resume(s.saved(), async () => { made++; return s.proofs(); })).message, result.message);
    assert.deepEqual([made, s.real.control.received.length], [1, 0]);
    s.world.slot = Number(s.reviewed.expiry) + 1;
    assert.match((await s.flow().resume(s.saved(), s.proofs)).message, /ran out before it was sent/);
    assert.equal(s.journal.saved, null);
  } finally { await s.close(); }
});

test('a review older than 25 minutes is not sent: nothing is written, nothing leaves the computer', async () => {
  const s = await scene();
  try {
    const result = await s.flow().send(s.reviewed, s.proofs(), Date.now() - 25 * 60 * 1000 - 1000);
    assert.deepEqual(result, { message: 'This review is more than 25 minutes old. Review the withdrawal again.' });
    assert.deepEqual([s.journal.saved, s.log.length, s.real.control.requests.includes('withdraw')], [null, 0, false]);
    assert.equal((await s.flow().send(s.reviewed, s.proofs(), Date.now() - 24 * 60 * 1000)).done, true);
  } finally { await s.close(); }
});

test('an expired approval retains Resume while the service is unavailable, then an unsent review is cleared', async () => {
  const s = await scene();
  try {
    await s.journal.create({ reviewed: s.reviewed });
    s.world.slot = Number(s.reviewed.expiry);
    s.real.control.down = true;
    // At the expiry slot itself it can still be used.
    await assert.rejects(s.flow().resume(s.saved(), s.proofs), /Withdrawal service is unavailable/);
    s.world.slot++;
    await assert.rejects(s.flow().resume(s.saved(), s.proofs), /Withdrawal service is unavailable/);
    assert.notEqual(s.journal.saved,null,'retain the only local recovery action until service state is known');
    s.real.control.down = false;
    const result = await s.flow().resume(s.saved(), s.proofs);
    assert.deepEqual(result, { message: 'This withdrawal ran out before it was sent. Nothing left the vault.' });
    assert.equal(s.journal.saved, null);
  } finally { await s.close(); }
});

test('paid, fee never collected, approval ran out: the payment alone is confirmed', async () => {
  const s = await scene();
  try {
    s.real.control.pauseFee = 99;
    assert.match((await s.flow().send(s.reviewed, s.proofs())).message, /paused this withdrawal/);
    s.world.slot = Number(s.reviewed.expiry) + 1;
    const result = await s.flow().resume(s.saved(), s.proofs);
    assert.equal(result.done, true);
    assert.equal(result.message, 'Payment confirmed on Solana. The withdrawal fee was not collected.');
    assert.deepEqual(s.journal.outcome, { status: 'confirmed', txid: result.txid, feeStatus: 'uncollected' });
    assert.ok(s.world.transactions[result.txid]);
    assert.equal(s.journal.saved, null);
    assert.equal(s.real.record(s.reviewed.id).stage,'resolved');
    assert.equal(s.real.record(s.reviewed.id).resolution.bothApprovalsUnusable,true);
    assert.deepEqual(await s.service.pending(s.identity.commitment),[]);
    assert.equal(s.real.control.received.length,2,'recovery generates and sends no new proofs');
    await s.service.quote({commitment:s.identity.commitment,vault:s.identity.vault,to:s.to,asset:'SOL',amount:'1000000'});
  } finally { await s.close(); }
});

test('expired accepted server stages preserve Resume for unused and consumed counters', async () => {
  for(const used of [0,1,2])for(const stage of ['queued','checking','paying-recipient','paying-fee']){
    const s=await scene();
    try{
      await s.journal.create({reviewed:s.reviewed});
      s.world.slot=Number(s.reviewed.expiry)+1;
      s.world.accounts[s.identity.vault]=vaultAccount({commitment:s.identity.commitment,nonce:BigInt(s.reviewed.nonce)+BigInt(used)});
      const service={...s.service,status:async()=>({stage,payment:null,fee:null})};
      const result=await s.flow({service}).resume(s.saved(),async()=>{throw Error('must not prove');});
      assert.match(result.message,/service is still finishing/,`${stage}, used ${used}`);
      assert.equal(result.done,undefined);
      assert.notEqual(s.journal.saved,null,`${stage}, used ${used}: preserve the server reconciliation action`);
      assert.equal(s.real.control.received.length,0);
    }finally{await s.close();}
  }
});

test('a verified payment hint cannot clear an expired record while its service is still paying the fee',async()=>{
  const s=await scene();
  try{
    s.real.control.pauseFee=99;
    await s.flow().send(s.reviewed,s.proofs());
    s.world.slot=Number(s.reviewed.expiry)+1;
    const original=await s.service.status(s.reviewed.id);
    assert.ok(original.payment,'the recipient payment really exists on the test chain');
    const service={...s.service,status:async()=>({...original,stage:'paying-fee'})};
    const held=await s.flow({service}).resume(s.saved(),async()=>{throw Error('must not prove');});
    assert.equal(held.done,undefined);assert.notEqual(s.journal.saved,null);
    assert.match(held.message,/service is still finishing/);
    const recovered=await s.flow().resume(s.saved(),async()=>{throw Error('must not prove');});
    assert.equal(recovered.done,true);
    assert.equal(s.real.record(s.reviewed.id).stage,'resolved');
    assert.equal(s.journal.saved,null);
  }finally{await s.close();}
});

test('an interrupted finalized payout remains verifiable after its paused child is resolved',async()=>{
  const s=await scene();
  try{
    s.real.control.pauseFee=99;
    await s.flow().send(s.reviewed,s.proofs());
    const original=await s.service.status(s.reviewed.id);
    const first=s.real.record(s.reviewed.id).children[0];
    s.real.rewritePart(first,j=>{j.stage='paused';j.signature=null;j.done.push({kind:'payout',index:86,signature:original.payment});});
    assert.equal((await s.service.status(s.reviewed.id)).payment,null,'ordinary paused status is not enough');
    s.world.slot=Number(s.reviewed.expiry)+1;
    const result=await s.flow().resume(s.saved(),async()=>{throw Error('must not prove');});
    assert.equal(result.done,true);assert.equal(result.txid,original.payment);
    assert.equal(result.message,'Payment confirmed on Solana. The withdrawal fee was not collected.');
    assert.equal(s.real.record(s.reviewed.id).stage,'resolved');
    assert.equal(s.journal.saved,null);
  }finally{await s.close();}
});

test('finished while the app was closed: Resume confirms it from the chain', async () => {
  const s = await scene();
  try {
    s.real.control.dropReply = 'withdraw';
    await assert.rejects(s.flow().send(s.reviewed, s.proofs()), /unavailable/);
    await s.real.idle();
    const result = await s.flow().resume(s.saved(), s.proofs);
    assert.equal(result.done, true);
    assert.equal(result.message, 'Withdrawal confirmed on Solana');
  } finally { await s.close(); }
});

test('both steps used but the service names wrong transactions: dropped, and not called confirmed', async () => {
  const s = await scene();
  try {
    s.real.control.dropReply = 'withdraw';
    await assert.rejects(s.flow().send(s.reviewed, s.proofs()), /unavailable/);
    await s.real.idle();
    const [payment, fee] = Object.keys(s.world.transactions);
    for (const lie of [{ payment: fee, fee: payment }, { payment: '5'.repeat(88), fee: '4'.repeat(88) }, { payment: null, fee: null, stage: 'rejected' }, { payment: fee, fee: payment, stage: 'resolved' }]) {
      const journal = { ...s.journal.saved };
      const lying = { ...s.service, status: async id => ({ ...await s.service.status(id), ...lie }) };
      const result = await s.flow({ service: lying }).resume(s.saved(), s.proofs);
      assert.equal(result.done, undefined);
      assert.match(result.message, /^The vault counter moved past this withdrawal, so it cannot pay the recipient any more\. The app could not check which payment used the counter\./);
      assert.equal(s.journal.saved, null);
      s.journal.saved = journal;
    }
    // Service loss must not strand an unresolved server record without Resume.
    s.real.control.down = true;
    await assert.rejects(s.flow().resume(s.saved(), s.proofs), /Withdrawal service is unavailable/);
    s.world.slot = Number(s.reviewed.expiry) + 1;
    await assert.rejects(s.flow().resume(s.saved(), s.proofs), /Withdrawal service is unavailable/);
    assert.notEqual(s.journal.saved, null);
  } finally { await s.close(); }
});

test('the vault was used by another withdrawal in the meantime: not sent, not called confirmed', async () => {
  const s = await scene();
  try {
    await s.journal.create({ reviewed: s.reviewed });
    // Someone else's proof for the same counter value is accepted first.
    s.world.pay({ vault: s.identity.vault, to: keyAddress(), asset: 'SOL', amount: '900000', nonce: s.reviewed.nonce, expiry: s.reviewed.expiry });
    const result = await s.flow().resume(s.saved(), async () => { throw Error('must not make proofs'); });
    assert.equal(result.done, undefined);
    assert.match(result.message, /^The vault counter moved past this withdrawal, so it cannot pay the recipient any more\./);
    assert.equal(s.journal.saved, null);
    assert.equal(s.real.control.received.length, 0);
  } finally { await s.close(); }
});

test('an error in the service\'s words says nothing about the withdrawal: the journal stays', async () => {
  const s = await scene();
  try {
    // The real service answers a withdrawal it no longer knows and its own trouble with the same text.
    const TEXT = 'The withdrawal service says: Relay temporarily unavailable. Your funds have not moved without an approved proof.';
    await s.journal.create({ reviewed: s.reviewed });
    const troubled = { ...s.service, status: async () => { throw Error(TEXT); } };
    await assert.rejects(s.flow({ service: troubled }).resume(s.saved(), s.proofs), { message: TEXT });
    assert.notEqual(s.journal.saved, null);
    s.journal.saved = null;
    // While a withdrawal runs: a few such answers do not stop it, and it is confirmed in the end.
    let failures = 3;
    const shaky = { ...s.service, status: async id => { if (failures-- > 0) throw Error(TEXT); return s.service.status(id); } };
    assert.equal((await s.flow({ service: shaky }).send(s.reviewed, s.proofs())).done, true);
    // Nothing but such answers: the app gives up with the service's words and keeps the journal.
    const t = await scene();
    try {
      await assert.rejects(t.flow({ service: { ...t.service, status: troubled.status } }).send(t.reviewed, t.proofs()), { message: TEXT });
      assert.notEqual(t.journal.saved, null);
    } finally { await t.close(); }
  } finally { await s.close(); }
});

test('a dishonest resolved answer cannot clear a still-usable approval or generate new proofs', async () => {
  const s=await scene();
  try{
    await s.journal.create({reviewed:s.reviewed});
    const service={...s.service,status:async()=>({stage:'resolved',payment:null,fee:null})};
    await assert.rejects(s.flow({service}).resume(s.saved(),async()=>{throw Error('must not prove');}),/still has a usable approval/);
    assert.notEqual(s.journal.saved,null);
    assert.equal(s.real.control.received.length,0);
  }finally{await s.close();}
});

test('providers that are down or disagree decide nothing', async () => {
  const s = await scene();
  try {
    await s.journal.create({ reviewed: s.reviewed });
    s.world.down = true;
    await assert.rejects(s.flow().resume(s.saved(), s.proofs), /Solana RPC is unavailable/);
    s.world.down = false;
    const ahead = async (method, params) => { const reply = await s.rpcs[0](method, params);
      return method === 'getMultipleAccounts' && reply.value[0] ? { ...reply, value: [{ ...reply.value[0], data: [Buffer.from(Buffer.from(reply.value[0].data[0], 'base64').map((b, i) => i === 40 ? b + 1 : b)).toString('base64'), 'base64'] }, reply.value[1]] } : reply; };
    await assert.rejects(s.flow({ rpcs: [s.rpcs[0], ahead] }).resume(s.saved(), s.proofs), /providers disagree/);
    await assert.rejects(async () => s.flow({ rpcs: [s.rpcs[0]] }).resume(s.saved(), s.proofs), /Two Solana providers are required/);
    assert.notEqual(s.journal.saved, null);
  } finally { await s.close(); }
});

test('a journal of another kind or another vault is not a Solana withdrawal', async () => {
  const s = await scene();
  try {
    const good = JSON.parse(JSON.stringify(s.reviewed));
    assert.equal(reopenReviewed(good, s.identity).id, s.reviewed.id);
    for (const other of [{ ...good, kind: 'reimbursed' }, { kind: 'reimbursed', mode: 'current', vault: '0x' + '11'.repeat(20), to: '0x' + '22'.repeat(20), asset: 'ETH', amount: '1' }, { ...good, chain: 'base-mainnet' }, null, 'x'])
      assert.throws(() => reopenReviewed(other, s.identity), /Saved withdrawal is not valid/);
    assert.throws(() => reopenReviewed(good, s.world.vault()), /belongs to another vault/);
  } finally { await s.close(); }
});

test('the rows of the review screen and the confirmation windows', async () => {
  const s = await scene();
  let u;
  try {
    u = await scene({ asset: 'USDC', amount: '2500000', usdcAccount: true });
    // The time per slot is measured: 280 slots a minute, as on mainnet on 15 Nov 2026.
    const now = await slotClock(s.rpcs);
    assert.deepEqual(now, { slot: Number(s.reviewed.slot), seconds: 60 / 280 });
    assert.deepEqual(rows(s.reviewed, now), [
      ['From', 'Solana vault ' + s.identity.vault], ['To', s.to], ['Amount', '0.001 SOL'],
      ['Withdrawal fee, paid from the vault', '0.00154 SOL'], ['Total leaving the vault', '0.00254 SOL'],
      ['Valid for', 'about 54 minutes'], ['Takes', 'about 6 to 10 minutes']]);
    assert.deepEqual(rows(u.reviewed, { slot: Number(u.reviewed.expiry) - 4500, seconds: 0.4 }).slice(2, 6), [
      ['Amount', '2.5 USDC'], ['Withdrawal fee, paid from the vault', '0.00154 SOL'],
      ['Total leaving the vault', '2.5 USDC and 0.00154 SOL'], ['Valid for', 'about 30 minutes']]);
    assert.equal(rows(s.reviewed, { slot: Number(s.reviewed.expiry), seconds: 0.4 })[5][1], 'the time to send it has passed');
    assert.equal(rows(s.reviewed, { slot: Number(s.reviewed.expiry) - 1, seconds: 0.4 })[5][1], 'about 1 minute');
    // A provider without a usable measurement: the slot is named, no duration is guessed.
    for (const samples of [[], [{ numSlots: 0, samplePeriodSecs: 60 }], [{ numSlots: 1, samplePeriodSecs: 60 }], 'x', null]) {
      s.world.samples = samples;
      const unmeasured = await slotClock(s.rpcs);
      assert.equal(unmeasured.seconds, undefined);
      assert.equal(rows(s.reviewed, unmeasured)[5][1], 'until Solana slot ' + s.reviewed.expiry);
    }
    // Of two providers the careful reading counts: the later slot, the shorter slot time. One that
    // does not answer is left out; with none there is no duration, and the rows still come.
    s.world.samples = [{ numSlots: 280, samplePeriodSecs: 60 }];
    const slow = async method => method === 'getSlot' ? s.world.slot - 500 : [{ numSlots: 150, samplePeriodSecs: 60 }];
    const dead = async () => { throw Error('Solana RPC is unavailable'); };
    assert.deepEqual(await slotClock([slow, s.rpcs[0]]), { slot: s.world.slot, seconds: 60 / 280 });
    assert.deepEqual(await slotClock([dead, slow]), { slot: s.world.slot - 500, seconds: 0.4 });
    assert.deepEqual(await slotClock([dead, dead]), {});
    assert.equal(rows(s.reviewed, {})[5][1], 'until Solana slot ' + s.reviewed.expiry);
    // Only a review made by review.mjs gets rows.
    assert.throws(() => rows({ ...s.reviewed }, { slot: 1, seconds: 0.4 }), /Review the withdrawal first/);
  } finally { await s.close(); await u?.close(); }
});
