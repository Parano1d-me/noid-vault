import test from 'node:test';
import assert from 'node:assert/strict';
import { incomingPage, fetchIncoming } from '../independent-exit/incoming-history.mjs';
const state = { mode: 'current', vault: '0x' + 'ab'.repeat(20) };
const stamp = Math.floor(Date.now() / 1000) - 100;
const response = () => ({ version: 1, mode: state.mode, address: state.vault, startedAt: stamp,
  ready: true, unavailable: false, gap: false, more: false, next: 8,
  rows: [{ sequence: 8, event: '0x' + 'cd'.repeat(32) + ':0x1', txid: '0x' + 'cd'.repeat(32),
    asset: 'USDC', amount: '100000', sender: '0x' + 'ef'.repeat(20), timestamp: stamp + 20, height: 1000 }] });
test('incoming history is scoped, exact, display-only and explicitly excludes Base ETH', () => {
  const page = incomingPage(response(), state);
  assert.equal(page.entries[0].direction, 'incoming'); assert.equal(page.entries[0].status, 'received');
  assert.equal(page.entries[0].amount, '100000'); assert.equal(page.entries[0].recipient, state.vault);
  assert.equal(page.entries[0].fee, null); assert.match(page.message, /Base ETH deposits.*explorer/);
  assert.equal(incomingPage(response(), state).entries[0].id, page.entries[0].id);
  for (const mutate of [r => r.address = '0x' + 'ff'.repeat(20), r => r.rows[0].asset = 'ETH',
    r => r.rows[0].amount = '-1', r => r.rows[0].sender = 'https://evil.invalid',
    r => r.rows[0].txid = '<script>', r => r.rows[0].sequence = 0, r => r.next = 100,
    r => r.rows[0].timestamp = stamp - 1, r => r.rows[0].event = '../file']) {
    const data = response(); mutate(data); assert.throws(() => incomingPage(data, state));
  }
});
test('tracker unavailability, gaps and pagination are visible, not hidden by an empty list', () => {
  const reply = { ...response(), rows: [], next: 0, ready: false, unavailable: true, gap: true, more: true };
  const page = incomingPage(reply, state);
  assert.equal(page.entries.length, 0); assert.match(page.message, /starting/);
  assert.match(page.message, /temporarily unavailable/); assert.match(page.message, /gap/); assert.match(page.message, /next batch/);
});
test('incoming requests send only public identity to the fixed service and refuse redirects', async () => {
  let observed;
  await fetchIncoming({ ...state, recovery: 'not-for-network', endpoint: 'https://evil.invalid' }, 0, async (url, options) => {
    observed = { url, options }; return new Response(JSON.stringify(response()), { headers: { 'Content-Type': 'application/json' } });
  });
  assert.equal(observed.url, 'https://vault.parano1d.me/app/deposits/history');
  assert.equal(observed.options.redirect, 'error');
  assert.deepEqual(JSON.parse(observed.options.body), { mode: state.mode, address: state.vault, after: 0 });
  await assert.rejects(fetchIncoming(state, 0, async () => new Response('x'.repeat(270000))), /limit|large/i);
});
test('the v2 Base vault asks the tracker as Base (mode current) and keeps its own history mode', async () => {
  const v2 = { mode: 'v2', vault: state.vault };
  let body;
  const page = await fetchIncoming(v2, 0, async (_url, options) => { body = JSON.parse(options.body);
    return new Response(JSON.stringify(response()), { status: 200, headers: { 'Content-Type': 'application/json' } }); });
  assert.equal(body.mode, 'current');
  assert.equal(page.entries[0].mode, 'v2'); assert.match(page.message, /Base ETH deposits/);
  assert.throws(() => incomingPage({ ...response(), mode: 'v2' }, v2), /Invalid deposit history response/);
});
