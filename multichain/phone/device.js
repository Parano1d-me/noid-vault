// Credential PRF is required: a successful unlock alone cannot unwrap the root.
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const encode = (a) => btoa(String.fromCharCode(...new Uint8Array(a)));
const decode = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const slot = 'noid-mainnet.device.v1';
const userVerification = 'required';
export const hasDevice = (storageKey = slot) => Boolean(localStorage.getItem(storageKey));
async function key(id, salt, onApproved) {
  const response = await navigator.credentials.get({
    publicKey: {
      challenge: rand(32),
      timeout: 90000,
      allowCredentials: [{ id: decode(id), type: 'public-key' }],
      userVerification,
      extensions: { prf: { eval: { first: decode(salt) } } },
    },
  });
  onApproved?.();
  const material = response.getClientExtensionResults().prf?.results?.first;
  if (!material)
    throw Error(
      'This browser or passkey provider does not support passkey encryption (PRF). Use a supported platform passkey.',
    );
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function enroll(root, storageKey = slot) {
  const salt = encode(rand(32));
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: rand(32),
      rp: { name: 'NOID Vault' },
      user: { id: rand(32), name: 'vault', displayName: 'NOID Vault' },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'required',
        userVerification,
      },
      extensions: { prf: { eval: { first: decode(salt) } } },
      timeout: 90000,
    },
  });
  if (!cred) throw Error('Passkey creation cancelled');
  const id = encode(cred.rawId),
    result = cred.getClientExtensionResults().prf?.results?.first;
  const wrapping = result
    ? await crypto.subtle.importKey('raw', result, 'AES-GCM', false, ['encrypt'])
    : await key(id, salt);
  const iv = rand(12),
    sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapping, root);
  localStorage.setItem(storageKey, JSON.stringify({ salt, id, iv: encode(iv), sealed: encode(sealed) }));
}
export async function unlock(storageKey = slot, onApproved) {
  const record = JSON.parse(localStorage.getItem(storageKey));
  const wrapping = await key(record.id, record.salt, onApproved);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode(record.iv) },
      wrapping,
      decode(record.sealed),
    ),
  );
}
export async function backup(root) {
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', root));
  return (
    'NR1-' +
    [...root, ...sum.slice(0, 4)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .match(/.{1,8}/g)
      .join('-')
  );
}
export async function restore(s) {
  const normalized = s.trim().toUpperCase();
  if (!normalized) throw Error('Enter the recovery code you saved when you created your vault.');
  if (!/^NR1(-[0-9A-F]{8}){9}$/.test(normalized))
    throw Error('The recovery code starts with NR1- followed by nine groups of eight letters or numbers. Paste the entire code, including the hyphens.');
  const raw = Uint8Array.from(normalized.slice(4).replaceAll('-', '').slice(0, 64).match(/../g), (v) =>
    parseInt(v, 16),
  );
  if ((await backup(raw)).toUpperCase() !== normalized) {
    raw.fill(0);
    throw Error('These characters do not match the code’s checksum. Copy the code again from your original backup.');
  }
  return raw;
}
