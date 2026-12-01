// Base withdrawal submitter service. Listens on loopback behind nginx.
// It pays Base gas up front for a user's public withdrawal proof and is paid back by the
// vault in the final proof stage. The rules live in ../independent-exit/submitter-core.mjs
// and submitter-policy.mjs. This file adds only: HTTP, the key file, storage, limits, logs.
//
//   STATE_DIRECTORY        folder for the job journal (set by systemd StateDirectory=)
//   CREDENTIALS_DIRECTORY  folder holding the file `key`: the submitter's private key (LoadCredential=)
//   BASE_RPC               Base RPC endpoint, default https://mainnet.base.org
//   SUBMITTER_PORT         loopback port, default 8792
//   SUBMITTER_ORIGINS      comma-separated web origins allowed to call, default https://vault.parano1d.me
//   SUBMITTER_V1_NEW_JOBS  1 (default): the previous vault (FeeReserve v1, mode 'current') gets new quotes and
//                          withdrawals. 0: refused; a v1 job already started still finishes.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { JsonRpcProvider, Wallet, getAddress } from 'ethers';
import { createSubmitter } from '../independent-exit/submitter-core.mjs';
import { ledger } from './ledger.mjs';
import { stageHistory } from './stage-history.mjs';
import { clientIp, limiter } from '../ops/client-limit.mjs';

const PREFIX = '/api/base-submitter/';
const PORT = Number(process.env.SUBMITTER_PORT || 8792);
const ORIGINS = (process.env.SUBMITTER_ORIGINS || 'https://vault.parano1d.me').split(',');
const STATE = process.env.STATE_DIRECTORY, CREDENTIALS = process.env.CREDENTIALS_DIRECTORY;
if (!STATE || !CREDENTIALS || !Number.isInteger(PORT)) throw Error('STATE_DIRECTORY, CREDENTIALS_DIRECTORY and a port are required');
const V1_NEW_JOBS = process.env.SUBMITTER_V1_NEW_JOBS || '1'; // unset or empty: the default
if (!['0', '1'].includes(V1_NEW_JOBS)) throw Error('SUBMITTER_V1_NEW_JOBS must be 0 or 1');
const log = (event, details = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));

const key = fs.readFileSync(path.join(CREDENTIALS, 'key'), 'utf8').trim();
if (!/^0x[0-9a-f]{64}$/i.test(key)) throw Error('The key file must hold one 32-byte hex private key');
const signer = new Wallet(key);
const provider = new JsonRpcProvider(process.env.BASE_RPC || 'https://mainnet.base.org', 8453, { batchMaxCount: 1, staticNetwork: true });

// Limits per client IP per minute (SVC-03), counted after each request's cheap checks. None of these
// routes spends gas, so there is no global refusal (limiter keeps 1000 clients a minute; more pass uncounted).
// A failed job bans its vault and recipient for a day (ledger.mjs, read from history/);
// too many failed jobs write PAUSED, which only the owner removes.
const LIMIT = {
  early: 300, // every POST before its body is read; nginx already allows only 20 + 10 burst per IP
  quote: 10,  // one quote per review; each costs a few Base RPC reads
  submit: 6,  // submit and legacy: one per withdrawal plus a few "send the same request again"
  stages: 20, // one lookup per opened history row, from local files only
};
const limits = Object.fromEntries(Object.entries(LIMIT).map(([kind, perIp]) => [kind, limiter(perIp)]));
// Gas is spent only by a new job, after its proof was verified on chain. New jobs for all clients
// together are counted there. A backstop: jobs run one at a time and each waits for 7 confirmations.
const jobs = limiter(Infinity, 6);
const PAUSED = path.join(STATE, 'paused');

// One job at a time. The full journal of the running or latest job is in current.json,
// written whole and renamed into place. A short record of every closed job goes to history/.
const current = path.join(STATE, 'current.json');
fs.mkdirSync(path.join(STATE, 'history'), { recursive: true, mode: 0o700 });
const history = () => fs.readdirSync(path.join(STATE, 'history')).filter(name => name.endsWith('.json'))
  .map(name => { try { return JSON.parse(fs.readFileSync(path.join(STATE, 'history', name), 'utf8')); } catch { return null; } });
const persistence = {
  load: async () => fs.existsSync(current) ? JSON.parse(fs.readFileSync(current, 'utf8')) : undefined,
  save: async journal => {
    fs.writeFileSync(current + '.new', JSON.stringify(journal), { mode: 0o600 });
    fs.renameSync(current + '.new', current);
    if (journal.done || journal.failed) {
      const hashes = part => part?.transactions.map(entry => entry.hash);
      fs.writeFileSync(path.join(STATE, 'history', journal.requestHash + '.json'), JSON.stringify({ closed: new Date().toISOString(),
        vault: journal.review.vault, to: journal.review.to, asset: journal.review.asset, amount: journal.review.amount, feeWei: journal.review.feeWei,
        mode: journal.mode, done: Boolean(journal.done), failed: journal.failed, outcome: journal.outcome, payout: hashes(journal.payout), fee: hashes(journal.reimbursement) }), { mode: 0o600 });
      if (journal.failed) {
        if (ledger(history()).pause && !fs.existsSync(PAUSED)) { fs.writeFileSync(PAUSED, new Date().toISOString(), { mode: 0o600 }); log('paused', { reason: 'failed jobs in 24 h' }); }
      }
    }
  },
};
const refuse = (message, status) => { throw Object.assign(Error(message), { status }); };
// M2: the owner moves his funds from the previous vault (FeeReserve v1) first, then sets this to 0.
function checkV1(mode) {
  if (mode === 'current' && V1_NEW_JOBS === '0') refuse('The previous Base vault no longer accepts new withdrawals through this service.', 400);
}
const submitter = await createSubmitter(provider, signer, persistence, {
  admit: () => { if (jobs('all')) refuse('Too many withdrawals are starting. Try again shortly.', 429); },
  refuseNew: checkV1,
});
const paused = () => fs.existsSync(PAUSED);
function checkPaused() {
  if (paused()) refuse('Base withdrawals are paused for a safety check. Your vault funds have not moved.', 503);
}
function checkVault(review) {
  const { banned } = ledger(history());
  if (banned.has(getAddress(review.vault)) || banned.has(getAddress(review.to)))
    refuse('A withdrawal from this vault or to this recipient failed recently. Try again after 24 hours.', 429);
}

// A request is counted only once it has the shape of a real one for this submitter. Junk is
// refused before that, without touching Base, so it cannot use up anyone's limit.
const address = value => { try { return getAddress(value); } catch { return refuse('Invalid request', 400); } };
function shaped(body, kind) {
  const review = body.reviewed;
  if (body.version !== 1 || body.chainId !== 8453 || review?.kind !== kind || address(review.relayer) !== submitter.account)
    refuse('Invalid submission', 400);
  address(review.vault); address(review.to);
}

const routes = {
  async stages(body, ip) {
    // Public hashes only, from closed summaries. Never load a proof journal or
    // submit anything to the chain for a history lookup.
    stageHistory([], body);
    if (limits.stages(ip)) refuse('Too many history requests. Try again shortly.', 429);
    return stageHistory(history(), body);
  },
  async quote(body, ip) {
    if (!['current', 'v2', 'legacy'].includes(body.mode)) refuse('Invalid quote request', 400);
    const vault = address(body.vault);
    checkPaused();
    checkV1(body.mode);
    if (limits.quote(ip)) refuse('Too many requests. Try again shortly.', 429);
    return submitter.quote({ mode: body.mode, create: await provider.getCode(vault) === '0x' });
  },
  async submit(body, ip) {
    shaped(body, 'reimbursed');
    if (limits.submit(ip)) refuse('Too many requests. Try again shortly.', 429);
    checkPaused();
    checkVault(body.reviewed);
    const result = await submitter.submit(body);
    // outcome: 'paid', or 'payoutFailed' for a FeeReserveV2 vault whose recipient refused the payment.
    return { txid: result.payout, transactions: result.transactions, outcome: result.outcome };
  },
  async legacy(body, ip) {
    shaped(body, 'legacy-reimbursed');
    if (limits.submit(ip)) refuse('Too many requests. Try again shortly.', 429);
    checkPaused();
    checkVault(body.reviewed);
    return submitter.submitLegacy(body);
  },
};

const server = http.createServer(async (request, response) => {
  const started = Date.now(), name = request.url.startsWith(PREFIX) ? request.url.slice(PREFIX.length) : '';
  const reply = (status, data) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(data));
    log('request', { route: name, status, ms: Date.now() - started, ...(data.error ? { error: data.error } : {}) });
  };
  try {
    if (request.method === 'GET' && name === 'health') return reply(200, { ...await submitter.health(), paused: paused() });
    if (request.method !== 'POST' || !Object.hasOwn(routes, name)) return reply(404, { error: 'Unknown route' });
    const ip = clientIp(request);
    if (limits.early(ip)) return reply(429, { error: 'Too many requests. Try again shortly.' });
    // A browser puts an Origin header on every one of these POSTs, so a page on another website
    // is refused. The desktop app is not a web page and sends none; it is served.
    const origin = request.headers.origin;
    if ((origin !== undefined && !ORIGINS.includes(origin)) || request.headers['content-type'] !== 'application/json')
      return reply(403, { error: 'Open the wallet to continue.' });
    let text = '';
    for await (const part of request) { text += part; if (text.length > 4000000) return reply(413, { error: 'Request is too large' }); }
    const body = JSON.parse(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Expected a JSON object' });
    reply(200, await routes[name](body, ip));
  } catch (error) {
    // Refusals carry their own status. An RPC problem asks the caller to retry the same request.
    // Anything else is a rejected request; its message says why.
    const retry = !error.status && (error.code && error.code !== 'CALL_EXCEPTION' && error.code !== 'INVALID_ARGUMENT' || /confirmation is pending|confirmation changed/i.test(error.message));
    if (retry) console.error(error);
    reply(error.status || (retry ? 503 : 400), { error: retry ? 'Base network is slow or unavailable. Send the same request again.' : String(error.message).slice(0, 200) });
  }
});

// A job interrupted by a restart or a slow confirmation is finished without waiting for the user.
async function finishInterrupted() {
  try { const result = await submitter.resume(); if (result) log('resumed', result); }
  catch (error) { if (error.status !== 409) log('resume-failed', { error: String(error.message).slice(0, 200) }); }
}
server.listen(PORT, '127.0.0.1', async () => {
  log('started', { port: PORT, origins: ORIGINS, v1NewJobs: V1_NEW_JOBS === '1', ...await submitter.health() });
  await finishInterrupted();
  setInterval(finishInterrupted, 60000).unref();
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
