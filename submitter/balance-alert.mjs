// Tells the owner on Telegram when the Base submitter wallet is low or the service stops
// answering, and again when it is fine. Run every few minutes by a systemd timer.
// A new state must be seen on two runs in a row before a message goes out, so a single
// failed check (service restart, RPC hiccup) does not alert.
import fs from 'node:fs';
import path from 'node:path';

const need = name => { const value = process.env[name]; if (!value) throw Error(`${name} is not set`); return value; };
const secret = name => fs.readFileSync(path.join(need('CREDENTIALS_DIRECTORY'), name), 'utf8').trim();
const stateFile = path.join(need('STATE_DIRECTORY'), 'state.json');
const healthUrl = process.env.HEALTH_URL ?? 'http://127.0.0.1:8792/api/base-submitter/health';
const telegram = process.env.TELEGRAM_API ?? 'https://api.telegram.org';
const quoteUrl = process.env.QUOTE_URL ?? healthUrl.replace(/health$/, 'quote');
const origin = process.env.SUBMITTER_ORIGIN ?? 'https://vault.parano1d.me';
// The alert level follows the Base fee. The service quotes only while it holds twice the
// cost of one withdrawal, and the fee it quotes is that cost plus 25%. This warns at twice
// what the service needs, so a fee spike is noticed before quotes stop. ALERT_BELOW_WEI is
// the level it never goes under.
const below = BigInt(process.env.ALERT_BELOW_WEI ?? '3000000000000000');
const eth = wei => (Number(wei) / 1e18).toFixed(5);

async function check() {
  try {
    const response = await fetch(healthUrl, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const { address, balanceWei } = await response.json();
    const balance = BigInt(balanceWei);
    // Ask for a quote the way the wallet does. The submitter's own address has no contract,
    // so the quote includes creating a vault: the dearest case. Mode v2: the previous vault ('current')
    // no longer takes new jobs (SUBMITTER_V1_NEW_JOBS=0), so its quote is refused.
    const asked = await fetch(quoteUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ vault: address, mode: 'v2' }), signal: AbortSignal.timeout(15000) });
    const quote = await asked.json().catch(() => ({}));
    if (asked.status === 503 && /funds/.test(quote.error ?? '')) return { state: 'low', address, balance, quoting: false };
    if (!asked.ok || !/^[1-9][0-9]*$/.test(quote.feeWei ?? '')) throw Error(`quote HTTP ${asked.status}`);
    const needed = 2n * BigInt(quote.feeWei) * 100n / 125n;
    const level = 2n * needed > below ? 2n * needed : below;
    return { state: balance < level ? 'low' : 'ok', address, balance, quoting: true, needed, level };
  } catch (error) { return { state: 'down', error: error.message }; }
}

const text = now => ({
  low: () => now.quoting
    ? `NOID Base submitter is low: ${eth(now.balance)} ETH. At the current Base fee it needs ${eth(now.needed)} ETH to keep working (alert below ${eth(now.level)}). Top up ${now.address} on Base.`
    : `NOID Base submitter is too low to work: ${eth(now.balance)} ETH does not cover a withdrawal at the current Base fee. Base withdrawals are stopped. Top up ${now.address} on Base.`,
  down: () => `NOID Base submitter does not answer (${now.error}). Base withdrawals are stopped until it is back.`,
  ok: () => `NOID Base submitter is fine again: ${eth(now.balance)} ETH.`,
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
