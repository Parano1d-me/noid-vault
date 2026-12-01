import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway, GENESIS, validateRequest, validateHolderRequest } from './service.mjs';
const request = (method, params = []) => ({ jsonrpc: '2.0', id: 1, method: 'paranoid_' + method, params });
test('uint64 native creation IDs survive gateway serialization without rounding', async () => {
  const server = createGateway({ fetcher: async (_url, options) => JSON.parse(options.body).method === 'paranoid_getBlockHash'
    ? Response.json({ result: GENESIS }) : new Response('{"result":[{"creation_id":9223372036855087119}]}') });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request('getChainInfo')) });
    assert.equal((await result.json()).result[0].creation_id, '9223372036855087119');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('holder adapter carries only the existing holder session and operations', async () => {
  assert.throws(() => validateHolderRequest('native-submit', { intentHex: 'a300' }));
  assert.throws(() => validateHolderRequest('create', { extra: true }));
  const cookie = '__Host-noid-holder=' + 'a'.repeat(64);
  const server = createGateway({ fetcher: async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:8785/api/holder/create');
    assert.equal(options.headers.Cookie, cookie);
    assert.equal(options.headers.Origin, 'https://vault.parano1d.me');
    return Response.json({ allowed: false, linked: false }, { headers: {
      'Set-Cookie': cookie + '; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Strict',
    } });
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await fetch(`http://127.0.0.1:${server.address().port}/holder/create`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}',
    });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { allowed: false, linked: false });
    assert.equal(result.headers.get('set-cookie'), cookie + '; Max-Age=31536000; Path=/; HttpOnly; Secure; SameSite=Strict');
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('gateway accepts only wallet query shapes', () => {
  assert.equal(validateRequest(request('getChainInfo')), 'getChainInfo');
  assert.equal(validateRequest(request('getSlotHintsSalted', [4, 'a'.repeat(32)])), 'getSlotHintsSalted');
  for (const body of [request('getBlockHash', [-1]), request('getSlotHintsSalted', [400, 'a'.repeat(32)]),
    request('submitTxIntent', ['not-a-transaction']), request('unknown'), [], { ...request('getChainInfo'), url: 'x' }])
    assert.throws(() => validateRequest(body));
});
test('transport pins genesis and preserves uncertain submission', async () => {
  const calls = [];
  const server = createGateway({ fetcher: async (_url, options) => {
    const body = JSON.parse(options.body); calls.push(body.method);
    if (body.method === 'paranoid_getBlockHash') return Response.json({ result: GENESIS });
    if (body.method === 'paranoid_submitTxIntent') throw Error('private upstream detail');
    return Response.json({ result: { height: 42 }, privateField: 'must not forward' });
  } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const post = (body, headers = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    const result = await post(request('getChainInfo'));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { jsonrpc: '2.0', id: 1, result: { height: 42 } });
    assert.deepEqual(calls, ['paranoid_getBlockHash', 'paranoid_getChainInfo']);
    assert.equal((await post(request('getChainInfo'), { Origin: 'https://example.test' })).status, 403);
    const uncertain = await post(request('submitTxIntent', ['a300']));
    assert.equal(uncertain.status, 503);
    assert.match((await uncertain.json()).error.message, /uncertain/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('wrong upstream network stops the requested operation', async () => {
  let calls = 0;
  const server = createGateway({ fetcher: async () => { calls++; return Response.json({ result: 'wrong network' }); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const reply = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request('getChainInfo')) });
    assert.equal(reply.status, 503); assert.equal(calls, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('per-IP limits: one IP cannot use up the gateway for others; junk is not counted; no global ceiling (SVC-03)', async () => {
  const server = createGateway({ fetcher: async (_url, options) => JSON.parse(options.body).method === 'paranoid_getBlockHash'
    ? Response.json({ result: GENESIS }) : Response.json({ result: 'a'.repeat(64) }) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  // nginx on loopback names the client in X-Real-IP; the test client is on loopback too.
  const send = (ip, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Real-IP': ip } : {}) }, body: JSON.stringify(body) })
    .then(async reply => ({ status: reply.status, body: await reply.json() }));
  const intent = request('submitTxIntent', ['a300']);
  try {
    for (let i = 0; i < 10; i++) assert.equal((await send('203.0.113.1', request('submitTxIntent', ['junk']))).status, 400);
    for (let i = 0; i < 3; i++) assert.equal((await send('203.0.113.1', intent)).status, 200, 'junk used none of the real quota');
    const refused = await send('203.0.113.1', intent);
    assert.equal(refused.status, 429);
    assert.match(refused.body.error.message, /Too many requests/);
    assert.equal((await send('203.0.113.2', intent)).status, 200, 'a second IP is still served');
    // Submits spend no operator money: many IPs together are not refused (the old global was 6).
    for (let i = 3; i <= 20; i++) for (let j = 0; j < 3; j++) assert.equal((await send('203.0.113.' + i, intent)).status, 200);
    assert.equal((await send('203.0.113.1', request('getChainInfo'))).status, 200, 'reads have their own limit');
    // No X-Real-IP from loopback (nginx misconfigured): one shared 'unknown' bucket, real IPs unaffected.
    for (let i = 0; i < 3; i++) assert.equal((await send(undefined, intent)).status, 200);
    assert.equal((await send(undefined, intent)).status, 429);
    assert.equal((await send('not-an-ip', intent)).status, 429, 'an invalid header is the same unknown bucket');
    assert.equal((await send('203.0.113.21', intent)).status, 200);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
