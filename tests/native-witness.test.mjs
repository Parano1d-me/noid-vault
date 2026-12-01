import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmWithExplorer, locateWithExplorer, archiveWithExplorer, NATIVE_EXPLORER } from '../independent-exit/native-witness.mjs';

import { NATIVE_GENESIS } from '../independent-exit/native.mjs';

const owner = 'o1' + '0'.repeat(58), recipient = 'o1' + '2'.repeat(58);
const txid = '34'.repeat(32), blockHash = 'cd'.repeat(32);
const bigId = '9223372036855087119';
const review = { owner, recipient, amount: 5000, fee: 9000, selectedSlots: [1], state: {
  relayFloor: 5000, utxos: [{ slotIndex: 1, value: 1000000, creationId: bigId }, { slotIndex: 7, value: 3, creationId: '5' }],
} };

function receipt() {
  return { txid, coinbase: false, development_payout: false, trade_count: 0, input_owner: owner, fee_micronoid: 9000,
    input_sum_micronoid: '1000000', output_sum_micronoid: '991000',
    inputs: [{ slot_index: 1, amount_micronoid: 1000000, creation_id: bigId, owner, native: false }],
    outputs: [{ slot_index: 9, amount_micronoid: 5000, owner: recipient, creation_id: '11', native: false },
      { slot_index: 10, amount_micronoid: 986000, owner, creation_id: '12', native: false }],
    block: { height: 100, hash: blockHash, timestamp: 1, canonical: true }, confirmations: 6, other_occurrences: [] };
}
const json = body => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const node = (hash = blockHash, pointer = { tx_hash: txid, height: 100, block_hash: blockHash }, r = receipt()) => {
  const calls = [];
  const rpc = async (method, params = []) => {
    calls.push(method);
    if (method === 'getBlockHash' && params[0] === 0) return NATIVE_GENESIS;
    if (method === 'getBlockHash' && params[0] === 100) return hash;
    if (method === 'getBlockHash' && params[0] === 105) return 'ef'.repeat(32);
    if (method === 'getChainInfo') return { height: 105, best_hash: 'ef'.repeat(32), active_slot_count: 1, log_slots: 24 };
    if (method === 'getBlockHeader') return { hash: 'ef'.repeat(32), timestamp: Math.floor(Date.now() / 1000) };
    if (method === 'getSlotsByOwner') return [];
    if (method === 'getMempoolStats') return { fee_floor: 5000 };
    if (method === 'getEpochAnchor') return '12'.repeat(32);
    if (method === 'getSlotHintsSalted') return [2, 3, 4, 5];
    if (method === 'getBlockDetails') return { header: { height: 100, hash: blockHash }, retained: { transactions: [{ ...r,
      contract: null, live_inputs: r.inputs.length, live_outputs: r.outputs.length }] } };
    if (method === 'getTx' && params[0] === txid) return pointer;
    throw Error('unexpected node request ' + method);
  };
  return { rpc, calls };
};
const options = (fetcher, extra = {}) => ({ fetcher, pause: async () => {}, required: 6, tries: 3, ...extra });

test('confirms when the explorer shows the same receipt in the same canonical block', async () => {
  const seen = [];
  const fetcher = async (url, init) => { seen.push([String(url), init.method, init.redirect]); return json(receipt()); };
  const n = node();
  assert.equal(await confirmWithExplorer(n.rpc, review, txid, options(fetcher)), true);
  assert.deepEqual(seen, [[NATIVE_EXPLORER + 'tx/' + txid, 'GET', 'error']]);
  assert.equal(NATIVE_EXPLORER, 'https://noidexplorer.org/api/v1/');
  assert(n.calls.includes('getBlockDetails'));
  assert(n.calls.filter(name => name === 'getChainInfo').length >= 3);
});

test('waits while the explorer has not indexed the payment or lacks depth, then confirms', async () => {
  const answers = [new Response('{"error":"not found"}', { status: 404 }), json({ ...receipt(), confirmations: 2 }),
    json({ ...receipt(), block: { ...receipt().block, canonical: false } }), json(receipt())];
  let pauses = 0; const messages = [];
  const result = await confirmWithExplorer(node().rpc, review, txid, options(async () => answers.shift(),
    { tries: 4, pause: async () => { pauses++; }, onProgress: m => messages.push(m) }));
  assert.equal(result, true); assert.equal(pauses, 3);
  assert.match(messages[0], /noidexplorer\.org/);
});

test('an unreachable or blocked explorer never confirms and keeps the recovery record', async () => {
  for (const fetcher of [async () => { throw Error('offline'); },
    async () => new Response('<html>challenge</html>', { status: 403, headers: { 'content-type': 'text/html' } }),
    async () => new Response('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    async () => new Response('x'.repeat(2 * 1024 * 1024), { status: 200, headers: { 'content-type': 'application/json' } }),
    async () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })]) {
    let calls = 0;
    await assert.rejects(confirmWithExplorer(node().rpc, review, txid, options(async (...a) => { calls++; return fetcher(...a); })),
      error => /not independently checked/.test(error.message) && /Resume/.test(error.message) && error.message.includes(txid));
    assert.equal(calls, 3);
  }
});

test('a different receipt stops at once, without retrying', async () => {
  const changes = [
    [r => { r.fee_micronoid = 9001; }, /fee/],
    [r => { r.input_owner = recipient; }, /owner/],
    [r => { r.outputs[0].owner = 'o1' + '3'.repeat(58); }, /recipient/],
    [r => { r.outputs[0].amount_micronoid = 4999; r.outputs[1].amount_micronoid = 986001; }, /recipient amount or change/],
    [r => { r.inputs[0].creation_id = '9223372036855087118'; }, /input/],
    [r => { r.inputs.push({ slot_index: 7, amount_micronoid: 3, creation_id: '5', owner, native: false }); }, /input/],
    [r => { r.inputs[0].slot_index = 7; }, /input/],
    [r => { r.coinbase = true; }, /type/],
    [r => { r.outputs[1].native = true; }, /type/],
    [r => { r.trade_count = 1; }, /type/],
    [r => { r.input_sum_micronoid = '1000001'; }, /total/],
    [r => { r.output_sum_micronoid = '991001'; }, /total/],
    [r => { r.txid = 'ff'.repeat(32); }, /transaction/],
    [r => { r.outputs[0].amount_micronoid = 0; }, /output/],
  ];
  for (const [change, pattern] of changes) {
    const r = receipt(); change(r); let calls = 0;
    await assert.rejects(confirmWithExplorer(node().rpc, review, txid, options(async () => { calls++; return json(r); })),
      error => pattern.test(error.message) && /disagree/.test(error.message) && error.message.includes(txid), `case ${pattern}`);
    assert.equal(calls, 1, `no retry for ${pattern}`);
  }
});

test('stops when the explorer block differs from our node', async () => {
  await assert.rejects(confirmWithExplorer(node('ef'.repeat(32)).rpc, review, txid, options(async () => json(receipt()))), /disagree.*block/);
  await assert.rejects(confirmWithExplorer(node(blockHash, { tx_hash: txid, height: 99, block_hash: 'ab'.repeat(32) }).rpc, review, txid,
    options(async () => json(receipt()))), /disagree.*block/);
  assert.equal(await confirmWithExplorer(node(blockHash, null).rpc, review, txid, options(async () => json(receipt()))), true);
  await assert.rejects(confirmWithExplorer(node(blockHash, { tx_hash: 'ff'.repeat(32), height: 100, block_hash: blockHash }).rpc, review, txid, options(async () => json(receipt()))), /disagree.*block/);
});

test('keeps uint64 creation IDs exact even when the explorer sends them as JSON numbers', async () => {
  const text = JSON.stringify(receipt()).replace(`"creation_id":"${bigId}"`, `"creation_id":${bigId}`);
  assert.match(text, new RegExp(`"creation_id":${bigId}`));
  assert.equal(await confirmWithExplorer(node().rpc, review, txid, options(async () => json(text))), true);
  const rounded = text.replace(`"creation_id":${bigId}`, '"creation_id":9223372036855087000');
  await assert.rejects(confirmWithExplorer(node().rpc, review, txid, options(async () => json(rounded))), /input/);
});

test('a payment to the own address is checked on its combined total', async () => {
  const self = { ...review, recipient: owner }, r = receipt();
  r.outputs = [{ slot_index: 9, amount_micronoid: 991000, owner, creation_id: '11', native: false }];
  assert.equal(await confirmWithExplorer(node(blockHash, undefined, r).rpc, self, txid, options(async () => json(r))), true);
  r.outputs[0].amount_micronoid = 990000;
  await assert.rejects(confirmWithExplorer(node(blockHash, undefined, r).rpc, self, txid, options(async () => json(r))), /self-payment/);
});

test('refuses invalid requests before contacting anyone', async () => {
  let calls = 0; const fetcher = async () => { calls++; return json(receipt()); };
  for (const bad of ['bad', 'AB'.repeat(32), '34'.repeat(31), 1])
    await assert.rejects(confirmWithExplorer(node().rpc, review, bad, options(fetcher)), /Invalid/);
  await assert.rejects(confirmWithExplorer(node().rpc, { ...review, selectedSlots: [8] }, txid, options(fetcher)), /Invalid/);
  const twice = { ...review, state: { ...review.state, utxos: [...review.state.utxos, { slotIndex: 1, value: 1, creationId: '1' }] } };
  await assert.rejects(confirmWithExplorer(node().rpc, twice, txid, options(fetcher)), /Invalid/);
  await assert.rejects(confirmWithExplorer(node().rpc, review, txid, options(fetcher, { required: 0 })), /Invalid/);
  assert.equal(calls, 0);
});

test('explorer success does not hide stale depth or a changed canonical block after retry', async () => {
  const n = node();
  const shallow = async (method, params) => {
    if (method === 'getChainInfo') return { height: 104, best_hash: 'ef'.repeat(32), active_slot_count: 1, log_slots: 24 };
    if (method === 'getBlockHash' && params[0] === 104) return 'ef'.repeat(32);
    return n.rpc(method, params);
  };
  await assert.rejects(confirmWithExplorer(shallow, review, txid, options(async () => json(receipt()))), /canonical confirmation depth changed/);
  let reads = 0;
  const reorg = async (method, params) => {
    if (method === 'getBlockHash' && params[0] === 100 && ++reads >= 3) return 'ee'.repeat(32);
    return n.rpc(method, params);
  };
  await assert.rejects(confirmWithExplorer(reorg, review, txid, options(async () => json(receipt()))), /canonical chain changed/);
});

test('explorer lookup only locates exact canonical receipts and treats service failure as uncertainty', async () => {
  assert.deepEqual(await locateWithExplorer(review, txid, options(async () => json(receipt()))), { tx_hash: txid, height: 100, block_hash: blockHash });
  assert.equal(await locateWithExplorer(review, txid, options(async () => new Response('', { status: 404 }))), null);
  await assert.rejects(locateWithExplorer(review, txid, options(async () => { throw Error('offline'); })), /unavailable.*Recovery record retained/);
  const wrong = receipt(); wrong.fee_micronoid++;
  await assert.rejects(locateWithExplorer(review, txid, options(async () => json(wrong))), /receipt differs/);
});

test('archived explorer evidence requires an ordered complete bounded block list', async () => {
  const location = { tx_hash: txid, height: 100, block_hash: blockHash };
  const block = { canonical: true, height: 100, hash: blockHash, tx_root: 'ab'.repeat(32), transactions: [{ position: 0, txid }] };
  const fetcher = async url => json(String(url).includes('/block/') ? block : receipt());
  const result = await archiveWithExplorer(review, txid, location, options(fetcher));
  assert.deepEqual(result.txids, [txid]); assert.equal(result.block.txRoot, block.tx_root);
  block.transactions[0].position = 1;
  await assert.rejects(archiveWithExplorer(review, txid, location, options(fetcher)), /Invalid NOID historical block/);
  block.transactions[0].position = 0; block.hash = 'ee'.repeat(32);
  await assert.rejects(archiveWithExplorer(review, txid, location, options(fetcher)), /Invalid NOID historical block/);
});

test('a transaction reincluded between explorer and node checks cannot complete against a different block', async () => {
  const n = node(); let pointerReads = 0, saved = 0; const movedHash = 'aa'.repeat(32);
  const rpc = async (method, params) => {
    if (method === 'getTx' && ++pointerReads > 1) return { tx_hash: txid, height: 99, block_hash: movedHash };
    if (method === 'getBlockHash' && params[0] === 99) return movedHash;
    if (method === 'getBlockDetails' && params[0] === 99) {
      const body = await n.rpc(method, params); body.header = { height: 99, hash: movedHash }; return body;
    }
    return n.rpc(method, params);
  };
  await assert.rejects(confirmWithExplorer(rpc, review, txid, options(async () => json(receipt()), { onEvidence: async () => { saved++; } })),
    /inclusion changed during independent check/);
  assert.equal(saved, 0);
});
