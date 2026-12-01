import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForNativeConfirmation } from '../independent-exit/native-confirmation.mjs';
import { NATIVE_GENESIS } from '../independent-exit/native.mjs';
import { NATIVE_MAINNET } from '../independent-exit/native-config.mjs';

// Receipt block at 100; T is the first tip with the required depth.
const C = NATIVE_MAINNET.confirmations, T = 100 + C - 1;

const owner = 'o1' + '0'.repeat(58), recipient = 'o1' + '2'.repeat(58);
const txid = '34'.repeat(32), tipHash = 'ab'.repeat(32), blockHash = 'cd'.repeat(32);
const review = { owner, recipient, amount: 5000, fee: 9000, selectedSlots: [1], state: {
  relayFloor: 5000, utxos: [{ slotIndex: 1, value: 1000000, creationId: '9223372036855087119' }],
} };

function fixture() {
  const data = {
    chain: { height: T, best_hash: tipHash, active_slot_count: 1, log_slots: 24 },
    pointer: { tx_hash: txid, height: 100, block_hash: blockHash, tx_position: 0 },
    block: { header: { height: 100, hash: blockHash }, retained: { transactions: [{ txid,
      coinbase: false, development_payout: false, contract: null, input_owner: owner,
      fee_micronoid: 9000, input_sum_micronoid: '1000000', output_sum_micronoid: '991000', live_inputs: 1, live_outputs: 2,
      inputs: [{ slot_index: 1, owner, amount_micronoid: 1000000, creation_id: '9223372036855087119' }],
      outputs: [{ owner: recipient, amount_micronoid: 5000 }, { owner, amount_micronoid: 986000 }],
    }] } },
  };
  const calls = [];
  const rpc = async (method, params = []) => {
    calls.push([method, params]);
    switch (method) {
      case 'getTx': return structuredClone(data.pointer);
      case 'getChainInfo': return structuredClone(data.chain);
      case 'getBlockHash': return params[0] === 0 ? NATIVE_GENESIS : params[0] === T ? tipHash : blockHash;
      case 'getBlockHeader': return { hash: tipHash, timestamp: Math.floor(Date.now() / 1000) };
      case 'getSlotsByOwner': return [{ owner, empty: false, slot_index: 2, value: 986000, creation_id: '9223372036855087120' }];
      case 'getMempoolStats': return { fee_floor: 5000 };
      case 'getEpochAnchor': return '12'.repeat(32);
      case 'getSlotHintsSalted': return [2, 3, 4, 5];
      case 'getBlockDetails': return structuredClone(data.block);
      default: throw Error(`Unexpected request (no submission allowed): ${method}`);
    }
  };
  return { rpc, data, calls };
}

test('waits cheaply through delayed inclusion and depth, then fully verifies without rebroadcast', async () => {
  const f = fixture(), included = f.data.pointer, messages = [], pauses = [], original = structuredClone(review);
  f.data.pointer = null;
  const pause = async milliseconds => {
    pauses.push(milliseconds);
    if (pauses.length === 1) {
      assert.deepEqual(f.calls.map(([name]) => name), ['getTx']);
      f.data.pointer = included; f.data.chain.height = T - 1;
    } else if (pauses.length === 2) {
      assert.deepEqual(f.calls.map(([name]) => name), ['getTx', 'getTx', 'getChainInfo']);
      f.data.chain.height = T;
    } else assert.fail('unexpected extra wait');
  };
  assert.equal(await waitForNativeConfirmation(f.rpc, review, txid, { pause, onProgress: message => messages.push(message) }), true);
  assert.deepEqual(pauses, [5000, 5000]);
  assert.match(messages[0], new RegExp(`Waiting.*0 of ${C}`)); assert.match(messages[1], new RegExp(`Waiting.*${C - 1} of ${C}`));
  assert.match(messages[2], new RegExp(`Checking.*${C} of ${C}`));
  assert.equal(f.calls.filter(([name]) => name === 'getSlotsByOwner').length, 1, 'full wallet reads only after sufficient depth');
  assert.equal(f.calls.filter(([name]) => name === 'getBlockDetails').length, 1);
  assert(!f.calls.some(([name]) => /submit|build|proof|journal/i.test(name)));
  assert.deepEqual(review, original);
});

test('network failures stop instead of silently retrying or rebroadcasting', async () => {
  for (const failAt of ['getTx', 'getChainInfo', 'getSlotsByOwner', 'getBlockDetails']) {
    const f = fixture(); let pauses = 0;
    await assert.rejects(waitForNativeConfirmation(async (method, params) => {
      if (method === failAt) throw Error('Synthetic connection failure');
      return f.rpc(method, params);
    }, review, txid, { pause: async () => { pauses++; } }), /Synthetic connection failure/);
    assert.equal(pauses, 0);
    assert(!f.calls.some(([name]) => name === 'submitTxIntent'));
  }
});

test('mature receipt mismatch reports the verifier reason and never finishes or resubmits', async () => {
  const f = fixture(); f.data.block.retained.transactions[0].outputs[0].amount_micronoid++;
  let pauses = 0;
  await assert.rejects(waitForNativeConfirmation(f.rpc, review, txid, { pause: async () => { pauses++; } }), /recipient amount or change.*Recovery record retained/);
  assert.equal(pauses, 0);
  assert(!f.calls.some(([name]) => name === 'submitTxIntent'));
});

test('a depth regression between polling and full verification is checked again', async () => {
  const f = fixture(); let tipReads = 0, pauses = 0;
  const rpc = async (method, params) => {
    // The cheap read saw enough confirmations; the following full read sees one too few.
    if (method === 'getChainInfo' && ++tipReads >= 2 && pauses === 0) return { ...f.data.chain, height: T - 1, best_hash: blockHash };
    if (method === 'getBlockHeader' && pauses === 0) return { hash: blockHash, timestamp: Math.floor(Date.now() / 1000) };
    return f.rpc(method, params);
  };
  assert.equal(await waitForNativeConfirmation(rpc, review, txid, { pollMs: 7, pause: async milliseconds => {
    assert.equal(milliseconds, 7); pauses++; assert.equal(pauses, 1);
  } }), true);
  assert.equal(pauses, 1);
  assert.equal(f.calls.filter(([name]) => name === 'getBlockDetails').length, 1);
});

test('malformed cheap transaction pointers stop without expensive reads', async () => {
  const good = fixture().data.pointer;
  for (const pointer of [undefined, false, [], {}, { ...good, tx_hash: 'ff'.repeat(32) }, { ...good, height: '100' },
    { ...good, height: -1 }, { ...good, height: 1.5 }, { ...good, block_hash: 'bad' }, { ...good, tx_position: -1 }]) {
    const f = fixture(); f.data.pointer = pointer;
    await assert.rejects(waitForNativeConfirmation(f.rpc, review, txid), /invalid transaction pointer/);
    assert.deepEqual(f.calls.map(([name]) => name), ['getTx']);
  }
});

test('malformed cheap chain information stops without full verification', async () => {
  const good = fixture().data.chain;
  for (const chain of [null, [], {}, { ...good, height: '101' }, { ...good, height: -1 }, { ...good, height: Number.MAX_SAFE_INTEGER + 1 },
    { ...good, best_hash: 'bad' }, { ...good, active_slot_count: null }, { ...good, log_slots: 1.1 }]) {
    const f = fixture(); f.data.chain = chain;
    await assert.rejects(waitForNativeConfirmation(f.rpc, review, txid), /invalid chain information/);
    assert.deepEqual(f.calls.map(([name]) => name), ['getTx', 'getChainInfo']);
  }
});

test('invalid polling inputs are refused before a network request', async () => {
  const rpc = () => { assert.fail('must not request'); };
  await assert.rejects(waitForNativeConfirmation(rpc, review, 'bad'), /Invalid NOID confirmation polling request/);
  for (const options of [{ pollMs: -1 }, { pollMs: NaN }, { pollMs: 1.5 }, { pause: null }, { onProgress: 'bad' }])
    await assert.rejects(waitForNativeConfirmation(rpc, review, txid, options), /Invalid NOID confirmation polling request/);
});

test('an independent witness runs once after full verification and can stop the confirmation', async () => {
  const f = fixture(), seen = [], messages = [];
  const witness = async (rpc, saved, id, options) => {
    seen.push([saved, id]); assert.equal(rpc, f.rpc); options.onProgress('independent');
    assert.equal(f.calls.filter(([name]) => name === 'getBlockDetails').length, 1, 'witness only after our own exact check');
    return true;
  };
  assert.equal(await waitForNativeConfirmation(f.rpc, review, txid, { witness, onProgress: m => messages.push(m) }), true);
  assert.deepEqual(seen, [[review, txid]]); assert(messages.includes('independent'));
  const stop = async () => { throw Error('noidexplorer.org and our NOID node disagree (fee)'); };
  await assert.rejects(waitForNativeConfirmation(fixture().rpc, review, txid, { witness: stop }), /disagree/);
  const mismatch = fixture(); mismatch.data.block.retained.transactions[0].fee_micronoid++;
  let called = false;
  await assert.rejects(waitForNativeConfirmation(mismatch.rpc, review, txid, { witness: async () => { called = true; } }), /fee differs/);
  assert.equal(called, false, 'no witness for a receipt our node already rejects');
  await assert.rejects(waitForNativeConfirmation(fixture().rpc, review, txid, { witness: 'bad' }), /Invalid NOID confirmation polling request/);
});

test('independent checks cannot finish with false or a node view that lost confirmation depth', async () => {
  await assert.rejects(waitForNativeConfirmation(fixture().rpc, review, txid, { witness: async () => false }), /not independently verified/);
  for (const change of [f => { f.data.pointer.height++; }, f => { f.data.block.header.hash = 'ef'.repeat(32); }]) {
    const f = fixture();
    await assert.rejects(waitForNativeConfirmation(f.rpc, review, txid, { witness: async () => { change(f); return true; } }), /Recovery record retained/);
  }
});

test('receipt evidence is saved before the explorer wait and survives pruning during that wait', async () => {
  const f = fixture(); let persisted;
  const witness = async (rpc, saved, id, options) => {
    assert(persisted, 'persisted before the external check'); assert.deepEqual(options.evidence, persisted);
    f.data.pointer = null; f.data.block.retained = null;
    return true;
  };
  assert.equal(await waitForNativeConfirmation(f.rpc, review, txid, { witness, onEvidence: async snapshot => { persisted = structuredClone(snapshot); } }), true);
  assert.equal(persisted.txid, txid);
});

test('receipt evidence persistence failure prevents external verification and completion', async () => {
  let witnessed = false;
  await assert.rejects(waitForNativeConfirmation(fixture().rpc, review, txid, {
    witness: async () => { witnessed = true; return true; }, onEvidence: async () => { throw Error('Synthetic disk full'); },
  }), /Synthetic disk full/);
  assert.equal(witnessed, false);
});

test('re-inclusion after the witness requires a new independent check before completion', async () => {
  const f = fixture(), movedHash = 'ef'.repeat(32); let moved = false, evidence;
  const rpc = async (method, params) => moved && method === 'getBlockHash' && params[0] === 99 ? movedHash : f.rpc(method, params);
  const witness = async () => {
    moved = true;
    f.data.pointer = { tx_hash: txid, height: 99, block_hash: movedHash };
    f.data.block.header = { height: 99, hash: movedHash };
    return true;
  };
  await assert.rejects(waitForNativeConfirmation(rpc, review, txid, {
    witness, onEvidence: async snapshot => { evidence = structuredClone(snapshot); },
  }), /confirmation changed.*Recovery record retained/);
  assert.equal(evidence.blockHash, movedHash, 'new node evidence remains available for another Resume; it is not independently accepted');
});
