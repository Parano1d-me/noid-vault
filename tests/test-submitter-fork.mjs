import assert from 'node:assert/strict';
import { Wallet, toBeHex } from 'ethers';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connectBase, inspectVault } from '../independent-exit/core.mjs';
import { reviewReimbursed, prepareReimbursed } from '../independent-exit/reimbursed.mjs';
import { createTestSubmitter } from '../independent-exit/test-submitter.mjs';
import { readJournal, writeJournal } from '../independent-exit/journal.mjs';
import { baseMainnet } from '../multichain/phone/base-config.mjs';

const provider = connectBase('http://127.0.0.1:18589');
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
assert.equal((await provider.getBlock(55600500)).number, 55600500);
const root = crypto.getRandomValues(new Uint8Array(32));
const journalKey = crypto.getRandomValues(new Uint8Array(32));
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-submitter-test-'));
const journalFile = path.join(directory, 'journal.json');
let runner, second;
try {
  const signer = Wallet.createRandom(), recipient = Wallet.createRandom().address;
  const initial = await inspectVault(root, provider, 'current');
  await provider.send('anvil_setBalance', [initial.vault, toBeHex(10n ** 18n)]);
  await provider.send('anvil_setBalance', [signer.address, toBeHex(10n ** 18n)]);
  let created = false, interrupted = false;
  const persistence = { load: async () => created ? readJournal(journalFile, journalKey) : undefined, save: async journal => {
    await writeJournal(journalFile, journalKey, journal, { create: !created });
    created = true;
    if (!interrupted && journal.payout.transactions.filter(entry => entry.blockHash).length === 3) {
      interrupted = true; throw Error('synthetic interruption after persistence');
    }
  } };
  runner = await createTestSubmitter(signer, persistence);
  const state = await inspectVault(root, provider, 'current');
  // The fee comes from the submitter's own quote: its cost estimate plus a margin.
  const quote = await runner.quote({ mode: 'current', create: !state.initialized });
  assert.equal(quote.relayer, signer.address);
  const review = await reviewReimbursed(state, provider, { asset: 'ETH', recipient, amount: '0.000001', submitter: quote.relayer, feeWei: quote.feeWei });
  await assert.rejects(reviewReimbursed(state, provider, { asset: 'ETH', recipient, amount: '0.000001', submitter: quote.relayer, feeWei: String(BigInt(quote.feeWei) * 4n) }),
    /far above the current network cost/);
  const proof = await prepareReimbursed(root, provider, review, { onProgress: console.log });

  // The submitter refuses, before spending anything, a fee below its cost and a recipient that can reject ETH.
  const funds = await provider.getBalance(signer.address);
  await assert.rejects(runner.submit({ ...proof, reviewed: { ...review, feeWei: '1' } }), /below what this submission costs/);
  await assert.rejects(runner.submit({ ...proof, reviewed: { ...review, to: baseMainnet.usdc } }), /Recipient is a contract/);
  // An approval about to run out is refused before any gas is spent (Base: 0.2 s blocks, 1500 blocks = 5 minutes).
  assert.equal(BigInt(review.expiry) - BigInt(await provider.getBlockNumber()) > 8000n, true);
  await assert.rejects(runner.submit({ ...proof, reviewed: { ...review, expiry: String(BigInt(await provider.getBlockNumber()) + 1400n) } }), /expires too soon/);
  assert.equal(await provider.getBalance(signer.address), funds);
  assert.equal(created, false);
  console.log('PASS synthetic submitter refuses an underpriced fee and a contract recipient without spending gas');

  await assert.rejects(runner.submit(proof), /synthetic interruption/);
  let saved = await persistence.load();
  assert.equal(saved.payout.transactions.filter(entry => entry.blockHash).length, 3);
  const signed = saved.payout.transactions.filter(entry => entry.blockHash).map(entry => entry.raw);
  await runner.close();
  runner = await createTestSubmitter(signer, persistence);
  const result = await runner.resume();
  saved = await persistence.load();
  assert.equal(await provider.getBalance(recipient), 10n ** 12n);
  assert.equal(result.payout, saved.payout.transactions.at(-1).hash);
  // The stages that were already confirmed keep their bytes; the rest were signed when sent.
  assert.deepEqual(saved.payout.transactions.slice(0, signed.length).map(entry => entry.raw), signed);
  assert.equal(saved.payout.transactions.length, 8);
  assert.equal((await runner.submit(proof)).payout, result.payout);
  assert.equal(await provider.getBalance(recipient), 10n ** 12n);
  // The same request with its fields in another order is still the same job.
  assert.equal((await runner.submit({ calls: proof.calls, reviewed: Object.fromEntries(Object.entries(proof.reviewed).reverse()), chainId: 8453, version: 1 })).payout, result.payout);
  // The finished job no longer blocks the submitter; a malformed request is refused on its own merits.
  await assert.rejects(runner.submit({ ...proof, version: 2 }), /Invalid submission/);
  // The user paid: the submitter ends with more than it started with.
  assert(await provider.getBalance(signer.address) > funds);
  console.log('PASS synthetic submitter validates proof, restores encrypted journal, resumes identical signed bytes, and is reimbursed above its cost');

  // A withdrawal whose last stage cannot succeed is closed and does not block the next one.
  let journal, drained = false;
  second = await createTestSubmitter(signer, { load: async () => journal && structuredClone(journal), save: async value => {
    journal = structuredClone(value);
    if (!drained && value.payout.transactions.filter(entry => entry.blockHash).length === 3) {
      drained = true; await provider.send('anvil_setBalance', [initial.vault, '0x0']);
    }
  } });
  const doomedTo = Wallet.createRandom().address, nextTo = Wallet.createRandom().address;
  async function prepare(to) {
    const fresh = await inspectVault(root, provider, 'current');
    const price = await second.quote({ mode: 'current', create: false });
    return prepareReimbursed(root, provider, await reviewReimbursed(fresh, provider, { asset: 'ETH', recipient: to, amount: '0.000001', submitter: price.relayer, feeWei: price.feeWei }));
  }
  const doomed = await prepare(doomedTo);
  await assert.rejects(second.submit(doomed), /failed and was closed/);
  assert.match(journal.failed, /would revert/);
  assert.equal(await provider.getBalance(doomedTo), 0n);
  await assert.rejects(second.submit(doomed), /failed and was closed/);
  await provider.send('anvil_setBalance', [initial.vault, toBeHex(10n ** 18n)]);
  await second.submit(await prepare(nextTo));
  assert.equal(await provider.getBalance(nextTo), 10n ** 12n);
  assert.equal(journal.failed, undefined);
  console.log('PASS synthetic submitter closes a withdrawal that cannot finish and serves the next one');
} finally { root.fill(0); journalKey.fill(0); await runner?.close(); await second?.close(); await provider.destroy(); await fs.rm(directory, { recursive: true, force: true }); }
