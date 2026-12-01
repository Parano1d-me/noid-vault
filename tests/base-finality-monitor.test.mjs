import test from 'node:test';
import assert from 'node:assert/strict';
import { createBaseConfirmationMonitor } from '../independent-exit/base-finality-monitor.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture(overrides = {}) {
  let serial = 0;
  const timers = new Map(), cancelled = [], updates = [], calls = { check: 0, finalize: 0 };
  const options = {
    check: async () => { calls.check++; return { confirmed: false }; },
    finalize: async () => { calls.finalize++; return true; },
    onUpdate: update => updates.push(update),
    schedule: fn => { const id = ++serial; timers.set(id, fn); return id; },
    cancel: id => { cancelled.push(id); timers.delete(id); },
    ...overrides,
  };
  const monitor = createBaseConfirmationMonitor(options);
  async function tick() {
    assert.equal(timers.size, 1, 'one timer expected');
    const [id, fn] = timers.entries().next().value;
    timers.delete(id); fn(); await turn();
  }
  return { monitor, timers, cancelled, updates, calls, tick };
}

test('start schedules without an immediate check and is idempotent', async () => {
  const f = fixture(); assert.equal(f.monitor.running, false); f.monitor.start(); f.monitor.start();
  assert.equal(f.monitor.running, true);
  assert.equal(f.calls.check, 0); assert.equal(f.timers.size, 1);
  await f.tick(); assert.equal(f.calls.check, 1); assert.equal(f.calls.finalize, 0);
  assert.equal(f.timers.size, 1); assert.deepEqual(f.updates, []);
  f.monitor.stop(); assert.equal(f.timers.size, 0);
  assert.equal(f.monitor.running, false);
});
test('confirmed result plus successful journal clearing emits done once and stops permanently', async () => {
  let cleared = 0;
  const f = fixture({ check: async () => ({ confirmed: true }), finalize: async () => { cleared++; return true; } });
  f.monitor.start(); await f.tick();
  assert.equal(cleared, 1); assert.deepEqual(f.updates, [{ done: true }]);
  assert.equal(f.monitor.running, false);
  assert.equal(f.timers.size, 0);
  f.monitor.start(); f.monitor.stop(); f.monitor.start(); await turn();
  assert.equal(f.timers.size, 0); assert.equal(cleared, 1);
});
test('a busy finalizer retries later instead of reporting completion', async () => {
  let clears = 0;
  const f = fixture({ check: async () => ({ confirmed: true }), finalize: async () => ++clears > 1 });
  f.monitor.start(); await f.tick();
  assert.equal(clears, 1); assert.deepEqual(f.updates, []); assert.equal(f.timers.size, 1);
  await f.tick(); assert.equal(clears, 2); assert.deepEqual(f.updates, [{ done: true }]);
});
test('provider and journal errors are reported and retried without rejection leaks', async () => {
  const providerError = Error('provider unavailable'), journalError = Error('journal unavailable');
  let attempt = 0;
  const f = fixture({ check: async () => { if (++attempt === 1) throw providerError; return { confirmed: true }; },
    finalize: async () => { if (attempt === 2) throw journalError; return true; } });
  f.monitor.start(); await f.tick(); await f.tick(); await f.tick();
  assert.deepEqual(f.updates, [{ error: providerError }, { error: journalError }, { done: true }]);
  assert.equal(f.timers.size, 0);
});
test('stopping cancels the timer and ignores a callback already queued by the scheduler', async () => {
  const f = fixture(); f.monitor.start(); const fn = [...f.timers.values()][0];
  f.monitor.stop(); assert.equal(f.cancelled.length, 1);
  fn(); await turn();
  assert.equal(f.calls.check, 0); assert.deepEqual(f.updates, []); assert.equal(f.timers.size, 0);
});
test('stop during a check prevents finalization, notification and rescheduling', async () => {
  const wait = deferred(); let cleared = 0;
  const f = fixture({ check: () => wait.promise, finalize: async () => { cleared++; return true; } });
  f.monitor.start(); await f.tick(); f.monitor.stop(); wait.resolve({ confirmed: true }); await turn();
  assert.equal(cleared, 0); assert.deepEqual(f.updates, []); assert.equal(f.timers.size, 0);
});
test('a rejection from a stopped check is ignored rather than notified', async () => {
  const wait = deferred(), f = fixture({ check: () => wait.promise });
  f.monitor.start(); await f.tick(); f.monitor.stop(); wait.reject(Error('late failure')); await turn();
  assert.deepEqual(f.updates, []); assert.equal(f.timers.size, 0);
});
test('stop during an awaited finalizer suppresses completion callback', async () => {
  const wait = deferred(); let clears = 0;
  const f = fixture({ check: async () => ({ confirmed: true }), finalize: () => { clears++; return wait.promise; } });
  f.monitor.start(); await f.tick(); assert.equal(clears, 1);
  f.monitor.stop(); wait.resolve(true); await turn();
  assert.deepEqual(f.updates, []); assert.equal(f.timers.size, 0);
});
test('restart cannot overlap an old pending check and ignores its result', async () => {
  const wait = deferred(); let checks = 0, clears = 0;
  const f = fixture({ check: () => { checks++; return checks === 1 ? wait.promise : Promise.resolve({ confirmed: true }); },
    finalize: async () => { clears++; return true; } });
  f.monitor.start(); await f.tick(); f.monitor.stop(); f.monitor.start();
  await f.tick(); assert.equal(checks, 1); assert.equal(f.timers.size, 1);
  wait.resolve({ confirmed: true }); await turn(); assert.equal(clears, 0);
  await f.tick(); assert.equal(checks, 2); assert.equal(clears, 1); assert.deepEqual(f.updates, [{ done: true }]);
});
test('repeated delivery of one timer callback cannot overlap a poll', async () => {
  const wait = deferred(); let checks = 0;
  const f = fixture({ check: () => { checks++; return wait.promise; } });
  f.monitor.start(); const fn = [...f.timers.values()][0]; await f.tick();
  fn(); fn(); await turn(); assert.equal(checks, 1);
  f.monitor.stop(); wait.resolve({ confirmed: false }); await turn();
});
test('notification failures do not leak rejection or break retries', async () => {
  let checks = 0;
  const f = fixture({ check: async () => { if (++checks === 1) throw Error('retry'); return { confirmed: true }; },
    onUpdate: async () => { throw Error('UI handler failed'); } });
  f.monitor.start(); await f.tick(); await f.tick();
  assert.equal(checks, 2); assert.equal(f.timers.size, 0);
});
test('a stopped monitor can be restarted before completion', async () => {
  const f = fixture(); f.monitor.start(); f.monitor.stop(); f.monitor.start(); await f.tick();
  assert.equal(f.calls.check, 1); f.monitor.stop();
});

test('a scheduler failure exposes stopped state before notifying the UI', () => {
  let seen;
  const f = fixture({ schedule: () => { throw Error('Synthetic scheduler failure'); },
    onUpdate: () => { seen = f.monitor.running; } });
  f.monitor.start();
  assert.equal(seen, false); assert.equal(f.monitor.running, false);
});
