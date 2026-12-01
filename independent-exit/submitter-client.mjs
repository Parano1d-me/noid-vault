// Transport to the withdrawal service. Requests contain public withdrawal details and
// proofs, never wallet secrets. Every answer is untrusted: the caller checks the quote
// against its own rules and the result on chain.
import { baseStageHashes } from './base-stage-history.mjs';
// A release build talks to one HTTPS address; the development build only to loopback.
function serviceAddress(url, test) {
  const parsed = new URL(url);
  const plain = !parsed.username && !parsed.password && !parsed.search && !parsed.hash && parsed.pathname.endsWith('/');
  if (test) {
    if (!plain || parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))
      throw Error('Development build requires a local test submitter');
  } else if (!plain || parsed.protocol !== 'https:') throw Error('Use an HTTPS withdrawal service address');
  return parsed;
}

// Reads at most 8 KB. Answers are a few hundred bytes; anything larger is not ours.
async function boundedText(response) {
  if (Number(response.headers.get('content-length') || 0) > 8192) throw Error('Invalid withdrawal service response');
  const reader = response.body?.getReader();
  if (!reader) throw Error('Invalid withdrawal service response');
  const decoder = new TextDecoder(); let text = '', bytes = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > 8192) { await reader.cancel(); throw Error('Invalid withdrawal service response'); }
      text += decoder.decode(item.value, { stream: true });
    }
    text += decoder.decode();
  } finally { reader.releaseLock(); }
  return text;
}

const hash = value => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);

export function submitterClient(url, { test = false } = {}) {
  const base = serviceAddress(url, test);
  async function post(route, data, timeout) {
    let response;
    try {
      response = await fetch(new URL(route, base), { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data), redirect: 'error', signal: AbortSignal.timeout(timeout) });
    } catch { throw Error('Withdrawal service is unavailable'); }
    let text, value;
    // An answer that breaks off or times out halfway is the same to the user as no answer.
    try { text = await boundedText(response); }
    catch (error) { throw Error(error.message === 'Invalid withdrawal service response' ? error.message : 'Withdrawal service is unavailable'); }
    try { value = JSON.parse(text); } catch { value = undefined; }
    if (!response.ok) {
      // The service explains a refusal in one short sentence. Show that, as plain text.
      const reason = typeof value?.error === 'string' ? value.error.replace(/[^\x20-\x7e]/g, '').slice(0, 200) : '';
      throw Error(reason || 'Withdrawal service is unavailable');
    }
    if (!value || typeof value !== 'object') throw Error('Invalid withdrawal service response');
    return value;
  }
  async function submitDetails(proof) {
    const result = await post('submit', proof, 300000);
    if (!hash(result.txid)) throw Error('Invalid withdrawal service response');
    return { txid: result.txid, transactions: baseStageHashes(result.transactions, result.txid) };
  }
  return {
    async quote(payment) {
      const quote = await post('quote', payment, 12000);
      if (typeof quote.relayer !== 'string' || typeof quote.feeWei !== 'string') throw Error('Invalid withdrawal service response');
      return { relayer: quote.relayer, feeWei: quote.feeWei };
    },
    async submit(proof) {
      return (await submitDetails(proof)).txid;
    },
    submitDetails,
    async stages(vault, txid) {
      if (typeof vault !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(vault) || !hash(txid)) throw Error('Invalid history lookup');
      const result = await post('stages', { vault, txid }, 12000);
      if (typeof result.vault !== 'string' || result.vault.toLowerCase() !== vault.toLowerCase() ||
          !hash(result.txid) || result.txid.toLowerCase() !== txid.toLowerCase()) throw Error('Invalid history lookup response');
      return baseStageHashes(result.transactions, txid);
    },
    // Legacy vault: one request carries the payout proof and the fee proof. The reply names
    // the payout transaction and, when the fee was collected, the fee transaction.
    async legacy(proofs) {
      const result = await post('legacy', proofs, 600000);
      if (!hash(result.payout) || (result.fee !== null && !hash(result.fee))) throw Error('Invalid withdrawal service response');
      return { payout: result.payout, fee: result.fee };
    },
  };
}
