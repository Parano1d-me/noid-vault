// Clean, repeatable, UNSIGNED Windows release bundle of the signer. See BUILD.md.
// Every input is pinned: source files by the git commit, npm packages by the root lockfile,
// Electron and the data files by inputs.sha256. Nothing is taken from the working folder
// or from an existing node_modules.
//   node build-release-windows.mjs                  the last commit, exactly
//   node build-release-windows.mjs --working-tree   the files as they are now (not a release)
//   node build-release-windows.mjs --output dist/name   a separate candidate directory
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execSync, execFileSync } from 'node:child_process';
import { packager } from '@electron/packager';
import { flipFuses, FuseVersion, FuseV1Options } from '@electron/fuses';
import { appFiles } from './build-files.mjs';
import { verifyAsar, writeArchive } from './release-artifacts.mjs';

const NODE = '22.18.0', NPM = '11.6.2';
const here = path.dirname(fileURLToPath(import.meta.url)), checkout = path.dirname(here);
const build = path.join(here, 'build'), source = path.join(build, 'release-source'), stage = path.join(build, 'release-stage');
const inputs = path.join(build, 'inputs');
const read = file => fs.readFile(file, 'utf8');
const sha256 = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');
const exists = file => fs.access(file).then(() => true, () => false);
let outputName = 'dist/wave3-candidate', workingTree = false;
for (const args = process.argv.slice(2); args.length;) {
  const argument = args.shift();
  if (argument === '--working-tree') workingTree = true;
  else if (argument === '--output' && args[0] && !args[0].startsWith('--')) outputName = args.shift();
  else throw Error(`Unknown or incomplete argument ${argument}`);
}
const dist = path.join(here, 'dist'), out = path.resolve(here, outputName), relativeOutput = path.relative(dist, out);
if (!relativeOutput || path.isAbsolute(relativeOutput) || relativeOutput.startsWith('..')) throw Error('Output must be a named directory inside independent-exit/dist');
if (out.toLowerCase() === path.join(dist, 'release').toLowerCase() || relativeOutput.toLowerCase().startsWith('wave2-accepted'))
  throw Error('The accepted Wave 2 release is preserved; choose a new candidate output directory');
if (process.platform !== 'win32') throw Error('The release bundle is built on Windows');
if (process.versions.node !== NODE) throw Error(`Build with Node ${NODE} (this is ${process.versions.node})`);
const npmVersion = execSync('npm --version', { encoding: 'utf8' }).trim();
if (npmVersion !== NPM) throw Error(`Build with npm ${NPM} (this is ${npmVersion})`);

// 1. The source, straight from git: the last commit, with the line endings git stores.
// Uncommitted changes, ignored files and the checkout's line-ending setting cannot get in.
// --working-tree takes the files as they are now instead, the way git would commit them.
await fs.mkdir(build, { recursive: true });
const index = path.join(build, 'release-index');
await fs.rm(index, { force: true }); await fs.rm(source, { recursive: true, force: true });
const git = (...parameters) => execFileSync('git', parameters, { cwd: checkout, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index }, maxBuffer: 64 * 1024 * 1024 }).trim();
const commit = git('rev-parse', 'HEAD');
git('read-tree', 'HEAD');
if (workingTree) git('-c', 'core.safecrlf=false', 'add', '-A');
const tree = git('write-tree'), committed = tree === git('rev-parse', 'HEAD^{tree}');
git('-c', 'core.autocrlf=false', 'checkout-index', '-a', '-f', `--prefix=${source.replaceAll('\\', '/')}/`);
await fs.rm(index, { force: true });
// The scripts executing this build must describe the same source snapshot too.
const tooling = ['build-release-windows.mjs', 'build-files.mjs', 'release-artifacts.mjs', 'package.json', 'package-lock.json'];
for (const name of tooling) {
  const expected = await read(path.join(source, 'independent-exit', name));
  if ((await read(path.join(here, name))).replaceAll('\r\n', '\n') !== expected.replaceAll('\r\n', '\n'))
    throw Error(`Build tooling ${name} differs from the selected source; commit it or use --working-tree`);
}

const pinText = await read(path.join(source, 'independent-exit', 'inputs.sha256')), pins = new Map(), used = new Set();
for (const line of pinText.split('\n').filter(line => line && !line.startsWith('#'))) {
  const [, hash, name] = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line) ?? [];
  if (!name || pins.has(name)) throw Error(`inputs.sha256: bad or repeated line: ${line}`);
  pins.set(name, hash);
}
async function pinned(name, file) {
  const hash = await sha256(file);
  if (pins.get(name) !== hash) throw Error(`${name}: SHA-256 ${hash} is not the one in inputs.sha256`);
  used.add(name);
}

// 2. The app's own files, from its imports.
const { files, packages } = await appFiles(source);
await fs.rm(stage, { recursive: true, force: true });
for (const file of files) {
  await fs.mkdir(path.dirname(path.join(stage, file)), { recursive: true });
  await fs.copyFile(path.join(source, file), path.join(stage, file));
  if (!/\.(mjs|js|cjs|html|css)$/.test(file)) await pinned(file, path.join(stage, file));
  // The app starts no other program. That keeps code from outside the bundle out at run time.
  else if (/child_process/.test(await read(path.join(stage, file)))) throw Error(`${file} uses child_process; a release bundle must not start programs`);
}

// 3. npm packages: the versions the root lockfile pins, installed fresh from the registry.
// npm ci checks every download against the integrity value in the lockfile.
const lock = JSON.parse(await read(path.join(source, 'package-lock.json'))).packages, wanted = {};
function need(name, from) {
  let at = from;
  for (;;) {
    const key = `${at ? at + '/' : ''}node_modules/${name}`;
    if (lock[key]) {
      if (wanted[key]) return;
      const { dev, peer, optional, devOptional, ...entry } = lock[key];
      if (!entry.integrity?.startsWith('sha512-') || !entry.resolved?.startsWith('https://registry.npmjs.org/') || entry.link || entry.inBundle || entry.hasInstallScript)
        throw Error(`${key} is not a plain registry package with a sha512 value and no install script`);
      wanted[key] = entry;
      for (const dependency of Object.keys(entry.dependencies ?? {})) need(dependency, key);
      return;
    }
    if (!at) throw Error(`${name} (needed by ${from || 'the app'}) is not in the root lockfile`);
    at = at.includes('/node_modules/') ? at.slice(0, at.lastIndexOf('/node_modules/')) : '';
  }
}
for (const name of packages) {
  if (await exists(path.join(here, 'node_modules', name))) throw Error(`${name} is also in independent-exit/node_modules, so source and bundle could differ`);
  need(name, '');
}
const app = JSON.parse(await read(path.join(source, 'independent-exit', 'package.json')));
if (!/^\d+\.\d+\.\d+$/.test(app.version)) throw Error('Release version must contain three numeric components');
// Same name as the app run from source, so both use the same data folder and cannot run at once.
// Packager strips npm-only `private`; omit it in this generated runtime manifest so
// the packed archive can be compared byte-for-byte with the clean stage.
const manifest = { name: app.name, version: app.version, type: 'module', main: 'release.mjs',
  dependencies: Object.fromEntries(packages.map(name => [name, wanted[`node_modules/${name}`].version])) };
await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
await fs.writeFile(path.join(stage, 'package-lock.json'), JSON.stringify({ name: app.name, version: app.version, lockfileVersion: 3, requires: true,
  packages: { '': { name: app.name, version: app.version, dependencies: manifest.dependencies }, ...wanted } }, null, 2) + '\n');
execSync('npm ci --ignore-scripts --omit=dev --no-audit --no-fund --no-bin-links', { cwd: stage, stdio: 'inherit' });
const installed = {};
async function walk(directory, prefix) {
  for (const item of await fs.readdir(directory, { withFileTypes: true })) {
    if (!item.isDirectory()) throw Error(`Unexpected entry in the installed packages: ${prefix}/${item.name}`);
    if (item.name.startsWith('@')) { await walk(path.join(directory, item.name), `${prefix}/${item.name}`); continue; }
    const key = `${prefix}/${item.name}`;
    installed[key] = JSON.parse(await read(path.join(directory, item.name, 'package.json'))).version;
    if (await exists(path.join(directory, item.name, 'node_modules'))) await walk(path.join(directory, item.name, 'node_modules'), `${key}/node_modules`);
  }
}
await fs.rm(path.join(stage, 'node_modules', '.package-lock.json'));
await fs.rm(path.join(stage, 'package-lock.json'));
await walk(path.join(stage, 'node_modules'), 'node_modules');
const expected = Object.fromEntries(Object.entries(wanted).map(([key, entry]) => [key, entry.version]));
const sorted = object => JSON.stringify(Object.entries(object).sort());
if (sorted(installed) !== sorted(expected)) throw Error(`npm installed ${sorted(installed)} instead of ${sorted(expected)}`);

// 4. The build mode, fixed here: this entry file makes the bundle a release build.
await fs.writeFile(path.join(stage, 'release-info.json'), JSON.stringify({ version: app.version, commit }, null, 2) + '\n');
await fs.writeFile(path.join(stage, 'release.mjs'), `// Written by build-release-windows.mjs. This bundle is a release build and nothing set at
// start can change that: every NOID_ variable is removed before the app loads.
import { app } from 'electron';
import { hardenReleaseStartup } from './independent-exit/desktop/release-startup.mjs';
if (hardenReleaseStartup(app)) await import('./independent-exit/desktop/main.mjs');
`);

// 5. Electron: the exact version of package.json, the zip checked against inputs.sha256.
const electronVersion = app.devDependencies.electron, zip = `electron-v${electronVersion}-win32-x64.zip`;
await fs.mkdir(inputs, { recursive: true });
if (!await exists(path.join(inputs, zip))) {
  console.log(`Downloading ${zip}`);
  const response = await fetch(`https://github.com/electron/electron/releases/download/v${electronVersion}/${zip}`, { signal: AbortSignal.timeout(900000) });
  if (!response.ok) throw Error(`Electron download failed: ${response.status}`);
  await fs.writeFile(path.join(inputs, zip + '.part'), Buffer.from(await response.arrayBuffer()));
  await fs.rename(path.join(inputs, zip + '.part'), path.join(inputs, zip));
}
await pinned(zip, path.join(inputs, zip));
const unused = [...pins.keys()].filter(name => !used.has(name));
if (unused.length) throw Error(`inputs.sha256 lists files the bundle does not ship: ${unused}`);

// 6. Package. The packager is given the checked zip only; it downloads nothing.
const previous = await read(path.join(out, 'SHA256SUMS.txt')).catch(() => null);
const [bundle] = await packager({ dir: stage, out, name: 'NOID-Vault-Signer', platform: 'win32', arch: 'x64', electronVersion,
  icon: path.join(stage, 'independent-exit', 'desktop', 'vault-logo.ico'),
  electronZipDir: inputs, appVersion: app.version, asar: true, prune: false, overwrite: true, quiet: true,
  // The publisher is not decided. Windows shows this text in the file properties only.
  win32metadata: { CompanyName: 'Unsigned build, no publisher' } });
await verifyAsar(stage, path.join(bundle, 'resources', 'app.asar'));

// 7. Start-time switches, fixed inside the exe (Electron fuses). Every fuse is named, so a new
// one in a later Electron stops the build until it is decided.
await flipFuses(path.join(bundle, 'NOID-Vault-Signer.exe'), { version: FuseVersion.V1, strictlyRequireAllFuses: true,
  [FuseV1Options.RunAsNode]: false,                             // ELECTRON_RUN_AS_NODE does nothing
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,  // NODE_OPTIONS and NODE_EXTRA_CA_CERTS do nothing
  [FuseV1Options.OnlyLoadAppFromAsar]: true,                    // app code only from resources/app.asar ...
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,  // ... and only if it has the hash stored in the exe
  // Public-candidate hardening: Node cannot start its debugger from command-line flags.
  // Chromium debugging switches are refused by release-startup before wallet code loads.
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  // Electron's defaults:
  [FuseV1Options.EnableCookieEncryption]: false, [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: true, [FuseV1Options.WasmTrapHandlers]: true });
// A code-signing step would go here: sign the exe after the fuses, before the hash list.
// This build signs nothing.

// 8. Hash list of the unsigned output, and what it was built from.
async function entries(directory, prefix = '') {
  const result = [];
  for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const relative = path.posix.join(prefix, item.name), absolute = path.join(directory, item.name);
    if (item.isDirectory()) result.push(...await entries(absolute, relative));
    else if (item.isFile()) result.push(`${await sha256(absolute)}  ${relative}`);
    else throw Error(`Unexpected entry in the bundle: ${relative}`);
  }
  return result;
}
const sums = (await entries(bundle)).join('\n') + '\n', total = createHash('sha256').update(sums).digest('hex');
await fs.writeFile(path.join(out, 'SHA256SUMS.txt'), sums);
const origin = committed ? `commit ${commit}` : `NOT A RELEASE: the working folder as it was, on top of commit ${commit}`;
await fs.writeFile(path.join(out, 'SOURCE.txt'), `Built from ${origin}\ngit tree ${tree}\nSHA-256 of SHA256SUMS.txt ${total}\n` +
  `Node ${process.versions.node}, npm ${npmVersion}\n`);
const archiveName = 'NOID-Vault-Signer-win32-x64-unsigned.zip';
const archiveHash = await writeArchive(bundle, path.join(out, archiveName));
const inputHashes = {};
for (const name of ['package-lock.json', 'independent-exit/package-lock.json', 'independent-exit/inputs.sha256', ...tooling.filter(name => !name.startsWith('package')).map(name => `independent-exit/${name}`)])
  inputHashes[name] = await sha256(path.join(source, name));
await fs.writeFile(path.join(out, 'BUILD-INFO.json'), JSON.stringify({ schema: 1, signing: 'unsigned-private-candidate',
  commit, tree, committed, appVersion: app.version, bundle: path.basename(bundle), manifestSha256: total,
  archive: { name: archiveName, sha256: archiveHash }, inputs: inputHashes,
  toolchain: { node: NODE, npm: NPM, electron: electronVersion, ...app.devDependencies },
  host: { platform: process.platform, arch: process.arch, release: os.release(),
    runnerImage: process.env.ImageOS || null, runnerImageVersion: process.env.ImageVersion || null },
  wasm: 'Hashes checked against inputs.sha256; BUILD.md records independent source-rebuild evidence for its named inputs and run',
}, null, 2) + '\n');
console.log(`Unsigned release bundle: ${bundle}`);
console.log(`Built from ${origin} (git tree ${tree})`);
console.log(`SHA-256 of SHA256SUMS.txt: ${total}`);
console.log(`SHA-256 of unsigned ZIP: ${archiveHash}`);
if (previous !== null) console.log(previous === sums ? 'Identical to the previous build in this folder.' : 'DIFFERENT from the previous build in this folder.');
