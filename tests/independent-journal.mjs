import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHmac, hkdfSync } from 'node:crypto';
import { readJournal, writeJournal } from '../independent-exit/journal.mjs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-journal-test-'));
const file = path.join(dir, 'journal.json');
const root = crypto.getRandomValues(new Uint8Array(32));
try {
  const first = { reviewed: { to: 'synthetic' }, transactions: [{ raw: 'test' }] };
  await writeJournal(file, root, first, { create: true });
  assert(!((await fs.readFile(file, 'utf8')).includes('synthetic')));
  assert.deepEqual(await readJournal(file, root), first);
  await assert.rejects(writeJournal(file, root, first, { create: true }), { code: 'EEXIST' });
  await assert.rejects(readJournal(file, crypto.getRandomValues(new Uint8Array(32))), /authentication/);
  const updated = { ...first, confirmed: 1 };
  await writeJournal(file, root, updated);
  assert.deepEqual(await readJournal(file, root), updated);
  const tampered = JSON.parse(await fs.readFile(file, 'utf8'));
  tampered.ciphertext = (tampered.ciphertext[0] === '0' ? '1' : '0') + tampered.ciphertext.slice(1);
  await fs.writeFile(file, JSON.stringify(tampered));
  await assert.rejects(readJournal(file, root), /authentication/);
  await assert.rejects(writeJournal(file, root, first), /authentication/);
  const body = JSON.stringify(first);
  const oldKey = Buffer.from(hkdfSync('sha256', root, 'NOID Reserve', 'Base independent exit journal v1', 32));
  const mac = createHmac('sha256', oldKey).update(body).digest('hex'); oldKey.fill(0);
  await fs.writeFile(file, JSON.stringify({ version: 1, body, mac }));
  assert.deepEqual(await readJournal(file, root), first);
  await writeJournal(file, root, updated);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).version, 2);
  console.log('PASS journal authentication, overwrite protection, and corruption checks');
} finally {
  root.fill(0);
  await fs.rm(dir, { recursive: true, force: true });
}
