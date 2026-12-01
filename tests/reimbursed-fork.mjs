import assert from 'node:assert/strict';
import { AbiCoder, Contract, Wallet, keccak256, toBeHex, zeroPadValue } from 'ethers';
import { connectBase, inspectVault } from '../independent-exit/core.mjs';
import { reviewReimbursed, prepareReimbursed, verifyReimbursedReceipt } from '../independent-exit/reimbursed.mjs';
import { baseMainnet } from '../multichain/phone/base-config.mjs';
import { verifyPublicCalls } from '../independent-exit/public-proof-check.mjs';

const provider = connectBase('http://127.0.0.1:18589');
provider.pollingInterval = 100;
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
assert.equal((await provider.getBlock(55600500)).number, 55600500);
const root = crypto.getRandomValues(new Uint8Array(32));
try {
  const state = await inspectVault(root, provider, 'current');
  assert(!('account' in state));
  const sender = Wallet.createRandom().connect(provider), recipient = Wallet.createRandom().address;
  await provider.send('anvil_setBalance', [sender.address, toBeHex(10n ** 18n)]);
  await provider.send('anvil_setBalance', [state.vault, toBeHex(10n ** 16n)]);
  const token = new Contract(baseMainnet.usdc, ['function balanceOf(address) view returns(uint256)'], provider);
  let funded = false;
  for (let index = 0; index < 64; index++) {
    const slot = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [state.vault, index]));
    const old = await provider.send('eth_getStorageAt', [baseMainnet.usdc, slot, 'latest']);
    await provider.send('anvil_setStorageAt', [baseMainnet.usdc, slot, zeroPadValue(toBeHex(50000), 32)]);
    if (await token.balanceOf(state.vault) === 50000n) { funded = true; break; }
    await provider.send('anvil_setStorageAt', [baseMainnet.usdc, slot, toBeHex(BigInt(old), 32)]);
  }
  assert(funded, 'Synthetic USDC funding failed');
  const fee = 10n ** 15n;
  async function send(asset, amount) {
    const fresh = await inspectVault(root, provider, 'current');
    const review = await reviewReimbursed(fresh, provider, { asset, recipient, amount, submitter: sender.address, feeWei: String(fee) });
    assert(BigInt(review.referenceExecutionWei) > 0n);
    assert(BigInt(review.referenceDataWei) >= 0n);
    const prepared = await prepareReimbursed(root, provider, review, { onProgress: console.log });
    assert.equal(prepared.calls.length, fresh.initialized ? 7 : 8);
    assert.equal(await verifyPublicCalls(provider, review, prepared.calls, { mode: 'current', create: !fresh.initialized }), true);
    await assert.rejects(verifyPublicCalls(provider, { ...review, feeWei: String(fee + 1n) }, prepared.calls,
      { mode: 'current', create: !fresh.initialized }), /differs from the approved payment/);
    let nonce = await provider.getTransactionCount(sender.address, 'pending'), receipt;
    for (const call of prepared.calls) {
      const price = BigInt(await provider.send('eth_gasPrice', []));
      const tx = await sender.sendTransaction({ ...call, chainId: 8453, nonce: nonce++, gasLimit: 16000000n, gasPrice: price, type: 0 });
      receipt = await tx.wait(); assert.equal(receipt.status, 1);
    }
    await verifyReimbursedReceipt(provider, review, receipt.hash);
    await assert.rejects(verifyReimbursedReceipt(provider, { ...review, feeWei: String(fee + 1n) }, receipt.hash), /does not match/);
    return review;
  }
  const before = await provider.getBalance(state.vault);
  await send('USDC', '0.02');
  assert.equal(await token.balanceOf(recipient), 20000n);
  assert.equal(await provider.getBalance(state.vault), before - fee);
  console.log('PASS synthetic USDC withdrawal with submission fee paid from vault ETH');
  const beforeEth = await provider.getBalance(state.vault);
  await send('ETH', '0.000001');
  assert.equal(await provider.getBalance(recipient), 10n ** 12n);
  assert.equal(await provider.getBalance(state.vault), beforeEth - fee - 10n ** 12n);
  console.log('PASS synthetic ETH withdrawal with submission fee paid from vault ETH');
} finally { root.fill(0); await provider.destroy(); }
