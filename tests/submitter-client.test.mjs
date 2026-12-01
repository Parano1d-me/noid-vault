import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { submitterClient } from '../independent-exit/submitter-client.mjs';

const txid = '0x' + '12'.repeat(32), other = '0x' + '34'.repeat(32);
const json = { 'Content-Type': 'application/json' };
let mode = 'ok';
const seen = [];
const server = http.createServer(async (req, res) => {
  let data = ''; for await (const part of req) data += part;
  seen.push({ url: req.url, origin: req.headers.origin, type: req.headers['content-type'], body: data });
  if (mode === 'oversized') { res.writeHead(200); res.write('a'.repeat(8192)); res.end('a'); return; }
  if (mode === 'refused') { res.writeHead(400, json); res.end(JSON.stringify({ error: 'The fee is below what this submission costs' })); return; }
  if (mode === 'down') { res.writeHead(502, { 'Content-Type': 'text/html' }); res.end('<html>bad gateway</html>'); return; }
  if (mode === 'cut') { res.writeHead(200, { ...json, 'Content-Length': '100' }); res.write('{"relayer":'); setTimeout(() => res.destroy(), 100); return; }
  if (mode === 'odd') { res.writeHead(200, json); res.end(JSON.stringify({ relayer: 5, txid: 'nope', payout: txid, fee: 'nope' })); return; }
  if (mode === 'complete-stages') {
    res.writeHead(200, json); res.end(JSON.stringify({ vault: JSON.parse(data).vault, txid,
      transactions: [...Array.from({ length: 6 }, (_, i) => '0x' + String(i + 1).padStart(64, '0')), txid] })); return;
  }
  res.writeHead(200, json);
  res.end(JSON.stringify(req.url.endsWith('/quote') ? { relayer: '0x' + '12'.repeat(20), feeWei: '10' } :
    req.url.endsWith('/legacy') ? { payout: txid, fee: other } : { txid, transactions: [txid] }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
test.after(() => new Promise(resolve => server.close(resolve)));
const base = () => `http://127.0.0.1:${server.address().port}/`;

test('quote, submit and legacy reach the service and return the checked fields', async () => {
  mode = 'ok';
  const client = submitterClient(base(), { test: true });
  assert.deepEqual(await client.quote({ mode: 'current' }), { relayer: '0x' + '12'.repeat(20), feeWei: '10' });
  assert.equal(await client.submit({ calls: [] }), txid);
  assert.deepEqual(await client.legacy({}), { payout: txid, fee: other });
});

test('detailed submissions preserve all stages while missing auxiliary history leaves the payment usable', async () => {
  const client = submitterClient(base(), { test: true });
  mode = 'complete-stages';
  const result = await client.submitDetails({});
  assert.equal(result.txid, txid); assert.equal(result.transactions.length, 7);
  assert.deepEqual(await client.stages('0x' + 'ab'.repeat(20), txid), result.transactions);
  mode = 'ok';
  assert.deepEqual(await client.submitDetails({}), { txid, transactions: [] });
  assert.equal(await client.submit({}), txid);
});

test('routes are added to the path of the service address', async () => {
  mode = 'ok'; seen.length = 0;
  await submitterClient(base() + 'app/base-submitter/', { test: true }).quote({ mode: 'current', vault: '0x' + '56'.repeat(20) });
  assert.equal(seen[0].url, '/app/base-submitter/quote');
  assert.equal(seen[0].type, 'application/json');
  assert.equal(JSON.parse(seen[0].body).mode, 'current');
});

test('the app sends no Origin header, so the service can tell it from another website', async () => {
  mode = 'ok'; seen.length = 0;
  await submitterClient(base(), { test: true }).quote({});
  assert.equal(seen[0].origin, undefined);
});

test('a refusal from the service is shown in its own words', async () => {
  mode = 'refused';
  await assert.rejects(submitterClient(base(), { test: true }).submit({}), /The fee is below what this submission costs/);
});

test('an answer that is not from the service reads as unavailable', async () => {
  mode = 'down';
  await assert.rejects(submitterClient(base(), { test: true }).quote({}), /Withdrawal service is unavailable/);
});

test('an answer that breaks off halfway reads as unavailable', async () => {
  mode = 'cut';
  await assert.rejects(submitterClient(base(), { test: true }).quote({}), /Withdrawal service is unavailable/);
});

test('an oversized or malformed answer is rejected', async () => {
  const client = submitterClient(base(), { test: true });
  mode = 'oversized';
  await assert.rejects(client.quote({}), /Invalid withdrawal service response/);
  mode = 'odd';
  await assert.rejects(client.quote({}), /Invalid withdrawal service response/);
  await assert.rejects(client.submit({}), /Invalid withdrawal service response/);
  await assert.rejects(client.legacy({}), /Invalid withdrawal service response/);
});

test('the development build talks only to a loopback service', () => {
  assert.throws(() => submitterClient('https://example.com/', { test: true }), /local test submitter/);
  assert.throws(() => submitterClient('http://example.com/', { test: true }), /local test submitter/);
  assert.throws(() => submitterClient('http://user:pw@127.0.0.1:1/', { test: true }), /local test submitter/);
});

test('a release build talks only to an HTTPS service address without extras', () => {
  assert.doesNotThrow(() => submitterClient('https://vault.parano1d.me/app/base-submitter/'));
  assert.throws(() => submitterClient(base()), /HTTPS withdrawal service/);
  assert.throws(() => submitterClient('https://user:pw@vault.parano1d.me/app/'), /HTTPS withdrawal service/);
  assert.throws(() => submitterClient('https://vault.parano1d.me/app/?x=1'), /HTTPS withdrawal service/);
  assert.throws(() => submitterClient('https://vault.parano1d.me/app'), /HTTPS withdrawal service/);
});
