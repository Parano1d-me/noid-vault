// Second view for native NOID: before the app says "confirmed", the public Parano1d explorer
// (an independent community project, reached directly, not through our server) must show the
// same receipt in the same canonical block as our node. It only reads; it never submits.
// What it does not cover: who runs the explorer is unknown, and it learns this computer's IP
// address and the transaction id. (Background: private audit notes, open risks of 15 Nov 2026.)
import { NATIVE_MAINNET } from './native-config.mjs';
import { verifyNativeConfirmation } from './native.mjs';
import { boundedText } from './solana/transport.mjs';

export const NATIVE_EXPLORER = 'https://noidexplorer.org/api/v1/';
const address = /^o1[023456789acdefghjklmnpqrstuvwxyz]{58}$/;
const hash = /^[0-9a-f]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;
const unsigned = value => Number.isSafeInteger(value) && value >= 0;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function expectedInputs(review) {
  if (!review || !address.test(review.owner) || !address.test(review.recipient) || !unsigned(review.amount) || review.amount === 0 ||
      !unsigned(review.fee) || !unsigned(review.state?.relayFloor) || review.fee < review.state.relayFloor ||
      !Array.isArray(review.state?.utxos) || !Array.isArray(review.selectedSlots) || review.selectedSlots.length === 0 ||
      !review.selectedSlots.every(unsigned) || new Set(review.selectedSlots).size !== review.selectedSlots.length)
    throw Error('Invalid native payment review');
  const slots = new Map();
  for (const row of review.state.utxos) {
    const id = typeof row?.creationId === 'number' && unsigned(row.creationId) ? String(row.creationId) : row?.creationId;
    if (!row || !unsigned(row.slotIndex) || !unsigned(row.value) || slots.has(row.slotIndex) ||
        !(typeof id === 'string' && decimal.test(id)) || BigInt(id) >= 1n << 64n ||
        BigInt(id) >> 62n === 1n) throw Error('Invalid native selected input');
    slots.set(row.slotIndex, { ...row, creationId: id });
  }
  const chosen = review.selectedSlots.map(index => {
    const row = slots.get(index);
    if (!row) throw Error('Invalid native selected input');
    return { slotIndex: index, value: row.value, creationId: row.creationId };
  });
  const total = chosen.reduce((sum, row) => sum + BigInt(row.value), 0n);
  if (total < BigInt(review.amount) + BigInt(review.fee)) throw Error('Invalid native payment totals');
  return { chosen, total, change: total - BigInt(review.amount) - BigInt(review.fee) };
}

// null = not indexed (yet); throws 'unreachable' for anything that is not a JSON answer.
async function explorerJson(resource, fetcher, base) {
  let response;
  try {
    response = await fetcher(base + resource, { method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(12000) });
  } catch { throw Error('unreachable'); }
  if (response.status === 404) return null;
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('application/json')) throw Error('unreachable');
  try {
    // creation_id is a uint64; keep its source digits if the explorer sends a JSON number.
    return JSON.parse(await boundedText(response, 1024 * 1024), (key, value, context) =>
      key === 'creation_id' && typeof value === 'number' ? (decimal.test(context?.source ?? '') ? context.source : 'imprecise') : value);
  } catch { throw Error('unreachable'); }
}

// Returns a reason the receipt differs from the saved review, or null when it is the same payment.
function difference(review, expected, txid, r) {
  if (!r || typeof r !== 'object' || Array.isArray(r) || r.txid !== txid) return 'transaction id';
  if (r.coinbase !== false || r.development_payout !== false || r.trade_count !== 0) return 'unexpected transaction type';
  if (r.input_owner !== review.owner) return 'input owner differs from the saved wallet';
  if (r.fee_micronoid !== review.fee) return `fee differs from saved ${review.fee} micro-NOID`;
  if (typeof r.input_sum_micronoid !== 'string' || !decimal.test(r.input_sum_micronoid) || BigInt(r.input_sum_micronoid) !== expected.total) return 'input total';
  if (typeof r.output_sum_micronoid !== 'string' || !decimal.test(r.output_sum_micronoid) || BigInt(r.output_sum_micronoid) !== expected.total - BigInt(review.fee)) return 'output total';
  if (!Array.isArray(r.inputs) || r.inputs.length !== expected.chosen.length) return 'input count';
  const inputs = new Map(expected.chosen.map(row => [row.slotIndex, row]));
  for (const input of r.inputs) {
    const chosen = inputs.get(input?.slot_index);
    if (!chosen || input.native !== false || input.owner !== review.owner || input.amount_micronoid !== chosen.value ||
        String(input.creation_id) !== chosen.creationId) return `input slot ${input?.slot_index}`;
    inputs.delete(input.slot_index);
  }
  if (!Array.isArray(r.outputs)) return 'invalid outputs';
  let received = 0n, change = 0n;
  for (const output of r.outputs) {
    if (!output || output.native !== false) return 'unexpected transaction type';
    if (!unsigned(output.amount_micronoid) || output.amount_micronoid === 0) return 'invalid output amount';
    if (output.owner === review.recipient) received += BigInt(output.amount_micronoid);
    else if (output.owner === review.owner) change += BigInt(output.amount_micronoid);
    else return 'unexpected output recipient';
  }
  if (review.recipient === review.owner)
    return received === expected.total - BigInt(review.fee) && change === 0n ? null : 'self-payment total';
  return received === BigInt(review.amount) && change === expected.change ? null : 'recipient amount or change';
}

// This supplies a candidate height only. The native verifier must independently
// establish exact receipt/inclusion against the node's current canonical chain.
export async function locateWithExplorer(review, txid, { fetcher = fetch, base = NATIVE_EXPLORER } = {}) {
  if (!hash.test(txid)) throw Error('Invalid native transaction ID');
  const expected = expectedInputs(review);
  let receipt;
  try { receipt = await explorerJson('tx/' + txid, fetcher, base); }
  catch { throw Error('NOID recovery lookup unavailable at noidexplorer.org. Recovery record retained; Resume later.'); }
  if (receipt === null) return null;
  const reason = difference(review, expected, txid, receipt);
  if (reason) throw Error(`NOID recovery receipt differs (${reason}). Recovery record retained.`);
  const block = receipt.block;
  if (block?.canonical === false) return null;
  if (block?.canonical !== true || !unsigned(block.height) || !hash.test(block.hash ?? ''))
    throw Error('Invalid NOID recovery block. Recovery record retained.');
  return { tx_hash: txid, height: block.height, block_hash: block.hash };
}

export async function archiveWithExplorer(review, txid, pointer, { fetcher = fetch, base = NATIVE_EXPLORER } = {}) {
  const expected = expectedInputs(review);
  if (!hash.test(txid) || pointer?.tx_hash !== txid || !unsigned(pointer.height) || !hash.test(pointer.block_hash ?? ''))
    throw Error('Invalid native archived receipt request');
  let receipt, block;
  try {
    receipt = await explorerJson('tx/' + txid, fetcher, base);
    block = await explorerJson('block/hash/' + pointer.block_hash, fetcher, base);
  } catch { throw Error('NOID historical receipt unavailable. Recovery record retained; Resume later.'); }
  const reason = difference(review, expected, txid, receipt);
  if (reason) throw Error(`NOID historical receipt differs (${reason}). Recovery record retained.`);
  if (receipt.block?.canonical !== true || receipt.block.height !== pointer.height || receipt.block.hash !== pointer.block_hash ||
      block?.canonical !== true || block.height !== pointer.height || block.hash !== pointer.block_hash || !hash.test(block.tx_root ?? '') ||
      !Array.isArray(block.transactions) || block.transactions.length < 1 || block.transactions.length > 256 ||
      !block.transactions.every((item, index) => item?.position === index && hash.test(item.txid ?? '')))
    throw Error('Invalid NOID historical block evidence. Recovery record retained.');
  return { block: { height: block.height, hash: block.hash, txRoot: block.tx_root }, txids: block.transactions.map(item => item.txid),
    receipt: { txid, coinbase: false, development_payout: false, contract: null, input_owner: receipt.input_owner,
      fee_micronoid: receipt.fee_micronoid, input_sum_micronoid: receipt.input_sum_micronoid,
      output_sum_micronoid: receipt.output_sum_micronoid, live_inputs: receipt.inputs.length, live_outputs: receipt.outputs.length,
      inputs: receipt.inputs, outputs: receipt.outputs } };
}

export async function confirmWithExplorer(rpc, review, txid, { fetcher = fetch, pause = delay, onProgress, base = NATIVE_EXPLORER,
  required = NATIVE_MAINNET.confirmations, tries = 12, pollMs = 10000, evidence, onEvidence, transaction, archive } = {}) {
  if (typeof rpc !== 'function' || typeof txid !== 'string' || !hash.test(txid) || typeof fetcher !== 'function' || typeof pause !== 'function' ||
      !Number.isSafeInteger(required) || required < 1 || !Number.isSafeInteger(tries) || tries < 1 || !Number.isSafeInteger(pollMs) || pollMs < 0)
    throw Error('Invalid independent NOID check request');
  const expected = expectedInputs(review);
  const disagree = reason => Error(`noidexplorer.org and our NOID node disagree (${reason}). Recovery record retained. Transaction: ${txid}`);
  for (let attempt = 1; attempt <= tries; attempt++) {
    let receipt;
    try { receipt = await explorerJson('tx/' + txid, fetcher, base); } catch { receipt = undefined; }
    if (receipt) {
      const reason = difference(review, expected, txid, receipt);
      if (reason) throw disagree(reason);
      const block = receipt.block;
      if (block?.canonical === true && unsigned(block.height) && hash.test(block.hash ?? '') && unsigned(receipt.confirmations) &&
          receipt.confirmations >= required) {
        const [ours, pointer] = await Promise.all([rpc('getBlockHash', [block.height]), rpc('getTx', [txid])]);
        if (ours !== block.hash || pointer !== null && (pointer?.tx_hash !== txid || pointer?.height !== block.height || pointer?.block_hash !== block.hash))
          throw disagree(`block: explorer ${block.height} ${block.hash}`);
        // Explorer retries may take minutes. Recheck the full receipt, current depth,
        // freshness and canonical stability after the independent view is available.
        // A locator is metadata only; missing node receipts require local authenticated
        // evidence or cryptographic inclusion of the saved intent, never explorer trust.
        const verified = await verifyNativeConfirmation(rpc, review, txid, { explain: true, evidence, transaction,
          onEvidence: async snapshot => {
            if (snapshot.height !== block.height || snapshot.blockHash !== block.hash) throw disagree('inclusion changed during independent check');
            await onEvidence?.(snapshot);
          },
          locate: async () => ({ tx_hash: txid, height: block.height, block_hash: block.hash }),
          archive: archive ?? ((r, id, location) => archiveWithExplorer(r, id, location, { fetcher, base })) });
        if (verified !== true) throw disagree('canonical confirmation depth changed');
        return true;
      }
    }
    if (attempt < tries) {
      onProgress?.(`Checking the payment independently at noidexplorer.org (${attempt} of ${tries}).`);
      await pause(pollMs);
    }
  }
  throw Error('Payment confirmed on our NOID node, but not independently checked: noidexplorer.org did not show it with ' +
    `${required} confirmations yet. Recovery record retained; press Resume later. Transaction: ${txid}`);
}
