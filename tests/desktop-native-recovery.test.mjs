// Actual main-process Send/Resume handlers, evaluated without Electron, keys or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
const source = await fs.readFile(new URL('../independent-exit/desktop/main.mjs', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('function nativeConfirmationOptions(envelope) {'), source.indexOf('function summary(r) {'));
const handlers = source.slice(source.indexOf("  handle('execute',"), source.indexOf('  await window.loadURL(PAGE);'));
assert(helpers.startsWith('function nativeConfirmationOptions') && handlers.includes("handle('resume',"));

function fixture({ verified = false, recovery = 'pending', witnessError, cacheWriteError, verifyError, recheckError, answers = [true, true] } = {}) {
  const calls = [], registered = new Map();
  const review = { kind: 'native', vault: 'synthetic-owner', account: 'synthetic-owner' };
  const transaction = { txid: 'ab'.repeat(32), intentHex: 'synthetic-saved-intent' };
  const snapshot = { schema: 1, txid: transaction.txid, height: 100, blockHash: 'cd'.repeat(32), receipt: { synthetic: true } };
  const envelope = { reviewed: review, journal: transaction };
  let disk = structuredClone(envelope), removed = false;
  const nativeRpc = async () => { throw Error('No network in handler test'); };
  const witness = async (rpc, saved, txid, options) => {
    calls.push('witness');
    assert.equal(rpc, nativeRpc); assert.equal(saved, review); assert.equal(txid, transaction.txid);
    assert.deepEqual(disk.nativeConfirmation, snapshot, 'receipt must be durably saved before the independent check');
    assert.deepEqual(options.evidence, snapshot);
    if (witnessError) throw Error(witnessError);
    return true;
  };
  const context = vm.createContext({ TEST: false, root: new Uint8Array(32).fill(1), state: { mode: 'native', vault: review.vault, account: review.account },
    reviewed: review, nativeRpc, nativeWitness: witness, locateWithExplorer: async () => null, archiveWithExplorer: async () => null,
    NATIVE_MAINNET: { confirmations: 6 }, NATIVE_CONFIRMED: 'Both native checks complete', CONFIRMED: 'Base complete', word: '',
    pending: async () => false, detail: async r => r, progress: () => {},
    confirmation: async () => { calls.push('approval'); return answers.shift() ?? true; },
    buildNativeInWorker: async () => { calls.push('proof'); return transaction; },
    submitNative: async (rpc, saved, journal) => { calls.push('submit'); assert.equal(saved, review); assert.equal(journal, transaction); assert.equal(rpc, nativeRpc); },
    journals: {
      read: async () => envelope,
      write: async (mode, root, value, options) => {
        if (value.nativeConfirmation && cacheWriteError) throw Error(cacheWriteError);
        calls.push(options?.create ? 'journal-create' : 'journal-cache'); disk = structuredClone(value);
      },
      remove: async () => { calls.push('remove'); removed = true; },
    },
    verifyNativeConfirmation: async (rpc, saved, txid, options) => {
      calls.push('verify'); if (verifyError) throw Error(verifyError); assert.equal(options.transaction, transaction); assert.equal(typeof options.locate, 'function');
      if (verified) await options.onEvidence(snapshot);
      return verified;
    },
    nativeResumeState: async () => { calls.push('classify'); if (recovery instanceof Error) throw recovery; return recovery; },
    waitForNativeConfirmation: async (rpc, saved, txid, options) => {
      calls.push('wait'); assert.equal(options.witness, witness); assert.equal(options.transaction, transaction);
      await options.onEvidence(snapshot);
      await options.witness(rpc, saved, txid, { evidence: snapshot });
      if (recheckError) throw Error(recheckError);
      return true;
    },
    handle: (name, callback) => registered.set(name, callback),
  });
  vm.runInContext(helpers + '\n' + handlers, context, { filename: 'desktop/main.mjs:native-handlers' });
  return { calls, run: name => registered.get(name)(), removed: () => removed, disk: () => disk };
}

test('native Send preserves both approvals and saves receipt evidence before external verification', async () => {
  const f = fixture(); const result = await f.run('execute');
  assert.equal(result.done, true); assert.equal(result.message, 'Both native checks complete');
  assert.deepEqual(f.calls, ['approval', 'proof', 'approval', 'journal-create', 'submit', 'wait', 'journal-cache', 'witness', 'remove']);
});

test('confirmed native Resume still requires the explorer and never resubmits', async () => {
  const f = fixture({ verified: true }); const result = await f.run('resume');
  assert.equal(result.done, true); assert.equal(f.calls.includes('submit'), false); assert.equal(f.calls.includes('classify'), false);
  assert(f.calls.indexOf('witness') < f.calls.indexOf('remove')); assert.equal(f.removed(), true);
});

for (const recovery of ['included', 'pending', 'retryable']) test(`native Resume handles ${recovery} without inventing a replacement payment`, async () => {
  const f = fixture({ recovery }); assert.equal((await f.run('resume')).done, true);
  assert.equal(f.calls.filter(call => call === 'submit').length, recovery === 'retryable' ? 1 : 0);
  assert.equal(f.calls.includes('proof'), false);
});

for (const recovery of ['uncertain', 'unexpected', Error('Synthetic network outage')]) test(`unresolved native Resume keeps its record: ${String(recovery)}`, async () => {
  const f = fixture({ recovery }); await assert.rejects(f.run('resume'), /Recovery record retained|Synthetic network outage/);
  assert.equal(f.removed(), false); assert.equal(f.calls.includes('submit'), false); assert.equal(f.calls.includes('wait'), false);
});

for (const action of ['execute', 'resume']) test(`explorer failure preserves the recovery record during ${action}`, async () => {
  const f = fixture({ verified: true, witnessError: 'Synthetic explorer unavailable' });
  await assert.rejects(f.run(action), /Synthetic explorer unavailable/);
  assert.equal(f.removed(), false); assert(f.disk().nativeConfirmation);
});

test('receipt storage failure stops before explorer or completion', async () => {
  const f = fixture({ verified: true, cacheWriteError: 'Synthetic disk full' });
  await assert.rejects(f.run('resume'), /Synthetic disk full/);
  assert.equal(f.removed(), false); assert.equal(f.calls.includes('witness'), false); assert.equal(f.calls.includes('submit'), false);
});

test('Cancel preserves both native approval boundaries', async () => {
  for (const answers of [[false], [true, false]]) {
    const f = fixture({ answers }); assert.match((await f.run('execute')).message, /Cancelled/);
    assert.equal(f.calls.includes('journal-create'), false); assert.equal(f.calls.includes('submit'), false);
  }
  const f = fixture({ answers: [false] }); assert.equal((await f.run('resume')).message, 'Cancelled');
  assert.equal(f.calls.includes('verify'), false); assert.equal(f.removed(), false);
});

test('an exact native receipt verification failure never falls through to retry classification', async () => {
  const f = fixture({ verifyError: 'Synthetic canonical receipt mismatch' });
  await assert.rejects(f.run('resume'), /Synthetic canonical receipt mismatch/);
  for (const forbidden of ['classify', 'submit', 'witness', 'remove']) assert.equal(f.calls.includes(forbidden), false);
  assert.equal(f.removed(), false);
});

for (const action of ['execute', 'resume']) test(`failure during the final node recheck retains evidence during ${action}`, async () => {
  const f = fixture({ verified: true, recheckError: 'Synthetic final canonical check failed' });
  await assert.rejects(f.run(action), /Synthetic final canonical check failed/);
  assert.equal(f.removed(), false); assert(f.disk().nativeConfirmation); assert(f.calls.includes('witness'));
});

test('a re-included native payment rejected by the final witness pin stays resumable', async () => {
  const f = fixture({ verified: true, recheckError: 'NOID confirmation changed during the independent check. Recovery record retained; press Resume later.' });
  await assert.rejects(f.run('resume'), /confirmation changed.*Recovery record retained/);
  assert.equal(f.removed(), false); assert(f.disk().nativeConfirmation);
  assert.equal(f.calls.includes('submit'), false);
});
