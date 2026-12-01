import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { checkBaseWitness } from '../independent-exit/base-witness.mjs';
const account = Wallet.createRandom().address, to = Wallet.createRandom().address;
const receipt = { status: 1, hash: 'tx-test', blockNumber: 123, blockHash: 'block-test', from: account, to };
function provider(value = receipt, block = { hash: 'block-test' }) {
  return { getNetwork: async () => ({ chainId: 8453n }), getTransactionReceipt: async () => value, getBlock: async () => block };
}
const review = { kind: 'gas-transfer', account, to }, journal = { hash: 'tx-test' };
assert.equal(await checkBaseWitness(provider(), undefined, review, journal), false);
assert.equal(await checkBaseWitness(provider(), provider(), review, journal), true);
await assert.rejects(checkBaseWitness(provider(), provider({ ...receipt, blockHash: 'another-block' }), review, journal), /disagree/);
await assert.rejects(checkBaseWitness(provider(), provider(receipt, { hash: 'another-block' }), review, journal), /disagree/);
await assert.rejects(checkBaseWitness(provider(), provider(null), review, journal), /disagree/);
await assert.rejects(checkBaseWitness(provider(), provider(), { ...review, to: Wallet.createRandom().address }, journal), /does not match/);
console.log('PASS second Base RPC agreement and disagreement checks');
