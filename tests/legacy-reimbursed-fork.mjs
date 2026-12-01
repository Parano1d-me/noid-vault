import assert from 'node:assert/strict';
import { Contract, Wallet, toBeHex } from 'ethers';
import { connectBase, inspectVault } from '../independent-exit/core.mjs';
import { reviewLegacyReimbursed, prepareLegacyReimbursed, verifyLegacyPayment, verifyLegacyFinal, legacyForSubmitter } from '../independent-exit/legacy-reimbursed.mjs';
import { legacyVaultInterface } from '../multichain/phone/base-legacy.mjs';
import { verifyPublicCalls } from '../independent-exit/public-proof-check.mjs';
import { createTestSubmitter } from '../independent-exit/test-submitter.mjs';

const provider = connectBase('http://127.0.0.1:18589');
// Both test endpoints intentionally address the same fork; operator independence is not tested.
const witness = connectBase('http://127.0.0.1:18589');
provider.pollingInterval = 100;
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
assert.equal((await provider.getBlock(55600500)).number, 55600500);
const root = crypto.getRandomValues(new Uint8Array(32));
let runner;
try {
  const state = await inspectVault(root, provider, 'legacy');
  const submitter = Wallet.createRandom().connect(provider), recipient = Wallet.createRandom().address;
  // Plenty of ETH, so the fee-cap check below is not masked by a balance check when the fork's gas price is high.
  await provider.send('anvil_setBalance', [state.vault, toBeHex(10n ** 20n)]);
  await provider.send('anvil_setBalance', [submitter.address, toBeHex(10n ** 18n)]);
  let saved, payoutInterrupted = false, feeInterrupted = false;
  const persistence = { load: async () => saved && structuredClone(saved), save: async journal => {
    saved = structuredClone(journal);
    if (!payoutInterrupted && journal.payout.transactions.filter(entry => entry.blockHash).length === 3) {
      payoutInterrupted = true; throw Error('synthetic payout interruption');
    }
    if (journal.reimbursement && !feeInterrupted && journal.reimbursement.transactions.filter(entry => entry.blockHash).length === 3) {
      feeInterrupted = true; throw Error('synthetic fee interruption');
    }
  } };
  runner = await createTestSubmitter(submitter, persistence);
  const funded = await inspectVault(root, provider, 'legacy');
  // The quote covers two proofs: the payout and the separate fee payment.
  const quote = await runner.quote({ mode: 'legacy', create: !funded.initialized });
  const fee = BigInt(quote.feeWei), amount = 2n * 10n ** 12n;
  const review = await reviewLegacyReimbursed(funded, provider, { recipient, amount: '0.000002', submitter: quote.relayer, feeWei: quote.feeWei });
  await assert.rejects(reviewLegacyReimbursed(funded, provider, { recipient, amount: '0.000002', submitter: quote.relayer, feeWei: String(fee * 4n) }),
    /far above the current network cost/);
  const prepared = await prepareLegacyReimbursed(root, provider, review, { onProgress: console.log });
  const proofs = legacyForSubmitter(prepared);
  assert.equal(prepared.payout.calls.length, 8);
  assert.equal(prepared.reimbursement.calls.length, 7);
  assert.equal(prepared.payout.payment.nonce, '0');
  assert.equal(prepared.reimbursement.payment.nonce, '1');
  assert.throws(() => legacyForSubmitter({ ...prepared, reimbursement: { ...prepared.reimbursement, payment: { ...prepared.reimbursement.payment, amount: String(fee + 1n) } } }), /differ from the reviewed/);
  assert.equal(await verifyPublicCalls(provider, prepared.payout.payment, prepared.payout.calls, { mode: 'legacy', create: true }), true);
  assert.equal(await verifyPublicCalls(provider, prepared.reimbursement.payment, prepared.reimbursement.calls, { mode: 'legacy', create: false }), true);

  // The submitter will not start without the fee proof, or for a fee below its cost.
  const funds = await provider.getBalance(submitter.address);
  await assert.rejects(runner.submitLegacy({ version: 1, chainId: 8453, reviewed: review, payout: prepared.payout }), /Expected the legacy payout and fee proofs/);
  await assert.rejects(runner.submitLegacy({ ...proofs, reviewed: { ...review, feeWei: '1' } }), /Legacy fee differs|below what this submission costs/);
  assert.equal(await provider.getBalance(submitter.address), funds);
  assert.equal(saved, undefined);

  const before = await provider.getBalance(state.vault);
  await assert.rejects(runner.submitLegacy(proofs), /synthetic payout interruption/);
  assert.equal(await provider.getBalance(recipient), 0n);
  assert(!saved.reimbursement);
  // Resuming finishes the payout and goes straight on to the fee, which is interrupted once too.
  await assert.rejects(runner.resume(), /synthetic fee interruption/);
  assert.equal(await provider.getBalance(recipient), amount);
  assert.equal(await new Contract(state.vault, legacyVaultInterface, provider).nonce(), 1n);
  const finished = await runner.resume();
  await verifyLegacyPayment(provider, prepared.payout.payment, finished.payout);
  await verifyLegacyPayment(provider, prepared.reimbursement.payment, finished.fee);
  assert.deepEqual(await runner.submitLegacy(proofs), finished);
  assert.equal(await new Contract(state.vault, legacyVaultInterface, provider).nonce(), 2n);
  assert.equal(await provider.getBalance(state.vault), before - amount - fee);
  // The user paid: the submitter ends with more than it started with, after two full proofs.
  assert(await provider.getBalance(submitter.address) > funds);

  await assert.rejects(verifyLegacyFinal(provider, provider, prepared.payout.payment, finished.payout), /Two separately configured/);
  await assert.rejects(verifyLegacyFinal(provider, witness, prepared.payout.payment, finished.payout), /not finalized/);
  await provider.send('anvil_mine', ['0x50']);
  await verifyLegacyFinal(provider, witness, prepared.payout.payment, finished.payout, prepared.payout.calls.at(-1).data);
  await verifyLegacyFinal(provider, witness, prepared.reimbursement.payment, finished.fee, prepared.reimbursement.calls.at(-1).data);
  // A receipt is only accepted for the exact proof call that was prepared for that payment.
  await assert.rejects(verifyLegacyFinal(provider, witness, prepared.payout.payment, finished.payout, prepared.reimbursement.calls.at(-1).data), /differs from approval/);
  console.log('PASS synthetic legacy exit: both proofs given up front, payout then fee from vault ETH, resumed after interruptions, submitter reimbursed above cost');
} finally { root.fill(0); await runner?.close(); await provider.destroy(); await witness.destroy(); }
