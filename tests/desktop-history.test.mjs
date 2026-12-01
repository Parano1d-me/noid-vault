import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { addressExplorer } from '../independent-exit/address-explorer.mjs';
import { baseStageHashes, baseTransactionExplorer } from '../independent-exit/base-stage-history.mjs';

const source = await fs.readFile(new URL('../independent-exit/desktop/main.mjs', import.meta.url), 'utf8');
const handlers = source.slice(source.indexOf("  handle('history',"), source.indexOf("  handle('existing-gas',"));
function fixture({ pending = false } = {}) {
  const registered = new Map(), calls = [], copied = [], secret = new Uint8Array(32).fill(7);
  const envelope = { history: { id: 'synthetic' }, reviewed: { vault: 'selected-vault' } };
  const context = { root: secret, state: { mode: 'current', vault: 'selected-vault' }, createdWallet: false, addressExplorer,
    baseStageHashes, baseTransactionExplorer,
    shell: { openExternal: async url => calls.push(['external', url]) },
    handle: (name, fn) => registered.set(name, fn),
    journals: { pending: async () => pending, read: async () => envelope },
    history: { record: async (...args) => calls.push(['record', ...args]), list: async (...args) => {
      calls.push(['list', ...args]); return [{ id: 'selected', txid: 'selected-transaction' }, { id: 'pending', txid: null }]; } },
    clipboard: { writeText: value => copied.push(value) } };
  vm.runInNewContext(handlers, context);
  return { context, calls, copied, secret, envelope, run: (name, ...args) => registered.get(name)(...args) };
}

test('history reads use only the unlocked wallet identity, with no renderer address argument', async () => {
  const f = fixture(); await f.run('history', { mode: 'solana', vault: 'another-wallet' });
  assert.deepEqual(f.calls, [['list', f.secret, 'current', 'selected-vault']]);
  f.context.root = undefined;
  await assert.rejects(f.run('history'), /Unlock/);
  await assert.rejects(f.run('copy-history-tx', 'selected'), /Unlock/);
});

test('stage links and backfill use only this wallet record, never a renderer URL or hash', async () => {
  const f = fixture(), hashes = Array.from({ length: 7 }, (_, i) => '0x' + String(i + 1).padStart(64, '0'));
  const record = { id: 'mine', mode: 'current', vault: 'selected-vault', txid: hashes.at(-1) };
  f.context.history.list = async () => [record];
  f.context.service = () => ({ stages: async (vault, txid) => {
    assert.equal(vault, record.vault); assert.equal(txid, record.txid); return hashes;
  } });
  f.context.history.attachStages = async (secret, mode, vault, id, values) => {
    assert.equal(secret, f.secret); assert.equal(mode, 'current'); assert.equal(id, 'mine'); record.transactions = values; return values;
  };
  assert.deepEqual(await f.run('history-stages', 'mine'), hashes);
  await f.run('open-history-stage', 'mine', 3, 'https://evil.invalid');
  assert.deepEqual(f.calls.at(-1), ['external', 'https://basescan.org/tx/' + hashes[3]]);
  await assert.rejects(f.run('open-history-stage', 'another-record', 0));
  await assert.rejects(f.run('open-history-stage', 'mine', 99));
  await assert.rejects(f.run('open-history-stage', 'mine', '0'));
  f.context.root = undefined;
  await assert.rejects(f.run('history-stages', 'mine'), /Unlock/);
  await assert.rejects(f.run('open-history-stage', 'mine', 0), /Unlock/);
});

test('explorer opening is restricted to the backend-selected public address', async () => {
  const f = fixture(); f.context.state.vault = '0x' + 'ab'.repeat(20);
  await f.run('open-address-explorer', 'file:///C:/anything.exe');
  assert.deepEqual(f.calls, [['external', 'https://basescan.org/address/' + f.context.state.vault]]);
  f.context.createdWallet = true;
  await assert.rejects(f.run('open-address-explorer'), /No wallet address/);
  f.context.root = undefined;
  await assert.rejects(f.run('open-address-explorer'), /Unlock/);
});

test('explorer URLs only contain a validated address on a fixed HTTPS origin', () => {
  const native = 'o1' + 'q'.repeat(58), solana = '7cYYWYgR4afQU433zm6kMFnw8RXxSCG9xLyrFUc3jDzs';
  assert.equal(addressExplorer({ mode: 'native', vault: native }), 'https://noidexplorer.org/address/' + native);
  assert.equal(addressExplorer({ mode: 'solana', vault: solana }), 'https://solscan.io/account/' + solana);
  for (const mode of ['current', 'legacy', 'solana', 'native', 'bad'])
    for (const vault of [null, '', 'https://evil.invalid', '../other', native + '?redirect=evil', '0x' + 'ab'.repeat(20) + '/'])
      assert.throws(() => addressExplorer({ mode, vault }));
});

test('deposit synchronization uses the selected identity and cannot save into a changed or locked wallet', async () => {
  const f = fixture(); f.context.TEST = false;
  const imported = [];
  f.context.fetchIncoming = async (selected, after) => {
    assert.equal(selected, f.context.state); assert.equal(after, 0);
    return { entries: [], message: 'Synthetic coverage' };
  };
  f.context.history.importIncoming = async (...args) => imported.push(args);
  assert.equal((await f.run('sync-deposits', { address: 'another-wallet' })).message, 'Synthetic coverage');
  assert.equal(imported.length, 1); assert.equal(imported[0][2], 'selected-vault');
  f.context.fetchIncoming = async () => { f.context.root = undefined; return { entries: [], message: 'stale' }; };
  await assert.rejects(f.run('sync-deposits'), /Wallet changed/);
  assert.equal(imported.length, 1);
  await assert.rejects(f.run('sync-deposits'), /Unlock/);
});
test('pending summary repair precedes history read and clipboard uses only a stored ID', async () => {
  const f = fixture({ pending: true }); await f.run('history');
  assert.equal(f.calls[0][0], 'record'); assert.equal(f.calls[0][3], f.envelope);
  await f.run('copy-history-tx', 'selected'); assert.deepEqual(f.copied, ['selected-transaction']);
  await assert.rejects(f.run('copy-history-tx', 'another-wallet-id'), /No transaction ID/);
  await assert.rejects(f.run('copy-history-tx', 'pending'), /No transaction ID/);
});

// The previous Base vault (FeeReserve v1, mode 'current') takes no new funds: the main process refuses
// to copy its address whatever the window asks. The Base vault ('v2') copies as before.
test('copying the deposit address is refused for the previous Base vault and allowed for the Base vault', async () => {
  const copyHandler = source.slice(source.indexOf("  handle('copy-address',"), source.indexOf("  handle('holder',"));
  const registered = new Map(), copied = [];
  const context = { state: { mode: 'current', vault: '0x' + '11'.repeat(20) }, createdWallet: false, holder: undefined,
    handle: (name, fn) => registered.set(name, fn), clipboard: { writeText: async value => copied.push(value) } };
  vm.runInNewContext(copyHandler, context);
  await assert.rejects(registered.get('copy-address')(), /Do not send new funds to the previous Base vault/);
  assert.deepEqual(copied, []);
  context.state = { mode: 'v2', vault: '0x' + '22'.repeat(20) };
  await registered.get('copy-address')();
  assert.deepEqual(copied, ['0x' + '22'.repeat(20)]);
});
