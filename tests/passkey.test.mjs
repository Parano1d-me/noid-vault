import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makePasskey, usePasskey } from '../independent-exit/passkey.mjs';
import { keystore } from '../independent-exit/keystore.mjs';

// A stand-in for what the window gets from Windows: navigator.credentials. Each passkey holds
// its own secret and answers a salt with HMAC(secret, salt), like the PRF extension does.
function authenticator({ prfAtCreate = false, prf = true, length = 32 } = {}) {
  const secrets = new Map(), calls = [];
  const answer = (id, salt) => prf ? { results: { first: Uint8Array.from(createHmac('sha256', secrets.get(id)).update(salt).digest().subarray(0, length)).buffer } } : undefined;
  return {
    calls,
    async create(options) {
      calls.push(['create', options]);
      const rawId = randomBytes(48), id = rawId.toString('hex');
      secrets.set(id, randomBytes(32));
      const extension = prf ? { enabled: true, ...(prfAtCreate ? answer(id, options.publicKey.extensions.prf.eval.first) : {}) } : undefined;
      return { rawId: Uint8Array.from(rawId).buffer, getClientExtensionResults: () => ({ prf: extension }) };
    },
    async get(options) {
      calls.push(['get', options]);
      const id = Buffer.from(options.publicKey.allowCredentials[0].id).toString('hex');
      if (!secrets.has(id)) throw new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError');
      return { getClientExtensionResults: () => ({ prf: answer(id, options.publicKey.extensions.prf.eval.first) }) };
    },
  };
}
const ready = { helloReady: async () => true };
const plain = { isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text, 'utf8'), decryptString: data => data.toString('utf8') };
async function store(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-passkey-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return keystore({ dir, safeStorage: plain });
}

test('a new passkey gives a key, and the same passkey gives the same key again', async () => {
  const credentials = authenticator();
  const made = await makePasskey({ credentials, ...ready });
  for (const [name, bytes] of [['credential', 48], ['salt', 32], ['prf', 32]]) {
    assert.ok(made[name] instanceof Uint8Array, name);
    assert.equal(made[name].length, bytes, name);
  }
  assert.deepEqual(Object.keys(made).sort(), ['credential', 'prf', 'salt']);
  const again = await usePasskey(made, { credentials });
  assert.ok(again instanceof Uint8Array);
  assert.deepEqual(Buffer.from(again), Buffer.from(made.prf));
  // Another salt gives another key.
  assert.notDeepEqual(Buffer.from(await usePasskey({ ...made, salt: randomBytes(32) }, { credentials })), Buffer.from(made.prf));
});

test('the key that is stored is the one a later unlock gets, whatever the passkey said when it was made', async () => {
  for (const prfAtCreate of [false, true]) {
    const credentials = authenticator({ prfAtCreate });
    const made = await makePasskey({ credentials, ...ready });
    // Making always ends with one real unlock: that is the path every later start takes.
    assert.deepEqual(credentials.calls.map(([kind]) => kind), ['create', 'get']);
    assert.deepEqual(Buffer.from(await usePasskey(made, { credentials })), Buffer.from(made.prf));
  }
});

test('Windows is asked for the right thing', async () => {
  const credentials = authenticator();
  const made = await makePasskey({ credentials, ...ready });
  const [[, create], [, check]] = credentials.calls;
  assert.equal(create.publicKey.authenticatorSelection.authenticatorAttachment, 'platform');
  assert.equal(create.publicKey.authenticatorSelection.userVerification, 'required');
  assert.equal(create.publicKey.authenticatorSelection.residentKey, 'discouraged');
  // The passkey belongs to the address of the page: the page does not name another one.
  assert.equal(create.publicKey.rp.id, undefined);
  assert.equal(create.publicKey.rp.name, 'NOID Vault');
  assert.deepEqual(Buffer.from(create.publicKey.extensions.prf.eval.first), Buffer.from(made.salt));
  assert.equal(create.publicKey.challenge.length, 32);
  await usePasskey(made, { credentials });
  for (const get of [check, credentials.calls.at(-1)[1]]) {
    assert.equal(get.publicKey.userVerification, 'required');
    assert.equal(get.publicKey.allowCredentials.length, 1);
    assert.equal(get.publicKey.allowCredentials[0].type, 'public-key');
    assert.deepEqual(Buffer.from(get.publicKey.allowCredentials[0].id), Buffer.from(made.credential));
    assert.deepEqual(Buffer.from(get.publicKey.extensions.prf.eval.first), Buffer.from(made.salt));
    assert.equal(get.publicKey.rpId, undefined);
  }
  const key = authenticator();
  await makePasskey({ credentials: key, securityKey: true, helloReady: async () => false });
  assert.equal(key.calls[0][1].publicKey.authenticatorSelection.authenticatorAttachment, 'cross-platform');
  assert.equal(key.calls[0][1].publicKey.authenticatorSelection.userVerification, 'required');
});

test('without Windows Hello the app says so and asks Windows for nothing', async () => {
  const credentials = authenticator();
  await assert.rejects(makePasskey({ credentials, helloReady: async () => false }), /^Error: Windows Hello is not set up on this computer\./);
  await assert.rejects(makePasskey({ credentials, helloReady: async () => { throw Error('no'); } }), /^Error: Windows Hello is not set up on this computer\./);
  assert.deepEqual(credentials.calls, []);
});

test('a cancelled or failed Windows prompt gives a plain message and no key', async () => {
  const refuse = name => async () => { throw new DOMException('technical text from the browser', name); };
  for (const name of ['NotAllowedError', 'AbortError']) {
    await assert.rejects(makePasskey({ credentials: { create: refuse(name) }, ...ready }), /^Error: Windows did not confirm it was you\. Nothing was stored\. Try again\.$/);
    await assert.rejects(usePasskey({ credential: randomBytes(48), salt: randomBytes(32) }, { credentials: { get: refuse(name) } }),
      /^Error: Windows did not confirm it was you\. Try again\. Only if your passkey is gone for good .*"Forget this device" and enter your recovery code again\.$/);
  }
  // The page is not where passkeys work: a fault in the build, said as such.
  await assert.rejects(makePasskey({ credentials: { create: refuse('SecurityError') }, ...ready }), error => {
    assert.match(error.message, /^Passkeys do not work in this build of the app \(SecurityError\)\.$/);
    assert.equal(error.message.includes('technical text'), false);
    return true;
  });
  // Anything else Windows or the passkey reports: the name only, and a way forward.
  for (const name of ['UnknownError', 'InvalidStateError', 'NotSupportedError']) {
    await assert.rejects(makePasskey({ credentials: { create: refuse(name) }, ...ready }), new RegExp(`^Error: Windows could not finish the passkey step \\(${name}\\)\\. Try again\\.$`));
    await assert.rejects(usePasskey({ credential: randomBytes(48), salt: randomBytes(32) }, { credentials: { get: refuse(name) } }), new RegExp(`^Error: Windows could not finish the passkey step \\(${name}\\)\\. Try again\\.$`));
  }
  await assert.rejects(makePasskey({ credentials: { create: async () => { throw Object.assign(Error('x'), { name: 'a name\nwith <odd> text' }); } }, ...ready }), /^Error: Windows could not finish the passkey step \(unknown error\)\. Try again\.$/);
  await assert.rejects(makePasskey({ credentials: undefined, ...ready }), /^Error: Passkeys do not work in this build of the app/);
  await assert.rejects(usePasskey({ credential: randomBytes(48), salt: randomBytes(32) }, { credentials: undefined }), /^Error: Passkeys do not work in this build of the app/);
  // A cancelled check right after making: nothing usable comes back.
  const half = authenticator(); half.get = refuse('NotAllowedError');
  await assert.rejects(makePasskey({ credentials: half, ...ready }), /^Error: Windows did not confirm it was you\. Nothing was stored\. Try again\.$/);
});

test('a passkey that gives no key, or a short one, is refused', async () => {
  for (const options of [{ prf: false }, { length: 16 }]) {
    const credentials = authenticator(options);
    await assert.rejects(makePasskey({ credentials, ...ready }), /^Error: This passkey cannot protect your recovery code: it gives no key\./);
    const known = (await credentials.create({ publicKey: { extensions: { prf: { eval: { first: randomBytes(32) } } } } })).rawId;
    await assert.rejects(usePasskey({ credential: new Uint8Array(known), salt: randomBytes(32) }, { credentials }), /^Error: This passkey cannot protect your recovery code: it gives no key\./);
  }
});

test('usePasskey refuses details that are not a passkey id and a salt', async () => {
  const credentials = authenticator();
  for (const bad of [undefined, {}, { credential: 'abcd', salt: randomBytes(32) }, { credential: randomBytes(48), salt: randomBytes(31) }, { credential: new Uint8Array(0), salt: randomBytes(32) }])
    await assert.rejects(usePasskey(bad, { credentials }), /^Error: No passkey is set up on this computer/);
  assert.deepEqual(credentials.calls, []);
});

test('from the Windows prompt to the stored file and back', async t => {
  const credentials = authenticator(), keys = await store(t), root = randomBytes(32);
  const made = await makePasskey({ credentials, ...ready });
  await keys.savePasskey(root, made);
  // A later start: the main process hands out the passkey id and salt, the window asks Windows.
  const prf = await usePasskey(await keys.passkey(), { credentials });
  assert.deepEqual(Buffer.from(await keys.unlockPasskey(prf)), Buffer.from(root));
  // Another passkey on the same computer, asked with the same salt, does not open it.
  const other = await makePasskey({ credentials, ...ready });
  const wrong = await usePasskey({ credential: other.credential, salt: made.salt }, { credentials });
  await assert.rejects(keys.unlockPasskey(wrong), /^Error: This passkey does not open the recovery code stored on this computer\./);
  // A passkey Windows no longer has (Hello reset, other computer).
  await assert.rejects(usePasskey(await keys.passkey(), { credentials: authenticator() }), /Only if your passkey is gone for good/);
  // A passkey id longer than any real one is refused before Windows is asked a second time.
  const long = authenticator(), create = long.create;
  long.create = async options => ({ ...await create(options), rawId: new ArrayBuffer(1024) });
  await assert.rejects(makePasskey({ credentials: long, ...ready }), /^Error: This passkey cannot protect your recovery code/);
  assert.deepEqual(long.calls.map(([kind]) => kind), ['create']);
});
