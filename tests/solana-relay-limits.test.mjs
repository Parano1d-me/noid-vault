// SVC-03: the real Solana relay-server.mjs process with a canned state folder and a Solana RPC that
// always fails. Public routes are limited per client IP, or per withdrawal when the request names an
// existing one, and counted only once a request looks real. Only withdraw has a global ceiling, and it
// counts only withdrawals whose proofs prepared (M4): failed attempts here never reach it.
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@solana/web3.js';
import { MAIN } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const hex = bytes => randomBytes(bytes).toString('hex');

test('Solana relay: per-IP and per-withdrawal limits, junk not counted, withdraw ceiling', async () => {
  const rpc = http.createServer((_request, response) => { response.writeHead(500); response.end(); });
  const rpcPort = await listen(rpc);
  const free = http.createServer(), port = await listen(free); await new Promise(resolve => free.close(resolve));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-relay-limits-')), state = path.join(directory, 'state');
  // Withdrawals waiting for their proofs, as quote() leaves them.
  const bundles = Array.from({ length: 8 }, () => ({ id: hex(16), version: 3, stage: 'review', commitment: '0x' + hex(32), createdAt: Date.now(),
    children: [], approvals: [{ request: '0x' + hex(32), context: '0x' + hex(32) }, { request: '0x' + hex(32), context: '0x' + hex(32) }] }));
  for (const b of bundles) { await fs.mkdir(path.join(state, b.id), { recursive: true }); await fs.writeFile(path.join(state, b.id, 'bundle.json'), JSON.stringify(b)); }
  const config = path.join(directory, 'config.json');
  await fs.writeFile(config, JSON.stringify({ network: 'mainnet', port, state, rpc: `http://127.0.0.1:${rpcPort}`,
    relayer: Keypair.generate().publicKey.toBase58(), profile: { ...MAIN, chain: 'solana-mainnet', program: 'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP' } }));
  const service = spawn(process.execPath, [fileURLToPath(new URL('../multichain/solana-existing-vault-fees/relay-server.mjs', import.meta.url)), config],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; service.stdout.on('data', chunk => { output += chunk; }); service.stderr.on('data', chunk => { output += chunk; });
  // The test is on loopback like nginx, so X-Real-IP names the client.
  const post = async (route, ip, body) => {
    const reply = await fetch(`http://127.0.0.1:${port}/api/solana-mainnet/${route}`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(ip ? { 'X-Real-IP': ip } : {}) }, body: JSON.stringify({ chain: 'solana-mainnet', ...body }) });
    return { status: reply.status, body: await reply.json() };
  };
  const tooMany = { status: 429, body: { error: 'Too many requests. Try again shortly.' } };
  try {
    for (let attempt = 0; !output.includes('listening'); attempt++) {
      assert(attempt < 100 && service.exitCode === null, 'relay did not start: ' + output.slice(-400));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // pending: 120 a minute per IP. A malformed vault is refused as before and not counted.
    for (let i = 0; i < 10; i++) assert.deepEqual(await post('pending', '203.0.113.1', { commitment: 'nope' }), { status: 400, body: { error: 'Invalid vault' } });
    for (let i = 0; i < 120; i++) assert.deepEqual(await post('pending', '203.0.113.1', { commitment: hex(32) }), { status: 200, body: [] });
    assert.deepEqual(await post('pending', '203.0.113.1', { commitment: hex(32) }), tooMany);
    assert.equal((await post('pending', '203.0.113.2', { commitment: hex(32) })).status, 200, 'a second IP is still served');

    // status: counted per withdrawal, so three withdrawals polling from one carrier NAT address all pass.
    for (let i = 0; i < 60; i++) {
      const replies = await Promise.all(bundles.slice(0, 3).map(b => post('status', '203.0.113.3', { id: b.id })));
      for (const reply of replies) assert.equal(reply.status, 200);
    }
    assert.deepEqual(await post('status', '203.0.113.3', { id: bundles[0].id }), tooMany);
    assert.equal((await post('status', '203.0.113.3', { id: bundles[3].id })).status, 200);
    assert.equal((await post('status', '203.0.113.3', { id: hex(16) })).status, 400, 'an unknown withdrawal is refused as before');

    // withdraw: proofs that do not match the review are not counted. Matching ones are counted per
    // withdrawal (6); this canned RPC then fails them before anything is sent, so the global ceiling
    // (20, only after the proofs prepared) is never reached.
    const proofs = b => b.approvals.map(q => ({ ...q, proof: '{}' }));
    for (let i = 0; i < 10; i++) assert.equal((await post('withdraw', '203.0.113.4', { id: bundles[4].id, proofs: [{}, {}] })).status, 400);
    for (let i = 0; i < 6; i++) assert.equal((await post('withdraw', '203.0.113.4', { id: bundles[4].id, proofs: proofs(bundles[4]) })).status, 400);
    assert.deepEqual(await post('withdraw', '203.0.113.4', { id: bundles[4].id, proofs: proofs(bundles[4]) }), tooMany);
    for (const b of bundles.slice(5, 7)) for (let i = 0; i < 6; i++) assert.equal((await post('withdraw', '198.51.100.' + i, { id: b.id, proofs: proofs(b) })).status, 400);
    for (let i = 0; i < 6; i++) assert.equal((await post('withdraw', '192.0.2.1', { id: bundles[7].id, proofs: proofs(bundles[7]) })).status, 400, 'no global refusal');

    // quote: 6 a minute per IP. Junk is refused before any Solana read and is not counted.
    const quote = { commitment: hex(32), vault: 'x', to: Keypair.generate().publicKey.toBase58(), asset: 'SOL', amount: '1000000' };
    for (let i = 0; i < 8; i++) assert.deepEqual(await post('quote', '203.0.113.5', { ...quote, asset: 'BTC' }), { status: 400, body: { error: 'Check the asset, recipient and vault' } });
    // A real-looking quote is counted; this canned RPC then fails it.
    for (let i = 0; i < 6; i++) assert.equal((await post('quote', '203.0.113.5', quote)).status, 400);
    assert.deepEqual(await post('quote', '203.0.113.5', quote), tooMany);
    assert.equal((await post('quote', '203.0.113.6', quote)).status, 400, 'a second IP is still served');
    // No X-Real-IP from loopback: one shared 'unknown' bucket.
    for (let i = 0; i < 6; i++) assert.equal((await post('quote', undefined, quote)).status, 400);
    assert.deepEqual(await post('quote', undefined, quote), tooMany);
    assert.equal((await post('quote', '203.0.113.7', quote)).status, 400);
  } catch (error) { console.error(output.slice(-1500)); throw error; }
  finally {
    if (service.exitCode === null) await new Promise(resolve => { service.once('exit', resolve); service.kill(); });
    await new Promise(resolve => rpc.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  }
});
