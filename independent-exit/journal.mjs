// Encrypt and authenticate signed, broadcastable transactions under the wallet root.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, timingSafeEqual, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

function derive(root, purpose) {
  if (!(root instanceof Uint8Array) || root.length !== 32) throw Error('Invalid vault root');
  return Buffer.from(hkdfSync('sha256', root, 'NOID Reserve', purpose, 32));
}
function tag(root, body) {
  const key = derive(root, 'Base independent exit journal v1');
  try { return createHmac('sha256', key).update(body).digest(); }
  finally { key.fill(0); }
}

async function createDurable(file, content) {
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
}

export async function readJournal(file, root) {
  const envelope = JSON.parse(await fs.readFile(file, 'utf8'));
  if (envelope.version === 1 && typeof envelope.body === 'string' && /^[0-9a-f]{64}$/.test(envelope.mac)) {
    const expected = tag(root, envelope.body), actual = Buffer.from(envelope.mac, 'hex');
    if (!timingSafeEqual(expected, actual)) throw Error('Withdrawal journal authentication failed');
    return JSON.parse(envelope.body);
  }
  if (envelope.version !== 2 || !/^[0-9a-f]{24}$/.test(envelope.nonce) || !/^[0-9a-f]{32}$/.test(envelope.tag) ||
      typeof envelope.ciphertext !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(envelope.ciphertext)) throw Error('Invalid withdrawal journal');
  const key = derive(root, 'NOID independent transaction journal encryption v2');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'hex'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'hex'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'hex')), decipher.final()]);
    try { return JSON.parse(plaintext.toString('utf8')); } finally { plaintext.fill(0); }
  } catch { throw Error('Withdrawal journal authentication failed'); }
  finally { key.fill(0); }
}

export async function writeJournal(file, root, journal, { create = false } = {}) {
  const key = derive(root, 'NOID independent transaction journal encryption v2'), nonce = randomBytes(12);
  let content;
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(journal), 'utf8'), cipher.final()]);
    content = JSON.stringify({ version: 2, nonce: nonce.toString('hex'), tag: cipher.getAuthTag().toString('hex'), ciphertext: ciphertext.toString('hex') });
  } finally { key.fill(0); }
  if (create) {
    await createDurable(file, content);
    return;
  }
  // Require an authenticated existing journal before replacing it.
  await readJournal(file, root);
  const temp = path.join(path.dirname(file), `.noid-journal-${randomBytes(16).toString('hex')}.tmp`);
  try {
    await createDurable(temp, content);
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}
