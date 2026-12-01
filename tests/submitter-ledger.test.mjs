// SVC-01 loss guard: who is banned and when the Base submitter pauses, from its history/ records.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ledger, PAUSE_AFTER } from '../submitter/ledger.mjs';

const NOW = Date.parse('2026-11-16T12:00:00Z'), hoursAgo = h => new Date(NOW - h * 3600000).toISOString();
const V = '0x1111111111111111111111111111111111111111', R = '0x2222222222222222222222222222222222222222';
const SENT = ['0x' + 'aa'.repeat(32), null];
const record = (h, more) => ({ closed: hoursAgo(h), vault: V, to: R, done: false, failed: 'Base rejected a proof stage', payout: SENT, ...more });

test('a failed job bans its vault and its recipient for 24 hours', () => {
  const { banned, pause } = ledger([record(1)], NOW);
  assert.ok(banned.has(V) && banned.has(R));
  assert.equal(pause, false);
  assert.equal(ledger([record(25)], NOW).banned.size, 0);
  assert.equal(ledger([record(1, { failed: undefined, done: true })], NOW).banned.size, 0);
});

test(`${PAUSE_AFTER} failed jobs in 24 hours pause the submitter; older or unreadable records do not count`, () => {
  assert.equal(PAUSE_AFTER, 3);
  assert.equal(ledger([record(1), record(2), null, record(30)], NOW).pause, false);
  assert.equal(ledger([record(1), record(2), record(23)], NOW).pause, true);
});

// M1: a job closed before its first signature (someone else created the vault, a stage would revert)
// cost the submitter nothing. It neither bans nor counts toward the pause.
test('a failed job that sent no transaction does not ban or count toward the pause', () => {
  const unsent = h => record(h, { payout: [null], failed: 'A proof stage would revert' });
  assert.equal(ledger([unsent(1)], NOW).banned.size, 0);
  assert.equal(ledger([unsent(1), unsent(2), unsent(3)], NOW).pause, false);
  assert.equal(ledger([unsent(1), unsent(2), record(3)], NOW).pause, false);
  // A legacy job whose payout was sent and whose fee failed still counts.
  assert.equal(ledger([record(1, { payout: [], fee: SENT })], NOW).banned.size, 2);
});
