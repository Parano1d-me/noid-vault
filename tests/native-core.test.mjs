import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { NATIVE_MAINNET } from '../independent-exit/native-config.mjs';
import { nativeStatus, nativeNode, planNative, buildNative, buildNativeOwnership, submitNative, verifyNativeConfirmation, nativeResumeState, NATIVE_GENESIS } from '../independent-exit/native.mjs';

const owner = 'o1' + '0'.repeat(58), recipient = 'o1' + '2'.repeat(58);
const inclusionHeight = 100 - NATIVE_MAINNET.confirmations + 1;
const tip = 'ab'.repeat(32), blockHash = 'cd'.repeat(32), txid = '34'.repeat(32);
// Retained transaction field names and uint64 encoding were checked read-only against
// the existing mainnet node's block 311629. These test amounts/owners are synthetic.
const creation = '9223372036855087119';
const review = { owner, recipient, amount: 5000, fee: 9000, selectedSlots: [1], state: {
  relayFloor: 5000, utxos: [{ slotIndex: 1, value: 1000000, creationId: creation }],
} };
function fixture(change = () => {}) {
  const data = {
    chain: { height: 100, best_hash: tip, active_slot_count: 1, log_slots: 24 },
    rows: [{ owner, empty: false, slot_index: 1, value: 1000000, creation_id: creation }],
    pointer: { tx_hash: txid, height: inclusionHeight, block_hash: blockHash },
    block: { header: { height: inclusionHeight, hash: blockHash }, retained: { transactions: [{ txid,
      coinbase: false, development_payout: false, contract: null, input_owner: owner,
      fee_micronoid: 9000, input_sum_micronoid: '1000000', output_sum_micronoid: '991000', live_inputs: 1, live_outputs: 2,
      inputs: [{ slot_index: 1, owner, amount_micronoid: 1000000, creation_id: creation }],
      outputs: [{ owner: recipient, amount_micronoid: 5000 }, { owner, amount_micronoid: 986000 }],
    }] } },
  };
  change(data, data.block.retained.transactions[0]);
  const calls = [];
  const rpc = async (method, params = []) => {
    calls.push([method, params]);
    switch (method) {
      case 'getBlockHash': return params[0] === 0 ? NATIVE_GENESIS : params[0] === 100 ? tip : blockHash;
      case 'getChainInfo': return structuredClone(data.chain);
      case 'getBlockHeader': return { hash: tip, timestamp: Math.floor(Date.now() / 1000) };
      case 'getSlotsByOwner': return data.rows;
      case 'getMempoolStats': return { fee_floor: 5000 };
      case 'getEpochAnchor': return '12'.repeat(32);
      case 'getSlotHintsSalted': return [2, 3, 4, 5];
      case 'getTx': return data.pointer;
      case 'getMempoolEntry': return data.pending ?? null;
      case 'getBlockDetails': return data.block;
      default: throw Error('Unexpected test request ' + method);
    }
  };
  return { rpc, data, calls };
}

test('exact retained receipt confirms with the configured confirmations and uint64 creation ID', async () => {
  assert.equal(await verifyNativeConfirmation(fixture().rpc, review, txid), true);
});

test('receipt must match exact fee, inputs, recipient amount and owner change', async () => {
  const cases = [
    (_, tx) => tx.fee_micronoid++,
    (_, tx) => tx.inputs[0].slot_index++,
    (_, tx) => tx.inputs[0].creation_id = '9223372036855087118',
    (_, tx) => tx.inputs[0].amount_micronoid--,
    (_, tx) => tx.inputs[0].owner = recipient,
    (_, tx) => tx.outputs[0].amount_micronoid++,
    (_, tx) => tx.outputs[1].amount_micronoid--,
    (_, tx) => tx.outputs[1].owner = 'o1' + '3'.repeat(58),
    (_, tx) => tx.input_sum_micronoid = '999999',
    (_, tx) => tx.output_sum_micronoid = '991001',
    (_, tx) => tx.live_inputs = 2,
    (_, tx) => tx.live_outputs = 3,
    (_, tx) => tx.coinbase = true,
    (_, tx) => tx.contract = {},
    (data, tx) => data.block.retained.transactions.push(structuredClone(tx)),
  ];
  for (const change of cases) assert.equal(await verifyNativeConfirmation(fixture(change).rpc, review, txid), false);
});

test('self payment accepts exact combined owner output and rejects incorrect total', async () => {
  const self = { ...review, recipient: owner };
  const valid = fixture((_, tx) => { tx.outputs = [{ owner, amount_micronoid: 991000 }]; tx.live_outputs = 1; });
  assert.equal(await verifyNativeConfirmation(valid.rpc, self, txid), true);
  valid.data.block.retained.transactions[0].outputs[0].amount_micronoid--;
  assert.equal(await verifyNativeConfirmation(valid.rpc, self, txid), false);
});

test('one confirmation or missing receipt stays pending', async () => {
  assert.equal(await verifyNativeConfirmation(fixture(data => { data.pointer.height = 100; }).rpc, review, txid), false);
  assert.equal(await verifyNativeConfirmation(fixture(data => { data.pointer = null; }).rpc, review, txid), false);
});

test('explained confirmation distinguishes waiting from a confirmed receipt mismatch', async () => {
  assert.equal(await verifyNativeConfirmation(fixture().rpc, review, txid, { explain: true }), true);
  for (const change of [data => { data.pointer = null; }, data => { data.pointer.height = 100; }])
    assert.equal(await verifyNativeConfirmation(fixture(change).rpc, review, txid, { explain: true }), false);
  for (const [change, reason] of [
    [(_, tx) => { tx.fee_micronoid++; }, /fee differs/],
    [(_, tx) => { tx.inputs[0].slot_index = 2; }, /input slot 2; expected 1/],
    [(_, tx) => { tx.inputs[0].creation_id = '7'; }, /input creation ID.*expected 9223372036855087119, observed 7/],
    [(_, tx) => { tx.outputs[0].amount_micronoid++; }, /recipient amount or change/],
  ]) {
    await assert.rejects(verifyNativeConfirmation(fixture(change).rpc, review, txid, { explain: true }), error => {
      assert.match(error.message, reason);
      assert.match(error.message, /Recovery record retained/);
      assert(error.message.endsWith(txid));
      return true;
    });
  }
});

test('confirmation rechecks canonical tip and receipt block after reading receipt', async () => {
  for (const changedHeight of [inclusionHeight, 100]) {
    const base = fixture(); let readReceipt = false, receiptHashReads = 0;
    const rpc = async (method, params) => {
      if (method === 'getBlockDetails') readReceipt = true;
      if (readReceipt && method === 'getBlockHash' && params[0] === inclusionHeight) receiptHashReads++;
      if (readReceipt && method === 'getBlockHash' && params[0] === changedHeight &&
          (changedHeight === 100 || receiptHashReads === 2)) return 'ee'.repeat(32);
      return base.rpc(method, params);
    };
    assert.equal(await verifyNativeConfirmation(rpc, review, txid), false);
  }
});

test('confirmation permits a newer canonical tip but rejects lost confirmation depth', async () => {
  for (const endHeight of [101, 99]) {
    const base = fixture(); let chainReads = 0;
    const rpc = async (method, params) => {
      if (method === 'getChainInfo' && ++chainReads === 3) return { ...base.data.chain, height: endHeight, best_hash: 'ef'.repeat(32) };
      if (method === 'getBlockHash' && params[0] === 101) return 'ef'.repeat(32);
      return base.rpc(method, params);
    };
    assert.equal(await verifyNativeConfirmation(rpc, review, txid), endHeight === 101);
  }
});

test('wallet read rejects tip changes, foreign slots, duplicates and imprecise IDs', async () => {
  for (const change of [
    data => { data.rows[0].owner = recipient; },
    data => data.rows.push({ ...data.rows[0] }),
    data => { data.rows[0].creation_id = Number(creation); },
    data => { data.rows[0].value = 1.5; },
  ]) await assert.rejects(nativeStatus(fixture(change).rpc, owner), /Invalid/);
  const base = fixture(); let reads = 0;
  await assert.rejects(nativeStatus(async (method, params) => {
    if (method === 'getChainInfo' && ++reads === 2) return { ...base.data.chain, height: 101 };
    return base.rpc(method, params);
  }, owner), /changed/);
});

test('invalid saved selections cannot be submitted', async () => {
  const base = fixture();
  for (const patch of [{ selectedSlots: [1, 1] }, { selectedSlots: [2] }, { amount: 1000000 }, { fee: 4999 }])
    await assert.rejects(submitNative(base.rpc, { ...review, ...patch }, { txid, intentHex: 'a300' }), /Invalid/);
  assert.equal(base.calls.length, 0);
});

test('a new payment above the 0.1 NOID fee ceiling is refused before any proof or request', async () => {
  assert.equal(NATIVE_MAINNET.maxFee, 100000);
  const root = new Uint8Array(32);
  try {
    await assert.rejects(buildNative(root, { ...review, fee: NATIVE_MAINNET.maxFee + 1 }), /above this app's limit of 0\.1 NOID\. Nothing was sent/);
    // At the ceiling the payment passes the fee check and reaches the next one (wrong wallet here).
    await assert.rejects(buildNative(root, { ...review, fee: NATIVE_MAINNET.maxFee }), /another wallet/);
    const base = fixture(), asked = [];
    const rpc = async (method, params) => {
      asked.push(method);
      if (method === 'validateAddress') return { valid: true };
      if (method === 'getSlotsByOwner') return [];
      if (method === 'getMempoolStats') return { fee_floor: NATIVE_MAINNET.maxFee + 1 };
      return base.rpc(method, params);
    };
    await assert.rejects(planNative(rpc, root, recipient, 5000), /above this app's limit/);
    assert.equal(asked.includes('submitTxIntent'), false);
  } finally { root.fill(0); }
});

test('checking and resuming an already sent payment never applies the fee ceiling', async () => {
  const base = fixture(), sent = { ...review, fee: NATIVE_MAINNET.maxFee + 1 };
  await assert.rejects(submitNative(base.rpc, { ...sent, fee: 4999 }, { txid, intentHex: 'a300' }), /Invalid/);
  // A saved payment is judged by its receipt only: a fee mismatch, not the ceiling, stops it.
  await assert.rejects(verifyNativeConfirmation(base.rpc, sent, txid, { explain: true }), /fee differs/);
});

test('payment and holder proof reject a different wallet owner before proving', async () => {
  const root = new Uint8Array(32);
  try {
    await assert.rejects(buildNative(root, review), /another wallet/);
    await assert.rejects(buildNativeOwnership(root, { owner, anchor: '12'.repeat(32), height: 100 }), /ownership challenge/);
    await assert.rejects(buildNativeOwnership(root, { owner, anchor: 'wrong', height: 100 }), /ownership challenge/);
  } finally { root.fill(0); }
});

test('lost submit reply retains same transaction identity when pending', async () => {
  const base = fixture(); let submitted = 0;
  await submitNative(async (method, params) => {
    if (method === 'submitTxIntent') { submitted++; assert.deepEqual(params, ['a300']); throw Error('lost reply'); }
    if (method === 'getTx') return null;
    if (method === 'getMempoolEntry') return { txid };
    return base.rpc(method, params);
  }, review, { txid, intentHex: 'a300' });
  assert.equal(submitted, 1);
});

test('RPC parser preserves real uint64 creation_id source digits', async () => {
  const server = http.createServer((_, response) => response.end('{"jsonrpc":"2.0","id":1,"result":{"creation_id":9223372036855087119}}'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const rpc = nativeNode(`http://127.0.0.1:${server.address().port}`);
    assert.equal((await rpc('getSlotsByOwner', [owner])).creation_id, creation);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('missing transaction index can use explorer locator but still requires exact node receipt', async () => {
  const f = fixture(data => { data.pointer = null; }); let lookups = 0;
  const locate = async (savedReview, id) => { lookups++; assert.equal(savedReview, review); assert.equal(id, txid); return { tx_hash: txid, height: inclusionHeight, block_hash: blockHash }; };
  assert.equal(await verifyNativeConfirmation(f.rpc, review, txid, { locate, explain: true }), true);
  assert.equal(lookups, 1);
  f.data.block.retained = null;
  await assert.rejects(verifyNativeConfirmation(f.rpc, review, txid, { locate, explain: true }), /historical receipt unavailable.*Recovery record retained/);
});

test('authenticated cached node evidence survives pruning and is fully rechecked', async () => {
  const f = fixture(); let evidence;
  assert.equal(await verifyNativeConfirmation(f.rpc, review, txid, { onEvidence: async saved => { evidence = structuredClone(saved); } }), true);
  assert.equal(evidence.txid, txid); assert.equal(evidence.receipt.inputs[0].creation_id, creation);
  f.data.pointer = null; f.data.block.retained = null;
  assert.equal(await verifyNativeConfirmation(f.rpc, review, txid, { evidence, explain: true }), true);
  const wrong = structuredClone(evidence); wrong.receipt.fee_micronoid++;
  await assert.rejects(verifyNativeConfirmation(f.rpc, review, txid, { evidence: wrong, explain: true }), /fee differs.*Recovery record retained/);
  f.data.block.header.hash = 'ee'.repeat(32);
  await assert.rejects(verifyNativeConfirmation(f.rpc, review, txid, { evidence, explain: true }), /canonical block unavailable.*Recovery record retained/);
});

test('a cached receipt never overrides contradictory retained node evidence or a failed durable save', async () => {
  const f = fixture(); let evidence;
  await verifyNativeConfirmation(f.rpc, review, txid, { onEvidence: async saved => { evidence = saved; } });
  f.data.block.retained.transactions[0].outputs[0].amount_micronoid++;
  await assert.rejects(verifyNativeConfirmation(f.rpc, review, txid, { evidence, explain: true }), /recipient amount or change/);
  await assert.rejects(verifyNativeConfirmation(fixture().rpc, review, txid, { onEvidence: async () => { throw Error('disk unavailable'); } }), /disk unavailable/);
});

test('Resume distinguishes inclusion, mempool, exact unspent inputs and uncertainty without submission', async () => {
  const f = fixture(); assert.equal(await nativeResumeState(f.rpc, review, txid), 'included');
  f.data.pointer = null; f.data.pending = { txid };
  assert.equal(await nativeResumeState(f.rpc, review, txid), 'pending');
  f.data.pending = null;
  assert.equal(await nativeResumeState(f.rpc, review, txid), 'retryable');
  f.data.rows[0].creation_id = '1';
  assert.equal(await nativeResumeState(f.rpc, review, txid), 'uncertain');
  f.data.rows = [];
  assert.equal(await nativeResumeState(f.rpc, review, txid), 'uncertain');
  assert.equal(f.calls.some(([method]) => method === 'submitTxIntent'), false);
  f.data.pending = { txid: 'ff'.repeat(32) };
  await assert.rejects(nativeResumeState(f.rpc, review, txid), /Invalid native pending transaction/);
});

test('reorged cached receipt is not reused for a new canonical inclusion', async () => {
  const f = fixture(); let evidence;
  await verifyNativeConfirmation(f.rpc, review, txid, { onEvidence: async saved => { evidence = saved; } });
  f.data.pointer = null;
  const newHeight = inclusionHeight - 1, newHash = 'aa'.repeat(32); let located = 0;
  f.data.block.header = { height: newHeight, hash: newHash };
  const rpc = async (method, params) => method === 'getBlockHash' && params[0] !== 0 && params[0] !== 100 ? newHash : f.rpc(method, params);
  const locate = async () => { located++; return { tx_hash: txid, height: newHeight, block_hash: newHash }; };
  assert.equal(await verifyNativeConfirmation(rpc, review, txid, { evidence, locate, explain: true }), true);
  assert.equal(located, 1);
  f.data.block.retained = null;
  await assert.rejects(verifyNativeConfirmation(rpc, review, txid, { evidence, locate, explain: true }), /historical receipt unavailable/);
});
