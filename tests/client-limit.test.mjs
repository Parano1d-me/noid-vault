// SVC-03: per-client limits shared by the Base submitter, native gateway and Solana relay.
import assert from 'node:assert/strict';
import test from 'node:test';
import { clientIp, limiter } from '../ops/client-limit.mjs';

const request = (peer, realIp) => ({ socket: { remoteAddress: peer }, headers: realIp === undefined ? {} : { 'x-real-ip': realIp } });

test('X-Real-IP is trusted only from a loopback peer', () => {
  assert.equal(clientIp(request('127.0.0.1', '203.0.113.7')), '203.0.113.7');
  assert.equal(clientIp(request('::ffff:127.0.0.1', '203.0.113.7')), '203.0.113.7');
  // A client that reaches the service directly cannot pick its own key.
  assert.equal(clientIp(request('198.51.100.9', '203.0.113.7')), '198.51.100.9');
  assert.equal(clientIp(request('198.51.100.9')), '198.51.100.9');
});

test('a loopback request without a valid X-Real-IP is counted as unknown, not as loopback', () => {
  assert.equal(clientIp(request('127.0.0.1')), 'unknown');
  assert.equal(clientIp(request('::1', 'not-an-ip')), 'unknown');
  assert.equal(clientIp(request('127.0.0.1', '203.0.113.7, 203.0.113.8')), 'unknown');
});

test('an IPv6 client is one key per /56', () => {
  assert.equal(clientIp(request('127.0.0.1', '2001:db8:1:2::1')), '2001:db8:1:0::/56');
  assert.equal(clientIp(request('127.0.0.1', '2001:0DB8:0001:00ff:ffff:0:0:9')), '2001:db8:1:0::/56');
  assert.equal(clientIp(request('127.0.0.1', '2001:db8:1:1a2b::5')), '2001:db8:1:1a00::/56');
  assert.equal(clientIp(request('127.0.0.1', '2001:db8::5')), '2001:db8:0:0::/56');
  assert.equal(clientIp(request('127.0.0.1', '::ffff:203.0.113.7')), '203.0.113.7');
});

test('one key over its limit is refused while another key and the next minute are served', () => {
  let time = 0;
  const take = limiter(2, 100, { now: () => time });
  assert.equal(take('a'), false); assert.equal(take('a'), false);
  assert.equal(take('a'), true);
  assert.equal(take('b'), false);
  time = 60000;
  assert.equal(take('a'), false);
});

test('an explicit global ceiling applies across many keys', () => {
  const take = limiter(2, 5, { now: () => 0 });
  for (let i = 0; i < 5; i++) assert.equal(take('ip' + i), false);
  assert.equal(take('fresh'), true);
});

// L1: the memory bound is not a refusal. Once 1000 keys are kept, a new key passes uncounted;
// the keys already kept still have their own limit.
test('without a ceiling, a full key map lets new keys through instead of refusing everyone', () => {
  const wide = limiter(2, undefined, { now: () => 0 });
  for (let i = 0; i < 1000; i++) { assert.equal(wide('ip' + i), false); assert.equal(wide('ip' + i), false); }
  assert.equal(wide('ip0'), true, 'a kept key is still limited');
  for (let i = 0; i < 5; i++) assert.equal(wide('ip1000'), false, 'a new key is not refused');
});
