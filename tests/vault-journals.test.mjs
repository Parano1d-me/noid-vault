import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { vaultJournals } from '../independent-exit/vault-journals.mjs';
import { writeJournal } from '../independent-exit/journal.mjs';

const sample = (mode, nonce = '1') => ({ reviewed: { kind: { current: 'reimbursed', legacy: 'legacy-reimbursed', solana: 'solana', native: 'native' }[mode], mode, vault: `${mode}-vault`, nonce }, journal: { proof: 'test only' } });
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-vault-journals-'));
  t.after(async () => { assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep)); await fs.rm(dir, { recursive: true, force: true }); });
  return { dir, root: randomBytes(32), store: vaultJournals({ dir }), file: mode => path.join(dir, mode ? `withdrawal-${mode}.json` : 'withdrawal.json') };
}

test('each vault can remain unfinished independently; removal affects only that vault', async t => {
  const { store, root } = await fixture(t);
  assert.equal(await store.pendingAny(root), false);
  for (const mode of ['current', 'legacy', 'solana', 'native']) await store.write(mode, root, sample(mode), { create: true });
  for (const mode of ['current', 'legacy', 'solana', 'native']) {
    assert.equal(await store.pending(mode, root), true);
    assert.deepEqual(await store.read(mode, root), sample(mode));
    await assert.rejects(store.write(mode, root, sample(mode, '2'), { create: true }), { code: 'EEXIST' });
  }
  await store.remove('solana', root);
  assert.equal(await store.pending('solana', root), false);
  for (const mode of ['current', 'legacy', 'native']) assert.equal(await store.pending(mode, root), true);
  assert.equal(await store.pendingAny(root), true);
});

test('legacy journal is authenticated and migrated to its own vault before another is allowed', async t => {
  const { store, root, file } = await fixture(t);
  await writeJournal(file(), root, sample('solana'), { create: true });
  const original = await fs.readFile(file());
  assert.equal(await store.pending('current', root), false);
  assert.deepEqual(await fs.readFile(file('solana')), original);
  await assert.rejects(fs.access(file()), { code: 'ENOENT' });
  assert.equal(await store.pending('solana', root), true);
  await assert.rejects(store.write('solana', root, sample('solana', '2'), { create: true }), { code: 'EEXIST' });
});

test('wrong root and corrupted or unclassifiable legacy journal fail closed without migration', async t => {
  const { store, root, file } = await fixture(t);
  await writeJournal(file(), root, sample('current'), { create: true });
  const original = await fs.readFile(file());
  await assert.rejects(store.pending('solana', randomBytes(32)), /authentication/);
  assert.deepEqual(await fs.readFile(file()), original);
  await fs.writeFile(file(), '{bad');
  await assert.rejects(store.write('solana', root, sample('solana'), { create: true }));
  await assert.rejects(fs.access(file('solana')), { code: 'ENOENT' });
  await fs.unlink(file());
  await writeJournal(file(), root, { reviewed: { kind: 'unknown', mode: 'current', vault: 'test' } }, { create: true });
  await assert.rejects(store.pendingAny(root), /Unknown withdrawal journal vault/);
  assert.equal((await fs.readdir(path.dirname(file()))).length, 1);
});

test('interrupted migration with identical files is completed; conflicting journals are both kept', async t => {
  const { store, root, file } = await fixture(t);
  await writeJournal(file(), root, sample('legacy'), { create: true });
  await fs.link(file(), file('legacy'));
  assert.equal(await store.pending('legacy', root), true);
  await assert.rejects(fs.access(file()), { code: 'ENOENT' });
  await writeJournal(file(), root, sample('legacy', '2'), { create: true });
  const before = await Promise.all([fs.readFile(file()), fs.readFile(file('legacy'))]);
  await assert.rejects(store.pending('solana', root), /Conflicting unfinished withdrawals/);
  assert.deepEqual(await Promise.all([fs.readFile(file()), fs.readFile(file('legacy'))]), before);
});

test('wrong-root, misplaced and corrupted per-vault journals cannot be removed or overwritten', async t => {
  const { store, root, file } = await fixture(t);
  await store.write('current', root, sample('current'), { create: true });
  const before = await fs.readFile(file('current'));
  const wrong = randomBytes(32);
  await assert.rejects(store.remove('current', wrong), /authentication/);
  await assert.rejects(store.write('current', wrong, sample('current', '2')), /authentication/);
  assert.deepEqual(await fs.readFile(file('current')), before);
  await fs.copyFile(file('current'), file('solana'));
  await assert.rejects(store.pending('solana', root), /another vault/);
  await assert.rejects(store.remove('solana', root), /another vault/);
  await assert.rejects(store.write('current', root, sample('legacy')), /another vault/);
  await fs.writeFile(file('solana'), '{}');
  await assert.rejects(store.pendingAny(root), /Invalid withdrawal journal/);
});

test('concurrent requests cannot bypass one-vault exclusivity and failures release the queue', async t => {
  const { store, root } = await fixture(t);
  const results = await Promise.allSettled([1, 2, 3].map(n => store.write('solana', root, sample('solana', String(n)), { create: true })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  await store.write('current', root, sample('current'), { create: true });
  const updated = sample('current'); updated.txid = 'confirmed transaction hint';
  await store.write('current', root, updated);
  assert.deepEqual(await store.read('current', root), updated);
  await assert.rejects(store.pending('../outside', root), /Unknown withdrawal vault/);
});
