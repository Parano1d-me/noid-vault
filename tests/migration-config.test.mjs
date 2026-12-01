import assert from 'node:assert/strict';
import test from 'node:test';
import { MAINNET } from '../independent-exit/signer-config.mjs';
import { NATIVE_MAINNET } from '../independent-exit/native-config.mjs';
import { SOLANA_MAINNET } from '../independent-exit/solana/config.mjs';

test('migration candidate pins all app routes to the dedicated production server and only its fresh fee keys', () => {
  for (const endpoint of [MAINNET.submitter, NATIVE_MAINNET.rpc, SOLANA_MAINNET.service]) {
    const url = new URL(endpoint);
    assert.equal(url.origin, 'https://vault.parano1d.me');
    assert.equal(url.search + url.hash + url.username + url.password, '');
  }
  assert.deepEqual(MAINNET.submitters, ['0x3fd6751F4a0b057edb123826d0f849c3e1b6f2F7']);
  assert.deepEqual(SOLANA_MAINNET.relayers, ['BuRXNNYa7JWj6xWFTucHXkVKAhsk99a1EwYGyHQggVLq']);
});
