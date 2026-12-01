import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeEndpoint, NATIVE_MAINNET } from '../independent-exit/native-config.mjs';
test('release native endpoint ignores caller-provided addresses and requires six confirmations', () => {
  assert.equal(nativeEndpoint('https://example.test/'), 'https://vault.parano1d.me/app/native-mainnet/');
  assert.equal(nativeEndpoint('http://127.0.0.1:1/'), NATIVE_MAINNET.rpc);
  assert.equal(NATIVE_MAINNET.confirmations, 6);
});
test('development native endpoint remains local and credential-free', () => {
  assert.equal(nativeEndpoint('http://127.0.0.1:18590/', true), 'http://127.0.0.1:18590/');
  for (const url of ['https://example.test/', 'http://example.test/', 'http://user:password@localhost/', 'http://localhost/?redirect=1'])
    assert.throws(() => nativeEndpoint(url, true), /local/);
});
