import assert from 'node:assert/strict';
import test from 'node:test';
import { MAINNET, sessionEndpoints } from '../independent-exit/signer-config.mjs';

test('a release build uses two HTTPS Base providers run by different operators', () => {
  const rpc = new URL(MAINNET.rpc), witness = new URL(MAINNET.witness);
  assert.equal(rpc.protocol, 'https:');
  assert.equal(witness.protocol, 'https:');
  assert.notEqual(rpc.hostname.split('.').slice(-2).join('.'), witness.hostname.split('.').slice(-2).join('.'));
});

test('a release build knows one withdrawal service and one submitter address', () => {
  const service = new URL(MAINNET.submitter);
  assert.equal(service.protocol, 'https:');
  assert.ok(service.pathname.endsWith('/'));
  assert.deepEqual([...MAINNET.submitters], ['0x3fd6751F4a0b057edb123826d0f849c3e1b6f2F7']);
  assert.ok(Object.isFrozen(MAINNET) && Object.isFrozen(MAINNET.submitters));
});

test('a release build ignores every endpoint its window sends', () => {
  const chosen = sessionEndpoints(false, { rpc: 'https://evil.example/', witness: 'https://evil.example/' });
  assert.deepEqual(chosen, { rpc: MAINNET.rpc, witness: MAINNET.witness });
  assert.deepEqual(sessionEndpoints(false), { rpc: MAINNET.rpc, witness: MAINNET.witness });
});

test('the development build accepts only loopback endpoints', () => {
  assert.deepEqual(sessionEndpoints(true, { rpc: 'http://127.0.0.1:18589', witness: 'http://localhost:18589' }),
    { rpc: 'http://127.0.0.1:18589', witness: 'http://localhost:18589' });
  assert.deepEqual(sessionEndpoints(true, { rpc: 'http://127.0.0.1:18589', witness: '' }), { rpc: 'http://127.0.0.1:18589', witness: undefined });
  assert.throws(() => sessionEndpoints(true, { rpc: MAINNET.rpc }), /local Anvil fork/);
  assert.throws(() => sessionEndpoints(true, { rpc: 'http://example.com:8545' }), /local Anvil fork/);
  assert.throws(() => sessionEndpoints(true, { rpc: 'http://127.0.0.1:18589', witness: MAINNET.witness }), /witness must be local/);
});
