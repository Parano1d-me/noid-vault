// The window's side of the passkey lock. It asks Windows (WebAuthn) to make or use a passkey and
// hands the 32-byte key the passkey gives (PRF extension) to the main process, which seals the
// recovery root with it (keystore.mjs). The recovery root itself never comes here.
// Runs in the app window; the tests run it in Node with a stand-in for navigator.credentials.
// Works only on the app's own https page: Chromium refuses passkeys on noid-app://. See PASSKEY.md.
const NO_KEY = 'This passkey cannot protect your recovery code: it gives no key. Use Windows Hello on an up-to-date Windows 11, or a security key that supports "hmac-secret".';
const NO_HELLO = 'Windows Hello is not set up on this computer. Open Windows Settings, go to Accounts, then Sign-in options, and set up a PIN, fingerprint or face. Then try again.';
const GONE = 'Only if your passkey is gone for good (Windows Hello was reset, or the security key is lost): choose "Forget this device" and enter your recovery code again.';
const random = length => crypto.getRandomValues(new Uint8Array(length));
const bytes = (value, min, max = min) => value instanceof Uint8Array && value.length >= min && value.length <= max;
const helloSetUp = () => PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();

// Windows' own words stay out of the message: the name of the error is enough to look it up.
function plain(error, cancelled) {
  if (['NotAllowedError', 'AbortError'].includes(error?.name)) return Error(cancelled);
  // No passkey support at all, or the page is not on the app's https address: a fault in the build.
  if (!error || error.name === 'SecurityError') return Error(`Passkeys do not work in this build of the app (${error?.name || 'no passkey support'}).`);
  return Error(`Windows could not finish the passkey step (${/^\w{1,40}$/.test(error.name) ? error.name : 'unknown error'}). Try again.`);
}

// One real unlock: Windows checks finger, face, PIN or the key's own PIN, then the passkey answers the salt.
async function ask(credentials, credential, salt, cancelled) {
  let answer;
  try {
    answer = await credentials.get({ publicKey: { challenge: random(32), timeout: 120000, userVerification: 'required',
      allowCredentials: [{ id: credential, type: 'public-key' }], extensions: { prf: { eval: { first: salt } } } } });
  } catch (error) { throw plain(error, cancelled); }
  const first = answer?.getClientExtensionResults().prf?.results?.first;
  if (!first || first.byteLength !== 32) throw Error(NO_KEY);
  return new Uint8Array(first);
}

// First start: makes a passkey for this app on this computer. Windows asks twice: once to make it
// and once to use it. The key that is stored comes from the second, the same path as every later
// start, so a passkey that would not open the vault tomorrow is refused today.
// Returns { credential, salt, prf }. Zero `prf` after handing it to the main process.
export async function makePasskey({ securityKey = false, credentials = globalThis.navigator?.credentials, helloReady = helloSetUp } = {}) {
  const cancelled = 'Windows did not confirm it was you. Nothing was stored. Try again.';
  if (!credentials) throw plain(undefined, cancelled);
  if (!securityKey && !await Promise.resolve().then(helloReady).catch(() => false)) throw Error(NO_HELLO);
  const salt = random(32);
  let made;
  try {
    made = await credentials.create({ publicKey: {
      challenge: random(32), timeout: 120000,
      // No rp.id: the passkey belongs to the address of this page and to nothing else.
      rp: { name: 'NOID Vault' },
      user: { id: random(16), name: 'NOID Vault on this computer', displayName: 'NOID Vault on this computer' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: securityKey ? 'cross-platform' : 'platform', residentKey: 'discouraged', userVerification: 'required' },
      extensions: { prf: { eval: { first: salt } } },
    } });
  } catch (error) { throw plain(error, cancelled); }
  if (!made?.rawId) throw Error(cancelled);
  const credential = new Uint8Array(made.rawId);
  if (!bytes(credential, 1, 1023)) throw Error(NO_KEY);
  return { credential, salt, prf: await ask(credentials, credential, salt, cancelled) };
}

// Later starts: `passkey` is what the main process stored, { credential, salt }. Returns the key.
// Zero it after handing it to the main process.
export async function usePasskey(passkey, { credentials = globalThis.navigator?.credentials } = {}) {
  const cancelled = `Windows did not confirm it was you. Try again. ${GONE}`;
  if (!credentials) throw plain(undefined, cancelled);
  if (!bytes(passkey?.credential, 1, 1023) || !bytes(passkey?.salt, 32)) throw Error('No passkey is set up on this computer.');
  return ask(credentials, passkey.credential, passkey.salt, cancelled);
}
