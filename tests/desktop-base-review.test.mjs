// Exercise the actual main-process review handler without Electron or a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../independent-exit/desktop/main.mjs', import.meta.url), 'utf8');
const start = source.indexOf('async function makeReview(input) {');
const end = source.indexOf('\nfunction handle(name, fn) {', start);
assert(start >= 0 && end > start, 'the actual review handler must be present');
const handler = source.slice(start, end);
const request = { kind: 'vault', asset: 'ETH', recipient: '0x' + '22'.repeat(20), amount: '0.001', submitterEndpoint: 'https://synthetic.invalid/' };

function fixture(mode, inspectFailure = false, witnessChange = {}) {
  const root = new Uint8Array(32).fill(7), provider = {}, witness = {}, calls = [];
  const cached = { mode, vault: '0x' + '11'.repeat(20), nonce: '1', eth: '900000', usdc: '0' };
  const snapshots = [{ ...cached, nonce: '2', eth: '500000' }, { ...cached, nonce: '3', eth: '300000' }];
  let inspected = 0, reviewedCount = 0;
  const review = label => async (live, rpc, args) => {
    calls.push(label); reviewedCount++;
    assert.strictEqual(live, snapshots[reviewedCount - 1], 'review must consume this attempt’s fresh chain reading');
    assert.notStrictEqual(live, cached); assert.strictEqual(rpc, provider);
    assert.equal(args.submitter, 'synthetic-relayer'); assert.equal(args.feeWei, '12000'); assert.strictEqual(args.witness, witness);
    return { kind: mode === 'legacy' ? 'legacy-reimbursed' : 'reimbursed', mode, vault: live.vault, nonce: live.nonce, observedBalance: live.eth };
  };
  const context = vm.createContext({ root, provider, witness, state: cached, reviewed: { oldApproval: true }, TEST: false,
    pending: async () => false,
    service: endpoint => {
      assert.equal(endpoint, request.submitterEndpoint);
      return { quote: async args => { calls.push('quote'); assert.equal(args.mode, mode); return { relayer: 'synthetic-relayer', feeWei: '12000' }; } };
    },
    allowedSubmitters: ['synthetic-relayer'],
    checkSubmitter: (relayer, allowed) => { assert(allowed.includes(relayer)); },
    inspectVault: async (candidate, rpc, selected) => {
      assert.strictEqual(candidate, root); assert.equal(selected, mode);
      if (rpc === witness) { calls.push('inspect-witness'); return { ...snapshots[inspected - 1], eth: 'witness balance', ...witnessChange }; }
      calls.push('inspect'); assert.strictEqual(rpc, provider);
      if (inspectFailure) throw Error('Synthetic chain read failed');
      return snapshots[inspected++];
    },
    sameVault: (a, b) => { if (a.nonce !== b.nonce) throw Error('The two Base providers disagree about this vault'); },
    reviewReimbursed: review('current-review'), reviewLegacyReimbursed: review('legacy-review'),
    serviceUrl: endpoint => endpoint, detail: async approval => approval,
  });
  vm.runInContext(handler, context, { filename: 'desktop/main.mjs:makeReview' });
  return { context, calls, cached, snapshots, run: () => context.makeReview(request) };
}

for (const mode of ['v2', 'current', 'legacy']) test(`${mode} Base rereviews use fresh nonce and balance instead of the cached wallet view`, async () => {
  const f = fixture(mode);
  for (const expected of f.snapshots) {
    const result = await f.run();
    assert.equal(result.nonce, expected.nonce); assert.equal(result.observedBalance, expected.eth);
    assert.equal(result.submitterEndpoint, request.submitterEndpoint);
    assert.equal(f.cached.nonce, '1'); assert.equal(f.cached.eth, '900000', 'the test deliberately leaves the UI snapshot stale');
  }
  assert.deepEqual(f.calls, ['quote', 'inspect', 'inspect-witness', `${mode === 'legacy' ? 'legacy' : 'current'}-review`, 'quote', 'inspect', 'inspect-witness', `${mode === 'legacy' ? 'legacy' : 'current'}-review`]);
});

test('a Base review is refused when the second provider sees another vault counter', async () => {
  for (const mode of ['v2', 'current', 'legacy']) {
    const f = fixture(mode, false, { nonce: '99' });
    await assert.rejects(f.run(), /disagree about this vault/);
    assert.equal(f.context.reviewed, undefined);
    assert.deepEqual(f.calls, ['quote', 'inspect', 'inspect-witness']);
  }
});

test('a release build refuses a Base review without a second provider', async () => {
  const f = fixture('current'); f.context.witness = undefined;
  await assert.rejects(f.run(), /second Base provider is required/);
  assert.equal(f.context.reviewed, undefined);
});

test('a failed fresh Base inspection clears the previous approval for either vault mode', async () => {
  for (const mode of ['v2', 'current', 'legacy']) {
    const f = fixture(mode, true);
    assert.equal(f.context.reviewed.oldApproval, true);
    await assert.rejects(f.run(), /Synthetic chain read failed/);
    assert.equal(f.context.reviewed, undefined, 'an earlier approval must not remain executable');
    assert.deepEqual(f.calls, ['quote', 'inspect']);
  }
});

// FeeReserveV2: the review screen and both confirmations say what a refused payment means.
test('the v2 Base review carries the refused-payment note; the previous vault does not', async () => {
  const body = source.slice(source.indexOf('async function detail(r) {'), source.indexOf('async function confirmation('));
  const latest = { number: 10000, timestamp: 20000 }, earlier = { number: 7000, timestamp: 19400 };
  const context = vm.createContext({ provider: { getBlock: async tag => tag === 'latest' ? latest : earlier }, formatEther: v => String(v), formatUnits: v => String(v),
    summary: () => 'technical', solanaRows: () => [], slotClock: async () => 0 });
  vm.runInContext(body, context);
  const review = mode => ({ kind: 'reimbursed', mode, vault: '0x' + '11'.repeat(20), to: '0x' + '22'.repeat(20), asset: 'ETH', amount: '5', feeWei: '1', expiry: '12000' });
  const note = 'If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault.';
  const v2 = await context.detail(review('v2'));
  assert.equal(JSON.stringify(v2.rows.at(-1)), JSON.stringify(['Note', note])); assert.match(v2.text, new RegExp(`\nNote: ${note.replace('.', '\.')}\n\nTechnical details\n`));
  assert.equal(v2.rows[0][1].startsWith('Vault '), true);
  const previous = await context.detail(review('current'));
  assert.equal(previous.rows.some(([label]) => label === 'Note'), false); assert.equal(previous.rows[0][1].startsWith('Previous vault '), true);
});
