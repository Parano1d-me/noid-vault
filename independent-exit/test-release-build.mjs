// Tests the exact hardened packaged EXE on a disposable hosted Windows runner.
// There is no inspector attachment, debug fuse patch, hidden test bridge or profile reuse.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getCurrentFuseWire, FuseV1Options, FuseState } from '@electron/fuses';
import { extractAll } from '@electron/asar';
import { verifyRelease } from './release-artifacts.mjs';
const exec = promisify(execFile), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const here = path.dirname(fileURLToPath(import.meta.url));
const release = path.resolve(process.argv[2] || path.join(here, 'dist', 'wave3-candidate'));
if (process.argv.length > 3) throw Error('Usage: node test-release-build.mjs [candidate-directory]');
if (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true') throw Error('Run packaged GUI checks only on hosted Windows CI, never on the owner desktop');
const info = await verifyRelease(release), bundle = path.join(release, info.bundle);
const exe = path.join(bundle, 'NOID-Vault-Signer.exe'), fuses = await getCurrentFuseWire(exe);
assert.deepEqual([FuseV1Options.RunAsNode, FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseV1Options.EnableNodeCliInspectArguments,
  FuseV1Options.OnlyLoadAppFromAsar, FuseV1Options.EnableEmbeddedAsarIntegrityValidation].map(fuse => fuses[fuse]),
[FuseState.DISABLE, FuseState.DISABLE, FuseState.DISABLE, FuseState.ENABLE, FuseState.ENABLE]);

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-hardened-release-'));
const processes = new Set();
async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) await exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
  processes.delete(child);
}
async function exists(name) { return fs.access(name).then(() => true, () => false); }
function start(args, env = {}) {
  const child = spawn(exe, args, { env: { ...process.env, ...env }, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
  processes.add(child);
  child.stdout.resume();
  child.diagnostic = '';
  child.stderr.on('data', bytes => { child.diagnostic = (child.diagnostic + bytes.toString()).slice(-4000); });
  child.on('error', () => {});
  return child;
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
async function isListening(port) {
  return new Promise(resolve => { const socket = net.connect({ host: '127.0.0.1', port }); const finish = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(100); socket.once('connect', () => finish(true)); socket.once('error', () => finish(false)); socket.once('timeout', () => finish(false)); });
}
try {
  // Decode the actual packaged WASM in Node from a copy of the checked ASAR. This is
  // complementary to the source Electron tests; no production debugger is necessary.
  const extracted = path.join(temporary, 'archive'); extractAll(path.join(bundle, 'resources', 'app.asar'), extracted);
  const fixture = JSON.parse(await fs.readFile(new URL('../tests/fixtures/native-inclusion.json', import.meta.url), 'utf8'));
  const fixturePath = path.join(temporary, 'fixture.json'); await fs.writeFile(fixturePath, JSON.stringify(fixture));
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e',
    "import {createRequire} from 'node:module'; import fs from 'node:fs'; import assert from 'node:assert/strict'; const require=createRequire(process.argv[1]); const {nativeLocal}=require('./independent-exit/native.mjs'); const f=JSON.parse(fs.readFileSync(process.argv[2],'utf8')); assert.deepEqual(await nativeLocal('verifyArchivedInclusion',f.request),f.expected); console.log('PASS actual packaged WASM archived inclusion under Node');",
    path.join(extracted, 'release.mjs'), fixturePath], { windowsHide: true });
  console.log(stdout.trim());
  const data = path.join(temporary, 'normal-profile'), decoy = path.join(temporary, 'decoy');
  await fs.mkdir(decoy);
  const marker = path.join(temporary, 'node-options-ran'), preload = path.join(temporary, 'node-options.cjs');
  await fs.writeFile(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unexpected');`);
  const child = start([`--user-data-dir=${data}`, '--force-renderer-accessibility'], {
    NOID_TEST_MODE: '1', NOID_TEST_USER_DATA: decoy, NOID_TEST_SUBMITTERS: '0x0000000000000000000000000000000000000001',
    ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,
  });
  let ui;
  try { ui = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'test-release-ui.ps1'), '-AppProcessId', String(child.pid), '-ExpectedVersion', info.appVersion, '-ExpectedBuild', info.commit.slice(0, 7)], { windowsHide: true, timeout: 45000 }); }
  catch (error) {
    console.error('Hosted packaged UI check failed:', { pid: child.pid, exitCode: child.exitCode, signal: child.signalCode, stderr: child.diagnostic });
    throw error;
  }
  console.log(ui.stdout.trim());
  assert.equal(await exists(marker), false, 'NODE_OPTIONS preload must never run');
  assert.deepEqual(await fs.readdir(decoy), [], 'test profile override is ignored');
  assert.equal(await exists(path.join(data, 'noid-vault-signer')), true, 'normal release profile location is preserved');
  await stop(child);

  for (const kind of ['remote-port', 'remote-separated', 'remote-pipe', 'node-inspect', 'node-inspect-brk', 'devtools']) {
    const port = await freePort(), profile = path.join(temporary, kind);
    const args = kind === 'remote-port' ? [`--remote-debugging-port=${port}`] : kind === 'remote-separated' ? ['--remote-debugging-port', String(port)] :
      kind === 'remote-pipe' ? ['--remote-debugging-pipe'] : kind === 'node-inspect' ? [`--inspect=127.0.0.1:${port}`] :
      kind === 'node-inspect-brk' ? [`--inspect-brk=127.0.0.1:${port}`] : ['--auto-open-devtools-for-tabs'];
    const attempt = start([`--user-data-dir=${profile}`, ...args]);
    const deadline = Date.now() + 10000;
    while (attempt.exitCode === null && attempt.signalCode === null && Date.now() < deadline) {
      assert.equal(await isListening(port), false, `${kind} must not expose a debugger listener`);
      await delay(30);
    }
    assert.equal(attempt.exitCode, 64, `${kind} must refuse startup before wallet imports`);
    assert.equal(await isListening(port), false);
    assert.equal(await exists(path.join(profile, 'DevToolsActivePort')), false, `${kind} must not publish Chromium debugger metadata`);
    assert.equal(await exists(path.join(profile, 'noid-vault-signer')), false, `${kind} must not initialize the wallet profile`);
    await stop(attempt);
    console.log(`PASS hardened EXE refused ${kind} without wallet startup`);
  }
  // The artifact remains unchanged; tests neither patch fuses nor replace the ASAR.
  assert.equal(createHash('sha256').update(await fs.readFile(exe)).digest('hex'),
    (await fs.readFile(path.join(release, 'SHA256SUMS.txt'), 'utf8')).split('\n').find(line => line.endsWith('  NOID-Vault-Signer.exe')).split('  ')[0]);
  console.log('PASS exact hardened candidate: release UI, immutable fuses, no debugger ports/pipes or test-environment override');
} finally {
  await Promise.all([...processes].map(stop));
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
  assert(path.basename(temporary).startsWith('noid-hardened-release-'));
  await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
