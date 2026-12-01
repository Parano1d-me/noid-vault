// The signer derives Solana addresses with its own small code (ethers + @noble/curves only).
// These tests prove it gives the same answers as @solana/web3.js and as the website code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { hexlify } from 'ethers';
import { vaultAddress as siteVault, tokenAddress as siteToken, MAIN } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { addressBytes, onCurve, programAddress, vaultAddress, tokenAddress, SYSTEM, TOKEN } from '../independent-exit/solana/address.mjs';
import { SOLANA_MAINNET } from '../independent-exit/solana/config.mjs';

const randomAddress = () => new PublicKey(randomBytes(32)).toBase58();

test('the built-in Solana settings are the ones the website uses', () => {
  assert.equal(SOLANA_MAINNET.genesis, MAIN.genesis);
  assert.equal(SOLANA_MAINNET.program, MAIN.program);
  assert.equal(SOLANA_MAINNET.mint, MAIN.mint);
  assert.ok(Object.isFrozen(SOLANA_MAINNET) && Object.isFrozen(SOLANA_MAINNET.relayers));
  const rpc = new URL(SOLANA_MAINNET.rpc), witness = new URL(SOLANA_MAINNET.witness);
  assert.equal(rpc.protocol, 'https:');
  assert.equal(witness.protocol, 'https:');
  assert.notEqual(rpc.hostname.split('.').slice(-2).join('.'), witness.hostname.split('.').slice(-2).join('.'));
});

test('an address is 32 bytes in its one canonical spelling', () => {
  for (let i = 0; i < 50; i++) {
    const bytes = randomBytes(32), text = new PublicKey(bytes).toBase58();
    assert.deepEqual(Buffer.from(addressBytes(text)), bytes);
  }
  assert.deepEqual(Buffer.from(addressBytes(SYSTEM)), Buffer.alloc(32));
  for (const bad of ['', 'abc', SYSTEM + '1', SYSTEM.slice(1), '0' + TOKEN.slice(1), TOKEN + ' ', 'l'.repeat(44), 'z'.repeat(44), undefined, 5, null])
    assert.throws(() => addressBytes(bad), /Solana address/);
});

test('the curve check agrees with @solana/web3.js', () => {
  for (let i = 0; i < 300; i++) {
    const bytes = randomBytes(32);
    assert.equal(onCurve(bytes), PublicKey.isOnCurve(bytes));
  }
});

test('program addresses equal those of @solana/web3.js', () => {
  for (let i = 0; i < 200; i++) {
    const seeds = Array.from({ length: 1 + i % 3 }, () => randomBytes(1 + Math.floor(Math.random() * 32)));
    const program = randomAddress();
    assert.equal(programAddress(seeds, program), PublicKey.findProgramAddressSync(seeds, new PublicKey(program))[0].toBase58());
  }
});

test('the vault address equals the one the website derives', () => {
  for (let i = 0; i < 50; i++) {
    const commitment = hexlify(randomBytes(32));
    assert.equal(vaultAddress(commitment), siteVault(commitment));
  }
  // The public pilot vault on mainnet, read from its own account data.
  assert.equal(vaultAddress('0xf8f5b5a36f3d4ef656e4b97d3e8c835007259e20886be12282637629c1608be1'), 'EMvy2J3FRo1WNwcAzKo6SLe96oFysoUwowVk8PqB6JQe');
  for (const bad of ['f8f5', '0x' + 'aa'.repeat(31), '0x' + 'AA'.repeat(32), 'aa'.repeat(32), undefined])
    assert.throws(() => vaultAddress(bad), /commitment/);
});

test('the USDC account address equals the one the website derives', () => {
  for (let i = 0; i < 50; i++) {
    const owner = randomAddress();
    assert.equal(tokenAddress(owner, MAIN.mint), siteToken(owner, MAIN.mint));
  }
  // Seen on mainnet in the public USDC payout of 14 Nov 2026.
  assert.equal(tokenAddress('EMvy2J3FRo1WNwcAzKo6SLe96oFysoUwowVk8PqB6JQe', MAIN.mint), '9QUcz6c4KiFEkFjuBAdgVkKVDNu8j7s5gJSpMmqMdApG');
  assert.equal(tokenAddress('6rkHvYe3U4ur7RPEj4XumXEKHPt1hMMhopG771Ew4Lzb', MAIN.mint), '2qXB5Gh3nNU7tovU8qqQXwFXB8oxxcf6xUe4GzdSFWXt');
});
