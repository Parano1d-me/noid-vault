// The Solana vault of a recovery root: its address, and its state read from a Solana RPC.
// Derivation and parsing are checked against the website code in tests/solana-vault.test.mjs.
import fs from 'node:fs/promises';
import { hexlify } from 'ethers';
import { prove } from '../../src/prove.js';
import { solanaAuthorityDomain } from '../../multichain/src/solana-intent.mjs';
import { SOLANA_MAINNET } from './config.mjs';
import { SYSTEM, TOKEN, addressBytes, tokenAddress, vaultAddress } from './address.mjs';
import { boundedText } from './transport.mjs';

const loopback = ['127.0.0.1', 'localhost', '[::1]'];

// A JSON-RPC caller. A release build uses HTTPS only; the development build only loopback.
// Every answer is untrusted: callers validate what they read and compare two providers.
export function solanaRpc(url, { test = false } = {}) {
  let endpoint;
  try { endpoint = new URL(url); } catch { endpoint = undefined; }
  const local = endpoint?.protocol === 'http:' && loopback.includes(endpoint.hostname);
  if (!endpoint || endpoint.username || endpoint.password || (test ? !local : endpoint.protocol !== 'https:'))
    throw Error(test ? 'Development build accepts only a local Solana endpoint' : 'Use an HTTPS Solana RPC');
  let id = 0;
  return async (method, params = []) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    // Public providers limit how fast one address may ask. A busy answer is asked again, twice at most.
    for (let attempt = 0; ; attempt++) {
      let response, text;
      try {
        response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(20000) });
        text = await boundedText(response, 1024 * 1024);
      } catch { throw Error('Solana RPC is unavailable'); }
      if ([429, 502, 503, 504].includes(response.status) && attempt < 2) { await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1))); continue; }
      if (!response.ok) throw Error('Solana RPC is unavailable');
      let reply;
      try { reply = JSON.parse(text); } catch { reply = undefined; }
      if (!reply || typeof reply !== 'object' || reply.error || reply.result === undefined) throw Error('Solana RPC request failed');
      return reply.result;
    }
  };
}

// The compiled NOID prover. Compiled once; each proof runs in its own fresh instance.
let prover;
export function loadProver() {
  prover ??= fs.readFile(new URL('../prover.wasm', import.meta.url)).then(bytes => WebAssembly.compile(bytes));
  return prover;
}
export const solanaDomain = (profile = SOLANA_MAINNET) => solanaAuthorityDomain(profile.genesis).slice(2);

// 32 bytes from the prover's metadata, as 0x hex.
export function metaHex(value) {
  if (!Array.isArray(value) || value.length !== 32 || !value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))
    throw Error('Unexpected NOID prover output');
  return hexlify(Uint8Array.from(value));
}

// Same steps as the website (wallet.js, openRoot): the NOID prover gives the authority commitment
// for the Solana domain, and the vault is the program address for that commitment.
export async function deriveVault(root, { wasm, profile = SOLANA_MAINNET } = {}) {
  if (!(root instanceof Uint8Array) || root.length !== 32) throw Error('Invalid vault root');
  // The prover wipes the bytes it is given, so it gets a copy.
  const { meta } = await prove(new Uint8Array(root), solanaDomain(profile), '0'.repeat(64), wasm ?? await loadProver());
  if (metaHex(meta.parameter_id) !== profile.parameters) throw Error('Unexpected proof parameters');
  const commitment = metaHex(meta.authority_commitment), vault = vaultAddress(commitment, profile);
  return { commitment, vault, tokenAccount: tokenAddress(vault, profile.mint) };
}

const invalid = () => Error('Invalid Solana RPC answer');
const count = value => { if (!Number.isSafeInteger(value) || value < 0) throw invalid(); return value; };
// One entry of getMultipleAccounts (base64 encoding), or null when the account does not exist.
function account(entry) {
  if (entry === null) return null;
  if (!entry || typeof entry !== 'object' || typeof entry.owner !== 'string' || !Array.isArray(entry.data) ||
      typeof entry.data[0] !== 'string' || entry.data[1] !== 'base64') throw invalid();
  return { owner: entry.owner, lamports: count(entry.lamports), data: Buffer.from(entry.data[0], 'base64') };
}
// The accounts, and the slot the provider read them at.
async function accounts(rpc, keys, level) {
  const reply = await rpc('getMultipleAccounts', [keys, { encoding: 'base64', commitment: level }]);
  if (!reply || !Array.isArray(reply.value) || reply.value.length !== keys.length) throw invalid();
  return { slot: String(count(reply.context?.slot)), list: reply.value.map(account) };
}
async function network(rpc, profile) {
  if (await rpc('getGenesisHash', []) !== profile.genesis) throw Error('Wrong Solana network');
}
// The balance of a token account, after checking it is an open account of this mint and owner.
function tokenAmount(entry, owner, mint) {
  const d = entry.data;
  if (entry.owner !== TOKEN || d.length !== 165 || !d.subarray(0, 32).equals(addressBytes(mint)) ||
      !d.subarray(32, 64).equals(addressBytes(owner)) || d[108] !== 1) return null;
  return d.readBigUInt64LE(64);
}

// The vault as the chain shows it. 'confirmed' for a review, 'finalized' for a result check.
export async function readVault(rpc, commitment, profile = SOLANA_MAINNET, level = 'confirmed') {
  await network(rpc, profile);
  const vault = vaultAddress(commitment, profile), tokenAccount = tokenAddress(vault, profile.mint);
  const { slot, list: [v, t] } = await accounts(rpc, [vault, tokenAccount], level);
  const rent = count(await rpc('getMinimumBalanceForRentExemption', [80]));
  const initialized = v?.owner === profile.program;
  if (v && !(initialized
    ? v.data.length === 80 && v.data.subarray(0, 8).toString('latin1') === 'BANKv001' && hexlify(v.data.subarray(8, 40)) === commitment &&
      hexlify(v.data.subarray(48)) === profile.parameters
    : v.owner === SYSTEM && v.data.length === 0)) throw Error('Unexpected vault account');
  const usdc = t ? tokenAmount(t, vault, profile.mint) : 0n;
  if (usdc === null) throw Error('Unexpected USDC account');
  const lamports = v?.lamports ?? 0;
  return { vault, tokenAccount, slot, initialized, lamports: String(lamports), rent: String(rent),
    nonce: initialized ? v.data.readBigUInt64LE(40).toString() : '0',
    // usdcReady: the vault has its USDC account, so it can receive USDC.
    sol: String(Math.max(0, lamports - rent)), usdc: usdc.toString(), usdcReady: !!t };
}

// The current slot and the measured time per slot (0.215 seconds on 15 Nov 2026; it has changed
// over the years, so it is measured, not assumed). Only for "valid for about ..." on the screen:
// what an approval may do is decided by slot numbers in review.mjs. Every provider is asked and the
// careful reading counts: the latest slot and the shortest slot time. A provider that does not
// answer is left out, so this never fails: without a slot or a measurement the screen names the
// expiry slot instead of a duration.
export async function slotClock(rpcs) {
  const readings = (await Promise.all(rpcs.map(async rpc => {
    try {
      const slot = count(await rpc('getSlot', [{ commitment: 'confirmed' }]));
      let seconds;
      try {
        const [sample] = await rpc('getRecentPerformanceSamples', [1]), measured = sample.samplePeriodSecs / sample.numSlots;
        if (measured > 0.05 && measured < 5) seconds = measured;
      } catch { /* no measurement from this provider */ }
      return { slot, seconds };
    } catch { return null; }
  }))).filter(Boolean);
  const times = readings.map(r => r.seconds).filter(Boolean);
  return readings.length ? { slot: Math.max(...readings.map(r => r.slot)), seconds: times.length ? Math.min(...times) : undefined } : {};
}

// The two built-in providers of a release build, run by different operators.
export const builtInProviders = (profile = SOLANA_MAINNET) => [solanaRpc(profile.rpc), solanaRpc(profile.witness)];

// At least two different providers. One may be wrong or lie; an answer counts when they agree.
// This can only tell that the callers differ; a release build passes builtInProviders().
export function twoProviders(rpcs) {
  if (!Array.isArray(rpcs) || rpcs.length < 2 || new Set(rpcs).size !== rpcs.length || !rpcs.every(rpc => typeof rpc === 'function'))
    throw Error('Two Solana providers are required');
  return rpcs;
}

// The chain reading a review is based on, taken from every provider. They must agree on the vault
// counter and on what the recipient is. Of the numbers that may differ for a moment, the careful
// one is used: the lowest balance, and both the earliest and the latest slot.
export async function readForReview(rpcs, commitment, recipient, profile = SOLANA_MAINNET) {
  const readings = [];
  for (const rpc of twoProviders(rpcs))
    readings.push({ vault: await readVault(rpc, commitment, profile), recipient: await readRecipient(rpc, recipient, profile) });
  const facts = r => JSON.stringify([r.vault.nonce, r.vault.initialized, r.recipient.exists, r.recipient.plain, r.recipient.usdcAccount, r.recipient.walletRent, r.recipient.tokenRent]);
  if (readings.some(r => facts(r) !== facts(readings[0]))) throw Error('Solana providers disagree. Try again in a moment.');
  const lowest = pick => readings.map(pick).reduce((a, b) => BigInt(b) < BigInt(a) ? b : a);
  const highest = pick => readings.map(pick).reduce((a, b) => BigInt(b) > BigInt(a) ? b : a);
  return {
    vault: { ...readings[0].vault, lamports: lowest(r => r.vault.lamports), sol: lowest(r => r.vault.sol), usdc: lowest(r => r.vault.usdc) },
    recipient: { ...readings[0].recipient, slot: lowest(r => r.recipient.slot), latestSlot: highest(r => r.recipient.slot) },
  };
}

// What the chain says about a recipient, for the review.
// plain = an ordinary wallet account (owned by the system program, no data).
// usdcAccount = 'ready', 'missing', or 'blocked' (frozen, or something else sits at that address).
export async function readRecipient(rpc, recipient, profile = SOLANA_MAINNET, level = 'confirmed') {
  addressBytes(recipient);
  await network(rpc, profile);
  const { slot, list: [wallet, token] } = await accounts(rpc, [recipient, tokenAddress(recipient, profile.mint)], level);
  const walletRent = count(await rpc('getMinimumBalanceForRentExemption', [0])), tokenRent = count(await rpc('getMinimumBalanceForRentExemption', [165]));
  return { address: recipient, slot, exists: !!wallet, plain: !!wallet && wallet.owner === SYSTEM && wallet.data.length === 0,
    lamports: String(wallet?.lamports ?? 0), usdcAccount: !token ? 'missing' : tokenAmount(token, recipient, profile.mint) === null ? 'blocked' : 'ready',
    walletRent: String(walletRent), tokenRent: String(tokenRent) };
}
