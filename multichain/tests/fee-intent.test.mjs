import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ZeroAddress } from 'ethers';
import { feeDigest, FEE_V3, FEE_V4 } from '../src/fee-intent.mjs';
const address = (n) => '0x' + n.repeat(40);
const payment = {
  chainId: 8453,
  vault: address('a'),
  parameters: '0x' + '12'.repeat(32),
  nonce: 0n,
  asset: ZeroAddress,
  recipient: address('b'),
  amount: 1n,
  expiry: 100n,
  relayer: address('c'),
  feeWei: 15n,
  domain: FEE_V3,
};
test('each reviewed payment field changes both NOID proof digests', () => {
  const signed = feeDigest(payment);
  for (const [key, value] of Object.entries({
    chainId: 84532,
    vault: address('f'),
    parameters: '0x' + '34'.repeat(32),
    nonce: 1n,
    asset: address('e'),
    recipient: address('d'),
    amount: 2n,
    expiry: 101n,
    relayer: address('d'),
    feeWei: 16n,
    domain: FEE_V4,
  })) {
    const changed = feeDigest({ ...payment, [key]: value });
    assert.notEqual(changed.request, signed.request, key);
    assert.notEqual(changed.context, signed.context, key);
  }
});
test('reject invalid recipients, relayer and amounts', () => {
  for (const bad of [
    { recipient: ZeroAddress },
    { recipient: payment.vault },
    { relayer: ZeroAddress },
    { amount: 0n },
    { feeWei: -1n },
  ])
    assert.throws(() => feeDigest({ ...payment, ...bad }));
});
test('the signed domain is required and must be a known vault domain', () => {
  const { domain, ...rest } = payment;
  assert.throws(() => feeDigest(rest));
  assert.throws(() => feeDigest({ ...payment, domain: 'NOID-Reserve/v9/withdraw/EVM/fee' }));
});
