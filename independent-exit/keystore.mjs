// Keeps the 32-byte recovery root on this computer under two locks. The inner lock is one of:
//   - a passkey (Windows Hello or a security key): the passkey gives a 32-byte key (WebAuthn PRF)
//     after Windows has checked finger, face or PIN. Nothing on disk can be guessed. See PASSKEY.md.
//   - the app password (scrypt). Development build only since the passkey came.
// Both seal with AES-256-GCM. The outer lock is the operating system's own protection for this
// user account (Electron safeStorage; DPAPI on Windows). A copied file is useless without both.
// The caller passes safeStorage in, so everything here runs in plain Node.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scrypt } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// OWASP's scrypt setting: 128 MB and about half a second per guess.
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const LABEL = Buffer.from('NOID Vault signer keystore v1');
const PASSKEY_LABEL = Buffer.from('NOID Vault signer keystore v2 passkey');
const WRONG = 'Wrong password. If you are sure it is right, the stored file is damaged: choose "Forget this device" and enter your recovery code again.';
const UNREADABLE = 'The stored recovery code cannot be read on this computer. Choose "Forget this device" and enter your recovery code again.';
const UNPROTECTED = 'This computer cannot protect a stored recovery code, so the app does not store it.';
const NOT_OPEN = 'This passkey does not open the recovery code stored on this computer. Choose "Forget this device" and enter your recovery code again.';
const NO_KEY = 'The passkey did not give a usable key. Nothing was stored.';
const IS_PASSKEY = 'This computer opens the vault with a passkey, not a password.';
const IS_PASSWORD = 'This computer opens the vault with the app password, not a passkey.';
const hex = (value, min, max = min) => typeof value === 'string' && value.length % 2 === 0 && value.length >= min * 2 && value.length <= max * 2 && /^[0-9a-f]*$/.test(value);
const bytes = (value, min, max = min) => value instanceof Uint8Array && value.length >= min && value.length <= max;

function derive(password, salt) {
  return new Promise((resolve, reject) => scrypt(password.normalize('NFKC'), salt, 32, COST, (error, key) => error ? reject(error) : resolve(key)));
}
// The passkey's answer is a full-strength secret already: one HKDF step ties it to this use.
const passkeyKey = (prf, salt) => Buffer.from(hkdfSync('sha256', prf, salt, PASSKEY_LABEL, 32));
// The passkey id and salt are part of what is sealed: a file with either one swapped does not open.
const passkeyBinding = (credential, salt) => Buffer.concat([PASSKEY_LABEL, credential, salt]);

// AES-256-GCM under a 32-byte key. The caller zeroes the key.
function seal(secret, key, binding) {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(binding);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return { nonce: nonce.toString('hex'), tag: cipher.getAuthTag().toString('hex'), ciphertext: ciphertext.toString('hex') };
}
function unseal(sealed, key, binding) {
  let body;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'hex')).setAAD(binding);
    decipher.setAuthTag(Buffer.from(sealed.tag, 'hex'));
    // GCM hands out the decrypted bytes before it checks the tag: zero them on every path.
    body = decipher.update(Buffer.from(sealed.ciphertext, 'hex'));
    decipher.final();
    return Uint8Array.from(body);
  } finally { body?.fill(0); }
}
function checkRoot(root) {
  if (!bytes(root, 32) || root.every(byte => byte === 0)) throw Error('Invalid vault root');
}

// Same durable create as the withdrawal journal: new file only, flushed before it counts.
async function createDurable(file, content) {
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(content); await handle.sync(); }
  finally { await handle.close(); }
}

export function keystore({ dir, safeStorage, now = Date.now }) {
  const file = path.join(dir, 'recovery.bin'), attempts = path.join(dir, 'recovery-attempts.json');
  const protect = () => { if (!safeStorage.isEncryptionAvailable()) throw Error(UNPROTECTED); };

  // The count of wrong attempts lives on disk, so closing the app does not reset the wait.
  // ponytail: someone who can edit this folder or the clock can skip the wait; they still face scrypt and the account lock.
  async function failed() {
    try {
      const { failures, until } = JSON.parse(await fs.readFile(attempts, 'utf8'));
      if (Number.isSafeInteger(failures) && failures > 0 && Number.isFinite(until)) return { failures, until };
    } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
    return { failures: 0, until: 0 };
  }
  async function waitSeconds() { return Math.max(0, Math.ceil(((await failed()).until - now()) / 1000)); }
  async function exists() {
    try { await fs.access(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  // The stored envelope, through the system layer. Version 1 is sealed by the password, version 2 by a passkey.
  async function read() {
    protect();
    let wrapped;
    try { wrapped = await fs.readFile(file); }
    catch (error) { throw error.code === 'ENOENT' ? Error('No recovery code is stored on this computer') : error; }
    let sealed;
    try { sealed = JSON.parse(safeStorage.decryptString(wrapped)); } catch { throw Error(UNREADABLE); }
    const body = hex(sealed?.nonce, 12) && hex(sealed.tag, 16) && hex(sealed.ciphertext, 32);
    if (body && sealed.version === 1 && hex(sealed.salt, 16)) return sealed;
    if (body && sealed.version === 2 && hex(sealed.salt, 32) && hex(sealed.credential, 1, 1023)) return sealed;
    throw Error(UNREADABLE);
  }
  // New file only, flushed before it counts. A failure never touches a file that was already there.
  async function write(sealed) {
    const wrapped = safeStorage.encryptString(sealed);
    await fs.mkdir(dir, { recursive: true });
    let handle;
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (error) { throw error.code === 'EEXIST' ? Error('A recovery code is already stored on this computer') : error; }
    try { await handle.writeFile(wrapped); await handle.sync(); await handle.close(); }
    catch (error) {
      // A half-written file would block every later start. This call made it, so this call removes it.
      await handle.close().catch(() => {});
      await fs.rm(file, { force: true });
      throw error;
    }
    await fs.rm(attempts, { force: true });
  }

  return {
    protect, waitSeconds, exists,
    // What unlocks the stored recovery code: 'passkey', 'password', or null when nothing is stored.
    async kind() { return await exists() ? (await read()).version === 2 ? 'passkey' : 'password' : null; },

    async save(root, password) {
      checkRoot(root);
      if (typeof password !== 'string' || password.length < 12 || password.length > 1024) throw Error('Choose a password of at least 12 characters');
      protect();
      // The caller may zero its root while the key is being made (the window closes). Work on a copy.
      const secret = Uint8Array.from(root), salt = randomBytes(16);
      let sealed;
      try {
        const key = await derive(password, salt);
        try { sealed = JSON.stringify({ version: 1, salt: salt.toString('hex'), ...seal(secret, key, LABEL) }); }
        finally { key.fill(0); }
      } finally { secret.fill(0); }
      await write(sealed);
    },

    // Stores the root under the key a passkey gave. `credential` is the passkey's id and `salt` the
    // value it was asked with: the window needs both at every later start, neither is secret.
    // `prf` is the secret answer; the caller zeroes it.
    async savePasskey(root, parts) {
      checkRoot(root);
      const { credential, salt, prf } = parts ?? {};
      if (!bytes(credential, 1, 1023) || !bytes(salt, 32) || !bytes(prf, 32) || prf.every(byte => byte === 0)) throw Error(NO_KEY);
      protect();
      // Root and key are used before the first wait, so the caller may zero its copies at once.
      const key = passkeyKey(prf, salt);
      let sealed;
      try { sealed = JSON.stringify({ version: 2, credential: Buffer.from(credential).toString('hex'), salt: Buffer.from(salt).toString('hex'), ...seal(root, key, passkeyBinding(credential, salt)) }); }
      finally { key.fill(0); }
      await write(sealed);
    },

    // What the window must ask Windows for: the passkey's id and the salt. No secret.
    async passkey() {
      const sealed = await read();
      if (sealed.version !== 2) throw Error(IS_PASSWORD);
      return { credential: Uint8Array.from(Buffer.from(sealed.credential, 'hex')), salt: Uint8Array.from(Buffer.from(sealed.salt, 'hex')) };
    },

    // Returns the root. The caller zeroes it, and `prf`, after use.
    // No wait after a wrong key: Windows guards the passkey, and a 32-byte key cannot be guessed.
    async unlockPasskey(prf) {
      const sealed = await read();
      if (sealed.version !== 2) throw Error(IS_PASSWORD);
      if (!bytes(prf, 32)) throw Error(NOT_OPEN);
      const credential = Buffer.from(sealed.credential, 'hex'), salt = Buffer.from(sealed.salt, 'hex'), key = passkeyKey(prf, salt);
      try { return unseal(sealed, key, passkeyBinding(credential, salt)); }
      catch { throw Error(NOT_OPEN); }
      finally { key.fill(0); }
    },

    // Returns the root. The caller zeroes it after use.
    async unlock(password) {
      const sealed = await read();
      if (sealed.version !== 1) throw Error(IS_PASSKEY);
      const wait = await waitSeconds();
      if (wait > 0) {
        const minutes = Math.ceil(wait / 60);
        throw Error(`Too many wrong attempts. Try again in ${wait < 60 ? `${wait} second${wait === 1 ? '' : 's'}` : `${minutes} minute${minutes === 1 ? '' : 's'}`}.`);
      }
      // Count the attempt before trying it; a good password clears the count.
      // Written whole or not at all: a crash halfway must not reset the count.
      const failures = (await failed()).failures + 1, temp = `${attempts}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        await createDurable(temp, JSON.stringify({ failures, until: now() + Math.min(2 ** Math.min(failures, 10), 900) * 1000 }));
        await fs.rename(temp, attempts);
      } finally { await fs.rm(temp, { force: true }); }
      const key = await derive(typeof password === 'string' && password.length <= 1024 ? password : '', Buffer.from(sealed.salt, 'hex'));
      let root;
      try { root = unseal(sealed, key, LABEL); }
      catch { throw Error(WRONG); }
      finally { key.fill(0); }
      await fs.rm(attempts, { force: true });
      return root;
    },

    async forget() {
      await fs.rm(file, { force: true });
      await fs.rm(attempts, { force: true });
    },
  };
}
