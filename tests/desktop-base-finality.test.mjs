// Actual desktop handlers and monitor adapter, without Electron, real keys or RPC.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../independent-exit/desktop/main.mjs', import.meta.url), 'utf8');
const helpers = source.slice(source.indexOf('function lock() {'), source.indexOf('function baseMode(mode)'));
const wrapper = source.slice(source.indexOf('function handle(name, fn) {'), source.indexOf('app.whenReady().then'));
const handlers = source.slice(source.indexOf("  handle('execute',"), source.indexOf('  await window.loadURL(PAGE);'));
assert(helpers.includes('function watchBaseConfirmations(envelope)') && handlers.includes("handle('resume',"));

function fixture({ txid = true, answers = [true, true], expired = false, submitError, writeError, readHook, removeHook } = {}) {
  const calls = [], events = [], registered = new Map(), monitors = [];
  const secret = new Uint8Array(32).fill(7), primary = { name: 'primary' }, secondary = { name: 'witness' };
  const review = { kind: 'reimbursed', mode: 'current', vault: 'synthetic-base-vault', relayer: 'synthetic-relayer', submitterEndpoint: 'synthetic-service' };
  const proof = { calls: ['synthetic-approved-proof'] }, signature = '0x' + 'ab'.repeat(32);
  let disk = { reviewed: structuredClone(review), journal: structuredClone(proof), ...(txid ? { txid: signature } : {}) };
  let removed = false, lastOutcome;
  const context = vm.createContext({ root: secret, provider: primary, witness: secondary, state: { mode: 'current', vault: review.vault }, reviewed: review,
    busy: false, fresh: undefined, identity: undefined, freshCreated: false, backupSaved: false, createdWallet: false, nativeOwner: undefined, holder: undefined,
    TEST: false, word: '', RAN_OUT: 'Expired unused', CONFIRMED: 'Base confirmed', allowedSubmitters: ['synthetic-relayer'],
    window: { isDestroyed: () => false, webContents: { send: (channel, update) => events.push({ channel, ...structuredClone(update) }) } },
    sender: () => {}, ipcMain: { handle: (name, callback) => registered.set(name, callback) },
    pending: async () => false, detail: async value => value, progress: () => {}, proofProgress: () => {},
    confirmation: async () => { calls.push('approval'); return answers.shift() ?? true; },
    checkSubmitter: () => calls.push('submitter-check'),
    prepareReimbursed: async () => { calls.push('proof'); return proof; },
    checkBaseExpiredUnused: async options => { calls.push('expiry'); assert.equal(options.providers[0], primary); assert.equal(options.providers[1], secondary); return expired; },
    checkBaseConfirmations: async options => {
      calls.push('finality'); assert.equal(options.providers[0], primary); assert.equal(options.providers[1], secondary);
      assert.equal(options.reviewed.vault, review.vault); assert.equal(options.txid, signature); return { confirmed: true };
    },
    service: () => ({ submitDetails: async value => { calls.push('submit'); assert.deepEqual(structuredClone(value), proof); if (submitError) throw Error(submitError); return { txid: signature, transactions: [] }; } }),
    journals: {
      read: async (mode, key) => { calls.push('read'); assert.equal(mode, 'current'); assert.equal(key, secret); await readHook?.(context); return structuredClone(disk); },
      write: async (mode, key, value, options) => {
        assert.equal(mode, 'current'); assert.equal(key, secret); calls.push(options?.create ? 'create' : 'save-txid');
        if (!options?.create && writeError) throw Error(writeError); disk = structuredClone(value);
      },
      remove: async (mode, key, outcome) => { calls.push('remove'); assert.equal(mode, 'current'); assert.equal(key, secret); await removeHook?.(context); removed = true; lastOutcome = JSON.parse(JSON.stringify(outcome ?? null)); disk = undefined; },
    },
    createBaseConfirmationMonitor: options => {
      const monitor = { options, started: false, stopped: false,
        get running() { return this.started && !this.stopped; },
        start() { calls.push('monitor-start'); assert.equal(disk?.txid, signature, 'transaction id must already be durable'); this.started = true; },
        stop() { this.stopped = true; },
      };
      monitors.push(monitor); return monitor;
    },
  });
  vm.runInContext(helpers + '\n' + wrapper + '\n' + handlers, context, { filename: 'desktop/main.mjs:base-finality' });
  return { calls, events, context, monitors, review, secret, signature, run: name => registered.get(name)({}),
    disk: () => disk, changeDisk: change => { disk = change(structuredClone(disk)); }, removed: () => removed, outcome: () => lastOutcome,
    lock: () => vm.runInContext('lock()', context), watch: () => vm.runInContext('watchBaseConfirmations(watchEnvelope)', Object.assign(context, { watchEnvelope: structuredClone(disk) })) };
}

test('Base Send keeps both approvals and starts background confirmation checking only after saving the transaction id', async () => {
  const f = fixture({ txid: false }), result = await f.run('execute');
  assert.equal(result.awaitingConfirmations, true); assert.equal(result.done, undefined); assert.equal(result.txid, f.signature);
  assert.deepEqual(f.calls, ['approval', 'proof', 'approval', 'create', 'submit', 'save-txid', 'monitor-start']);
  assert.equal(f.context.busy, false); assert.equal(f.context.reviewed, undefined); assert.equal(f.removed(), false);
});

test('Base Send cancellations and failures never start background checks or clear recovery evidence', async () => {
  for (const answers of [[false], [true, false]]) {
    const f = fixture({ answers }); assert.match((await f.run('execute')).message, /Cancelled/);
    assert.equal(f.calls.includes('submit'), false); assert.equal(f.monitors.length, 0); assert.equal(f.context.busy, false);
  }
  for (const options of [{ submitError: 'Synthetic transport failure' }, { writeError: 'Synthetic storage failure' }]) {
    const f = fixture(options); await assert.rejects(f.run('execute'), /Synthetic/);
    assert(f.disk()); assert.equal(f.monitors.length, 0); assert.equal(f.removed(), false); assert.equal(f.context.busy, false);
  }
});

test('known-id Base Resume only starts confirmation checking and never resubmits or attempts expiry cleanup', async () => {
  const f = fixture({ expired: true, submitError: 'must not submit' }), result = await f.run('resume');
  assert.equal(result.awaitingConfirmations, true);
  assert.deepEqual(f.calls, ['read', 'submitter-check', 'approval', 'monitor-start']);
  assert.equal(f.context.busy, false); assert.equal(f.removed(), false);
});

test('missing-id Base Resume requires approval before expiry evidence or resubmission of the saved proof', async () => {
  const cancelled = fixture({ txid: false, answers: [false] });
  assert.equal((await cancelled.run('resume')).message, 'Cancelled');
  assert.equal(cancelled.calls.includes('expiry'), false); assert.equal(cancelled.calls.includes('submit'), false);
  const ended = fixture({ txid: false, expired: true });
  assert.equal((await ended.run('resume')).message, 'Expired unused'); assert.equal(ended.removed(), true);
  assert.deepEqual(ended.calls, ['read', 'submitter-check', 'approval', 'expiry', 'remove']);
  const active = fixture({ txid: false }); assert.equal((await active.run('resume')).awaitingConfirmations, true);
  assert.deepEqual(active.calls, ['read', 'submitter-check', 'approval', 'expiry', 'submit', 'save-txid', 'monitor-start']);
  assert.equal(active.calls.includes('proof'), false);
});

test('background Base confirmations uses the captured session and leaves a selected Solana review intact', async () => {
  const f = fixture(); f.watch();
  const monitor = f.monitors[0], otherReview = { kind: 'solana', id: 'synthetic-review' };
  f.context.state = { mode: 'solana', vault: 'synthetic-solana-vault' }; f.context.reviewed = otherReview;
  assert.equal(await monitor.options.check().then(value => value.confirmed), true);
  assert.equal(await monitor.options.finalize(), true);
  monitor.options.onUpdate({ done: true });
  assert.equal(f.removed(), true); assert.equal(f.context.reviewed, otherReview); assert.equal(f.context.state.mode, 'solana');
  assert.equal(f.context.busy, false); assert.equal(f.events[0].mode, 'current'); assert.equal(f.events[0].txid, f.signature);
  assert.equal(f.calls.includes('approval'), false); assert.equal(f.calls.includes('submit'), false);
});

test('busy foreground work defers Base journal removal without changing the active review', async () => {
  const f = fixture(); f.watch(); f.context.busy = true;
  const monitor = f.monitors[0]; assert.equal(await monitor.options.finalize(), false);
  assert.equal(f.calls.includes('read'), false); assert.equal(f.context.busy, true); assert.equal(f.removed(), false);
  f.context.busy = false; assert.equal(await monitor.options.finalize(), true);
});

test('a changed authenticated Base journal cannot be removed by a stale monitor', async () => {
  const f = fixture(); f.watch(); f.changeDisk(value => ({ ...value, txid: '0x' + 'cd'.repeat(32) }));
  await assert.rejects(f.monitors[0].options.finalize(), /changed.*retained/);
  assert.equal(f.removed(), false); assert.equal(f.context.busy, false);
});

test('lock invalidates monitor callbacks and clears the captured root instead of retaining a secret copy', async () => {
  const f = fixture(); f.watch(); const monitor = f.monitors[0]; f.lock();
  assert.equal(monitor.stopped, true); assert(f.secret.every(byte => byte === 0));
  assert.equal(await monitor.options.finalize(), false); monitor.options.onUpdate({ done: true });
  assert.equal(f.removed(), false); assert.deepEqual(f.events, []);
});

test('locking during the journal re-read prevents removal and stale UI publication', async () => {
  const f = fixture({ readHook: context => vm.runInContext('lock()', context) }); f.watch();
  await assert.rejects(f.monitors[0].options.finalize(), /changed.*retained/);
  f.monitors[0].options.onUpdate({ done: true });
  assert.equal(f.removed(), false); assert.deepEqual(f.events, []); assert.equal(f.context.busy, false);
});

test('a lock during verified removal suppresses its now-stale completion event', async () => {
  const f = fixture({ removeHook: context => vm.runInContext('lock()', context) }); f.watch();
  await f.monitors[0].options.finalize(); f.monitors[0].options.onUpdate({ done: true });
  assert.deepEqual(f.events, []); assert.equal(f.context.busy, false);
});

test('restarting monitoring invalidates the older callback even within the same unlocked session', async () => {
  const f = fixture(); f.watch(); const old = f.monitors[0]; f.watch();
  assert.equal(old.stopped, true); assert.equal(await old.options.finalize(), false); old.options.onUpdate({ done: true });
  assert.deepEqual(f.events, []); assert.equal(f.removed(), false);
  assert.equal(await f.monitors[1].options.finalize(), true);
});

test('wallet snapshot reports automatic checking only for the monitored transaction and live session', async () => {
  const f = fixture();
  f.context.addressExplorer = () => null;
  vm.runInContext(source.slice(source.indexOf('async function view() {'), source.indexOf('async function localView(mode)')), f.context);
  f.context.pending = async () => true;
  f.context.journals.pending = async mode => mode === 'current';
  const view = () => vm.runInContext('view()', f.context);
  assert.equal((await view()).unfinished[0].checking, false);
  f.watch(); assert.equal((await view()).unfinished[0].checking, true);
  f.context.state = { mode: 'solana' };
  f.context.pending = async () => false;
  assert.equal((await view()).unfinished[0].checking, true);
  f.changeDisk(value => ({ ...value, txid: 'different-transaction' }));
  assert.equal((await view()).unfinished[0].checking, false);
  f.changeDisk(value => ({ ...value, txid: f.signature }));
  f.monitors[0].stop(); assert.equal((await view()).unfinished[0].checking, false);
});

test('monitor updates distinguish a retrying provider from stopped checks', () => {
  const f = fixture(); f.watch(); const monitor = f.monitors[0];
  monitor.options.onUpdate({ error: Error('Synthetic provider outage') });
  assert.equal(f.events.at(-1).checking, true);
  monitor.stop(); monitor.options.onUpdate({ error: Error('Synthetic scheduler failure') });
  assert.equal(f.events.at(-1).checking, false);
  assert.match(f.events.at(-1).message, /select Resume/);
});

test('a saved Base ID that never verifies is cleared once the vault counter provably never moved', async () => {
  const f = fixture({ expired: true }); f.watch(); const monitor = f.monitors[0];
  f.context.checkBaseConfirmations = async () => { f.calls.push('finality'); throw Error('Base receipt identity does not match the payment'); };
  assert.equal((await monitor.options.check()).confirmed, true);
  assert.equal(await monitor.options.finalize(), true); assert.equal(f.removed(), true);
  assert.deepEqual(f.outcome(), { status: 'expired' }, 'payment history must say expired, never confirmed');
  monitor.options.onUpdate({ done: true });
  assert.equal(f.events.at(-1).message, 'Expired unused'); assert.equal(f.events.at(-1).txid, ''); assert.equal(f.events.at(-1).done, true);
  assert.deepEqual(f.calls.slice(-4), ['finality', 'expiry', 'read', 'remove']);
});

test('a saved Base ID that does not verify is kept while the vault counter moved or evidence is missing', async () => {
  for (const expiry of [async () => false, async () => { throw Error('Synthetic provider outage'); }]) {
    const f = fixture(); f.watch(); const monitor = f.monitors[0];
    f.context.checkBaseConfirmations = async () => { throw Error('Base receipt identity does not match the payment'); };
    f.context.checkBaseExpiredUnused = expiry;
    await assert.rejects(monitor.options.check(), /receipt identity does not match/);
    assert.equal(f.removed(), false);
  }
});

test('a verified payment never asks for expiry evidence and still reports confirmed', async () => {
  const f = fixture({ expired: true }); f.watch(); const monitor = f.monitors[0];
  assert.equal((await monitor.options.check()).confirmed, true);
  assert.equal(f.calls.includes('expiry'), false);
  assert.equal(await monitor.options.finalize(), true);
  assert.deepEqual(f.outcome(), { status: 'confirmed', txid: f.signature });
  monitor.options.onUpdate({ done: true });
  assert.equal(f.events.at(-1).message, 'Withdrawal confirmed on Base'); assert.equal(f.events.at(-1).txid, f.signature);
});

test('a failing confirmation check shows its reason, cleaned and cut short', () => {
  const f = fixture(); f.watch(); const monitor = f.monitors[0];
  monitor.options.onUpdate({ error: Error('Base receipt identity does not match the payment') });
  assert.match(f.events.at(-1).message, /checking again automatically\. Reason: Base receipt identity does not match the payment$/);
  monitor.options.onUpdate({ error: Error('\u0007bad\nline‮' + 'x'.repeat(500)) });
  const reason = f.events.at(-1).message.split(' Reason: ')[1];
  assert.equal(reason.length, 160); assert.match(reason, /^bad line x+$/);
  monitor.options.onUpdate({ error: Error('request failed (url=https://rpc.example.invalid/v2/SECRETKEY, code=SERVER_ERROR)') });
  assert.match(f.events.at(-1).message, /Reason: request failed \(url=\(address hidden\) code=SERVER_ERROR\)$/);
  assert.doesNotMatch(f.events.at(-1).message, /SECRETKEY/);
  monitor.options.onUpdate({});
  assert.doesNotMatch(f.events.at(-1).message, /Reason:/);
});

// FeeReserveV2 (SVC-01): a refused payout, once confirmed like a payment, closes the journal with its
// own status and message. Nothing is resubmitted and nothing is left to resume.
test('a confirmed PayoutFailed closes the journal as payoutFailed and says the amount is still in the vault', async () => {
  const f = fixture();
  f.context.checkBaseConfirmations = async () => ({ confirmed: true, outcome: 'payoutFailed' });
  f.watch(); const monitor = f.monitors[0];
  assert.equal((await monitor.options.check()).confirmed, true);
  assert.equal(await monitor.options.finalize(), true);
  monitor.options.onUpdate({ done: true });
  assert.equal(f.removed(), true);
  assert.deepEqual(f.outcome(), { status: 'payoutFailed', txid: f.signature });
  assert.equal(f.events.at(-1).done, true);
  assert.equal(f.events.at(-1).message, 'The recipient did not accept the payment. The withdrawal fee was paid; the amount is still in your vault.');
  assert.equal(f.calls.includes('submit'), false);
});
