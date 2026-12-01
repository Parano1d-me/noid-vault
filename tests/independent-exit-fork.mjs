import assert from 'node:assert/strict';
import { AbiCoder, Contract, Wallet, keccak256, toBeHex, zeroPadValue } from 'ethers';
import { connectBase, inspect, reviewWithdrawal, prepareWithdrawal, verifyWithdrawalOutcome } from '../independent-exit/core.mjs';
import { submitBaseGasJournal } from '../multichain/phone/base-gas-submit.mjs';
import { baseMainnet } from '../multichain/phone/base-config.mjs';

// This test never connects to a live network or accepts a real recovery code.
const provider = connectBase('http://127.0.0.1:18589');
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
assert.equal((await provider.getNetwork()).chainId, 8453n);
assert.equal((await provider.getBlock(55600500)).number, 55600500);
const root = crypto.getRandomValues(new Uint8Array(32));
try {
  const state = await inspect(root, provider, 'current');
  const legacy = await inspect(root, provider, 'legacy');
  assert.equal(state.account, legacy.account);
  assert.notEqual(state.vault, legacy.vault);
  const recipient = Wallet.createRandom().address;
  await provider.send('anvil_setBalance', [state.vault, toBeHex(10n ** 15n)]);
  await provider.send('anvil_setBalance', [state.account, toBeHex(10n ** 18n)]);
  const funded = await inspect(root, provider, 'current');
  const review = await reviewWithdrawal(funded, provider, { asset: 'ETH', recipient, amount: '0.000001' });
  const journal = await prepareWithdrawal(root, provider, review, { onProgress: console.log });
  await submitBaseGasJournal(journal, provider, async () => {});
  await verifyWithdrawalOutcome(provider, review, journal);
  assert.equal(await provider.getBalance(recipient), 10n ** 12n);
  console.log('PASS independent local proof and synthetic ETH withdrawal on an isolated Base fork');

  const token = new Contract(baseMainnet.usdc, ['function balanceOf(address) view returns(uint256)'], provider);
  let fundedToken = false;
  for (let index = 0; index < 64; index++) {
    const slot = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [state.vault, index]));
    const old = await provider.send('eth_getStorageAt', [baseMainnet.usdc, slot, 'latest']);
    await provider.send('anvil_setStorageAt', [baseMainnet.usdc, slot, zeroPadValue(toBeHex(50000), 32)]);
    if (await token.balanceOf(state.vault) === 50000n) { fundedToken = true; break; }
    await provider.send('anvil_setStorageAt', [baseMainnet.usdc, slot, toBeHex(BigInt(old), 32)]);
  }
  assert(fundedToken, 'Unable to fund the synthetic USDC vault');
  const reviewUsdc = await reviewWithdrawal(await inspect(root, provider, 'current'), provider, { asset: 'USDC', recipient, amount: '0.02' });
  const journalUsdc = await prepareWithdrawal(root, provider, reviewUsdc, { onProgress: console.log });
  await submitBaseGasJournal(journalUsdc, provider, async () => {});
  await verifyWithdrawalOutcome(provider, reviewUsdc, journalUsdc);
  assert.equal(await token.balanceOf(recipient), 20000n);
  console.log('PASS independent synthetic USDC withdrawal on an isolated Base fork');

  await provider.send('anvil_setBalance', [legacy.vault, toBeHex(10n ** 15n)]);
  const reviewLegacy = await reviewWithdrawal(await inspect(root, provider, 'legacy'), provider, { asset: 'ETH', recipient, amount: '0.000002' });
  const journalLegacy = await prepareWithdrawal(root, provider, reviewLegacy, { onProgress: console.log });
  await submitBaseGasJournal(journalLegacy, provider, async () => {});
  await verifyWithdrawalOutcome(provider, reviewLegacy, journalLegacy);
  assert.equal(await provider.getBalance(recipient), 3n * 10n ** 12n);
  console.log('PASS independent synthetic legacy ETH exit on an isolated Base fork');
} finally {
  root.fill(0);
  await provider.destroy();
}
