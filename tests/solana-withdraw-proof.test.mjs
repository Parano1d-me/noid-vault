// M4 (final audit): a Solana withdrawal counts toward the limit for all users only once its proofs
// prepared, and a bundle whose proof is bad is closed, so the same bundle cannot be sent again. A local
// failure (prepare tool missing, disk, timeout) leaves the bundle open. Nothing leaves this machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PublicKey, Keypair } from '@solana/web3.js';
import { hexlify } from 'ethers';
import { MAIN } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { withdrawals } from '../multichain/solana-existing-vault-fees/split-service.mjs';
import { vaultAddress } from '../independent-exit/solana/address.mjs';
import { fakeRpc, vaultAccount, wallet, RELAYER } from '../independent-exit/solana/fixtures/test-chain.mjs';

const profile = { ...MAIN, chain: 'solana-mainnet' };
const b64 = bytes => Buffer.alloc(bytes).toString('base64');
const GOOD = { base: b64(9332), deltas: Array.from({ length: 64 }, () => b64(12)) };
const proofs = b => b.approvals.map(q => ({ request: q.request, context: q.context, proof: '{}' }));

// split-service.mjs wired as relay-server.mjs wires it, with a fake pack and a counting admit.
function service(pack, admit = () => {}) {
  const commitment = hexlify(randomBytes(32)), vault = vaultAddress(commitment), to = Keypair.generate().publicKey.toBase58();
  const rpc = fakeRpc({ [RELAYER]: wallet(2000000000), [vault]: vaultAccount({ commitment, nonce: 4, lamports: 51056640 }), [to]: wallet(1000000) }, { extra: {
    getLatestBlockhash: () => ({ value: { blockhash: 'FQg7TEJUn6to5uxePuHBvSq6QGzXnyeTeg6sZh2d6QfB', lastValidBlockHeight: 1 } }),
    getFeeForMessage: () => ({ value: 5000 }) } });
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-withdraw-proof-'));
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8')), jobDir = id => path.join(STATE, id);
  const save = j => fs.writeFileSync(path.join(jobDir(j.id), 'journal.json'), JSON.stringify(j));
  const counted = { admit: 0, pack: 0 };
  const split = withdrawals({ config: { relayer: RELAYER }, rpc, profile, STATE, read, jobDir, save,
    publicStatus: j => ({ id: j.id, stage: j.stage, error: j.error || null }),
    atomic: (file, value) => fs.writeFileSync(file, JSON.stringify(value)), availability: async () => ({ ready: true, status: 'Ready' }),
    commitment: s => s.startsWith('0x') ? s : '0x' + s, pubkey: s => new PublicKey(s).toBase58(),
    pack: async (...args) => { counted.pack++; return pack(...args); }, admit: () => { counted.admit++; admit(); },
    perform: async id => ({ stage: read(path.join(jobDir(id), 'journal.json')).stage }), preflightBundle: async () => {},
    acquire: () => true, release() {}, assertNoPending() {} });
  const quote = () => split.dispatch('quote', { commitment, vault, to, asset: 'SOL', amount: '1000000' });
  const stage = id => read(path.join(jobDir(id), 'bundle.json')).stage;
  return { split, quote, stage, counted, close: () => fs.rmSync(STATE, { recursive: true, force: true }) };
}

test('M4: a bad proof closes its bundle; sending the same bundle again changes nothing and is not counted', async () => {
  const s = service(async () => { throw Object.assign(Error('The NOID proof could not be prepared. No transaction was submitted.'), { invalid: true }); });
  try {
    const b = await s.quote();
    await assert.rejects(s.split.dispatch('withdraw', { id: b.id, proofs: proofs(b) }), /could not be prepared/);
    assert.equal(s.stage(b.id), 'rejected');
    const again = await s.split.dispatch('withdraw', { id: b.id, proofs: proofs(b) });
    assert.equal(again.stage, 'rejected'); assert.match(again.error, /could not be prepared/);
    assert.deepEqual(s.counted, { admit: 0, pack: 1 });
  } finally { s.close(); }
});

test('M4: a local failure while preparing leaves the bundle open; the same bundle works on the next try', async () => {
  let down = true;
  const s = service(async () => { if (down) throw Error('The NOID proof could not be prepared. No transaction was submitted.'); return GOOD; });
  try {
    const b = await s.quote();
    await assert.rejects(s.split.dispatch('withdraw', { id: b.id, proofs: proofs(b) }), /could not be prepared/);
    assert.equal(s.stage(b.id), 'review'); assert.equal(s.counted.admit, 0);
    down = false;
    const sent = await s.split.dispatch('withdraw', { id: b.id, proofs: proofs(b) });
    assert.equal(sent.stage, 'queued');
    assert.deepEqual(s.counted, { admit: 1, pack: 3 }, 'counted once, after both proofs prepared');
  } finally { s.close(); }
});

test('M4: when the limit for all users is reached after the proofs prepared, the bundle stays open', async () => {
  let full = true;
  // admit refuses as relay-server.mjs does after 20 prepared withdrawals in a minute.
  const s = service(async () => GOOD, () => { if (full) throw Object.assign(Error('Too many requests. Try again shortly.'), { status: 429 }); });
  try {
    const b = await s.quote();
    await assert.rejects(s.split.dispatch('withdraw', { id: b.id, proofs: proofs(b) }), { status: 429 });
    assert.equal(s.stage(b.id), 'review');
    full = false;
    assert.equal((await s.split.dispatch('withdraw', { id: b.id, proofs: proofs(b) })).stage, 'queued');
  } finally { s.close(); }
});

// The real relay-server.mjs process: prepare-proof.py's exit status decides. NOID_PYTHON/NOID_PREPARE_PROOF
// point at a stand-in script: exit 1 for a bad proof, 75 for local trouble.
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
test('M4: relay-server closes a bundle on exit 1 or an unreadable proof, keeps it open on exit 75', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-relay-proof-')), state = path.join(directory, 'state');
  const script = path.join(directory, 'prepare.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const dir = process.argv[2];
fs.appendFileSync(dir + '/calls.txt', 'x');
process.exit(JSON.parse(fs.readFileSync(dir + '/evm-export.json', 'utf8')).exit);
`);
  const accounts = {}, bundles = {};
  for (const name of ['bad', 'local', 'junk']) {
    const commitment = '0x' + randomBytes(32).toString('hex'), vault = vaultAddress(commitment);
    accounts[vault] = vaultAccount({ commitment, nonce: 4 });
    const approvals = [0, 1].map(() => ({ id: randomBytes(16).toString('hex'), nonce: '4', request: '0x' + randomBytes(32).toString('hex'), context: '0x' + randomBytes(32).toString('hex') }));
    const b = { id: randomBytes(16).toString('hex'), version: 3, stage: 'review', commitment, createdAt: Date.now(), children: approvals.map(q => q.id), approvals };
    for (const id of [b.id, ...b.children]) fs.mkdirSync(path.join(state, id), { recursive: true });
    fs.writeFileSync(path.join(state, b.id, 'bundle.json'), JSON.stringify(b));
    bundles[name] = b;
  }
  const chain = fakeRpc(accounts);
  const rpc = http.createServer(async (request, response) => {
    let text = ''; for await (const part of request) text += part;
    const { id, method, params } = JSON.parse(text);
    const reply = await chain(method, params).then(result => ({ result }), error => ({ error: { code: -32000, message: error.message } }));
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
  });
  const rpcPort = await listen(rpc);
  const free = http.createServer(), port = await listen(free); await new Promise(resolve => free.close(resolve));
  const config = path.join(directory, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ network: 'mainnet', port, state, rpc: `http://127.0.0.1:${rpcPort}`,
    relayer: Keypair.generate().publicKey.toBase58(), profile: { ...MAIN, chain: 'solana-mainnet', program: 'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP' } }));
  const relay = spawn(process.execPath, [fileURLToPath(new URL('../multichain/solana-existing-vault-fees/relay-server.mjs', import.meta.url)), config],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NOID_PYTHON: process.execPath, NOID_PREPARE_PROOF: script } });
  let output = ''; relay.stdout.on('data', chunk => { output += chunk; }); relay.stderr.on('data', chunk => { output += chunk; });
  const withdraw = async (b, proof) => {
    const reply = await fetch(`http://127.0.0.1:${port}/api/solana-mainnet/withdraw`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chain: 'solana-mainnet', id: b.id, proofs: b.approvals.map(q => ({ request: q.request, context: q.context, proof })) }) });
    return { status: reply.status, body: await reply.json() };
  };
  const stage = b => JSON.parse(fs.readFileSync(path.join(state, b.id, 'bundle.json'), 'utf8')).stage;
  const calls = b => { try { return fs.readFileSync(path.join(state, b.children[0], 'calls.txt'), 'utf8').length; } catch { return 0; } };
  try {
    for (let attempt = 0; !output.includes('listening'); attempt++) {
      assert(attempt < 100 && relay.exitCode === null, 'relay did not start: ' + output.slice(-400));
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const refused = { status: 400, body: { error: 'The NOID proof could not be prepared. No transaction was submitted.' } };
    assert.deepEqual(await withdraw(bundles.bad, '{"exit":1}'), refused);
    assert.equal(stage(bundles.bad), 'rejected');
    const again = await withdraw(bundles.bad, '{"exit":1}');
    assert.equal(again.status, 200); assert.equal(again.body.stage, 'rejected'); assert.equal(calls(bundles.bad), 1, 'not prepared again');

    assert.deepEqual(await withdraw(bundles.local, '{"exit":75}'), refused);
    assert.equal(stage(bundles.local), 'review');
    assert.deepEqual(await withdraw(bundles.local, '{"exit":75}'), refused);
    assert.equal(calls(bundles.local), 2, 'the open bundle is tried again');

    assert.deepEqual(await withdraw(bundles.junk, 'not json'), { status: 400, body: { error: 'Invalid public proof' } });
    assert.equal(stage(bundles.junk), 'rejected');
  } catch (error) { console.error(output.slice(-1500)); throw error; }
  finally {
    if (relay.exitCode === null) await new Promise(resolve => { relay.once('exit', resolve); relay.kill(); });
    await new Promise(resolve => rpc.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
