import test from 'node:test';
import assert from 'node:assert/strict';
import { hardenReleaseStartup } from '../independent-exit/desktop/release-startup.mjs';

function fixture(native = []) {
  const switches = new Set(native), calls = [];
  return { calls, app: { commandLine: {
    hasSwitch: name => switches.has(name),
    removeSwitch: name => { calls.push(['remove', name]); switches.delete(name); },
  }, exit: code => calls.push(['exit', code]) }, switches };
}
test('normal release startup preserves supported profile and accessibility arguments', () => {
  const f = fixture(['user-data-dir', 'force-renderer-accessibility']);
  const env = { NOID_TEST_MODE: '1', noid_test_user_data: 'decoy', PATH: 'unchanged' };
  assert.equal(hardenReleaseStartup(f.app, ['wallet.exe', '--user-data-dir=C:/fixture', '--force-renderer-accessibility'], env), true);
  assert.deepEqual(env, { PATH: 'unchanged' });
  assert.deepEqual([...f.switches], ['user-data-dir', 'force-renderer-accessibility']);
  assert(!f.calls.some(([type]) => type === 'exit'));
});
test('debugging launch spellings exit before returning permission to import wallet code', () => {
  for (const arg of ['--inspect', '--inspect=127.0.0.1:9229', '--inspect-brk-node', '--debug-brk',
    '--remote-debugging-port=9222', '--remote-debugging-pipe', '-remote-debugging-port',
    '/remote-debugging-port:9222', '--REMOTE-DEBUGGING-PORT=9222', '--auto-open-devtools-for-tabs',
    '--remote-debugging-future-mode']) {
    const f = fixture();
    assert.equal(hardenReleaseStartup(f.app, ['wallet.exe', arg], {}), false, arg);
    assert.deepEqual(f.calls.at(-1), ['exit', 64], arg);
  }
});
test('native command-line state is checked even when a flag is absent from argv', () => {
  const f = fixture(['remote-debugging-pipe']);
  assert.equal(hardenReleaseStartup(f.app, ['wallet.exe'], {}), false);
  assert.equal(f.switches.size, 0);
  assert.deepEqual(f.calls.at(-1), ['exit', 64]);
});
test('normal file names and values containing debug words do not trigger rejection', () => {
  const f = fixture();
  assert.equal(hardenReleaseStartup(f.app, ['C:/inspect/NOID-Vault.exe', '--user-data-dir=C:/debug/profile', 'remote-debugging-port'], {}), true);
});
