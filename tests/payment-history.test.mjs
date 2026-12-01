import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { paymentHistory } from '../independent-exit/payment-history.mjs';
import { vaultJournals } from '../independent-exit/vault-journals.mjs';

const sample = (mode, asset = mode === 'current' ? 'ETH' : mode === 'solana' ? 'SOL' : 'NOID') => ({
  reviewed: { kind: { current: 'reimbursed', solana: 'solana', native: 'native' }[mode], mode,
    vault: `${mode}-vault`, asset, amount: '1000000', to: 'recipient', recipient: 'native-recipient',
    feeWei: '1000', feeLamports: '2000', fee: 3000, approvals: ['PROOF-MATERIAL-MUST-NOT-BE-SAVED'] },
  journal: { txid: 'ab'.repeat(32), secretProof: 'PRIVATE-PROOF' },
});

test('Base stage hashes survive confirmation and restart; old rows can be enriched without changing payment outcome', async t => {
  const { dir, root, history, journals } = await fixture(t), envelope = sample('current');
  const transactions = Array.from({ length: 7 }, (_, i) => '0x' + String(i + 1).padStart(64, '0'));
  await journals.write('current', root, envelope, { create: true });
  envelope.txid = transactions.at(-1); envelope.transactions = transactions;
  await journals.write('current', root, envelope);
  await journals.remove('current', root, { status: 'confirmed', txid: envelope.txid });
  let [entry] = await paymentHistory({ dir }).list(root, 'current', 'current-vault');
  assert.deepEqual(entry.transactions, transactions); assert.equal(entry.status, 'confirmed');
  assert.deepEqual(await history.attachStages(root, 'current', 'current-vault', entry.id, ['bad']), transactions);
  await assert.rejects(history.attachStages(root, 'current', 'another-vault', entry.id, transactions));
  const older = sample('current'); await journals.write('current', root, older, { create: true });
  older.txid = transactions.at(-1); await journals.write('current', root, older);
  await journals.remove('current', root, { status: 'confirmed', txid: older.txid });
  await history.attachStages(root, 'current', 'current-vault', older.history.id, transactions);
  entry = (await history.list(root, 'current', 'current-vault')).find(row => row.id === older.history.id);
  assert.equal(entry.status, 'confirmed'); assert.deepEqual(entry.transactions, transactions);
});

test('incoming rows persist separately, replay without duplicates and cannot overwrite a withdrawal', async t => {
  const { dir, root, history, journals } = await fixture(t), envelope = sample('native');
  await journals.write('native', root, envelope, { create: true });
  const row = { id: 'incoming-' + 'ab'.repeat(32), mode: 'native', vault: 'native-vault', direction: 'incoming',
    status: 'received', amount: '1000', asset: 'NOID', sender: null, recipient: 'native-vault', startedAt: '2026-11-17T01:00:00Z', sequence: 1 };
  await history.importIncoming(root, 'native', 'native-vault', [row]);
  await history.importIncoming(root, 'native', 'native-vault', [row]);
  const restored = await paymentHistory({ dir }).list(root, 'native', 'native-vault');
  assert.equal(restored.length, 2); assert.equal(restored.find(x => x.id === envelope.history.id).status, 'pending');
  assert.throws(() => history.importIncoming(root, 'native', 'native-vault', [{ ...row, id: envelope.history.id }]));
  assert.throws(() => history.importIncoming(root, 'native', 'other-vault', [row]));
});
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-history-'));
  t.after(async () => { assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep)); await fs.rm(dir, { recursive: true, force: true }); });
  const root = randomBytes(32), history = paymentHistory({ dir });
  return { dir, root, history, journals: vaultJournals({ dir, history }) };
}

test('all supported coins persist pending then confirmed summaries across reopening without proofs', async t => {
  const { dir, root, history, journals } = await fixture(t);
  for (const [mode, asset] of [['current', 'ETH'], ['current', 'USDC'], ['solana', 'SOL'], ['solana', 'USDC'], ['native', 'NOID']]) {
    const envelope = sample(mode, asset);
    await journals.write(mode, root, envelope, { create: true });
    assert.equal((await history.list(root, mode, `${mode}-vault`)).find(item => item.id === envelope.history.id).status, 'pending');
    await journals.remove(mode, root, { status: 'confirmed', txid: 'confirmed-transaction' });
    const entry = (await paymentHistory({ dir }).list(root, mode, `${mode}-vault`)).find(item => item.id === envelope.history.id);
    assert.equal(entry.status, 'confirmed'); assert.equal(entry.asset, asset); assert.equal(entry.txid, 'confirmed-transaction');
    assert.equal(entry.fee.status, 'paid'); assert.equal(JSON.stringify(entry).includes('PROOF'), false);
    assert.equal(entry.recipient, mode === 'native' ? 'native-recipient' : 'recipient');
  }
  const file = (await fs.readdir(dir)).find(name => name.startsWith('payment-history-'));
  const encrypted = await fs.readFile(path.join(dir, file), 'utf8');
  assert.equal(JSON.parse(encrypted).version, 2); assert.equal(encrypted.includes('recipient'), false);
});

test('recovery codes, networks and vault addresses cannot mix history; old journals are not backfilled', async t => {
  const { root, history, journals } = await fixture(t), envelope = sample('current');
  await journals.write('current', root, envelope, { create: true });
  assert.equal((await history.list(root, 'current', 'current-vault')).length, 1);
  assert.deepEqual(await history.list(randomBytes(32), 'current', 'current-vault'), []);
  assert.deepEqual(await history.list(root, 'solana', 'current-vault'), []);
  assert.deepEqual(await history.list(root, 'current', 'another-vault'), []);
  await history.record('native', root, sample('native'), { status: 'confirmed' });
  assert.deepEqual(await history.list(root, 'native', 'native-vault'), []);
});

test('retries update one row and terminal outcomes are not downgraded by interrupted cleanup', async t => {
  const { root, history, journals } = await fixture(t), envelope = sample('solana');
  await journals.write('solana', root, envelope, { create: true });
  await history.record('solana', root, envelope, { status: 'confirmed', txid: 'payment', feeStatus: 'uncollected' });
  await history.record('solana', root, envelope);
  const records = await history.list(root, 'solana', 'solana-vault');
  assert.equal(records.length, 1); assert.equal(records[0].status, 'confirmed'); assert.equal(records[0].fee.status, 'uncollected');
  await journals.remove('solana', root, { status: 'confirmed', txid: 'payment', feeStatus: 'uncollected' });
});

test('expired and unknown resolutions never claim the recipient was paid', async t => {
  const { root, history, journals } = await fixture(t);
  for (const status of ['expired', 'unknown']) {
    const envelope = sample('current'); await journals.write('current', root, envelope, { create: true });
    await journals.remove('current', root, { status });
    assert.equal((await history.list(root, 'current', 'current-vault')).find(item => item.id === envelope.history.id).status, status);
  }
});

test('history write failure retains the recovery journal and can be repaired before retry', async t => {
  const { dir, root, history, journals } = await fixture(t), envelope = sample('native');
  await journals.write('native', root, envelope, { create: true });
  const broken = vaultJournals({ dir, history: { record: async () => { throw Error('Disk unavailable'); } } });
  await assert.rejects(broken.remove('native', root, { status: 'confirmed' }), /Disk unavailable/);
  assert.equal(await journals.pending('native', root), true);
  await journals.remove('native', root, { status: 'confirmed', txid: 'verified' });
  assert.equal((await history.list(root, 'native', 'native-vault'))[0].status, 'confirmed');
});

test('corrupt encrypted history is never replaced with an empty file or used to clear a journal', async t => {
  const { dir, root, history, journals } = await fixture(t), envelope = sample('current');
  await journals.write('current', root, envelope, { create: true });
  const file = path.join(dir, (await fs.readdir(dir)).find(name => name.startsWith('payment-history-')));
  const content = JSON.parse(await fs.readFile(file, 'utf8')); content.tag = '00'.repeat(16);
  await fs.writeFile(file, JSON.stringify(content));
  await assert.rejects(history.list(root, 'current', 'current-vault'), /authentication failed/);
  await assert.rejects(journals.remove('current', root, { status: 'confirmed' }), /authentication failed/);
  assert.equal(await journals.pending('current', root), true);
});

test('concurrent histories for separate networks retain both entries', async t => {
  const { root, history, journals } = await fixture(t);
  await Promise.all(['current', 'solana', 'native'].map(mode => journals.write(mode, root, sample(mode), { create: true })));
  for (const mode of ['current', 'solana', 'native']) assert.equal((await history.list(root, mode, `${mode}-vault`)).length, 1);
});

// FeeReserveV2 vault ('v2'): its own journal and history, and a refused payout is recorded as such.
test('a v2 Base withdrawal whose recipient refused the payment is recorded as payoutFailed with the fee paid', async t => {
  const { root, history, journals } = await fixture(t);
  const envelope = sample('current'); envelope.reviewed.mode = 'v2'; envelope.reviewed.vault = 'v2-vault';
  await journals.write('v2', root, envelope, { create: true });
  assert.equal(await journals.pending('current', root), false);
  await journals.remove('v2', root, { status: 'payoutFailed', txid: '0x' + 'cd'.repeat(32) });
  const [entry] = await history.list(root, 'v2', 'v2-vault');
  assert.equal(entry.status, 'payoutFailed'); assert.equal(entry.fee.status, 'paid'); assert.equal(entry.fee.asset, 'ETH');
  assert.deepEqual(await history.list(root, 'current', 'v2-vault'), []);
});
