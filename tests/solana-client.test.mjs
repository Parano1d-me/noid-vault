// Transport to the Solana withdrawal service, against a local stand-in that speaks the routes of
// relay-server.mjs / split-service.mjs. The client sends public data only and trusts no answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { solanaService } from '../independent-exit/solana/client.mjs';

const ID = 'ab'.repeat(16), SIG = '5h9bfuXwHUtqpsv3Amd6fvsvZqQuYwJmQz63JE8Nqp4p6cZZyMXYAHCnRpJhkvqp3pnxZijBPnAwRVpchYowZPY9';
const FEE = '3qeXWPYtW4WiCwE3qDpfng3tKp4eAr5Pf6pmHh3L5BSBd9bWCykofAJwXm5xPRtPBwatFpjyAdgVzSCFT4cwTZeF';
const child = (stage, signature = null, progress = null) => ({ id: 'cd'.repeat(16), stage, progress, error: null, signature, reviewed: {}, done: [] });
const bundle = (stage, children = [null, null], error = null) => ({ id: ID, version: 3, stage, error, approvals: [{}, {}], children });

async function withService(handler, run) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => body += chunk).on('end', () => {
      const call = { method: req.method, url: req.url, type: req.headers['content-type'], origin: req.headers.origin, body: body ? JSON.parse(body) : undefined };
      seen.push(call);
      const [status, value, headers = {}] = handler(call);
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(typeof value === 'string' ? value : JSON.stringify(value));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(solanaService(`http://127.0.0.1:${server.address().port}/app/solana-mainnet/`, { test: true }), seen); }
  finally { server.close(); }
}

test('the service address is HTTPS in a release build and loopback in the development build', () => {
  assert.equal(typeof solanaService('https://vault.parano1d.me/app/solana-mainnet/').quote, 'function');
  for (const bad of ['http://vault.parano1d.me/app/solana-mainnet/', 'https://vault.parano1d.me/app/solana-mainnet', 'https://u:p@vault.parano1d.me/app/', 'https://vault.parano1d.me/app/?x=1', 'not a url'])
    assert.throws(() => solanaService(bad), /HTTPS withdrawal service address/);
  for (const bad of ['https://vault.parano1d.me/app/solana-mainnet/', 'http://10.0.0.5/app/', 'http://127.0.0.1:1/app'])
    assert.throws(() => solanaService(bad, { test: true }), /local test service/);
});

test('each call posts JSON to its route, names the chain, and sends no browser origin', async () => {
  const proofs = [{ request: '0x' + '11'.repeat(32), context: '0x' + '22'.repeat(32), proof: '{"a":1}' }, { request: '0x' + '33'.repeat(32), context: '0x' + '44'.repeat(32), proof: '{"b":2}' }];
  await withService(call => call.url.endsWith('/quote') ? [200, { id: ID, anything: 'the review decides' }] : call.url.endsWith('/availability') ? [200, { ready: true, status: 'Ready' }] :
    call.url.endsWith('/pending') ? [200, [bundle('paused')]] : [200, bundle('queued')], async (service, seen) => {
    assert.deepEqual(await service.availability(), { ready: true, status: 'Ready' });
    assert.deepEqual(await service.quote({ commitment: '0xaa', vault: 'V', to: 'T', asset: 'SOL', amount: '5' }), { id: ID, anything: 'the review decides' });
    assert.equal((await service.withdraw(ID, proofs)).stage, 'queued');
    assert.equal((await service.status(ID)).stage, 'queued');
    assert.equal((await service.resume(ID)).stage, 'queued');
    assert.deepEqual(await service.pending('0x' + 'aa'.repeat(32)), [{ id: ID, stage: 'paused', serviceMessage: null, payment: null, fee: null, step: null }]);
    assert.deepEqual(seen.map(call => [call.method, call.url, call.type, call.origin]), ['availability', 'quote', 'withdraw', 'status', 'resume', 'pending']
      .map(route => ['POST', '/app/solana-mainnet/' + route, 'application/json', undefined]));
    assert.deepEqual(seen.map(call => call.body), [{ chain: 'solana-mainnet' }, { chain: 'solana-mainnet', commitment: '0xaa', vault: 'V', to: 'T', asset: 'SOL', amount: '5' },
      { chain: 'solana-mainnet', id: ID, proofs }, { chain: 'solana-mainnet', id: ID }, { chain: 'solana-mainnet', id: ID }, { chain: 'solana-mainnet', commitment: '0x' + 'aa'.repeat(32) }]);
    // The chain named in a request is always the built-in one.
    await service.quote({ chain: 'solana-devnet', asset: 'SOL' });
    assert.deepEqual(seen.at(-1).body, { chain: 'solana-mainnet', asset: 'SOL' });
  });
});

test('a status answer is reduced to the few things the signer uses', async () => {
  const answers = [
    bundle('checking'),
    bundle('paying-recipient', [child('network', null, { stage: 'network', index: 12, total: 87 }), child('queued')]),
    bundle('paying-fee', [child('complete', SIG), child('network', null, { stage: 'network', index: 3, total: 85 })]),
    bundle('complete', [child('complete', SIG), child('complete', FEE)]),
    bundle('paused', [child('complete', SIG), child('paused')], 'Transport temporarily unavailable <b>x</b>\n' + 'y'.repeat(400)),
  ];
  await withService(() => [200, answers.shift()], async service => {
    assert.deepEqual(await service.status(ID), { id: ID, stage: 'checking', serviceMessage: null, payment: null, fee: null, step: null });
    assert.deepEqual(await service.status(ID), { id: ID, stage: 'paying-recipient', serviceMessage: null, payment: null, fee: null, step: { proof: 1, index: 12, total: 87 } });
    assert.deepEqual(await service.status(ID), { id: ID, stage: 'paying-fee', serviceMessage: null, payment: SIG, fee: null, step: { proof: 2, index: 3, total: 85 } });
    assert.deepEqual(await service.status(ID), { id: ID, stage: 'complete', serviceMessage: null, payment: SIG, fee: FEE, step: null });
    const paused = await service.status(ID);
    assert.equal(paused.stage, 'paused');
    assert.equal(paused.payment, SIG);
    assert.equal(paused.serviceMessage.length, 200);
    assert.ok(paused.serviceMessage.startsWith('Transport temporarily unavailable <b>x</b>y'));
  });
});

test('answers that are not what the service sends are refused', async () => {
  const bad = [
    bundle('launching'), { ...bundle('queued'), id: 'ef'.repeat(16) }, { ...bundle('queued'), children: [null] }, { ...bundle('queued'), children: 'x' },
    bundle('complete', [child('complete', 'not a signature'), child('complete', FEE)]), bundle('paying-fee', [child('complete', 5), child('queued')]),
    bundle('paying-recipient', [child('network', null, { index: -1, total: 5 }), null]), [], 'null', '"text"', '<html>', '',
  ];
  await withService(() => [200, bad.shift()], async service => {
    while (bad.length) await assert.rejects(service.status(ID), /^Error: Invalid withdrawal service response$/);
  });
  await withService(call => [200, call.url.endsWith('/quote') ? [] : { ready: 'yes' }], async service => {
    await assert.rejects(service.quote({}), /Invalid withdrawal service response/);
    await assert.rejects(service.availability(), /Invalid withdrawal service response/);
  });
  await withService(() => [200, JSON.stringify(bundle('queued')) + ' '.repeat(600000)], async service => {
    await assert.rejects(service.status(ID), /Invalid withdrawal service response/);
  });
});

test('a refusal shows the short reason of the service as plain text, anything else is "unavailable"', async () => {
  const replies = [[400, { error: 'Another withdrawal is processing. Please try again when it finishes.' }], [400, { error: 'x\u0000<script>' + 'z'.repeat(500) }],
    [503, ''], [401, '<html>Authorization Required</html>'], [400, { error: 7 }], [500, { error: 'Internal detail' }], [401, { error: 'Enter your recovery code' }]];
  await withService(() => replies.shift(), async service => {
    // The reason is always marked as the service's words.
    await assert.rejects(service.quote({}), /^Error: The withdrawal service says: Another withdrawal is processing\. Please try again when it finishes\.$/);
    await assert.rejects(service.quote({}), error => error.message.length === 229 && error.message.startsWith('The withdrawal service says: x<script>zzz'));
    for (let i = 0; i < 5; i++) await assert.rejects(service.quote({}), /^Error: Withdrawal service is unavailable$/);
  });
  // The service is not followed to another address.
  await withService(call => call.url.endsWith('/status') ? [307, {}, { Location: '/app/solana-mainnet/elsewhere' }] : [200, bundle('queued')], async service => {
    await assert.rejects(service.status(ID), /^Error: Withdrawal service is unavailable$/);
  });
  await withService(() => [200, Array.from({ length: 21 }, () => bundle('paused'))], async service => {
    await assert.rejects(service.pending('0x' + 'aa'.repeat(32)), /Invalid withdrawal service response/);
  });
  await assert.rejects(solanaService('http://127.0.0.1:1/app/', { test: true }).status(ID), /^Error: Withdrawal service is unavailable$/);
});

test('ids and proofs are checked before anything is sent', async () => {
  await withService(() => [200, bundle('queued')], async (service, seen) => {
    const proof = { request: '0x' + '11'.repeat(32), context: '0x' + '22'.repeat(32), proof: '{}' };
    for (const id of ['x', '', undefined, 'AB'.repeat(16)]) await assert.rejects(service.status(id), /Invalid withdrawal identifier/);
    for (const commitment of ['aa'.repeat(32), '0xaa', undefined, { commitment: 1 }]) await assert.rejects(service.pending(commitment), /Invalid vault commitment/);
    for (const proofs of [[], [proof], [proof, proof, proof], [proof, { ...proof, proof: 5 }], [proof, { ...proof, request: 'aa' }], 'x'])
      await assert.rejects(service.withdraw(ID, proofs), /Invalid NOID proofs/);
    await assert.rejects(service.withdraw('x', [proof, proof]), /Invalid withdrawal identifier/);
    await assert.rejects(service.resume('x'), /Invalid withdrawal identifier/);
    assert.equal(seen.length, 0);
    // Only the three public fields of a proof leave the signer.
    await service.withdraw(ID, [{ ...proof, root: 'never sent' }, proof]);
    assert.deepEqual(seen[0].body, { chain: 'solana-mainnet', id: ID, proofs: [proof, proof] });
  });
});

// SVC-03 limits each client per minute. A 429 is shown as busy, not as an unreachable service.
test('a 429 answer says the service is busy, not unavailable', async () => {
  await withService(() => [429, 'Too Many Requests'], async service => {
    await assert.rejects(service.availability(), { message: 'The withdrawal service is busy. Try again in a minute.' });
    await assert.rejects(service.quote({ asset: 'SOL' }), { message: 'The withdrawal service is busy. Try again in a minute.' });
  });
  await withService(() => [503, { error: 'down' }], async service => {
    await assert.rejects(service.availability(), { message: 'Withdrawal service is unavailable' });
  });
});
