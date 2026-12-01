import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Interface, Transaction, ZeroAddress, keccak256 } from 'ethers';
import { baseGasAccount } from '../multichain/phone/base-gas-account.mjs';
import { baseMainnet } from '../multichain/phone/base-config.mjs';
import { signBaseGasPlan, validateBaseGasPlan } from '../multichain/phone/base-gas-transactions.mjs';

const abi = new Interface([
  'function create(bytes32 owner,uint256 index)',
  'function authorize((address,address,uint256,uint256,address,uint256),(uint256[268],bytes[7],uint256,uint256[12],uint256[3],uint256),(bytes[8],bytes[8],uint256[2])[],bytes)',
]);
const root = new Uint8Array(32).fill(42);
const account = await baseGasAccount(root);
const vault = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';
const commitment = '0x' + '23'.repeat(32);

function plan(asset = 'ETH', create = false) {
  const base = [Array(268).fill(0), Array(7).fill('0x' + '00'.repeat(64)), 0, Array(12).fill(0), [0, 0, 0], 0];
  const query = [Array(8).fill('0x00'), Array(8).fill('0x00'), [0, 0]];
  const payment = [asset === 'ETH' ? ZeroAddress : baseMainnet.usdc, recipient, 1000, 900, account.address, 0];
  const transactions = [];
  if (create) transactions.push({to: baseMainnet.factory, data: abi.encodeFunctionData('create', [commitment, 0])});
  for (let step = 0; step < 7; step++) {
    transactions.push({to: vault, data: abi.encodeFunctionData('authorize', [
      payment, base, Array(step === 0 ? 0 : step === 6 ? 4 : 12).fill(query), step === 0 ? '0x' : '0x1234',
    ])});
  }
  return { chainId: 8453, account: account.address, vault, commitment,
    payment: {asset, to: recipient, amount: '1000', expiry: '900'}, maxExecutionFeeWei: '128000000',
    transactions: transactions.map((tx, i) => ({...tx, nonce: 7 + i, gasLimit: '16000000', gasPrice: '1'})) };
}
function review(p) {
  return { vault:p.vault, commitment:p.commitment, ...p.payment, maxExecutionFeeWei:p.maxExecutionFeeWei };
}

test('existing vault and first-use plans sign locally for the recovered gas account', async () => {
  for (const asset of ['ETH', 'USDC']) {
    for (const create of [false, true]) {
      const prepared = plan(asset, create);
      const journal = await signBaseGasPlan(root, prepared, review(prepared));
      assert.equal(journal.transactions.length, create ? 8 : 7);
      assert.deepEqual((await signBaseGasPlan(new Uint8Array(root), prepared, review(prepared))), journal);
      for (const entry of journal.transactions) {
        const tx = Transaction.from(entry.raw);
        assert.equal(tx.from, account.address);
        assert.equal(tx.chainId, 8453n);
        assert.equal(tx.value, 0n);
        assert.equal(tx.nonce, entry.nonce);
        assert.equal(tx.hash, entry.hash);
        assert.equal(keccak256(entry.raw), entry.hash);
      }
    }
  }
});

test('only the reviewed payment and a consecutive bounded sequence are signed', async () => {
  const changedRecipient = plan();
  const originalReview = review(changedRecipient);
  changedRecipient.payment.to = '0x3333333333333333333333333333333333333333';
  assert.throws(() => validateBaseGasPlan(changedRecipient, account.address, originalReview), /reviewed withdrawal/);
  const budget = plan();
  const budgetReview = review(budget);
  budget.maxExecutionFeeWei = '1';
  assert.throws(() => validateBaseGasPlan(budget, account.address, budgetReview), /reviewed withdrawal/);
  const alteredVault = plan();
  const vaultReview = review(alteredVault);
  alteredVault.vault = '0x5555555555555555555555555555555555555555';
  assert.throws(() => validateBaseGasPlan(alteredVault, account.address, vaultReview), /reviewed withdrawal/);
  const alteredCommitment = plan();
  const commitmentReview = review(alteredCommitment);
  alteredCommitment.commitment = '0x' + '45'.repeat(32);
  assert.throws(() => validateBaseGasPlan(alteredCommitment, account.address, commitmentReview), /reviewed withdrawal/);
  const nonce = plan();
  nonce.transactions[1].nonce++;
  assert.throws(() => validateBaseGasPlan(nonce, account.address, review(nonce)), /consecutive/);
  const other = await baseGasAccount(new Uint8Array(32).fill(43));
  const otherPlan = plan();
  assert.throws(() => validateBaseGasPlan(otherPlan, other.address, review(otherPlan)), /gas account/);
  const network = plan();
  network.chainId = 1;
  assert.throws(() => validateBaseGasPlan(network, account.address, review(network)), /network/);
  const transfer = plan();
  transfer.transactions[0].value = '1';
  assert.throws(() => validateBaseGasPlan(transfer, account.address, review(transfer)), /transaction value/);
  assert.throws(() => validateBaseGasPlan(plan(), account.address), /reviewed withdrawal/);
});
