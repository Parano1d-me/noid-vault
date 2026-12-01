// Native NOID: local proof construction and exact confirmation against the saved review.
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WASI, File, OpenFile } from '@bjorn3/browser_wasi_shim';
import { NATIVE_MAINNET } from './native-config.mjs';
import { boundedText } from './solana/transport.mjs';
import { shortAmount } from './amount-text.mjs';

const wasmFile = fileURLToPath(new URL('../multichain/phone/reserve-native-simd.wasm', import.meta.url));
export const NATIVE_GENESIS = '860e70453390bf815718e933aa4927167a13d098b0151391eefd722ee1add610';
const addressPattern = /^o1[023456789acdefghjklmnpqrstuvwxyz]{58}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const unsigned = value => Number.isSafeInteger(value) && value >= 0;
function creationId(value) {
  if (typeof value === 'number') { if (!unsigned(value)) throw Error('Invalid NOID creation ID'); value = String(value); }
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) >= 1n << 64n) throw Error('Invalid NOID creation ID');
  return value;
}
const totalText = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
// Only new payments are held to the fee ceiling. Checking or resuming a saved one never is,
// so an already signed payment always stays verifiable.
function withinFeeLimit(fee) {
  if (fee > NATIVE_MAINNET.maxFee) throw Error('The NOID network fee is above this app\'s limit of 0.1 NOID. Nothing was sent.');
}

function selectedInputs(review) {
  if (!review || !addressPattern.test(review.owner) || !addressPattern.test(review.recipient) || !unsigned(review.amount) || review.amount === 0 ||
      !unsigned(review.fee) || !review.state || !unsigned(review.state.relayFloor) || review.fee < review.state.relayFloor ||
      !Array.isArray(review.state.utxos) || !Array.isArray(review.selectedSlots) || review.selectedSlots.length === 0 ||
      new Set(review.selectedSlots).size !== review.selectedSlots.length) throw Error('Invalid native payment review');
  const slots = new Map();
  for (const row of review.state.utxos) {
    if (!row || !unsigned(row.slotIndex) || !unsigned(row.value) || slots.has(row.slotIndex)) throw Error('Invalid native selected input');
    const id = creationId(row.creationId);
    if (BigInt(id) >> 62n === 1n) throw Error('Invalid native selected input');
    slots.set(row.slotIndex, { ...row, creationId: id });
  }
  const chosen = review.selectedSlots.map(index => {
    if (!unsigned(index) || !slots.has(index)) throw Error('Invalid native selected input');
    return slots.get(index);
  });
  const total = chosen.reduce((sum, row) => sum + BigInt(row.value), 0n);
  if (total < BigInt(review.amount) + BigInt(review.fee)) throw Error('Invalid native payment totals');
  return { chosen, total, change: total - BigInt(review.amount) - BigInt(review.fee) };
}

function transactionResult(result) {
  if (!result || !/^a3(?:[0-9a-f]{2}){1,303494}$/.test(result.intentHex) || !hashPattern.test(result.txid))
    throw Error('Invalid native transaction result');
  return result;
}

export async function nativeLocal(method, args, root) {
  if (!['inspectSecret', 'planSend', 'planSweep', 'buildTransaction', 'verifyArchivedInclusion'].includes(method)) throw Error('Unsupported native operation');
  let instance, input, secret;
  try {
    const request = { ...args };
    if (root) {
      if (!(root instanceof Uint8Array) || root.length !== 32) throw Error('Invalid vault root');
      const material = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits']);
      secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256',
        salt: new TextEncoder().encode('NOID Reserve'), info: new TextEncoder().encode('native NOID mainnet wallet v1') }, material, 256));
      request.secretHex = Buffer.from(secret).toString('hex');
    }
    input = new File(new TextEncoder().encode(JSON.stringify(request)));
    const output = new File([]);
    const wasi = new WASI(['reserve-native', method], [], [new OpenFile(input), new OpenFile(output), new OpenFile(new File([]))], { debug: false });
    wasi.wasiImport.random_get = (ptr, count) => {
      const view = new Uint8Array(instance.exports.memory.buffer, ptr, count);
      for (let i = 0; i < count; i += 65536) crypto.getRandomValues(view.subarray(i, i + 65536));
      return 0;
    };
    instance = await WebAssembly.instantiate(await WebAssembly.compile(await fs.readFile(wasmFile)), { wasi_snapshot_preview1: wasi.wasiImport });
    if (wasi.start(instance)) throw Error('Native wallet operation failed');
    const reply = JSON.parse(new TextDecoder().decode(output.data));
    if (reply.error) throw Error(reply.error.message);
    if (!reply.ok || typeof reply.ok !== 'object') throw Error('Invalid native wallet result');
    return reply.ok;
  } finally {
    secret?.fill(0); input?.data.fill(0);
    if (instance) new Uint8Array(instance.exports.memory.buffer).fill(0);
  }
}

export function nativeNode(url) {
  const endpoint = new URL(url);
  if (endpoint.username || endpoint.password || !['https:', 'http:'].includes(endpoint.protocol) ||
      (endpoint.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)))
    throw Error('Use an HTTPS NOID node or a local test endpoint');
  let id = 0;
  return async (method, params = []) => {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'paranoid_' + method, params }), signal: AbortSignal.timeout(method === 'submitTxIntent' ? 90000 : 12000), redirect: 'error' });
    if (response.status === 429) { await response.body?.cancel().catch(() => {}); throw Error('The NOID network service is busy. Try again in a minute.'); }
    if (!response.ok) throw Error('NOID node unavailable');
    // creation_id is a uint64 JSON number on the node, often above JavaScript's exact range.
    // Preserve its source digits before JSON parsing can round it (Node/Electron versions are pinned).
    const result = JSON.parse(await boundedText(response, 16 * 1024 * 1024), (key, value, context) => {
      if (key !== 'creation_id' || typeof value !== 'number') return value;
      if (context?.source && /^(0|[1-9][0-9]*)$/.test(context.source)) return context.source;
      if (unsigned(value)) return String(value);
      throw Error('NOID node returned an imprecise creation ID');
    });
    if (result.error || result.result === undefined) throw Error('NOID node request failed');
    return result.result;
  };
}

export async function nativeStatus(rpc, owner, now = Date.now()) {
  if (!addressPattern.test(owner)) throw Error('Invalid native NOID address');
  if (await rpc('getBlockHash', [0]) !== NATIVE_GENESIS) throw Error('Unexpected NOID genesis');
  const tip = await rpc('getChainInfo');
  if (!tip || !unsigned(tip.height) || !hashPattern.test(tip.best_hash) || !unsigned(tip.active_slot_count) || !unsigned(tip.log_slots))
    throw Error('Invalid NOID node state');
  const header = await rpc('getBlockHeader', [tip.height]);
  if (!header || header.hash !== tip.best_hash || !Number.isSafeInteger(header.timestamp) ||
      now / 1000 - header.timestamp < -180 || now / 1000 - header.timestamp > 1800) throw Error('NOID node tip is stale or inconsistent');
  const [rows, stats, epochAnchorHex, slotHints] = await Promise.all([
    rpc('getSlotsByOwner', [owner]), rpc('getMempoolStats'), rpc('getEpochAnchor'), rpc('getSlotHintsSalted', [4, randomBytes(16).toString('hex')]),
  ]);
  if (!Array.isArray(rows) || !stats || !unsigned(stats.fee_floor) ||
      !/^[0-9a-f]{64}$/i.test(epochAnchorHex) || !Array.isArray(slotHints)) throw Error('Invalid NOID node state');
  if (!slotHints.every(unsigned) || new Set(slotHints).size !== slotHints.length) throw Error('Invalid NOID slot hints');
  const seen = new Set(), utxos = [];
  for (const row of rows) {
    if (!row || row.owner !== owner || typeof row.empty !== 'boolean' || !unsigned(row.slot_index) || !unsigned(row.value) || seen.has(row.slot_index))
      throw Error('Invalid NOID slot');
    seen.add(row.slot_index);
    const id = creationId(row.creation_id);
    if (row.empty === false && BigInt(id) >> 62n !== 1n) utxos.push({ slotIndex: row.slot_index, value: row.value, creationId: id });
  }
  const end = await rpc('getChainInfo');
  if (!end || end.height !== tip.height || end.best_hash !== tip.best_hash || await rpc('getBlockHash', [tip.height]) !== tip.best_hash)
    throw Error('NOID node changed while reading the wallet. Refresh and try again.');
  return { utxos, height: tip.height, activeSlotCount: tip.active_slot_count, logSlots: tip.log_slots,
    relayFloor: stats.fee_floor, epochAnchorHex, slotHints, tipHash: tip.best_hash };
}

export async function planNative(rpc, root, recipient, amount) {
  if (!addressPattern.test(recipient) || !Number.isSafeInteger(amount) || amount <= 0) throw Error('Invalid native payment');
  if ((await rpc('validateAddress', [recipient]))?.valid !== true) throw Error('Invalid native recipient');
  const owner = (await nativeLocal('inspectSecret', {}, root)).address;
  const state = await nativeStatus(rpc, owner);
  withinFeeLimit(state.relayFloor);
  const plan = await nativeLocal('planSend', { ...state, amount }).catch(async error => {
    // The planner's own words, with the largest amount it would accept added.
    if (!/^Not enough NOID/.test(error.message)) throw error;
    const max = await sweep(state).catch(() => null);
    throw Error(max ? `Amount plus network fee is more than this wallet holds. Network fee: ${noid(max.fee, 'nearest')}. Maximum you can send now: ${noid(max.amount, 'down')}.` : error.message);
  });
  if (plan.amount !== amount || !Number.isSafeInteger(plan.fee) || plan.fee < state.relayFloor || !Array.isArray(plan.selectedSlots))
    throw Error('Unexpected native payment plan');
  withinFeeLimit(plan.fee);
  const review = { owner, recipient, amount, fee: plan.fee, selectedSlots: plan.selectedSlots, state };
  const inputs = selectedInputs(review);
  if (!unsigned(plan.change) || BigInt(plan.change) !== inputs.change || plan.inputCount !== inputs.chosen.length ||
      !unsigned(plan.totalSpend) || BigInt(plan.totalSpend) !== BigInt(amount) + BigInt(plan.fee)) throw Error('Unexpected native payment plan');
  return review;
}

const noid = (units, round) => `${shortAmount(units, 6, round)} NOID`;
// Everything in the wallet minus the network fee, as the local planner computes it (planSweep).
// The same planner must accept that amount for an ordinary send with the same fee, or nothing is offered.
async function sweep(state) {
  const plan = await nativeLocal('planSweep', state);
  const total = state.utxos.reduce((sum, row) => sum + BigInt(row.value), 0n);
  if (!Number.isSafeInteger(plan.amount) || plan.amount <= 0 || !Number.isSafeInteger(plan.fee) || plan.fee < state.relayFloor ||
      BigInt(plan.amount) + BigInt(plan.fee) !== total) throw Error('Unexpected native payment plan');
  withinFeeLimit(plan.fee);
  const check = await nativeLocal('planSend', { ...state, amount: plan.amount });
  if (check.amount !== plan.amount || check.fee !== plan.fee || check.change !== 0) throw Error('Unexpected native payment plan');
  return { amount: plan.amount, fee: plan.fee };
}
// Max on the Send tab for the native wallet.
export async function nativeMax(rpc, root) {
  const state = await nativeStatus(rpc, (await nativeLocal('inspectSecret', {}, root)).address);
  withinFeeLimit(state.relayFloor);
  const total = state.utxos.reduce((sum, row) => sum + BigInt(row.value), 0n);
  if (total === 0n) throw Error('There is no NOID in this wallet to send.');
  return sweep(state).catch(error => {
    // The planner: "This holds less than the network fee needed to move it."
    if (/less than the network fee/.test(error.message)) throw Error(`Not enough NOID for the network fee. In wallet: ${noid(total, 'down')}. Deposit more NOID to this wallet.`);
    throw error;
  });
}

export async function buildNative(root, review) {
  selectedInputs(review);
  withinFeeLimit(review.fee);
  if ((await nativeLocal('inspectSecret', {}, root)).address !== review.owner) throw Error('Native review belongs to another wallet');
  const result = await nativeLocal('buildTransaction', { ...review.state, keyIndex: 0, selectedSlots: review.selectedSlots,
    amount: review.amount, fee: review.fee, to: review.recipient, tipHeight: review.state.height }, root);
  return transactionResult(result);
}

// A holder challenge proof uses the established synthetic input, not a live spend. Its caller
// sends it only to holder verification; it must never enter a withdrawal journal or submitTxIntent.
export async function buildNativeOwnership(root, { owner, anchor, height }) {
  if (!addressPattern.test(owner) || !hashPattern.test(anchor) || !unsigned(height) ||
      (await nativeLocal('inspectSecret', {}, root)).address !== owner) throw Error('Invalid native ownership challenge');
  return transactionResult(await nativeLocal('buildTransaction', { keyIndex: 0, to: owner, amount: 1, fee: 5800,
    selectedSlots: [1], utxos: [{ slotIndex: 1, value: 5801, creationId: '1' }], epochAnchorHex: anchor,
    slotHints: [2], tipHeight: height }, root));
}

// A lost reply can only be retried with exactly the same intent and txid.
export async function submitNative(rpc, review, transaction) {
  selectedInputs(review);
  if (!/^a3(?:[0-9a-f]{2}){1,303494}$/.test(transaction.intentHex) || !/^[0-9a-f]{64}$/.test(transaction.txid))
    throw Error('Invalid native transaction journal');
  await nativeStatus(rpc, review.owner);
  try {
    const returned = await rpc('submitTxIntent', [transaction.intentHex]);
    if (returned !== transaction.txid) throw Error('Node returned a different transaction ID');
  } catch (error) {
    const [confirmed, pending] = await Promise.all([
      rpc('getTx', [transaction.txid]).catch(() => null), rpc('getMempoolEntry', [transaction.txid]).catch(() => null),
    ]);
    if (!(confirmed?.tx_hash === transaction.txid || pending?.txid === transaction.txid)) throw error;
  }
}

export async function verifyNativeConfirmation(rpc, review, txid, { explain = false, locate, evidence, onEvidence, transaction, archive } = {}) {
  const mismatch = reason => {
    if (explain) throw Error(`NOID confirmation check stopped (${reason}). Recovery record retained. Transaction: ${txid}`);
    return false;
  };
  const expected = selectedInputs(review);
  if (!hashPattern.test(txid)) throw Error('Invalid native transaction ID');
  const state = await nativeStatus(rpc, review.owner);
  if (locate !== undefined && typeof locate !== 'function' || onEvidence !== undefined && typeof onEvidence !== 'function' ||
      archive !== undefined && typeof archive !== 'function')
    throw Error('Invalid native confirmation evidence callback');
  // Evidence comes only from the authenticated local journal, never from the renderer.
  // Its exact saved-review receipt and fresh canonical chain are rechecked on every use.
  if (evidence !== undefined && (!evidence || evidence.schema !== 1 || evidence.txid !== txid ||
      !unsigned(evidence.height) || !hashPattern.test(evidence.blockHash) || !evidence.receipt))
    throw Error('Invalid saved NOID confirmation evidence. Recovery record retained.');
  let pointer = await rpc('getTx', [txid]);
  if (pointer === null && evidence && await rpc('getBlockHash', [evidence.height]) === evidence.blockHash)
    pointer = { tx_hash: txid, height: evidence.height, block_hash: evidence.blockHash };
  if (pointer === null && locate) pointer = await locate(review, txid);
  if (pointer === null) return evidence ? mismatch('saved receipt block is no longer canonical; new inclusion is not established') : false;
  if (!pointer || pointer.tx_hash !== txid || !unsigned(pointer.height) || !hashPattern.test(pointer.block_hash))
    return mismatch('transaction pointer');
  if (pointer.height > state.height - (NATIVE_MAINNET.confirmations - 1)) return false;
  const block = await rpc('getBlockDetails', [pointer.height]);
  if (!block || block.header?.height !== pointer.height || block.header?.hash !== pointer.block_hash ||
      await rpc('getBlockHash', [pointer.height]) !== pointer.block_hash) return mismatch('canonical block unavailable');
  let receipts = block.retained?.transactions;
  if (!Array.isArray(receipts)) {
    if (evidence?.height === pointer.height && evidence?.blockHash === pointer.block_hash) receipts = [evidence.receipt];
    else if (archive && transaction) {
      transactionResult(transaction);
      if (transaction.txid !== txid) return mismatch('saved intent transaction ID');
      const recovered = await archive(review, txid, pointer);
      if (!hashPattern.test(block.header.tx_root ?? '') || recovered?.block?.height !== pointer.height ||
          recovered.block.hash !== pointer.block_hash || recovered.block.txRoot !== block.header.tx_root ||
          !Array.isArray(recovered.txids) || recovered.txids.length < 1 || recovered.txids.length > 256 ||
          !recovered.txids.every(id => typeof id === 'string' && hashPattern.test(id)) ||
          recovered.txids.filter(id => id === txid).length !== 1 || !recovered.receipt)
        return mismatch('historical block inclusion evidence');
      // Use the pinned NOID SDK implementation, not a JS approximation of its
      // Poseidon2b/count-bound tree. The saved intent must itself hash to this txid.
      const checked = await nativeLocal('verifyArchivedInclusion', { intentHex: transaction.intentHex, txid,
        txRoot: block.header.tx_root, txids: recovered.txids });
      if (checked.verified !== true || checked.txid !== txid || checked.txRoot !== block.header.tx_root ||
          checked.count !== recovered.txids.length || !unsigned(checked.index) || recovered.txids[checked.index] !== txid)
        return mismatch('saved intent historical inclusion proof');
      receipts = [checked.receipt];
    } else return mismatch('historical receipt unavailable; independent recovery evidence is required');
  }
  const matches = receipts.filter(item => item?.txid === txid);
  if (matches.length !== 1) return mismatch('transaction missing or duplicated in the block');
  const [tx] = matches;
  if (tx.coinbase !== false || tx.development_payout !== false || tx.contract !== null) return mismatch('unexpected transaction type');
  if (tx.input_owner !== review.owner) return mismatch('input owner differs from the saved wallet');
  if (tx.fee_micronoid !== review.fee) return mismatch(`fee differs from saved ${review.fee} micro-NOID`);
  if (!Array.isArray(tx.inputs) || tx.inputs.length !== expected.chosen.length) return mismatch(`input count differs from saved ${expected.chosen.length}`);
  if (!Array.isArray(tx.outputs) || tx.live_inputs !== tx.inputs.length || tx.live_outputs !== tx.outputs.length)
    return mismatch('receipt input or output counts');
  if (!totalText(tx.input_sum_micronoid) || !totalText(tx.output_sum_micronoid)) return mismatch('invalid receipt totals');
  if (BigInt(tx.input_sum_micronoid) !== expected.total)
    return mismatch(`input total: expected ${expected.total}, observed ${tx.input_sum_micronoid} micro-NOID`);
  if (BigInt(tx.output_sum_micronoid) !== expected.total - BigInt(review.fee)) return mismatch('output total differs from saved inputs minus fee');
  const inputs = new Map(expected.chosen.map(row => [row.slotIndex, row]));
  try {
    for (const input of tx.inputs) {
      const chosen = inputs.get(input?.slot_index);
      if (!chosen) return mismatch(`input slot ${input?.slot_index}; expected ${[...inputs.keys()].join(', ')}`);
      if (input.owner !== review.owner || input.amount_micronoid !== chosen.value) return mismatch('input owner or amount');
      if (creationId(input.creation_id) !== chosen.creationId)
        return mismatch(`input creation ID for slot ${input.slot_index}: expected ${chosen.creationId}, observed ${creationId(input.creation_id)}`);
      inputs.delete(input.slot_index);
    }
  } catch (error) {
    if (explain && error.message.startsWith('NOID confirmation check stopped')) throw error;
    return mismatch('invalid input creation ID');
  }
  let received = 0n, change = 0n;
  for (const output of tx.outputs) {
    if (!output || !unsigned(output.amount_micronoid) || output.amount_micronoid === 0) return mismatch('invalid output amount');
    if (output.owner === review.recipient) received += BigInt(output.amount_micronoid);
    else if (output.owner === review.owner) change += BigInt(output.amount_micronoid);
    else return mismatch('unexpected output recipient');
  }
  if (review.recipient === review.owner) {
    // Payment and change have the same owner; their exact combined total is what matters.
    if (received !== expected.total - BigInt(review.fee) || change !== 0n) return mismatch('self-payment total');
  } else if (received !== BigInt(review.amount) || change !== expected.change) return mismatch('recipient amount or change');
  // Do not confirm a receipt from a block that changed during the checks, or lost its required depth.
  const end = await rpc('getChainInfo');
  if (!end || !unsigned(end.height) || !hashPattern.test(end.best_hash) ||
      end.height < pointer.height + NATIVE_MAINNET.confirmations - 1 ||
      await rpc('getBlockHash', [state.height]) !== state.tipHash ||
      await rpc('getBlockHash', [pointer.height]) !== pointer.block_hash ||
      await rpc('getBlockHash', [end.height]) !== end.best_hash) return mismatch('canonical chain changed during confirmation check');
  await onEvidence?.({ schema: 1, txid, height: pointer.height, blockHash: pointer.block_hash,
    receipt: { txid, coinbase: tx.coinbase, development_payout: tx.development_payout, contract: tx.contract,
      input_owner: tx.input_owner, fee_micronoid: tx.fee_micronoid, input_sum_micronoid: tx.input_sum_micronoid,
      output_sum_micronoid: tx.output_sum_micronoid, live_inputs: tx.live_inputs, live_outputs: tx.live_outputs,
      inputs: tx.inputs.map(input => ({ slot_index: input.slot_index, owner: input.owner, amount_micronoid: input.amount_micronoid, creation_id: creationId(input.creation_id) })),
      outputs: tx.outputs.map(output => ({ owner: output.owner, amount_micronoid: output.amount_micronoid })) } });
  return true;
}

// Resume may retry the exact saved intent only when its original inputs still exist.
// A missing transaction index alone never proves that submission did not happen.
export async function nativeResumeState(rpc, review, txid) {
  const expected = selectedInputs(review);
  if (!hashPattern.test(txid)) throw Error('Invalid native transaction ID');
  const pointer = await rpc('getTx', [txid]);
  if (pointer !== null) {
    if (!pointer || pointer.tx_hash !== txid || !unsigned(pointer.height) || !hashPattern.test(pointer.block_hash))
      throw Error('Invalid native transaction pointer. Recovery record retained.');
    return 'included';
  }
  const pending = await rpc('getMempoolEntry', [txid]);
  if (pending !== null) {
    if (!pending || pending.txid !== txid) throw Error('Invalid native pending transaction. Recovery record retained.');
    return 'pending';
  }
  const current = await nativeStatus(rpc, review.owner);
  const slots = new Map(current.utxos.map(row => [row.slotIndex, row]));
  const unspent = expected.chosen.every(input => {
    const row = slots.get(input.slotIndex);
    return row && row.value === input.value && row.creationId === input.creationId;
  });
  return unspent ? 'retryable' : 'uncertain';
}
