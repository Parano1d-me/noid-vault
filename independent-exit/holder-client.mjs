// The holder service sees public addresses and ownership proofs only. Its cookie stays
// in the main process and is protected by the operating system when persisted.
import fs from 'node:fs/promises';
import path from 'node:path';
import { NATIVE_MAINNET } from './native-config.mjs';

const COOKIE = '__Host-noid-holder';
const ACTIONS = new Set(['pending', 'start', 'verify', 'create', 'deposit', 'native-challenge', 'native-challenge-renew', 'native-link']);
const token = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function holderEndpoint(input, test = false) {
  if (!test) return new URL('holder/', NATIVE_MAINNET.rpc).href;
  if (!input) return undefined;
  const url = new URL(input);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash)
    throw Error('Development holder service must use loopback HTTP');
  return url.href.endsWith('/') ? url.href : `${url.href}/`;
}

export function holderClient({ dir, safeStorage, owner, endpoint, fetch: request = globalThis.fetch }) {
  const file = path.join(dir, 'holder-session.bin');
  let cookie, loaded = false, queue = Promise.resolve();
  async function load() {
    if (loaded) return;
    if (!safeStorage.isEncryptionAvailable()) throw Error('This computer cannot protect the holder session');
    try {
      const saved = JSON.parse(safeStorage.decryptString(await fs.readFile(file)));
      if (saved.version !== 1 || !token(saved.cookie) || typeof saved.owner !== 'string') throw Error('Invalid holder session');
      if (saved.owner === owner) cookie = saved.cookie;
    } catch (error) { if (error.code !== 'ENOENT') throw Error('The saved holder session could not be read'); }
    loaded = true;
  }
  async function call(action, body = {}) {
    if (!endpoint) throw Error('Development holder service has not been configured');
    if (!ACTIONS.has(action) || !body || Array.isArray(body) || typeof body !== 'object') throw Error('Invalid holder request');
    await load();
    const encoded = JSON.stringify(body);
    if (encoded.length > (action === 'native-link' ? 610000 : 2048)) throw Error('Holder request is too large');
    const response = await request(new URL(action, endpoint), { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: `${COOKIE}=${cookie}` } : {}) },
      body: encoded, signal: AbortSignal.timeout(action === 'native-link' ? 45000 : 20000) });
    const set = response.headers.get('set-cookie');
    if (set) {
      const match = new RegExp(`^${COOKIE}=([0-9a-f]{64})(?:;|$)`).exec(set);
      if (!match) throw Error('Invalid holder session response');
      await fs.mkdir(dir, { recursive: true });
      const temporary = `${file}.tmp`;
      await fs.writeFile(temporary, safeStorage.encryptString(JSON.stringify({ version: 1, owner, cookie: match[1] })), { mode: 0o600 });
      await fs.rename(temporary, file);
      cookie = match[1];
    }
    if (response.status === 429) { await response.body?.cancel().catch(() => {}); throw Error('The holder service is busy. Try again in a minute.'); }
    const reader = response.body?.getReader();
    if (!reader) throw Error('Holder service returned an empty response');
    const chunks = []; let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16384) { await reader.cancel(); throw Error('Holder response is too large'); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const text = Buffer.concat(chunks).toString('utf8');
    let answer;
    try { answer = JSON.parse(text); } catch { throw Error('Holder service returned an invalid response'); }
    if (!response.ok || answer?.error) throw Error(typeof answer?.error === 'string' ? answer.error.slice(0, 200) : 'Holder service is unavailable');
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw Error('Holder service returned an invalid response');
    return answer;
  }
  // A renewal and a foreground request can overlap; never race cookie persistence.
  return (action, body) => { const result = queue.then(() => call(action, body)); queue = result.catch(() => {}); return result; };
}

// Only newly created app wallets have this marker. Existing restored profiles keep
// their established access. No recovery root or backup is stored here.
export function creationProfile({ dir, safeStorage }) {
  const file = path.join(dir, 'wallet-profile.bin');
  const protect = () => { if (!safeStorage.isEncryptionAvailable()) throw Error('This computer cannot protect the wallet profile'); };
  return {
    async read(owner) {
      try {
        protect();
        const saved = JSON.parse(safeStorage.decryptString(await fs.readFile(file)));
        if (saved.version !== 1 || saved.created !== true || saved.owner !== owner) throw Error('Invalid wallet profile');
        return true;
      } catch (error) { if (error.code === 'ENOENT') return false; throw Error('The wallet creation record could not be read'); }
    },
    async create(owner) {
      protect(); await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, safeStorage.encryptString(JSON.stringify({ version: 1, created: true, owner })), { mode: 0o600 });
    },
    async clear() {
      for (const name of ['wallet-profile.bin', 'holder-session.bin', 'holder-session.bin.tmp']) await fs.rm(path.join(dir, name), { force: true });
    },
  };
}
