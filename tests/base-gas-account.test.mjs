import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Transaction } from 'ethers';
import { baseGasAccount } from '../multichain/phone/base-gas-account.mjs';

test('gas account is recoverable and separated for distinct synthetic roots', async () => {
  const root = new Uint8Array(32).fill(23);
  const recovered = new Uint8Array(root);
  const other = new Uint8Array(32).fill(24);
  const account = await baseGasAccount(root);
  assert.equal((await baseGasAccount(recovered)).address, account.address);
  assert.notEqual((await baseGasAccount(other)).address, account.address);
  assert.deepEqual(root, recovered);
  const raw = await account.signTransaction({
    chainId: 8453, nonce: 0, to: '0x1111111111111111111111111111111111111111',
    value: 0, gasLimit: 21000, gasPrice: 1000000, type: 0,
  });
  assert.equal(Transaction.from(raw).from, account.address);
  await assert.rejects(() => baseGasAccount(new Uint8Array(31)), /Invalid vault root/);
});
