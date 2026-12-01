import { createHash } from 'node:crypto';
import { addressExplorer } from './address-explorer.mjs';
import { boundedText } from './solana/transport.mjs';

const ENDPOINT = 'https://vault.parano1d.me/app/deposits/history';
const unsigned = value => Number.isSafeInteger(value) && value >= 0;
const decimal = value => typeof value === 'string' && /^[1-9][0-9]{0,77}$/.test(value);

// Display-only records. Nothing in this module can authorize, submit, confirm or
// clear a withdrawal. Treat the tracker as an untrusted source of public data.
// The tracker knows Base USDC deposits as mode 'current', whichever Base vault the address belongs to.
const trackerMode = mode => mode === 'v2' ? 'current' : mode;

export function incomingPage(reply, state, after = 0) {
  addressExplorer(state);
  const base = trackerMode(state.mode) === 'current';
  const address = base ? state.vault.toLowerCase() : state.vault;
  if (!reply || reply.version !== 1 || reply.mode !== trackerMode(state.mode) || reply.address !== address ||
      !Array.isArray(reply.rows) || reply.rows.length > 100 || !unsigned(reply.startedAt) ||
      !unsigned(reply.next) || reply.next < after ||
      !['ready', 'unavailable', 'gap', 'more'].every(key => typeof reply[key] === 'boolean')) throw Error('Invalid deposit history response');
  let previous = after;
  const entries = reply.rows.map(row => {
    const txPattern = base ? /^0x[0-9a-fA-F]{64}$/ : state.mode === 'solana' ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/ : /^[0-9a-f]{64}$/;
    const assets = base ? ['USDC'] : state.mode === 'solana' ? ['SOL', 'USDC'] : ['NOID'];
    if (!row || !unsigned(row.sequence) || row.sequence <= previous || row.sequence > reply.next ||
        typeof row.txid !== 'string' || !txPattern.test(row.txid) ||
        typeof row.event !== 'string' || !/^[0-9A-Za-z:.-]{1,160}$/.test(row.event) ||
        !assets.includes(row.asset) || !decimal(row.amount) || !unsigned(row.timestamp) ||
        row.timestamp < reply.startedAt || row.timestamp > Date.now() / 1000 + 300 ||
        !unsigned(row.height)) throw Error('Invalid deposit history record');
    if (row.sender !== null) addressExplorer({ mode: state.mode, vault: row.sender });
    previous = row.sequence;
    return { id: 'incoming-' + createHash('sha256').update(`${state.mode}:${address}:${row.event}`).digest('hex'),
      mode: state.mode, vault: state.vault, direction: 'incoming', asset: row.asset, amount: row.amount,
      sender: row.sender, recipient: state.vault, startedAt: new Date(row.timestamp * 1000).toISOString(),
      updatedAt: new Date().toISOString(), status: 'received', txid: row.txid, fee: null,
      sequence: row.sequence, height: row.height };
  });
  if (reply.next !== previous) throw Error('Deposit history cursor skips records');
  const messages = [];
  if (base) messages.push('Base ETH deposits are available through the explorer link.');
  messages.push(`Incoming tracking started ${new Date(reply.startedAt * 1000).toLocaleString()}.`);
  if (!reply.ready) messages.push('The tracker is starting. Refresh history shortly.');
  if (reply.unavailable) messages.push('Deposit tracking is temporarily unavailable; saved history is retained.');
  if (reply.gap) messages.push('There is a gap in deposit coverage. Check the explorer for missing activity.');
  if (reply.more) messages.push('More deposits are available. Refresh history to load the next batch.');
  return { entries, message: messages.join(' ') };
}

export async function fetchIncoming(state, after = 0, fetcher = fetch) {
  addressExplorer(state);
  if (!['current', 'v2', 'solana', 'native'].includes(state.mode) || !unsigned(after)) throw Error('Unsupported deposit history request');
  const response = await fetcher(ENDPOINT, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ mode: trackerMode(state.mode), address: state.vault, after,
      ...(state.mode === 'solana' && state.tokenAccount ? { tokenAccount: state.tokenAccount } : {}) }) });
  if (!response.ok) throw Error('Deposit tracker unavailable');
  return incomingPage(JSON.parse(await boundedText(response, 256 * 1024)), state, after);
}
