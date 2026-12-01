// The signer's Solana vault: derived from a recovery root exactly as the website derives it,
// and read from chain exactly as the website's service code reads it. Throwaway roots only.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { hexlify } from 'ethers';
import { prove as siteProve } from '../src/prove.js';
import { solanaAuthorityDomain } from '../multichain/src/solana-intent.mjs';
import { snapshot as siteSnapshot } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { authorityDomain } from '../multichain/src/intent.mjs';
import { deriveVault, readVault, readRecipient, solanaRpc, loadProver, builtInProviders, twoProviders } from '../independent-exit/solana/vault.mjs';
import { tokenAddress, vaultAddress } from '../independent-exit/solana/address.mjs';
import { SOLANA_MAINNET } from '../independent-exit/solana/config.mjs';
import { fakeRpc, vaultAccount, tokenAccount, wallet, RENT, SYSTEM, TOKEN } from '../independent-exit/solana/fixtures/test-chain.mjs';

// What the website does in wallet.js (openRoot) for ?network=solana-mainnet, with the website's own prover file.
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', program = 'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP';
async function websiteDerives(root) {
  const wasm = await WebAssembly.compile(await fs.readFile(new URL('../site/prover.wasm', import.meta.url)));
  const domain = solanaAuthorityDomain(genesis).slice(2);
  const { meta } = await siteProve(new Uint8Array(root), domain, '0'.repeat(64), wasm);
  const bytes = Uint8Array.from(meta.authority_commitment);
  const vault = PublicKey.findProgramAddressSync([Buffer.from('Parano1dX-vault'), Buffer.from(bytes)], new PublicKey(program))[0].toBase58();
  return { commitment: hexlify(bytes), vault };
}

test('the vault derived from a root equals what the website derives', async () => {
  for (const root of [Uint8Array.from({ length: 32 }, (_, i) => i + 1), new Uint8Array(randomBytes(32))]) {
    const kept = Uint8Array.from(root);
    const ours = await deriveVault(root), site = await websiteDerives(root);
    assert.equal(ours.commitment, site.commitment);
    assert.equal(ours.vault, site.vault);
    assert.equal(ours.tokenAccount, tokenAddress(site.vault, SOLANA_MAINNET.mint));
    assert.deepEqual(root, kept, 'the caller keeps its root unchanged');
  }
});

test('a fixed throwaway root gives a fixed vault', async () => {
  const ours = await deriveVault(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  assert.equal(ours.commitment, '0x161012bd91d61b67ecf9593ddc3b32fafaf483de31b9e7282d9d964646a280c7');
  assert.equal(ours.vault, vaultAddress(ours.commitment));
});

test('the Solana vault is not the Base vault of the same root', async () => {
  const root = new Uint8Array(randomBytes(32)), wasm = await loadProver();
  const base = await siteProve(new Uint8Array(root), authorityDomain(8453).slice(2), '0'.repeat(64), wasm);
  assert.notEqual((await deriveVault(root, { wasm })).commitment, hexlify(Uint8Array.from(base.meta.authority_commitment)));
});

test('the prover is compiled once', async () => {
  assert.equal(await loadProver(), await loadProver());
});

test('a root must be 32 bytes', async () => {
  for (const bad of [new Uint8Array(31), new Uint8Array(33), 'a'.repeat(64), Array(32).fill(1), undefined])
    await assert.rejects(deriveVault(bad), /Invalid vault root/);
  // A prover with other proof parameters than the vault program expects is refused.
  await assert.rejects(deriveVault(new Uint8Array(randomBytes(32)), { profile: { ...SOLANA_MAINNET, parameters: '0x' + '00'.repeat(32) } }), /Unexpected proof parameters/);
});

const commitment = hexlify(randomBytes(32)), vault = vaultAddress(commitment), usdc = tokenAddress(vault, SOLANA_MAINNET.mint);
const same = (ours, site) => assert.deepEqual(
  { vault: ours.vault, initialized: ours.initialized, lamports: ours.lamports, nonce: ours.nonce, token: ours.tokenAccount, rent: ours.rent, sol: ours.sol, usdc: ours.usdc },
  { vault: site.vault, initialized: site.initialized, lamports: String(site.vaultLamports), nonce: site.nonce, token: site.tokenAccount, rent: site.rentLamports, sol: site.balances.SOL, usdc: site.balances.USDC });

test('reading a vault gives what the website code reads', async () => {
  const cases = [
    {},
    { [vault]: wallet(7000000) },
    { [vault]: wallet(1000) },
    { [vault]: vaultAccount({ commitment, nonce: 4, lamports: 2431560 }) },
    { [vault]: vaultAccount({ commitment, nonce: 12345678901234567890n, lamports: 99000000 }), [usdc]: tokenAccount({ owner: vault, amount: 2500000 }) },
    { [vault]: wallet(5000000), [usdc]: tokenAccount({ owner: vault, amount: 100 }) },
  ];
  for (const accounts of cases) same(await readVault(fakeRpc(accounts), commitment), await siteSnapshot(fakeRpc(accounts), commitment));
});

test('a vault account that is not ours is refused, as the website code refuses it', async () => {
  const other = hexlify(randomBytes(32));
  const cases = [
    { [vault]: vaultAccount({ commitment: other }) },
    { [vault]: vaultAccount({ commitment, magic: 'BANKv002' }) },
    { [vault]: vaultAccount({ commitment, parameters: other }) },
    { [vault]: { ...vaultAccount({ commitment }), owner: TOKEN } },
    { [vault]: { ...wallet(5), data: ['AAAA', 'base64'] } },
    { [vault]: wallet(5000000), [usdc]: tokenAccount({ owner: vault, state: 2 }) },
    { [vault]: wallet(5000000), [usdc]: tokenAccount({ owner: tokenAddress(vault, SOLANA_MAINNET.mint) }) },
    { [vault]: wallet(5000000), [usdc]: tokenAccount({ owner: vault, mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' }) },
    { [vault]: wallet(5000000), [usdc]: tokenAccount({ owner: vault, program: SYSTEM }) },
  ];
  for (const accounts of cases) {
    await assert.rejects(siteSnapshot(fakeRpc(accounts), commitment), /Unexpected/);
    await assert.rejects(readVault(fakeRpc(accounts), commitment), /Unexpected/);
  }
});

test('the wrong network and malformed answers are refused', async () => {
  await assert.rejects(readVault(fakeRpc({}, { genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' }), commitment), /Wrong Solana network/);
  const broken = [
    { getMultipleAccounts: () => ({ context: { slot: 1 }, value: [null] }) },
    { getMultipleAccounts: () => ({ context: { slot: 1 }, value: [{ lamports: 1.5, owner: SYSTEM, data: ['', 'base64'] }, null] }) },
    { getMultipleAccounts: () => ({ context: { slot: 1 }, value: [{ lamports: 5, owner: SYSTEM, data: 'x' }, null] }) },
    { getMultipleAccounts: () => ({ context: { slot: 1 }, value: [{ lamports: 5, owner: 7, data: ['', 'base64'] }, null] }) },
    { getMultipleAccounts: () => ({ value: [null, null] }) },
    { getMultipleAccounts: () => ({ context: { slot: -1 }, value: [null, null] }) },
    { getMultipleAccounts: () => null },
    { getMinimumBalanceForRentExemption: () => '1056640' },
    { getMinimumBalanceForRentExemption: () => -1 },
  ];
  for (const extra of broken) await assert.rejects(readVault(fakeRpc({ [vault]: wallet(5) }, { extra }), commitment), /Invalid Solana RPC answer/);
});

test('a recipient is described from chain: wallet, missing, or something else', async () => {
  const to = new PublicKey(randomBytes(32)).toBase58(), ata = tokenAddress(to, SOLANA_MAINNET.mint);
  assert.deepEqual(await readRecipient(fakeRpc({}, { slot: 77 }), to),
    { address: to, slot: '77', exists: false, plain: false, lamports: '0', usdcAccount: 'missing', walletRent: String(RENT[0]), tokenRent: String(RENT[165]) });
  assert.deepEqual(await readRecipient(fakeRpc({ [to]: wallet(5), [ata]: tokenAccount({ owner: to, amount: 9 }) }, { slot: 78 }), to),
    { address: to, slot: '78', exists: true, plain: true, lamports: '5', usdcAccount: 'ready', walletRent: String(RENT[0]), tokenRent: String(RENT[165]) });
  const tokenHolder = await readRecipient(fakeRpc({ [to]: tokenAccount({ owner: vault }) }), to);
  assert.equal(tokenHolder.exists && !tokenHolder.plain, true);
  // A frozen USDC account, or something else at that address, is reported, not thrown: it only matters for USDC.
  assert.equal((await readRecipient(fakeRpc({ [to]: wallet(5), [ata]: tokenAccount({ owner: to, state: 2 }) }), to)).usdcAccount, 'blocked');
  assert.equal((await readRecipient(fakeRpc({ [to]: wallet(5), [ata]: wallet(5) }), to)).usdcAccount, 'blocked');
  assert.equal((await readVault(fakeRpc({}, { slot: 4242 }), commitment)).slot, '4242');
  await assert.rejects(readRecipient(fakeRpc({}), 'not-an-address'), /Solana address/);
});

test('an RPC address must be HTTPS, or loopback in the development build', () => {
  assert.equal(typeof solanaRpc(SOLANA_MAINNET.rpc), 'function');
  assert.equal(typeof solanaRpc('http://127.0.0.1:8899', { test: true }), 'function');
  for (const bad of ['http://api.mainnet-beta.solana.com', 'http://127.0.0.1:8899', 'https://user:pw@example.com', 'ftp://example.com'])
    assert.throws(() => solanaRpc(bad), /HTTPS Solana RPC/);
  for (const bad of [SOLANA_MAINNET.rpc, 'http://10.0.0.1:8899', 'http://user:pw@127.0.0.1:8899'])
    assert.throws(() => solanaRpc(bad, { test: true }), /local Solana endpoint/);
});

test('a release build has two different built-in providers', () => {
  const rpcs = builtInProviders();
  assert.equal(rpcs.length, 2);
  assert.equal(twoProviders(rpcs), rpcs);
  assert.throws(() => builtInProviders({ ...SOLANA_MAINNET, witness: 'http://example.com' }), /HTTPS Solana RPC/);
});

test('the RPC client returns results and turns every failure into a plain error', async () => {
  const replies = { getSlot: { jsonrpc: '2.0', id: 1, result: 42 }, bad: { jsonrpc: '2.0', id: 1, error: { code: -1, message: 'secret detail' } }, empty: {} };
  let busy = 1, asked = 0;
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => body += chunk).on('end', () => {
      const { method } = JSON.parse(body);
      asked++;
      if (method === 'down') { res.writeHead(500); res.end(); return; }
      if (method === 'busy' && busy-- > 0) { res.writeHead(429); res.end(); return; }
      if (method === 'busy') { res.writeHead(200); res.end(JSON.stringify({ result: 'after a retry' })); return; }
      if (method === 'moved') { res.writeHead(req.url === '/' ? 307 : 200, { Location: '/elsewhere' }); res.end(JSON.stringify({ result: 'followed' })); return; }
      if (method === 'huge') { res.writeHead(200); res.end(JSON.stringify({ result: 'x'.repeat(1100000) })); return; }
      if (method === 'text') { res.writeHead(200); res.end('<html>'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(replies[method]));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const rpc = solanaRpc('http://127.0.0.1:' + server.address().port, { test: true });
    assert.equal(await rpc('getSlot', []), 42);
    await assert.rejects(rpc('bad'), /^Error: Solana RPC request failed$/);
    await assert.rejects(rpc('empty'), /^Error: Solana RPC request failed$/);
    await assert.rejects(rpc('down'), /^Error: Solana RPC is unavailable$/);
    await assert.rejects(rpc('text'), /^Error: Solana RPC request failed$/);
    await assert.rejects(rpc('huge'), /^Error: Solana RPC is unavailable$/);
    // A provider that sends the signer somewhere else is not followed.
    await assert.rejects(rpc('moved'), /^Error: Solana RPC is unavailable$/);
    // A provider that says "too many requests" is asked again.
    asked = 0;
    assert.equal(await rpc('busy'), 'after a retry');
    assert.equal(asked, 2);
  } finally { server.close(); }
  await assert.rejects(solanaRpc('http://127.0.0.1:1', { test: true })('getSlot'), /^Error: Solana RPC is unavailable$/);
});
