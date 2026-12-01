// SVC-03: the real submitter/service.mjs process with a canned Base RPC. Limits are per client IP,
// counted only after the shape check. Nothing leaves this machine. The global ceiling on new jobs sits
// after on-chain proof verification (createSubmitter's admit), so it needs a real proof: fork test only.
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

test('Base submitter: per-IP submit limit, junk not counted, no global refusal before the proof check', async () => {
  // Only what start-up needs; every other call is an RPC error.
  const rpc = http.createServer(async (request, response) => {
    let text = ''; for await (const part of request) text += part;
    const { id, method } = JSON.parse(text);
    const result = { eth_chainId: '0x2105', eth_getBalance: '0x0' }[method];
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(result ? { jsonrpc: '2.0', id, result } : { jsonrpc: '2.0', id, error: { code: -32601, message: 'not here' } }));
  });
  const rpcPort = await listen(rpc);
  const free = http.createServer(), port = await listen(free); await new Promise(resolve => free.close(resolve));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-submitter-limits-'));
  const state = path.join(directory, 'state'), credentials = path.join(directory, 'credentials');
  await fs.mkdir(state); await fs.mkdir(credentials);
  const key = Wallet.createRandom();
  await fs.writeFile(path.join(credentials, 'key'), key.privateKey + '\n');
  const service = spawn(process.execPath, [fileURLToPath(new URL('../submitter/service.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BASE_RPC: `http://127.0.0.1:${rpcPort}`, STATE_DIRECTORY: state, CREDENTIALS_DIRECTORY: credentials, SUBMITTER_PORT: String(port) } });
  let output = ''; service.stdout.on('data', chunk => { output += chunk; }); service.stderr.on('data', chunk => { output += chunk; });
  const base = `http://127.0.0.1:${port}/api/base-submitter/`;
  try {
    for (let attempt = 0; !await fetch(base + 'health').then(reply => reply.ok, () => false); attempt++) {
      assert(attempt < 100 && service.exitCode === null, 'service did not start: ' + output.slice(-400));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // The test is on loopback like nginx, so X-Real-IP names the client.
    const submit = async (ip, relayer) => {
      const reply = await fetch(base + 'submit', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Real-IP': ip } : {}) },
        body: JSON.stringify({ version: 1, chainId: 8453, reviewed: { kind: 'reimbursed', relayer, vault: Wallet.createRandom().address, to: Wallet.createRandom().address } }) });
      return { status: reply.status, error: (await reply.json()).error };
    };
    const shaped = ip => submit(ip, key.address), junk = ip => submit(ip, Wallet.createRandom().address);
    for (let i = 0; i < 10; i++) assert.equal((await junk('203.0.113.1')).status, 400);
    // A shaped request is counted, then refused further on because it has no proof calls.
    for (let i = 0; i < 6; i++) assert.deepEqual(await shaped('203.0.113.1'), { status: 400, error: 'Invalid proof calls' }, 'junk used none of the quota');
    assert.deepEqual(await shaped('203.0.113.1'), { status: 429, error: 'Too many requests. Try again shortly.' });
    assert.equal((await shaped('203.0.113.2')).status, 400, 'a second IP is still served');
    // Nothing is spent before the proof check, so many IPs together are not refused (the old global was 12).
    for (let n = 0; n < 120; n++) assert.equal((await shaped('198.51.100.' + Math.floor(n / 6))).status, 400);
    // No X-Real-IP from loopback: one shared 'unknown' bucket.
    for (let i = 0; i < 6; i++) assert.equal((await shaped(undefined)).status, 400);
    assert.equal((await shaped(undefined)).status, 429);
    assert.equal((await shaped('192.0.2.1')).status, 400);
  } finally {
    if (service.exitCode === null) await new Promise(resolve => { service.once('exit', resolve); service.kill(); });
    await new Promise(resolve => rpc.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
});
