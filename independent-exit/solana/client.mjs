// Transport to the Solana withdrawal service (relay-server.mjs and split-service.mjs on the server).
// Requests carry public withdrawal details and NOID proofs, never a wallet secret. Every answer is
// untrusted: a quote goes through review.mjs, a result through verify.mjs.
// The caller passes the address: HTTPS in a release build (which must pass its one built-in
// address), loopback only in the development build.
import { SOLANA_MAINNET } from './config.mjs';
import { boundedText } from './transport.mjs';

// A status answer carries every transaction of the run (about 30 KB). Read at most 512 KB.
const LIMIT = 512 * 1024;
const invalid = () => Error('Invalid withdrawal service response');
const STAGES = ['review', 'queued', 'checking', 'paying-recipient', 'paying-fee', 'paused', 'rejected', 'complete', 'resolved'];
const identifier = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const hash = value => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
// HTTP 429: the service limits each client per minute (SVC-03). That is busy, not unavailable.
export const SERVICE_BUSY = 'The withdrawal service is busy. Try again in a minute.';
const plain = value => typeof value === 'string' ? value.replace(/[^\x20-\x7e]/g, '').slice(0, 200) : '';

function serviceAddress(url, test) {
  let parsed;
  try { parsed = new URL(url); } catch { parsed = undefined; }
  const tidy = parsed && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && parsed.pathname.endsWith('/');
  if (test) {
    if (!tidy || parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) throw Error('Development build requires a local test service');
  } else if (!tidy || parsed.protocol !== 'https:') throw Error('Use an HTTPS withdrawal service address');
  return parsed;
}

// What the signer uses from a status answer: the stage, the two transaction ids once each part is
// complete (hints, checked on chain by verify.mjs), and how far the proof being sent has come.
function reduce(value, id) {
  if (!value || typeof value !== 'object' || (id && value.id !== id) || !identifier(value.id) || !STAGES.includes(value.stage) ||
      !Array.isArray(value.children) || value.children.length !== 2) throw invalid();
  const done = value.children.map(child => {
    if (child === null) return null;
    if (typeof child !== 'object') throw invalid();
    if (child.stage !== 'complete' && value.stage !== 'resolved') return null;
    // A crash can leave a finalized payout's child paused. Resolved bundles may
    // expose its saved payout signature as a hint; verifyWithdrawal, never the
    // service stage, decides whether it matches the approved payment.
    let signature=child.signature;
    if (!signature && value.stage === 'resolved') {
      const payouts=Array.isArray(child.done)?child.done.filter(row=>row?.kind==='payout'):[];
      if(payouts.length>1)throw invalid();
      signature=payouts[0]?.signature;
    }
    if(!signature&&child.stage!=='complete')return null;
    if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) throw invalid();
    return signature;
  });
  const running = ['paying-recipient', 'paying-fee'].indexOf(value.stage), progress = running < 0 ? null : value.children[running]?.progress;
  if (progress && !(Number.isSafeInteger(progress.index) && Number.isSafeInteger(progress.total) && progress.index >= 0 && progress.index <= progress.total)) throw invalid();
  // serviceMessage is the service's own explanation of a pause or refusal. Show it only as such.
  return { id: value.id, stage: value.stage, serviceMessage: plain(value.error) || null, payment: done[0], fee: done[1],
    step: progress ? { proof: running + 1, index: progress.index, total: progress.total } : null };
}

export function solanaService(url, { test = false, profile = SOLANA_MAINNET } = {}) {
  const base = serviceAddress(url, test);
  async function post(route, data, timeout) {
    let response, text, value;
    try {
      response = await fetch(new URL(route, base), { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...data, chain: profile.chain }), redirect: 'error', signal: AbortSignal.timeout(timeout) });
    } catch { throw Error('Withdrawal service is unavailable'); }
    if (response.status === 429) { await response.body?.cancel().catch(() => {}); throw Error(SERVICE_BUSY); }
    // An answer that breaks off or times out halfway is the same to the user as no answer.
    try { text = await boundedText(response, LIMIT); }
    catch (error) { throw response.ok && /too large/.test(error.message) ? invalid() : Error('Withdrawal service is unavailable'); }
    try { value = JSON.parse(text); } catch { value = undefined; }
    // The service explains a refusal in one short sentence. It is shown as plain text and marked
    // as the service's words, so it cannot pass for a message of the signer itself.
    const reason = response.status === 400 ? plain(value?.error) : '';
    if (!response.ok) throw Error(reason ? 'The withdrawal service says: ' + reason : 'Withdrawal service is unavailable');
    if (!value || typeof value !== 'object') throw invalid();
    return value;
  }
  const known = id => { if (!identifier(id)) throw Error('Invalid withdrawal identifier'); return id; };
  return {
    async availability() {
      const value = await post('availability', {}, 20000);
      if (typeof value.ready !== 'boolean') throw invalid();
      return { ready: value.ready, status: plain(value.status) };
    },
    // The answer is returned as it came. Only reviewWithdrawal() decides what it is worth.
    async quote(payment) {
      const value = await post('quote', payment, 60000);
      if (Array.isArray(value)) throw invalid();
      return value;
    },
    async withdraw(id, proofs) {
      known(id);
      if (!Array.isArray(proofs) || proofs.length !== 2 || !proofs.every(p => p && hash(p.request) && hash(p.context) && typeof p.proof === 'string'))
        throw Error('Invalid NOID proofs');
      return reduce(await post('withdraw', { id, proofs: proofs.map(p => ({ request: p.request, context: p.context, proof: p.proof })) }, 180000), id);
    },
    async status(id) { return reduce(await post('status', { id: known(id) }, 20000), id); },
    // Asks the service to continue a paused withdrawal. Safe to repeat.
    async resume(id) { return reduce(await post('resume', { id: known(id) }, 20000), id); },
    // Withdrawals of this vault that the service has accepted and not finished.
    async pending(commitment) {
      if (!hash(commitment)) throw Error('Invalid vault commitment');
      const value = await post('pending', { commitment }, 20000);
      if (!Array.isArray(value) || value.length > 20) throw invalid();
      return value.map(item => reduce(item));
    },
  };
}
