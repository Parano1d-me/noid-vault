// The signer against the REAL service code. Quotes and status answers here are produced by
// split-service.mjs itself (the code that runs on the server), fed by a canned chain, and served
// over HTTP with the same request rules as relay-server.mjs. Nothing leaves this machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { hexlify } from 'ethers';
import { MAIN } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { checkBundle as siteCheck } from '../multichain/solana-existing-vault-fees/web/sol-split-ui.js';
import { withdrawals } from '../multichain/solana-existing-vault-fees/split-service.mjs';
import { reviewWithdrawal, proofRequests, summary } from '../independent-exit/solana/review.mjs';
import { solanaService } from '../independent-exit/solana/client.mjs';
import { tokenAddress, vaultAddress } from '../independent-exit/solana/address.mjs';
import { fakeRpc, vaultAccount, tokenAccount, wallet, RELAYER, RENT } from '../independent-exit/solana/fixtures/test-chain.mjs';

const profile = { ...MAIN, chain: 'solana-mainnet' }, SLOT = 469000000;
const keyAddress = () => { for (;;) { const b = randomBytes(32); if (PublicKey.isOnCurve(b)) return new PublicKey(b).toBase58(); } };
const SIG = '5h9bfuXwHUtqpsv3Amd6fvsvZqQuYwJmQz63JE8Nqp4p6cZZyMXYAHCnRpJhkvqp3pnxZijBPnAwRVpchYowZPY9';
const FEE = '3qeXWPYtW4WiCwE3qDpfng3tKp4eAr5Pf6pmHh3L5BSBd9bWCykofAJwXm5xPRtPBwatFpjyAdgVzSCFT4cwTZeF';

// A chain as the service and the signer's two providers would all see it.
const chain = accounts => fakeRpc({ [RELAYER]: wallet(2000000000), ...accounts }, { slot: SLOT, extra: {
  getLatestBlockhash: () => ({ value: { blockhash: 'FQg7TEJUn6to5uxePuHBvSq6QGzXnyeTeg6sZh2d6QfB', lastValidBlockHeight: 1 } }),
  getFeeForMessage: () => ({ value: 5000 }) } });

// split-service.mjs wired as relay-server.mjs wires it, with a temporary state folder.
function realService(rpc) {
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-solana-service-test-'));
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8')), jobDir = id => path.join(STATE, id);
  const save = j => fs.writeFileSync(path.join(jobDir(j.id), 'journal.json'), JSON.stringify(j));
  // Copied from relay-server.mjs (that file starts a server when imported).
  const publicStatus = j => ({ id: j.id, stage: j.stage, progress: j.progress, error: j.error || null, signature: j.signature || null,
    reviewed: j.reviewed, done: j.done, includedAt: j.includedAt, finalizedAt: j.finalizedAt, networkStartedAt: j.networkStartedAt,
    feeLamports: j.feeLamports ?? null, feeReconciliationPending: j.feeReconciliationPending === true });
  const service = withdrawals({ config: { relayer: RELAYER }, rpc, profile, STATE, read, jobDir, save, publicStatus,
    atomic: (file, value) => fs.writeFileSync(file, JSON.stringify(value)), availability: async () => ({ ready: true, status: 'Ready' }),
    commitment: s => s.startsWith('0x') ? s : '0x' + s, pubkey: s => new PublicKey(s).toBase58(),
    // Sending to Solana is not part of this test: a part counts as done when its journal says so.
    pack: async () => { throw Error('not used here'); }, perform: async id => publicStatus(read(path.join(jobDir(id), 'journal.json'))), preflightBundle: async () => {},
    acquire: () => true, release() {}, assertNoPending() {} });
  return { service, read, jobDir, save, close: () => fs.rmSync(STATE, { recursive: true, force: true }) };
}

function vaultScene({ fresh = false, lamports = 51056640 } = {}) {
  const commitment = hexlify(randomBytes(32)), identity = { commitment, vault: vaultAddress(commitment) };
  return { identity, accounts: { [identity.vault]: fresh ? wallet(lamports) : vaultAccount({ commitment, nonce: 4, lamports }),
    [tokenAddress(identity.vault, MAIN.mint)]: tokenAccount({ owner: identity.vault, amount: 9000000 }) } };
}

test('quotes made by the real service code pass the signer\'s review', async () => {
  const cases = [
    { name: 'SOL to an existing wallet', asset: 'SOL', amount: '1000000', fee: 1540000 },
    { name: 'USDC to a wallet that has a USDC account', asset: 'USDC', amount: '2500000', usdc: true, fee: 1540000 },
    { name: 'first withdrawal of a vault', asset: 'SOL', amount: '1000000', fresh: true, fee: 1540000 },
    { name: 'SOL to a brand-new address', asset: 'SOL', amount: String(RENT[0]), absent: true, fee: 1540000 },
  ];
  for (const c of cases) {
    const { identity, accounts } = vaultScene({ fresh: c.fresh }), to = keyAddress();
    if (!c.absent) accounts[to] = wallet(1000000);
    if (c.usdc) accounts[tokenAddress(to, MAIN.mint)] = tokenAccount({ owner: to });
    const real = realService(chain(accounts));
    try {
      const request = { asset: c.asset, recipient: to, amount: c.amount };
      const quote = await real.service.dispatch('quote', { commitment: identity.commitment, vault: identity.vault, to, asset: c.asset, amount: c.amount });
      assert.equal(quote.feeLamports, String(c.fee), c.name);
      siteCheck(structuredClone(quote), identity.commitment, profile, RELAYER, { asset: c.asset, to, amount: c.amount });
      const reviewed = await reviewWithdrawal({ identity, request, quote, rpcs: [chain(accounts), chain(accounts)] });
      assert.equal(reviewed.feeLamports, String(c.fee), c.name);
      assert.equal(reviewed.nonce, c.fresh ? '0' : '4', c.name);
      assert.equal(reviewed.expiry, String(SLOT + 15000), c.name);
      assert.deepEqual(proofRequests(reviewed), quote.approvals.map(q => ({ request: q.request, context: q.context })), c.name);
      assert.ok(summary(reviewed).includes(to), c.name);
    } finally { real.close(); }
  }
});

test('the service refuses what the signer would refuse, before any quote exists', async () => {
  const { identity, accounts } = vaultScene({ lamports: RENT[80] + 2000000 }), to = keyAddress();
  accounts[to] = wallet(1000000);
  const real = realService(chain(accounts));
  try {
    await assert.rejects(real.service.dispatch('quote', { commitment: identity.commitment, vault: identity.vault, to, asset: 'SOL', amount: '1000000' }), /Not enough SOL in the vault/);
    await assert.rejects(real.service.dispatch('quote', { commitment: identity.commitment, vault: identity.vault, to: identity.vault, asset: 'SOL', amount: '1' }), /Check the asset, recipient and vault/);
  } finally { real.close(); }
});

// SVC-02: the recipient is read once, at quote time, and the payout comes last. The service must not
// accept a payout that a recipient can make fail later by emptying its wallet or closing an account.
test('the service refuses payouts the recipient could make fail after the quote', async () => {
  const { identity, accounts } = vaultScene(), rich = keyAddress(), usdcLess = keyAddress();
  accounts[rich] = wallet(500000000); accounts[usdcLess] = wallet(1000000);
  const real = realService(chain(accounts));
  const quote = (to, asset, amount) => real.service.dispatch('quote', { commitment: identity.commitment, vault: identity.vault, to, asset, amount });
  try {
    // The recipient holds 0.5 SOL now, but may empty it before the payout: a tiny payout must still reach the account minimum.
    await assert.rejects(quote(rich, 'SOL', '1000'), /account minimum/);
    assert.ok((await quote(rich, 'SOL', String(RENT[0]))).feeLamports);
  } finally { real.close(); }
  const second = realService(chain(accounts));
  try {
    // The operator no longer opens a USDC account the recipient could close again for the rent.
    await assert.rejects(second.service.dispatch('quote', { commitment: identity.commitment, vault: identity.vault, to: usdcLess, asset: 'USDC', amount: '2500000' }),
      /The recipient must open a USDC account first\. Your vault funds have not moved\./);
  } finally { second.close(); }
});

// The same request rules as relay-server.mjs applies before it reads a body.
function serve(real) {
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin, mode = req.url.split('/').at(-1);
    if (req.method !== 'POST' || (origin && origin !== 'http://' + req.headers.host) || !['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'])) { res.writeHead(403); res.end(); return; }
    let out, status = 200;
    try {
      if (req.url !== '/api/solana-mainnet/' + mode || req.headers['content-type'] !== 'application/json') throw Error('Invalid request');
      const limit = mode === 'withdraw' ? 6000000 : 20000; let size = 0; const chunks = [];
      for await (const chunk of req) { size += chunk.length; if (size > limit) throw Error('Request too large'); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.chain !== profile.chain) throw Error('Wrong network');
      out = mode === 'availability' ? { ready: true, status: 'Ready', relayer: RELAYER } : await real.service.dispatch(mode, body);
    } catch (e) { status = 400; out = { error: e.message.slice(0, 180) }; }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(out));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('the client reads the real service\'s answers in every stage of a withdrawal', async () => {
  const { identity, accounts } = vaultScene(), to = keyAddress();
  accounts[to] = wallet(1000000);
  const real = realService(chain(accounts)), server = await serve(real);
  try {
    const client = solanaService(`http://127.0.0.1:${server.address().port}/api/solana-mainnet/`, { test: true });
    assert.deepEqual(await client.availability(), { ready: true, status: 'Ready' });
    const quote = await client.quote({ commitment: identity.commitment, vault: identity.vault, to, asset: 'SOL', amount: '1000000' });
    await reviewWithdrawal({ identity, request: { asset: 'SOL', recipient: to, amount: '1000000' }, quote, rpcs: [chain(accounts), chain(accounts)] });
    // Fresh quote: the service has no proofs yet.
    assert.deepEqual(await client.status(quote.id), { id: quote.id, stage: 'review', serviceMessage: null, payment: null, fee: null, step: null });
    assert.deepEqual(await client.pending(identity.commitment), []);
    // From here the journals are written as split-service.mjs (submit) and sol-fee-core.mjs (runStream) write them.
    const file = path.join(real.jobDir(quote.id), 'bundle.json');
    const bundle = stage => { const b = real.read(file); b.stage = stage; fs.writeFileSync(file, JSON.stringify(b)); };
    const child = (i, more) => real.save({ version: 3, id: quote.children[i], reviewed: quote.approvals[i], job: keyAddress(), packed: { base: '', deltas: [] }, done: [], pending: null, stage: 'queued', bundle: quote.id, ...more });
    const run = (signature, total) => Array.from({ length: total }, (_, index) => ({ signature, index, kind: index ? 'frame' : 'open' }));
    child(0, {}); child(1, {}); bundle('queued');
    assert.equal((await client.status(quote.id)).stage, 'queued');
    assert.deepEqual((await client.pending(identity.commitment)).map(p => [p.id, p.stage]), [[quote.id, 'queued']]);
    child(0, { stage: 'network', progress: { stage: 'network', index: 12, total: 87 }, done: run(SIG, 12), networkStartedAt: 1 }); bundle('paying-recipient');
    assert.deepEqual(await client.status(quote.id), { id: quote.id, stage: 'paying-recipient', serviceMessage: null, payment: null, fee: null, step: { proof: 1, index: 12, total: 87 } });
    child(0, { stage: 'finalizing', progress: { stage: 'finalizing', index: 87, total: 87 }, done: run(SIG, 87), includedAt: 2 });
    assert.deepEqual((await client.status(quote.id)).step, { proof: 1, index: 87, total: 87 });
    child(0, { stage: 'complete', progress: { stage: 'finalizing', index: 87, total: 87 }, done: run(SIG, 87), signature: SIG, includedAt: 2, finalizedAt: 3, feeReconciliationPending: true });
    child(1, { stage: 'paused', error: 'Transport temporarily unavailable', preflightPassed: true }); bundle('paused');
    // Resume makes the real service code run the withdrawal again. The fee part is still stuck, so it pauses with its reason.
    const settled = async stage => { for (let i = 0; i < 100; i++) { const s = await client.status(quote.id); if (s.stage === stage && (stage !== 'paused' || s.serviceMessage)) return s; await new Promise(resolve => setTimeout(resolve, 20)); } throw Error('service did not reach ' + stage); };
    assert.equal((await client.resume(quote.id)).payment, SIG);
    assert.deepEqual(await settled('paused'), { id: quote.id, stage: 'paused', serviceMessage: 'Transport temporarily unavailable', payment: SIG, fee: null, step: null });
    child(1, { stage: 'complete', progress: { stage: 'finalizing', index: 85, total: 85 }, done: run(FEE, 85), signature: FEE, includedAt: 4, finalizedAt: 5, feeLamports: 430000 });
    await client.resume(quote.id);
    assert.deepEqual(await settled('complete'), { id: quote.id, stage: 'complete', serviceMessage: null, payment: SIG, fee: FEE, step: null });
    assert.deepEqual(await client.pending(identity.commitment), []);
    // A complete answer of the real shape is far below the size the client accepts.
    const size = JSON.stringify(await real.service.dispatch('status', { id: quote.id })).length;
    assert.ok(size > 20000 && size < 200000, 'status size ' + size);
    // A second quote while one is open for the vault: the service's reason reaches the user as its words.
    bundle('paused');
    await assert.rejects(client.quote({ commitment: identity.commitment, vault: identity.vault, to, asset: 'SOL', amount: '1000000' }),
      /^Error: The withdrawal service says: Resume the saved withdrawal before reviewing another\.$/);
    await assert.rejects(client.status('ab'.repeat(16)), /Withdrawal service is unavailable|The withdrawal service says/);
  } finally { server.close(); real.close(); }
});
