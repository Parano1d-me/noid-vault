// M2 (final audit): SUBMITTER_V1_NEW_JOBS. The real submitter/service.mjs process with a canned Base RPC.
// 0 refuses new quotes and withdrawals for the previous vault (mode 'current'); unset or empty keeps the
// old behaviour; any other value stops the service. Jobs already started: tests/submitter-availability.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const CLOSED = 'The previous Base vault no longer accepts new withdrawals through this service.';

async function withService(v1, fn) {
  const rpc = http.createServer(async (request, response) => {
    let text = ''; for await (const part of request) text += part;
    const { id, method } = JSON.parse(text);
    const result = { eth_chainId: '0x2105', eth_getBalance: '0x0' }[method];
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result ? { jsonrpc: '2.0', id, result } : { jsonrpc: '2.0', id, error: { code: -32601, message: 'not here' } }));
  });
  const rpcPort = await listen(rpc);
  const free = http.createServer(), port = await listen(free); await new Promise(resolve => free.close(resolve));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-submitter-v1-'));
  const state = path.join(directory, 'state'), credentials = path.join(directory, 'credentials');
  await fs.mkdir(state); await fs.mkdir(credentials);
  const key = Wallet.createRandom();
  await fs.writeFile(path.join(credentials, 'key'), key.privateKey + '\n');
  const env = { ...process.env, BASE_RPC: `http://127.0.0.1:${rpcPort}`, STATE_DIRECTORY: state, CREDENTIALS_DIRECTORY: credentials, SUBMITTER_PORT: String(port) };
  delete env.SUBMITTER_V1_NEW_JOBS;
  if (v1 !== undefined) env.SUBMITTER_V1_NEW_JOBS = v1;
  const service = spawn(process.execPath, [fileURLToPath(new URL('../submitter/service.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let output = ''; service.stdout.on('data', chunk => { output += chunk; }); service.stderr.on('data', chunk => { output += chunk; });
  const base = `http://127.0.0.1:${port}/api/base-submitter/`;
  const post = async (route, body) => {
    const reply = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Real-IP': '203.0.113.9' }, body: JSON.stringify(body) });
    return { status: reply.status, error: (await reply.json()).error };
  };
  const submit = mode => post('submit', { version: 1, chainId: 8453, calls: [], reviewed: { kind: 'reimbursed', mode, relayer: key.address,
    vault: Wallet.createRandom().address, to: Wallet.createRandom().address, asset: 'ETH', amount: '1', nonce: '0', feeWei: '1', expiry: '1' } });
  const quote = mode => post('quote', { vault: Wallet.createRandom().address, mode });
  try {
    await fn({ service, started: async () => {
      for (let attempt = 0; !await fetch(base + 'health').then(reply => reply.ok, () => false); attempt++) {
        assert(attempt < 100 && service.exitCode === null, 'service did not start: ' + output.slice(-400));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }, submit, quote, output: () => output });
  } finally {
    if (service.exitCode === null) await new Promise(resolve => { service.once('exit', resolve); service.kill(); });
    await new Promise(resolve => rpc.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test('SUBMITTER_V1_NEW_JOBS=0 refuses new previous-vault quotes and withdrawals, not V2', async () => {
  await withService('0', async ({ started, submit, quote }) => {
    await started();
    assert.deepEqual(await quote('current'), { status: 400, error: CLOSED });
    assert.deepEqual(await submit('current'), { status: 400, error: CLOSED });
    assert.notEqual((await quote('v2')).error, CLOSED);
    assert.notEqual((await submit('v2')).error, CLOSED);
  });
});

for (const value of [undefined, '']) test(`SUBMITTER_V1_NEW_JOBS ${value === undefined ? 'unset' : 'empty'}: the previous vault is served as before`, async () => {
  await withService(value, async ({ started, submit, quote }) => {
    await started();
    assert.notEqual((await quote('current')).error, CLOSED);
    assert.notEqual((await submit('current')).error, CLOSED);
  });
});

test('SUBMITTER_V1_NEW_JOBS with another value stops the service at start', async () => {
  await withService('yes', async ({ service, output }) => {
    if (service.exitCode === null) await new Promise(resolve => service.once('exit', resolve));
    assert.notEqual(service.exitCode, 0);
    assert.match(output(), /SUBMITTER_V1_NEW_JOBS must be 0 or 1/);
  });
});
