// A stage that gets stuck because the Base fee rose after it was signed is sent again with a
// higher fee cap, but never above what the user's fee pays for. Local Anvil fork only.
import assert from 'node:assert/strict';
import { Wallet, toBeHex } from 'ethers';
import { connectBase, inspectVault } from '../independent-exit/core.mjs';
import { reviewReimbursed, prepareReimbursed } from '../independent-exit/reimbursed.mjs';
import { createTestSubmitter } from '../independent-exit/test-submitter.mjs';

const provider = connectBase('http://127.0.0.1:18589');
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
const root = crypto.getRandomValues(new Uint8Array(32));
let runner;
try {
  const signer = Wallet.createRandom(), recipient = Wallet.createRandom().address;
  const vault = (await inspectVault(root, provider, 'current')).vault;
  await provider.send('anvil_setBalance', [vault, toBeHex(10n ** 18n)]);
  await provider.send('anvil_setBalance', [signer.address, toBeHex(10n ** 18n)]);
  let journal, raised;
  runner = await createTestSubmitter(signer, { load: async () => journal && structuredClone(journal), save: async value => {
    journal = structuredClone(value);
    const stage = value.payout.transactions[3];
    if (!raised && stage?.attempts.length === 1 && !stage.blockHash) {
      // The fourth stage is signed but not yet broadcast. Push the Base fee above its fee cap.
      raised = BigInt(stage.attempts[0].maxFeePerGas) * 12n / 10n;
      await provider.send('anvil_setNextBlockBaseFeePerGas', [toBeHex(raised)]);
      await provider.send('anvil_mine', ['0x1']);
    }
  } }, { repriceAfterMs: 3000, pollMs: 200 });
  const state = await inspectVault(root, provider, 'current');
  const quote = await runner.quote({ mode: 'current', create: !state.initialized });
  const review = await reviewReimbursed(state, provider, { asset: 'ETH', recipient, amount: '0.000001', submitter: quote.relayer, feeWei: quote.feeWei });
  const proof = await prepareReimbursed(root, provider, review);
  const funds = await provider.getBalance(signer.address);
  const result = await runner.submit(proof);

  const stage = journal.payout.transactions[3], ceiling = BigInt(journal.payout.ceiling);
  assert(raised, 'the test did not raise the Base fee');
  assert.equal(stage.attempts.length, 2, 'the stuck stage must have been sent exactly twice');
  const [first, second] = stage.attempts;
  assert(BigInt(first.maxFeePerGas) < raised, 'the first version must have been below the new Base fee');
  assert(BigInt(second.maxFeePerGas) > BigInt(first.maxFeePerGas) && BigInt(second.maxFeePerGas) <= ceiling);
  assert.equal(stage.hash, second.hash);
  assert.equal(await provider.getTransactionReceipt(first.hash), null);
  for (const entry of journal.payout.transactions) for (const attempt of entry.attempts) assert(BigInt(attempt.maxFeePerGas) <= ceiling);
  assert.equal(result.payout, journal.payout.transactions.at(-1).hash);
  assert.equal(await provider.getBalance(recipient), 10n ** 12n);
  assert(await provider.getBalance(signer.address) > funds, 'the submitter must still end with more than it started with');
  console.log('PASS stuck stage re-priced within the fee the user approved; withdrawal completed and submitter still reimbursed above cost');
} finally { root.fill(0); await runner?.close(); await provider.destroy(); }
