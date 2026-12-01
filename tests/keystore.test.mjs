import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { keystore } from '../independent-exit/keystore.mjs';

// Stand-ins for Electron safeStorage. `plain` adds nothing, so the file shows what the
// password layer alone leaves on disk. `account` behaves like one Windows account.
const plain = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text, 'utf8'), decryptString: data => data.toString('utf8') };
const account = key => ({
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(text, 'utf8').map(byte => byte ^ key),
  decryptString(data) {
    const text = Buffer.from(data).map(byte => byte ^ key).toString('utf8');
    if (!text.startsWith('{')) throw Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
    return text;
  },
});
const password = 'correct horse 42';

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-keystore-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const clock = { now: 1_000_000 };
  return { dir, clock, root: randomBytes(32), store: keystore({ dir, safeStorage: plain, now: () => clock.now, ...options }) };
}

test('the stored recovery root comes back with the right password', async t => {
  const { store, root } = await fixture(t);
  assert.equal(await store.exists(), false);
  await store.save(root, password);
  assert.equal(await store.exists(), true);
  const opened = await store.unlock(password);
  assert.ok(opened instanceof Uint8Array && opened.length === 32);
  assert.deepEqual(Buffer.from(opened), Buffer.from(root));
});

test('the file holds no readable root, even without the Windows layer', async t => {
  const { store, root, dir } = await fixture(t);
  await store.save(root, password);
  for (const name of await fs.readdir(dir)) {
    const content = await fs.readFile(path.join(dir, name));
    assert.equal(content.includes(root), false, name);
    assert.equal(content.includes(root.toString('hex')), false, name);
    assert.equal(content.includes(root.toString('base64')), false, name);
    assert.equal(content.includes(password), false, name);
  }
});

test('a wrong password is refused and tells nothing about the content', async t => {
  const { store, root } = await fixture(t);
  await store.save(root, password);
  await assert.rejects(store.unlock('correct horse 43'), error => {
    assert.match(error.message, /^Wrong password\./);
    assert.equal(error.message.includes(root.toString('hex')), false);
    return true;
  });
});

test('a changed file is refused with the same message as a wrong password', async t => {
  const { store, root, dir } = await fixture(t);
  await store.save(root, password);
  const file = path.join(dir, 'recovery.bin');
  const envelope = JSON.parse(await fs.readFile(file, 'utf8'));
  for (const field of ['salt', 'nonce', 'tag', 'ciphertext']) {
    const flipped = { ...envelope, [field]: (envelope[field][0] === '0' ? '1' : '0') + envelope[field].slice(1) };
    await fs.writeFile(file, JSON.stringify(flipped));
    await assert.rejects(store.unlock(password), /^Error: Wrong password\./, field);
    await fs.rm(path.join(dir, 'recovery-attempts.json'), { force: true });
  }
  await fs.writeFile(file, JSON.stringify({ ...envelope, version: 2 }));
  await assert.rejects(store.unlock(password), /cannot be read/);
  await fs.writeFile(file, 'not a keystore');
  await assert.rejects(store.unlock(password), /cannot be read/);
  await fs.writeFile(file, JSON.stringify(envelope));
  assert.deepEqual(Buffer.from(await store.unlock(password)), Buffer.from(root));
});

test('the file goes through the system layer and does not open when that layer refuses', async t => {
  const { dir, root } = await fixture(t);
  const mine = keystore({ dir, safeStorage: account(0x5a) });
  await mine.save(root, password);
  const content = await fs.readFile(path.join(dir, 'recovery.bin'), 'utf8');
  assert.throws(() => JSON.parse(content));
  await assert.rejects(keystore({ dir, safeStorage: account(0x33) }).unlock(password), /cannot be read/);
  assert.deepEqual(Buffer.from(await mine.unlock(password)), Buffer.from(root));
});

test('nothing is stored when Windows protection is not available', async t => {
  const { dir, root } = await fixture(t);
  const store = keystore({ dir, safeStorage: { ...plain, isEncryptionAvailable: () => false } });
  await assert.rejects(store.save(root, password), /cannot protect/);
  assert.deepEqual(await fs.readdir(dir), []);
  // A file written earlier is not opened either.
  await keystore({ dir, safeStorage: plain }).save(root, password);
  await assert.rejects(store.unlock(password), /cannot protect/);
});

test('save refuses a weak password, a bad root and a second store', async t => {
  const { store, root, dir } = await fixture(t);
  await assert.rejects(store.save(root, 'elevenchars'), /at least 12 characters/);
  await assert.rejects(store.save(root.subarray(0, 31), password), /Invalid vault root/);
  await assert.rejects(store.save(Buffer.alloc(32), password), /Invalid vault root/);
  assert.deepEqual(await fs.readdir(dir), []);
  await store.save(root, password);
  await assert.rejects(store.save(randomBytes(32), password), /already stored/);
  assert.deepEqual(Buffer.from(await store.unlock(password)), Buffer.from(root));
});

test('a root zeroed by the caller while it is being stored is still stored whole', async t => {
  const { store, root } = await fixture(t);
  const expected = Buffer.from(root), saving = store.save(root, password);
  root.fill(0);
  await saving;
  assert.deepEqual(Buffer.from(await store.unlock(password)), expected);
});

test('a password far too long counts as a wrong one', async t => {
  const { store, root } = await fixture(t);
  await store.save(root, password);
  await assert.rejects(store.unlock(password + 'x'.repeat(2000)), /^Error: Wrong password./);
  await assert.rejects(store.unlock(undefined), /^Error: Too many wrong attempts/);
});

test('wrong attempts wait longer each time, also after a restart', async t => {
  const { store, root, dir, clock } = await fixture(t);
  await store.save(root, password);
  const waits = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    await assert.rejects(store.unlock('wrong password'), /^Error: Wrong password\./);
    // The right password does not help while the wait runs, even in a new process.
    const restarted = keystore({ dir, safeStorage: plain, now: () => clock.now });
    const refusal = await restarted.unlock(password).catch(error => error.message);
    assert.match(refusal, /^Too many wrong attempts\. Try again in \d+ (seconds|minutes?)\.$/);
    waits.push(await restarted.waitSeconds());
    clock.now += waits.at(-1) * 1000;
  }
  assert.deepEqual(waits, [2, 4, 8, 16]);
  assert.deepEqual(Buffer.from(await store.unlock(password)), Buffer.from(root));
  // A good unlock clears the count.
  await assert.rejects(store.unlock('wrong password'), /^Error: Wrong password\./);
  assert.equal(await store.waitSeconds(), 2);
});

test('the wait stops growing at fifteen minutes', async t => {
  const { store, root, dir, clock } = await fixture(t);
  await store.save(root, password);
  await fs.writeFile(path.join(dir, 'recovery-attempts.json'), JSON.stringify({ failures: 40, until: clock.now }));
  await assert.rejects(store.unlock('wrong password'), /^Error: Wrong password\./);
  assert.equal(await store.waitSeconds(), 900);
});

test('forget removes the stored file and the attempt count', async t => {
  const { store, root, dir } = await fixture(t);
  await store.save(root, password);
  await assert.rejects(store.unlock('wrong password'), /^Error: Wrong password\./);
  await store.forget();
  assert.deepEqual(await fs.readdir(dir), []);
  assert.equal(await store.exists(), false);
  await assert.rejects(store.unlock(password), /No recovery code is stored/);
  await store.forget();
});

// ---- Passkey store: the key comes from a passkey (WebAuthn PRF), not from a password. ----
const passkeyParts = () => ({ credential: randomBytes(64), salt: randomBytes(32), prf: randomBytes(32) });
const NOT_OPEN = /^Error: This passkey does not open the recovery code stored on this computer\./;

test('the stored recovery root comes back with the key of the passkey', async t => {
  const { store, root } = await fixture(t), parts = passkeyParts();
  assert.equal(await store.kind(), null);
  await store.savePasskey(root, parts);
  assert.equal(await store.exists(), true);
  assert.equal(await store.kind(), 'passkey');
  // What the window needs to ask the passkey: no secret in it.
  const asked = await store.passkey();
  assert.deepEqual(Object.keys(asked).sort(), ['credential', 'salt']);
  assert.deepEqual(Buffer.from(asked.credential), parts.credential);
  assert.deepEqual(Buffer.from(asked.salt), parts.salt);
  const opened = await store.unlockPasskey(parts.prf);
  assert.ok(opened instanceof Uint8Array && opened.length === 32);
  assert.deepEqual(Buffer.from(opened), Buffer.from(root));
});

test('the passkey file holds no readable root and no key, even without the Windows layer', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  await store.savePasskey(root, parts);
  for (const name of await fs.readdir(dir)) {
    const content = await fs.readFile(path.join(dir, name));
    for (const secret of [root, parts.prf]) for (const form of [secret, secret.toString('hex'), secret.toString('base64')])
      assert.equal(content.includes(form), false, name);
  }
});

test('another key is refused, without a wait: there is nothing to guess', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  await store.savePasskey(root, parts);
  const sameBytes = Uint8Array.from(parts.prf).buffer;
  for (const wrong of [randomBytes(32), randomBytes(31), Buffer.alloc(32), parts.prf.toString('hex'), undefined, sameBytes, new DataView(sameBytes), new Uint16Array(sameBytes), [...parts.prf]])
    await assert.rejects(store.unlockPasskey(wrong), error => {
      assert.match(String(error), NOT_OPEN);
      assert.equal(error.message.includes(root.toString('hex')), false);
      return true;
    });
  assert.deepEqual(await fs.readdir(dir), ['recovery.bin']);
  assert.equal(await store.waitSeconds(), 0);
  assert.deepEqual(Buffer.from(await store.unlockPasskey(parts.prf)), Buffer.from(root));
});

test('a changed passkey file is refused, also when only the passkey id or the salt changed', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  await store.savePasskey(root, parts);
  const file = path.join(dir, 'recovery.bin');
  const envelope = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(envelope).sort(), ['ciphertext', 'credential', 'nonce', 'salt', 'tag', 'version']);
  for (const field of ['credential', 'salt', 'nonce', 'tag', 'ciphertext']) {
    const flipped = { ...envelope, [field]: (envelope[field][0] === '0' ? '1' : '0') + envelope[field].slice(1) };
    await fs.writeFile(file, JSON.stringify(flipped));
    await assert.rejects(store.unlockPasskey(parts.prf), NOT_OPEN, field);
  }
  for (const broken of [{ ...envelope, version: 3 }, { ...envelope, credential: '' }, { ...envelope, credential: 'zz' }, { ...envelope, salt: envelope.salt.slice(2) }, { ...envelope, credential: 'ab'.repeat(1024) }]) {
    await fs.writeFile(file, JSON.stringify(broken));
    await assert.rejects(store.unlockPasskey(parts.prf), /cannot be read/);
    await assert.rejects(store.passkey(), /cannot be read/);
    await assert.rejects(store.kind(), /cannot be read/);
  }
  await fs.writeFile(file, JSON.stringify(envelope));
  assert.deepEqual(Buffer.from(await store.unlockPasskey(parts.prf)), Buffer.from(root));
});

test('a passkey store never opens with a password, and a password store never with a passkey', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  await store.savePasskey(root, parts);
  await assert.rejects(store.unlock(password), /^Error: This computer opens the vault with a passkey, not a password\./);
  // Not counted as a wrong password: there is no password to guess here.
  assert.deepEqual(await fs.readdir(dir), ['recovery.bin']);
  await assert.rejects(store.save(root, password), /already stored/);
  await store.forget();

  await store.save(root, password);
  assert.equal(await store.kind(), 'password');
  await assert.rejects(store.unlockPasskey(parts.prf), /^Error: This computer opens the vault with the app password, not a passkey\./);
  await assert.rejects(store.passkey(), /^Error: This computer opens the vault with the app password, not a passkey\./);
  await assert.rejects(store.savePasskey(root, parts), /already stored/);
  assert.deepEqual(Buffer.from(await store.unlock(password)), Buffer.from(root));
});

test('savePasskey refuses a bad root, a bad key and bad passkey details, and writes nothing', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  await assert.rejects(store.savePasskey(root.subarray(0, 31), parts), /Invalid vault root/);
  await assert.rejects(store.savePasskey(Buffer.alloc(32), parts), /Invalid vault root/);
  for (const bad of [{ ...parts, prf: randomBytes(31) }, { ...parts, prf: Buffer.alloc(32) }, { ...parts, prf: parts.prf.toString('hex') }, { ...parts, salt: randomBytes(16) },
    { ...parts, credential: Buffer.alloc(0) }, { ...parts, credential: randomBytes(1024) }, { ...parts, credential: 'abcd' }, {}, undefined, null,
    { ...parts, prf: Uint8Array.from(parts.prf).buffer }, { ...parts, prf: new Uint16Array(16).fill(7) }, { ...parts, salt: new DataView(new ArrayBuffer(32)) }, { ...parts, credential: [1, 2, 3] }])
    await assert.rejects(store.savePasskey(root, bad), /^Error: The passkey did not give a usable key/);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('the passkey file goes through the system layer too', async t => {
  const { dir, root } = await fixture(t), parts = passkeyParts();
  const off = keystore({ dir, safeStorage: { ...plain, isEncryptionAvailable: () => false } });
  await assert.rejects(off.savePasskey(root, parts), /cannot protect/);
  assert.deepEqual(await fs.readdir(dir), []);
  const mine = keystore({ dir, safeStorage: account(0x5a) });
  await mine.savePasskey(root, parts);
  const content = await fs.readFile(path.join(dir, 'recovery.bin'), 'utf8');
  assert.throws(() => JSON.parse(content));
  await assert.rejects(off.unlockPasskey(parts.prf), /cannot protect/);
  const other = keystore({ dir, safeStorage: account(0x33) });
  await assert.rejects(other.unlockPasskey(parts.prf), /cannot be read/);
  await assert.rejects(other.passkey(), /cannot be read/);
  assert.deepEqual(Buffer.from(await mine.unlockPasskey(parts.prf)), Buffer.from(root));
});

test('root and key zeroed by the caller right after the call are still stored whole', async t => {
  const { store, root } = await fixture(t), parts = passkeyParts();
  const expected = Buffer.from(root), key = Buffer.from(parts.prf), saving = store.savePasskey(root, parts);
  root.fill(0); parts.prf.fill(0);
  await saving;
  assert.deepEqual(Buffer.from(await store.unlockPasskey(key)), expected);
});

test('a store that fails to write never removes the recovery code that is already stored', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  const broken = keystore({ dir, safeStorage: { ...plain, encryptString() { throw Error('system layer failed'); } } });
  // Nothing stored yet: the failure leaves nothing behind.
  await assert.rejects(broken.savePasskey(root, parts), /system layer failed/);
  await assert.rejects(broken.save(root, password), /system layer failed/);
  assert.deepEqual(await fs.readdir(dir), []);
  for (const [save, open] of [[() => store.savePasskey(root, parts), () => store.unlockPasskey(parts.prf)], [() => store.save(root, password), () => store.unlock(password)]]) {
    await save();
    await assert.rejects(broken.savePasskey(randomBytes(32), passkeyParts()), /system layer failed/);
    await assert.rejects(broken.save(randomBytes(32), password), /system layer failed/);
    await assert.rejects(store.savePasskey(randomBytes(32), passkeyParts()), /already stored/);
    assert.deepEqual(Buffer.from(await open()), Buffer.from(root));
    await store.forget();
  }
});

test('a cut-off file says so, blocks a new store, and goes away with forget', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  for (const content of ['', '{"version":2,"credential":"ab"']) {
    await fs.writeFile(path.join(dir, 'recovery.bin'), content);
    assert.equal(await store.exists(), true);
    await assert.rejects(store.kind(), /cannot be read/);
    await assert.rejects(store.unlockPasskey(parts.prf), /cannot be read/);
    await assert.rejects(store.savePasskey(root, parts), /already stored/);
    await store.forget();
    assert.equal(await store.kind(), null);
  }
  // A wait left over from the password time does not survive a new passkey store.
  await fs.writeFile(path.join(dir, 'recovery-attempts.json'), JSON.stringify({ failures: 9, until: 9e15 }));
  await store.savePasskey(root, parts);
  assert.deepEqual(await fs.readdir(dir), ['recovery.bin']);
  // What passkey() hands out is a copy.
  (await store.passkey()).credential.fill(0);
  assert.deepEqual(Buffer.from((await store.passkey()).credential), parts.credential);
  assert.deepEqual(Buffer.from(await store.unlockPasskey(parts.prf)), Buffer.from(root));
});

test('forget removes a passkey store', async t => {
  const { store, root, dir } = await fixture(t), parts = passkeyParts();
  await store.savePasskey(root, parts);
  await store.forget();
  assert.deepEqual(await fs.readdir(dir), []);
  assert.equal(await store.kind(), null);
  await assert.rejects(store.unlockPasskey(parts.prf), /No recovery code is stored/);
  await assert.rejects(store.passkey(), /No recovery code is stored/);
});
