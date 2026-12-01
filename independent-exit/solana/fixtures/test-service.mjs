// Test support for tests/solana-withdraw.test.mjs and test-desktop.mjs. Not shipped with the signer.
// A small Solana that changes when a withdrawal runs, and the REAL service code (split-service.mjs,
// the code on the server) in front of it. Only two things are stand-ins: packing a proof (needs the
// server's tools) and sending to Solana (here: the payment is applied to the small chain).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { encodeBase58, hexlify } from 'ethers';
import { MAIN } from '../../../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { withdrawals } from '../../../multichain/solana-existing-vault-fees/split-service.mjs';
import { tokenAddress, vaultAddress } from '../address.mjs';
import { RELAYER, RENT, TOKEN, tokenAccount, vaultAccount, wallet } from './test-chain.mjs';

const profile = { ...MAIN, chain: 'solana-mainnet' };
const u64 = value => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const bytes = entry => Buffer.from(entry.data[0], 'base64');
// An address a private key can exist for.
export const keyAddress = () => { for (;;) { const b = randomBytes(32); if (PublicKey.isOnCurve(b)) return new PublicKey(b).toBase58(); } };

// The small chain. accounts: address -> account entry, as a Solana RPC returns it.
export function testWorld({ slot = 469000000 } = {}) {
  // samples: what mainnet answered on 15 Nov 2026 (280 slots a minute).
  const world = { slot, accounts: { [RELAYER]: wallet(2000000000) }, transactions: {}, commitments: {}, down: false, samples: [{ numSlots: 280, samplePeriodSecs: 60 }] };
  // One caller per provider: the signer wants two different ones.
  world.rpc = () => async (method, params = []) => {
    if (world.down) throw Error('Solana RPC is unavailable');
    if (method === 'getGenesisHash') return MAIN.genesis;
    if (method === 'getSlot') return world.slot;
    if (method === 'getMinimumBalanceForRentExemption') return RENT[params[0]];
    if (method === 'getMultipleAccounts') return { context: { slot: world.slot }, value: params[0].map(key => world.accounts[key] ?? null) };
    if (method === 'getTransaction') return world.transactions[params[0]] ?? null;
    if (method === 'getSignatureStatuses') return {value:params[0].map(id=>world.transactions[id]?{confirmationStatus:'finalized',err:null,slot:world.transactions[id].slot}:null)};
    if (method === 'getLatestBlockhash') return { value: { blockhash: 'FQg7TEJUn6to5uxePuHBvSq6QGzXnyeTeg6sZh2d6QfB', lastValidBlockHeight: 1 } };
    if (method === 'getFeeForMessage') return { value: 5000 };
    if (method === 'getRecentPerformanceSamples') return world.samples;
    throw Error('Unexpected RPC call ' + method);
  };
  // A vault with funds. fresh: only a deposit address so far, never withdrawn from.
  world.vault = ({ commitment = hexlify(randomBytes(32)), nonce = 4, sol = 50000000, usdc = 9000000, fresh = false } = {}) => {
    const vault = vaultAddress(commitment), lamports = RENT[80] + sol;
    world.commitments[vault] = commitment;
    world.accounts[vault] = fresh ? wallet(lamports) : vaultAccount({ commitment, nonce, lamports });
    if (usdc !== null) world.accounts[tokenAddress(vault, MAIN.mint)] = tokenAccount({ owner: vault, amount: usdc });
    return { commitment, vault, tokenAccount: tokenAddress(vault, MAIN.mint) };
  };
  const tokens = address => world.accounts[address] ? bytes(world.accounts[address]).readBigUInt64LE(64) : 0n;
  // What the vault program does with an accepted proof: one transfer t = { vault, to, asset, amount,
  // nonce, expiry }. Returns the id of the transaction that did it.
  world.pay = t => {
    const usdc = t.asset === 'USDC', amount = BigInt(t.amount), job = keyAddress(), v = world.accounts[t.vault];
    const mine = tokenAddress(t.vault, MAIN.mint), theirs = tokenAddress(t.to, MAIN.mint);
    const counter = v?.owner === MAIN.program ? bytes(v).readBigUInt64LE(40) : 0n;
    if (!v || counter !== BigInt(t.nonce) || world.slot > Number(t.expiry)) throw Error('Transaction rejected. Your unfinished proof buffer can be reclaimed.');
    const keys = [...new Set([RELAYER, job, t.vault, t.to, ...(usdc ? [MAIN.mint, mine, theirs, TOKEN] : []), MAIN.program])];
    const at = address => keys.indexOf(address), lamports = () => keys.map(key => world.accounts[key]?.lamports ?? 0);
    const held = () => [mine, theirs].filter(a => world.accounts[a]).map(a => ({ accountIndex: at(a), mint: MAIN.mint, uiTokenAmount: { amount: tokens(a).toString() } }));
    const before = lamports(), tokensBefore = held();
    world.accounts[t.vault] = vaultAccount({ commitment: world.commitments[t.vault], nonce: counter + 1n, lamports: v.lamports - (usdc ? 0 : Number(amount)) });
    if (usdc) {
      world.accounts[mine] = tokenAccount({ owner: t.vault, amount: tokens(mine) - amount });
      world.accounts[theirs] = tokenAccount({ owner: t.to, amount: tokens(theirs) + amount });
    } else world.accounts[t.to] = wallet((world.accounts[t.to]?.lamports ?? 0) + Number(amount));
    const data = Buffer.concat([Buffer.from([2]), u64(t.nonce), u64(t.amount), u64(t.expiry), Buffer.alloc(4), Buffer.alloc(16, 7)]);
    const signature = encodeBase58(Buffer.concat([Buffer.from([9]), randomBytes(63)]));
    world.slot += 150;
    world.transactions[signature] = { slot: world.slot,
      transaction: { signatures: [signature], message: { accountKeys: keys, instructions: [{ programIdIndex: at(MAIN.program),
        accounts: [t.vault, t.to, job, RELAYER, ...(usdc ? [MAIN.mint, mine, theirs, TOKEN] : [])].map(at), data: encodeBase58(data) }] } },
      meta: { err: null, preBalances: before, postBalances: lamports(), innerInstructions: [], loadedAddresses: { writable: [], readonly: [] },
        preTokenBalances: tokensBefore, postTokenBalances: held() } };
    return signature;
  };
  return world;
}

// The real service code on that chain, served over HTTP with the request rules of relay-server.mjs.
// Switches for a test: ready, route (false: the address does not exist yet), down (no answer at all),
// dropReply (a route name: the request is done, the answer is lost, once), rejectNext (the check
// before sending fails), pauseFee (the fee part pauses that many times), slow (ms per progress report).
// tamper (a function that changes a quote before it is answered, as a dishonest service would).
export async function testService(world, { prefix = '/app/solana-mainnet/' } = {}) {
  const STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'noid-solana-test-service-'));
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8')), jobDir = id => path.join(STATE, id);
  const journal = id => path.join(jobDir(id), 'journal.json'), save = j => fs.writeFileSync(journal(j.id), JSON.stringify(j));
  // Copied from relay-server.mjs (that file starts a server when imported).
  const publicStatus = j => ({ id: j.id, stage: j.stage, progress: j.progress, error: j.error || null, signature: j.signature || null,
    reviewed: j.reviewed, done: j.done, includedAt: j.includedAt, finalizedAt: j.finalizedAt, networkStartedAt: j.networkStartedAt,
    feeLamports: j.feeLamports ?? null, feeReconciliationPending: j.feeReconciliationPending === true });
  const control = { ready: true, route: true, down: false, dropReply: null, rejectNext: false, pauseFee: 0, slow: 0, tamper: null, received: [], requests: [] };
  let working = false;
  const service = withdrawals({ config: { relayer: RELAYER }, rpc: world.rpc(), recoveryRpcs: [world.rpc(),world.rpc()], profile, STATE, read, jobDir, save, publicStatus,
    atomic: (file, value) => fs.writeFileSync(file, JSON.stringify(value)),
    availability: async () => ({ ready: control.ready && !working, status: working ? 'Processing withdrawal' : control.ready ? 'Ready' : 'Service is being set up' }),
    commitment: s => s.startsWith('0x') ? s : '0x' + s, pubkey: s => new PublicKey(s).toBase58(),
    // Stand-in for the server's packer: remembers what the signer sent, returns bytes of the right size.
    pack: async proof => { control.received.push(proof); return { base: Buffer.alloc(9332).toString('base64'), deltas: Array.from({ length: 64 }, () => Buffer.alloc(12).toString('base64')) }; },
    preflightBundle: async () => { if (control.rejectNext) { control.rejectNext = false; throw Error('The proof check before sending failed. Nothing was sent.'); } },
    // Stand-in for sending about 85 transactions: reports progress, then the chain makes the payment.
    perform: async id => {
      const j = read(journal(id)), r = j.reviewed;
      if (j.stage === 'complete') return publicStatus(j);
      if (r.kind === 'migration-fee' && control.pauseFee > 0) { control.pauseFee--; j.stage = 'paused'; j.error = 'Transport temporarily unavailable'; save(j); return publicStatus(j); }
      for (const index of control.slow ? [12, 50, 87] : []) {
        j.stage = 'network'; j.progress = { stage: 'network', index, total: 87 }; save(j);
        await new Promise(resolve => setTimeout(resolve, control.slow));
      }
      try { j.signature = world.pay({ vault: r.vault, to: r.to, asset: r.asset, amount: r.amount, nonce: r.nonce, expiry: r.expiry }); }
      catch (error) { j.stage = 'paused'; j.error = error.message; save(j); return publicStatus(j); }
      j.stage = 'complete'; j.error = null; j.progress = { stage: 'finalizing', index: 87, total: 87 }; save(j);
      return publicStatus(j);
    },
    acquire: () => working ? false : (working = true), release() { working = false; }, assertNoPending() {} });
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin, mode = req.url.split('/').at(-1);
    if (control.down) { req.socket.destroy(); return; }
    if (!control.route) { res.writeHead(404); res.end(); return; }
    if (req.method !== 'POST' || (origin && origin !== 'http://' + req.headers.host) || !['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'])) { res.writeHead(403); res.end(); return; }
    let out, status = 200;
    try {
      if (req.url !== prefix + mode || req.headers['content-type'] !== 'application/json') throw Error('Invalid request');
      const limit = mode === 'withdraw' ? 6000000 : 20000; let size = 0; const chunks = [];
      for await (const chunk of req) { size += chunk.length; if (size > limit) throw Error('Request too large'); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body.chain !== profile.chain) throw Error('Wrong network');
      control.requests.push(mode);
      if (mode === 'quote' && typeof body.commitment === 'string' && typeof body.vault === 'string') world.commitments[body.vault] = body.commitment;
      out = mode === 'availability' ? { ready: control.ready && !working, status: working ? 'Processing withdrawal' : control.ready ? 'Ready' : 'Service is being set up', relayer: RELAYER } : await service.dispatch(mode, body);
      if (mode === 'quote' && control.tamper) { out = structuredClone(out); control.tamper(out); }
    } catch (e) { status = 400; out = { error: e.message.slice(0, 180) }; }
    if (control.dropReply === mode) { control.dropReply = null; req.socket.destroy(); return; }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(out));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const bundle = id => path.join(jobDir(id), 'bundle.json');
  return { control, url: `http://127.0.0.1:${server.address().port}${prefix}`,
    // The service's own record of a withdrawal, to read or change in a test.
    record: id => read(bundle(id)), rewrite: (id, change) => { const b = read(bundle(id)); change(b); fs.writeFileSync(bundle(id), JSON.stringify(b)); },
    rewritePart: (id, change) => {const j=read(journal(id));change(j);save(j);},
    idle: async () => { while (working) await new Promise(resolve => setTimeout(resolve, 10)); },
    close: async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(STATE, { recursive: true, force: true }); } };
}

// The small chain as a JSON-RPC address on this computer, for the app in test-desktop.mjs.
export async function testRpcServer(world) {
  const rpc = world.rpc();
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    let reply;
    try { const { id, method, params } = JSON.parse(text); reply = { jsonrpc: '2.0', id, result: await rpc(method, params) }; }
    catch (error) { reply = { jsonrpc: '2.0', id: null, error: { code: -32000, message: String(error.message) } }; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(reply));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(resolve => server.close(resolve)) };
}
