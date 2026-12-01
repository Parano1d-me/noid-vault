// close-stuck-buffer.mjs against a canned chain: it closes a proof buffer only when the
// approval can provably never finish, reads finalized data only, and never moves anything else.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { getBytes } from 'ethers';
import { MAIN, JOB_BYTES, digest, vaultAddress } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { inspectBuffer, closeBuffer } from '../multichain/solana-existing-vault-fees/close-stuck-buffer.mjs';
import { fakeRpc, vaultAccount, wallet, RENT } from '../independent-exit/solana/fixtures/test-chain.mjs';

const profile = { ...MAIN, chain: 'solana-mainnet' }, SLOT = 469000000, FEE = 5000;
const payer = Keypair.generate(), RELAYER = payer.publicKey.toBase58();
const payerKey = () => ({ address: RELAYER, secret: payer.secretKey.slice(0, 32), destroy() {} });

function setup({ nonce = 6, slot = SLOT, expiry = SLOT + 1000, stage = 'paused', change = () => {} } = {}) {
  const commitment = '0x' + randomBytes(32).toString('hex'), vault = vaultAddress(commitment, profile);
  const job = Keypair.generate().publicKey.toBase58();
  const reviewed = { version: 3, commitment, vault, initialized: true, nonce: '5', asset: 'SOL', to: RELAYER, amount: '2000000',
    expiry: String(expiry), account: RELAYER, kind: 'migration-fee', profile };
  const h = digest(reviewed, profile), data = Buffer.alloc(JOB_BYTES);
  data.write('STRMv001', 0, 'latin1'); payer.publicKey.toBuffer().copy(data, 49);
  Buffer.from(getBytes(h.request)).copy(data, 81); Buffer.from(getBytes(h.context)).copy(data, 166);
  const buffer = { data: [data.toString('base64'), 'base64'], executable: false, lamports: RENT[JOB_BYTES], owner: profile.program, rentEpoch: 0, space: JOB_BYTES };
  const accounts = { [RELAYER]: wallet(23000000), [vault]: vaultAccount({ commitment, nonce }), [job]: buffer };
  const journal = { version: 3, id: 'a'.repeat(32), bundle: 'b'.repeat(32), job, reviewed, done: [{ signature: 'x', index: 0, kind: 'open' }],
    pending: { raw: 'AAAA', signature: 'old', lastHeight: 1, index: 1 }, stage, error: 'Vault changed. Check existing transaction receipts.' };
  const encoded = buffer.data[0];
  change({ accounts, journal, buffer, data });
  if (buffer.data[0] === encoded) buffer.data[0] = data.toString('base64'); // byte edits; a replaced value stays
  const sent = [], slots = [];
  const extra = {
    getSlot: params => { slots.push(params[0]?.commitment); return slot; },
    getLatestBlockhash: () => ({ value: { blockhash: 'FQg7TEJUn6to5uxePuHBvSq6QGzXnyeTeg6sZh2d6QfB', lastValidBlockHeight: 10 } }),
    getSignatureStatuses: () => ({ value: [sent.length ? { confirmationStatus: 'finalized', err: null } : null] }),
    getTransaction: () => sent.length ? { meta: { err: null, fee: FEE, preBalances: [23000000, RENT[JOB_BYTES], 1], postBalances: [23000000 + RENT[JOB_BYTES] - FEE, 0, 1] },
      transaction: { message: { accountKeys: [RELAYER, job, profile.program] } } } : null,
  };
  const rpc = fakeRpc(accounts, { slot, extra });
  const emit = async raw => { sent.push(raw); delete accounts[job]; return { ok: true }; };
  return { rpc, emit, sent, slots, journal, job, accounts, vault };
}
const args = (s, more = {}) => ({ rpc: s.rpc, journal: s.journal, relayer: RELAYER, profile, ...more });

test('a buffer whose vault counter moved past the approval is reported as closable, from finalized data only', async () => {
  const s = setup();
  const report = await inspectBuffer(args(s));
  assert.equal(report.job, s.job); assert.equal(report.rentLamports, RENT[JOB_BYTES]);
  assert.match(report.reason, /counter 6 is past this approval's 5/);
  assert.equal(report.feeAccountLamports, 23000000);
  assert(s.rpc.levels.every(level => level === 'finalized'), 'every account read is finalized');
  assert(s.slots.every(level => level === 'finalized'));
  assert.equal(s.sent.length, 0, 'inspection sends nothing');
});

test('refuses a node on another Solana network', async () => {
  const s = setup();
  const rpc = async (method, params) => method === 'getGenesisHash' ? 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' : s.rpc(method, params);
  await assert.rejects(inspectBuffer({ ...args(s), rpc }), /network/);
});

test('after an earlier close was sent, a missing buffer names that signature', async () => {
  const s = setup({ change: c => { delete c.accounts[c.journal.job]; c.journal.bufferClose = { signature: 'earlierSig', startedAt: 1 }; } });
  await assert.rejects(inspectBuffer(args(s)), /earlierSig/);
});

test('a buffer whose approval expired is reported as closable', async () => {
  const s = setup({ nonce: 5, slot: SLOT + 1001 });
  assert.match((await inspectBuffer(args(s))).reason, /expired/);
});

test('refuses when the withdrawal could still finish, or anything does not match', async () => {
  const cases = [
    [{ nonce: 5, slot: SLOT + 1000 }, /could still finish/],
    [{ change: c => { delete c.accounts[c.journal.job]; } }, /No open proof buffer/],
    [{ change: ({ data }) => { Keypair.generate().publicKey.toBuffer().copy(data, 49); } }, /does not match/],
    [{ change: ({ data }) => { data[81] ^= 1; } }, /does not match/],
    [{ change: ({ data }) => { data[166] ^= 1; } }, /does not match/],
    [{ change: ({ data }) => { data.write('STRMv002', 0, 'latin1'); } }, /does not match/],
    [{ change: ({ buffer }) => { buffer.owner = '11111111111111111111111111111111'; } }, /does not match/],
    [{ change: ({ buffer, data }) => { buffer.data[0] = data.subarray(0, 218).toString('base64'); buffer.space = 218; } }, /does not match/],
    [{ stage: 'paying-fee' }, /paused/],
    [{ stage: 'complete' }, /paused/],
    [{ change: ({ journal }) => { journal.reviewed.account = Keypair.generate().publicKey.toBase58(); } }, /fee account/],
    [{ change: ({ accounts, journal }) => { delete accounts[journal.reviewed.vault]; } }, /vault/],
  ];
  for (const [options, pattern] of cases) {
    const s = setup(options);
    await assert.rejects(inspectBuffer(args(s)), pattern, String(pattern));
    assert.equal(s.sent.length, 0);
  }
});

test('closing signs only closeJob with the fee account, checks the refund and records it in the journal', async () => {
  const s = setup(), saved = [];
  const result = await closeBuffer(args(s, { emit: s.emit, payerKey: payerKey(), save: j => saved.push(structuredClone(j)), pause: async () => {} }));
  assert.equal(s.sent.length, 1);
  const raw = Buffer.from(s.sent[0], 'base64');
  assert.equal(raw[0], 0x81, 'same transaction format the service sends');
  assert(raw.includes(payer.publicKey.toBuffer()) && raw.includes(Buffer.from(Keypair.generate().publicKey.toBuffer())) === false);
  assert.equal(result.refundLamports, RENT[JOB_BYTES] - FEE);
  // First save: before sending, the old pending transaction is dropped so a resume cannot misread it.
  assert.equal(saved[0].pending, null); assert.equal(saved[0].stage, 'paused'); assert.ok(saved[0].bufferClose.signature);
  assert.equal(saved.at(-1).bufferClosed.lamports, RENT[JOB_BYTES]);
  assert.equal(saved.at(-1).bufferClosed.signature, result.signature);
  assert.equal(saved.at(-1).stage, 'paused', 'stage names stay those the app knows');
  assert(!s.rpc.calls.includes('sendTransaction'));
});

test('a refund that differs from the buffer rent is reported, not recorded as closed', async () => {
  const s = setup(), saved = [];
  const original = s.rpc;
  const rpc = async (method, params) => {
    const value = await original(method, params);
    if (method === 'getTransaction' && value) value.meta.postBalances[0] -= 1;
    return value;
  };
  rpc.levels = original.levels;
  await assert.rejects(closeBuffer({ ...args(s), rpc, emit: s.emit, payerKey: payerKey(), save: j => saved.push(structuredClone(j)), pause: async () => {} }),
    /refund/);
  assert(!saved.some(j => j.bufferClosed));
});

test('closing refuses a key that is not the fee account, and anything inspection refuses', async () => {
  const s = setup();
  const other = Keypair.generate();
  await assert.rejects(closeBuffer(args(s, { emit: s.emit, save: () => {}, payerKey: { address: other.publicKey.toBase58(), secret: other.secretKey.slice(0, 32), destroy() {} } })), /fee account/);
  const alive = setup({ nonce: 5 });
  await assert.rejects(closeBuffer(args(alive, { emit: alive.emit, save: () => {}, payerKey: payerKey() })), /could still finish/);
  assert.equal(s.sent.length + alive.sent.length, 0);
});
