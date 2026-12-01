import assert from 'node:assert/strict';
import { nativeLocal, nativeNode, nativeStatus, planNative, buildNative, submitNative, verifyNativeConfirmation, NATIVE_GENESIS } from '../independent-exit/native.mjs';

const root = crypto.getRandomValues(new Uint8Array(32));
const other = crypto.getRandomValues(new Uint8Array(32));
try {
  const owner = (await nativeLocal('inspectSecret', {}, root)).address;
  const recipient = (await nativeLocal('inspectSecret', {}, other)).address;
  const now = Date.now();
  const methods = [];
  const rpc = async (method, params = []) => {
    methods.push(method);
    switch (method) {
      case 'getBlockHash': return params[0] === 0 ? NATIVE_GENESIS : 'ab'.repeat(32);
      case 'getChainInfo': return { height: 100000000, best_hash: 'ab'.repeat(32), active_slot_count: 0, log_slots: 24 };
      case 'getBlockHeader': return { hash: 'ab'.repeat(32), timestamp: Math.floor(now / 1000) };
      case 'getSlotsByOwner': assert.equal(params[0], owner); return [{ owner, empty: false, slot_index: 1, value: 1000000, creation_id: '1' }];
      case 'getMempoolStats': return { fee_floor: 5000 };
      case 'getEpochAnchor': return '12'.repeat(32);
      case 'getSlotHintsSalted': return [2, 3, 4, 5];
      case 'validateAddress': return { valid: true };
      default: throw Error('Unexpected node request');
    }
  };
  const status = await nativeStatus(rpc, owner, now);
  assert.equal(status.utxos[0].value, 1000000);
  const review = await planNative(rpc, root, recipient, 5000);
  assert.equal(review.owner, owner);
  assert.equal(review.recipient, recipient);
  assert.equal(review.amount, 5000);
  assert(review.fee >= 5000);
  assert(methods.includes('getBlockHash'));
  await assert.rejects(nativeStatus(async () => 'wrong genesis', owner, now), /genesis/);
  assert.throws(() => nativeNode('http://example.com'), /HTTPS/);
  assert.throws(() => nativeNode('https://user:password@example.com'), /HTTPS/);
  const txid = '34'.repeat(32), intentHex = 'a300';
  const confirmedRpc = async (method, params) => {
    if (method === 'submitTxIntent') { assert.equal(params[0], intentHex); return txid; }
    if (method === 'getTx') return { tx_hash: txid, height: 99999998, block_hash: 'cd'.repeat(32) };
    if (method === 'getBlockHash' && params[0] !== 0) return params[0] === 100000000 ? 'ab'.repeat(32) : 'cd'.repeat(32);
    if (method === 'getBlockDetails') return { header: { height: 99999998, hash: 'cd'.repeat(32) }, retained: { transactions: [{ txid,
      fee_micronoid: review.fee, input_sum_micronoid: '1000000', output_sum_micronoid: String(1000000 - review.fee), live_inputs: 1, live_outputs: 2,
      inputs: [{ slot_index: 1, owner, amount_micronoid: 1000000, creation_id: '1' }],
      coinbase: false, development_payout: false, contract: null, input_owner: owner,
      outputs: [{ owner: recipient, amount_micronoid: 5000 }, { owner, amount_micronoid: 1000000 - review.amount - review.fee }] }] } };
    return rpc(method, params);
  };
  await submitNative(confirmedRpc, review, { txid, intentHex });
  assert.equal(await verifyNativeConfirmation(confirmedRpc, review, txid), true);
  assert.equal(await verifyNativeConfirmation(confirmedRpc, { ...review, amount: 5001 }, txid), false);
  console.log('PASS synthetic native owner derivation, node validation, and payment planning');
  if (process.env.NOID_TEST_NATIVE_PROOF === '1') {
    const tx = await buildNative(root, review);
    assert.match(tx.intentHex, /^a3[0-9a-f]+$/);
    assert.match(tx.txid, /^[0-9a-f]{64}$/);
    console.log('PASS local synthetic native transaction proof');
  }
} finally { root.fill(0); other.fill(0); }
