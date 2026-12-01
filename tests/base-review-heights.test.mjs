// Review APP-01: a Base approval needs two providers that agree, and its expiry is capped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalExpiry, checkExpiryWindow, sameVault, reviewHeights, HEIGHT_SKEW } from '../independent-exit/reimbursed.mjs';
import { APPROVAL_BLOCKS, LEGACY_FEE_BLOCKS } from '../independent-exit/submitter-policy.mjs';

const vault = { vault: '0x' + '11'.repeat(20), commitment: '0x' + '22'.repeat(32), nonce: '5', initialized: true };

test('the vault counter must be the same on both providers', () => {
  assert.doesNotThrow(() => sameVault(vault, { ...vault, eth: 'balances may differ' }));
  for (const change of [{ nonce: '6' }, { initialized: false }, { commitment: '0x' + '33'.repeat(32) }, { vault: '0x' + '44'.repeat(20) }])
    assert.throws(() => sameVault(vault, { ...vault, ...change }), /disagree about this vault/);
});

test('expiry comes from the lower height, and heights far apart are refused', () => {
  assert.equal(HEIGHT_SKEW, 60n); assert.equal(APPROVAL_BLOCKS, 9000n);
  assert.equal(approvalExpiry([1000, 1010]), 10000n);
  assert.equal(approvalExpiry([1060, 1000]), 10000n);
  assert.throws(() => approvalExpiry([1000, 1061]), /disagree about the current block/);
  // One provider claiming a far-future block can no longer stretch an approval.
  assert.throws(() => approvalExpiry([1000, 10 ** 9]), /disagree/);
});

test('both providers are asked for the height; one provider is used twice only without a second', async () => {
  const one = { getBlockNumber: async () => 1000 }, two = { getBlockNumber: async () => 1005 };
  assert.deepEqual(await reviewHeights(one, two), [1000, 1005]);
  assert.deepEqual(await reviewHeights(one), [1000, 1000]);
});

test('a NOID proof is not made for an expiry beyond the approval window', () => {
  assert.doesNotThrow(() => checkExpiryWindow(20000n + APPROVAL_BLOCKS + HEIGHT_SKEW, 20000));
  assert.throws(() => checkExpiryWindow(20000n + APPROVAL_BLOCKS + HEIGHT_SKEW + 1n, 20000), /expiry out of range/);
  assert.throws(() => checkExpiryWindow(40000, 20000), /expiry out of range/);
  assert.doesNotThrow(() => checkExpiryWindow(20000n + LEGACY_FEE_BLOCKS, 20000, LEGACY_FEE_BLOCKS));
});
