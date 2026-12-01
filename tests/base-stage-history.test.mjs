import test from 'node:test';
import assert from 'node:assert/strict';
import { baseStageHashes, baseTransactionExplorer } from '../independent-exit/base-stage-history.mjs';
import { stageHistory } from '../submitter/stage-history.mjs';
const hashes = Array.from({ length: 8 }, (_, i) => '0x' + String(i + 1).padStart(64, '0'));
const vault = '0x' + 'ab'.repeat(20);
test('only complete ordered 7/8-stage lists ending in the known payment are accepted', () => {
  for (const list of [hashes, hashes.slice(1)]) assert.deepEqual(baseStageHashes(list, list.at(-1)), list);
  for (const list of [undefined, [], hashes.slice(2), [...hashes, hashes[0]], [...hashes.slice(1), hashes.at(-1)], ['https://evil.invalid', ...hashes.slice(1)]])
    assert.deepEqual(baseStageHashes(list, hashes.at(-1)), []);
  assert.deepEqual(baseStageHashes(hashes, hashes[0]), []);
  assert.throws(() => baseTransactionExplorer('file:///private'));
});
test('server returns public stage hashes only for a matching completed current-vault payment', () => {
  const record = { mode: 'current', done: true, vault, payout: hashes, raw: 'never-return', review: 'never-return' };
  assert.deepEqual(stageHistory([record], { vault, txid: hashes.at(-1) }), { vault, txid: hashes.at(-1), transactions: hashes });
  for (const bad of [{ ...record, vault: '0x' + 'cd'.repeat(20) }, { ...record, done: false }, { ...record, mode: 'legacy' }, { ...record, payout: [hashes.at(-1)] }])
    assert.deepEqual(stageHistory([bad], { vault, txid: hashes.at(-1) }).transactions, []);
  assert.deepEqual(stageHistory([record, record], { vault, txid: hashes.at(-1) }).transactions, []);
  assert.throws(() => stageHistory([], { vault: '../file', txid: hashes.at(-1) }));
  for (const body of [null, undefined, [], 'invalid']) assert.throws(() => stageHistory([], body), { status: 400 });
  assert.deepEqual(stageHistory([{ ...record, failed: true }], { vault, txid: hashes.at(-1) }).transactions, []);
});
