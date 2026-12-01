// Tells the owner on Telegram when the fee account of the Solana withdrawal service is low
// or the service stops working, and again when it is fine. Run every few minutes by a
// systemd timer. Same rules as balance-alert.mjs (Base): a new state must be seen on two
// runs in a row before a message goes out, and a failed send is tried again next run.
// The two scripts are separate on purpose: each is installed and run on its own.
import fs from 'node:fs';
import path from 'node:path';

const need = name => { const value = process.env[name]; if (!value) throw Error(`${name} is not set`); return value; };
const secret = name => fs.readFileSync(path.join(need('CREDENTIALS_DIRECTORY'), name), 'utf8').trim();
const stateFile = path.join(need('STATE_DIRECTORY'), 'state.json');
const availabilityUrl = process.env.AVAILABILITY_URL ?? 'http://127.0.0.1:8790/api/solana-mainnet/availability';
// The service wants the network named in every request; it is the folder before the route.
const chain = new URL(availabilityUrl).pathname.split('/').at(-2);
const solanaRpc = process.env.SOLANA_RPC ?? 'https://api.mainnet-beta.solana.com';
const telegram = process.env.TELEGRAM_API ?? 'https://api.telegram.org';
// The service accepts a withdrawal while its fee account holds the rent of one proof buffer
// plus 4,000,000 lamports (relay-server.mjs, availability). This warns that much earlier:
// 5,000,000 lamports is the network cost of about five withdrawals.
const SERVICE_MARGIN = 4000000n;
const headroom = BigInt(process.env.ALERT_HEADROOM_LAMPORTS ?? '5000000');
const sol = lamports => (Number(lamports) / 1e9).toFixed(5);

async function askService() {
  const response = await fetch(availabilityUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chain }), signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Error(`HTTP ${response.status}`);
  return response.json();
}
async function rpc(method, params) {
  const response = await fetch(solanaRpc, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15000) });
  const answer = await response.json();
  if (!response.ok || answer.result === undefined) throw Error(`Solana RPC ${response.status}`);
  return answer.result;
}

async function check() {
  let service;
  try { service = await askService(); } catch (error) { return { state: 'down', error: error.message }; }
  if (typeof service.relayer !== 'string' || !Number.isSafeInteger(service.bufferBytes)) return { state: 'down', error: 'unexpected answer' };
  if (!service.programReady) return { state: 'down', error: `the service reports: ${String(service.status).slice(0, 60)}` };
  const refuses = service.status === 'Relay funding pending';
  try {
    const balance = BigInt((await rpc('getBalance', [service.relayer, { commitment: 'confirmed' }])).value);
    const needed = BigInt(await rpc('getMinimumBalanceForRentExemption', [service.bufferBytes])) + SERVICE_MARGIN;
    const level = needed + headroom;
    if (refuses || balance < needed) return { state: 'low', address: service.relayer, balance, working: false };
    return { state: balance < level ? 'low' : 'ok', address: service.relayer, balance, working: true, needed, level };
  } catch {
    // The public Solana RPC is busy. The service's own word decides; no alarm from a failed reading.
    return refuses ? { state: 'low', address: service.relayer, working: false } : { state: 'ok' };
  }
}

const text = now => ({
  low: () => now.working
    ? `NOID Solana withdrawal service is low: ${sol(now.balance)} SOL. It needs ${sol(now.needed)} SOL to keep working (alert below ${sol(now.level)}). Top up ${now.address} on Solana.`
    : `NOID Solana withdrawal service is too low to work${now.balance === undefined ? '' : `: ${sol(now.balance)} SOL`}. Solana withdrawals are stopped. Top up ${now.address} on Solana.`,
  down: () => `NOID Solana withdrawal service does not answer (${now.error}). Solana withdrawals are stopped until it is back.`,
  ok: () => `NOID Solana withdrawal service is fine again${now.balance === undefined ? '' : `: ${sol(now.balance)} SOL`}.`,
})[now.state]();

async function send(message) {
  // The token is part of the URL, so errors never include the URL.
  const response = await fetch(`${telegram}/bot${secret('telegram-token')}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ chat_id: secret('telegram-chat'), text: message }),
  }).catch(() => { throw Error('Telegram could not be reached'); });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) throw Error(`Telegram refused the message: ${response.status} ${result.description ?? ''}`);
}

let saved = { reported: 'ok', seen: 'ok' };
try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
const now = await check();
const save = next => { fs.writeFileSync(stateFile + '.tmp', JSON.stringify(next)); fs.renameSync(stateFile + '.tmp', stateFile); };
// Remember what was seen first: if sending fails, the next run tries again.
save({ ...saved, seen: now.state });
if (now.state !== saved.reported && now.state === saved.seen) {
  await send(text(now));
  save({ reported: now.state, seen: now.state });
  console.log(`alert sent: ${now.state}`);
} else console.log(`state ${now.state}, reported ${saved.reported}`);
