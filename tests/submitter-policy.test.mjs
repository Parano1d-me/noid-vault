import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Wallet } from 'ethers';
import { checkSubmitter, minimumFeeWei, quoteFeeWei } from '../independent-exit/submitter-policy.mjs';
import { openSubmitterStore } from '../independent-exit/submitter-store.mjs';

// Signer side: only a known submitter address may be named in a quote.
const known = Wallet.createRandom().address, other = Wallet.createRandom().address;
checkSubmitter(known.toLowerCase(), [known]);
assert.throws(() => checkSubmitter(other, [known]), /does not know/);
assert.throws(() => checkSubmitter(known, []), /does not know/);

// Submitter side: the floor is above cost, and a quote is above the floor.
assert.equal(minimumFeeWei(1000n), 1100n);
assert.equal(quoteFeeWei(1000n), 1250n);

// Store: a failed job frees the sender, and the next job continues from the nonces really used.
const directory = await mkdtemp(path.join(os.tmpdir(), 'noid-submitter-policy-'));
const wallet = Wallet.createRandom(), target = Wallet.createRandom().address, id = byte => `0x${byte.repeat(64)}`;
const sign = first => Promise.all(Array.from({ length: 7 }, (_, index) => wallet.signTransaction({ chainId: 8453, type: 0, nonce: first + index, to: target, value: 0, gasLimit: 30000, gasPrice: 1 })));
const store = openSubmitterStore(path.join(directory, 'jobs.sqlite'));
try {
  const job = { id: id('1'), requestHash: id('2'), sender: wallet.address, latestNonce: 0, pendingNonce: 0, rawTransactions: await sign(0) };
  const accepted = store.accept(job);
  const next = { id: id('3'), requestHash: id('4'), sender: wallet.address, latestNonce: 3, pendingNonce: 3, rawTransactions: await sign(3) };
  assert.throws(() => store.accept(next), /already has an active job/);
  store.confirm(job.id, 0, { status: 1, hash: accepted.entries[0].hash, blockNumber: 1, blockHash: id('a') });
  assert.throws(() => store.fail(job.id, 0), /Invalid job failure/);
  assert.throws(() => store.fail(job.id, 8), /Invalid job failure/);
  assert.equal(store.fail(job.id, 3).state, 'failed'); // three nonces used: one confirmed, two reverted
  assert.throws(() => store.fail(job.id, 3), /Invalid job failure/);
  const wrongStart = { ...next, latestNonce: 2, pendingNonce: 2, rawTransactions: await sign(2) };
  assert.throws(() => store.accept(wrongStart), /manual reconciliation/);
  assert.equal(store.accept(next).state, 'active');
} finally { store.close(); await rm(directory, { recursive: true, force: true }); }
console.log('PASS submitter policy: known submitter only, fee floor above cost, failed job frees the sender');

// FeeReserveV2 payout check (shared by the app and the submitter): a recipient that refuses ETH from
// the vault, or blocked USDC, is refused with a plain message. A network error is not a refusal.
{
  const { checkPayout, PAYOUT_CALL_GAS } = await import('../independent-exit/submitter-policy.mjs');
  const vault = Wallet.createRandom().address, to = Wallet.createRandom().address, seen = [];
  const reverting = Object.assign(Error('missing revert data'), { code: 'CALL_EXCEPTION', info: { error: { code: 3, message: 'execution reverted' } } });
  const outOfGas = Object.assign(Error('missing revert data'), { code: 'CALL_EXCEPTION', info: { error: { message: 'EvmError: OutOfGas' } } });
  // ethers also reports a node error of eth_call as CALL_EXCEPTION: that is not a refusing recipient.
  const nodeDown = Object.assign(Error('missing revert data'), { code: 'CALL_EXCEPTION', info: { error: { code: -32005, message: 'rate limit exceeded' } } });
  const unchecked = /The recipient could not be checked right now/;
  const eth = behaviour => ({ call: async tx => { seen.push(tx); return behaviour(); } });
  await checkPayout(eth(() => '0x'), { asset: 'ETH', to, vault, amount: '5' });
  assert.deepEqual(seen[0], { from: vault, to, value: 5n, gasLimit: PAYOUT_CALL_GAS });
  assert.equal(PAYOUT_CALL_GAS, 123300n);
  await assert.rejects(checkPayout(eth(() => { throw reverting; }), { asset: 'ETH', to, vault, amount: '5' }), /cannot receive ETH from your vault/);
  await assert.rejects(checkPayout(eth(() => { throw outOfGas; }), { asset: 'ETH', to, vault, amount: '5' }), /cannot receive ETH from your vault/);
  await assert.rejects(checkPayout(eth(() => { throw nodeDown; }), { asset: 'ETH', to, vault, amount: '5' }), unchecked);
  await assert.rejects(checkPayout(eth(() => { throw Object.assign(Error('timeout'), { code: 'TIMEOUT' }); }), { asset: 'ETH', to, vault, amount: '5' }), unchecked);
  await assert.rejects(checkPayout({ call: async () => { throw Object.assign(Error('timeout'), { code: 'TIMEOUT' }); } }, { asset: 'USDC', to, vault, amount: '5' }), unchecked);
  const { AbiCoder } = await import('ethers');
  const usdc = flags => ({ call: async ({ data }) => AbiCoder.defaultAbiCoder().encode(['bool'], [data.startsWith('0x5c975abb') ? flags.paused : data.includes(to.slice(2).toLowerCase()) ? flags.to : flags.vault]) });
  await checkPayout(usdc({ paused: false, to: false, vault: false }), { asset: 'USDC', to, vault, amount: '5' });
  for (const flags of [{ paused: true, to: false, vault: false }, { paused: false, to: true, vault: false }, { paused: false, to: false, vault: true }])
    await assert.rejects(checkPayout(usdc(flags), { asset: 'USDC', to, vault, amount: '5' }), /USDC transfers to this recipient \(or from your vault\) are blocked/);
  console.log('PASS FeeReserveV2 payout check: refusing ETH recipient and blocked USDC are refused before signing');
}
