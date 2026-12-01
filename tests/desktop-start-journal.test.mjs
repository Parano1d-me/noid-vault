// Review CQ-01: an unreadable withdrawal record of the vault being opened must not block unlock.
// The real view() and makeReview() from desktop/main.mjs, without Electron, keys or RPC.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../independent-exit/desktop/main.mjs', import.meta.url), 'utf8');
const view = source.slice(source.indexOf('async function view() {'), source.indexOf('async function localView(mode)'));
const makeReview = source.slice(source.indexOf('async function makeReview(input) {'), source.indexOf('function handle(name, fn) {'));
assert(view.includes('unfinished') && makeReview.includes("Resume the existing withdrawal first"));

function fixture({ startError, otherError } = {}) {
  const damaged = Error('Withdrawal journal authentication failed');
  const context = vm.createContext({
    state: { mode: 'current', vault: 'synthetic-vault' }, root: new Uint8Array(32), createdWallet: false,
    baseConfirmationMonitor: undefined, baseConfirmationTxid: undefined, formatUnits: value => String(value), addressExplorer: () => null,
    pending: async () => { if (startError) throw damaged; return false; },
    journals: {
      pending: async mode => { if (mode === 'solana' && otherError) throw damaged; return false; },
      read: async () => { throw damaged; },
    },
  });
  vm.runInContext(view + '\n' + makeReview, context, { filename: 'desktop/main.mjs:start-journal' });
  return { run: code => vm.runInContext(code, context) };
}

test('an unreadable record of the vault being opened shows a problem row instead of failing unlock', async () => {
  const result = await fixture({ startError: true }).run('view()');
  assert.equal(result.pending, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.unfinished)),
    [{ mode: 'current', text: 'The saved withdrawal could not be read. Select Resume to check it.', problem: true }]);
});

test('a new withdrawal from that vault is still refused while its record cannot be read', async () => {
  await assert.rejects(fixture({ startError: true }).run("makeReview({ kind: 'vault' })"), /authentication failed/);
});

test('without any record the view is clean, and a damaged record of another vault still shows', async () => {
  assert.deepEqual(JSON.parse(JSON.stringify((await fixture().run('view()')).unfinished)), []);
  const other = await fixture({ otherError: true }).run('view()');
  assert.equal(other.pending, false);
  assert.equal(other.unfinished[0].mode, 'solana');
  assert.equal(other.unfinished[0].problem, true);
});
