// The production submitter service, run as a real process against the local Anvil fork.
// Throwaway keys and a random root only. The service code is the one that gets deployed;
// here it is merely pointed at the fork instead of Base mainnet.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet, toBeHex } from 'ethers';
import { connectBase, inspectVault } from '../independent-exit/core.mjs';
import { reviewReimbursed, prepareReimbursed } from '../independent-exit/reimbursed.mjs';
import { submitterClient } from '../independent-exit/submitter-client.mjs';

const RPC = 'http://127.0.0.1:18589', ORIGIN = 'https://wallet.test', PORT = 18700 + Math.floor(Math.random() * 200);
const provider = connectBase(RPC);
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-submitter-service-'));
const state = path.join(directory, 'state'), credentials = path.join(directory, 'credentials');
await fs.mkdir(state); await fs.mkdir(credentials);
const submitter = Wallet.createRandom();
await fs.writeFile(path.join(credentials, 'key'), submitter.privateKey + '\n');
const root = crypto.getRandomValues(new Uint8Array(32));
const base = `http://127.0.0.1:${PORT}/api/base-submitter/`;
let service, output = '';

async function start() {
  service = spawn(process.execPath, [fileURLToPath(new URL('../submitter/service.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BASE_RPC: RPC, STATE_DIRECTORY: state, CREDENTIALS_DIRECTORY: credentials, SUBMITTER_PORT: String(PORT), SUBMITTER_ORIGINS: ORIGIN } });
  service.stdout.on('data', chunk => { output += chunk; }); service.stderr.on('data', chunk => { output += chunk; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (service.exitCode !== null) throw Error('Service exited: ' + output.slice(-400));
    if (await fetch(base + 'health').then(reply => reply.ok, () => false)) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw Error('Service did not start');
}
const stop = () => new Promise(resolve => { if (!service || service.exitCode !== null) return resolve(); service.once('exit', resolve); service.kill(); });
async function post(route, body, origin = ORIGIN) {
  const reply = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body) });
  return { status: reply.status, data: await reply.json() };
}

try {
  const vault = (await inspectVault(root, provider, 'current')).vault;
  await provider.send('anvil_setBalance', [vault, toBeHex(10n ** 18n)]);
  await start();
  const health = await (await fetch(base + 'health')).json();
  assert.equal(health.address, submitter.address);
  assert(!output.includes(submitter.privateKey.slice(2)), 'the key must never reach the log');

  // Without gas funds of its own the service gives no quote. The wallet then keeps its old flow.
  assert.equal((await post('quote', { vault, mode: 'current' })).status, 503);
  await provider.send('anvil_setBalance', [submitter.address, toBeHex(10n ** 18n)]);
  assert.equal((await post('quote', { vault, mode: 'current' }, 'https://evil.test')).status, 403);
  assert.equal((await post('nothing', {})).status, 404);
  // Junk is refused before it is counted, so it cannot use up the limit real withdrawals share.
  for (let i = 0; i < 15; i++) assert.equal((await post('submit', { junk: i })).status, 400);
  for (let i = 0; i < 15; i++) assert.equal((await post('legacy', { reviewed: { vault: 'nope' } })).status, 400);
  for (let i = 0; i < 70; i++) assert.equal((await post('quote', { vault: 'nope', mode: 'current' })).status, 400);

  async function prepare(to, feeWei) {
    const fresh = await inspectVault(root, provider, 'current');
    const quote = (await post('quote', { vault, mode: 'current' })).data;
    assert.equal(quote.relayer, submitter.address);
    const review = await reviewReimbursed(fresh, provider, { asset: 'ETH', recipient: to, amount: '0.000001', submitter: quote.relayer, feeWei: feeWei ?? quote.feeWei });
    return prepareReimbursed(root, provider, review);
  }

  // A normal withdrawal: the recipient is paid and the submitter ends up with more than before.
  const first = Wallet.createRandom().address, funds = await provider.getBalance(submitter.address);
  const proof = await prepare(first);
  // The desktop app is not a web page and sends no Origin header. It is served through its own client.
  assert.equal((await submitterClient(base, { test: true }).quote({ vault, mode: 'current' })).relayer, submitter.address);
  assert.equal((await post('submit', { ...proof, reviewed: { ...proof.reviewed, feeWei: '1' } })).status, 400);
  const done = await post('submit', proof);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.match(done.data.txid, /^0x[0-9a-f]{64}$/);
  assert.equal(await provider.getBalance(first), 10n ** 12n);
  assert(await provider.getBalance(submitter.address) > funds);
  assert.deepEqual((await post('submit', proof)).data, done.data);
  console.log('PASS submitter service: no quote while unfunded, foreign origin refused, withdrawal paid, submitter reimbursed above cost');

  // Crash in the middle: the service is killed after three stages and finishes the job by itself after a restart.
  const second = Wallet.createRandom().address, next = await prepare(second);
  const pending = post('submit', next).catch(() => null);
  for (;;) {
    const journal = await fs.readFile(path.join(state, 'current.json'), 'utf8').then(JSON.parse, () => null);
    if (journal?.requestHash && journal.review.to === second && journal.payout.transactions.filter(entry => entry.blockHash).length >= 3) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await stop(); await pending;
  assert.equal(await provider.getBalance(second), 0n);
  await start();
  for (let attempt = 0; await provider.getBalance(second) === 0n; attempt++) {
    assert(attempt < 600, 'the restarted service did not finish the interrupted withdrawal');
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(await provider.getBalance(second), 10n ** 12n);
  // While the service is still closing the resumed job it answers "busy"; the same request then gets the result.
  // 429: this test's single loopback client used its per-client submit limit (SVC-03); wait for the next minute.
  let again;
  for (let attempt = 0; attempt < 50; attempt++) {
    again = await post('submit', next);
    if (again.status !== 409 && again.status !== 429) break;
    await new Promise(resolve => setTimeout(resolve, again.status === 429 ? 5000 : 200));
  }
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.match(again.data.txid, /^0x[0-9a-f]{64}$/);
  assert.equal((await fs.readdir(path.join(state, 'history'))).length, 2);
  console.log('PASS submitter service: killed mid-withdrawal, finished the same job after restart');
} catch (error) { console.error(output.slice(-1500)); throw error; }
finally { root.fill(0); await stop(); await provider.destroy(); await fs.rm(directory, { recursive: true, force: true }); }
