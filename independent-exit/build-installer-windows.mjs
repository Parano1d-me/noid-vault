// Wrap an already verified committed payload in a single offline Windows installer.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { verifyRelease, hashFile, parseManifest } from './release-artifacts.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), repo = path.dirname(here);
const [releaseArg = 'dist/wave3-candidate', compilerArg = process.env.NOID_ISCC] = process.argv.slice(2);
assert(compilerArg, 'Pass the pinned ISCC.exe path as the second argument or NOID_ISCC');
const release = path.resolve(here, releaseArg), compiler = path.resolve(compilerArg);
const info = await verifyRelease(release);
assert.equal(info.committed, true, 'Installer requires a committed release');
assert.match(info.appVersion, /^\d+\.\d+\.\d+$/);
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
assert.equal(info.commit, git('rev-parse', 'HEAD'), 'Installer and app must use the same source commit');
const scriptStage = path.join(here, 'build/installer-source');
await fs.mkdir(scriptStage, { recursive: true });
for (const name of ['build-installer-windows.mjs', 'installer/noid-vault.iss', 'installer/install-notes.txt', 'installer/install-toolchain.ps1', 'installer/toolchain.sha256']) {
  assert.equal((await fs.readFile(path.join(here, name), 'utf8')).replaceAll('\r\n', '\n').trim(),
    git('show', `HEAD:independent-exit/${name}`), `Uncommitted installer input: ${name}`);
  if (['installer/noid-vault.iss', 'installer/install-notes.txt'].includes(name)) {
    // Use git's exact bytes so Windows checkout line endings cannot alter Setup.
    await fs.writeFile(path.join(scriptStage, path.basename(name)),
      execFileSync('git', ['show', `HEAD:independent-exit/${name}`], { cwd: repo }));
  }
}
assert.equal(path.basename(compiler).toLowerCase(), 'iscc.exe');
for (const [name, digest] of parseManifest(git('show', 'HEAD:independent-exit/installer/toolchain.sha256') + '\n')) {
  assert.equal(await hashFile(path.join(path.dirname(compiler), name)), digest, `Compiler input mismatch: ${name}`);
}
const output = path.join(release, 'installer'); await fs.mkdir(output, { recursive: true });
// Host-specific BUILD-INFO is audit evidence; it must not make installers differ.
const metadata = { version: info.appVersion, commit: info.commit, manifestSha256: info.manifestSha256 };
const metadataPath = path.join(output, 'INSTALL-SOURCE.json');
await fs.writeFile(metadataPath, JSON.stringify(metadata, null, 2) + '\n');
execFileSync(compiler, ['/Qp', `/DAppVersion=${info.appVersion}`, `/DSourceCommit=${info.commit}`,
  `/DReleasePath=${release}`, `/DOutputPath=${output}`, `/DMetadataPath=${metadataPath}`,
  path.join(scriptStage, 'noid-vault.iss')], { stdio: 'inherit' });
const name = `NOID-Vault-${info.appVersion}-Setup.exe`, sha256 = await hashFile(path.join(output, name));
await fs.writeFile(path.join(output, 'SHA256SUMS.txt'), `${sha256}  ${name}\n`);
await fs.writeFile(path.join(output, 'INSTALLER-INFO.json'), JSON.stringify({ schema: 1, ...metadata,
  installer: { name, sha256 }, signing: 'unsigned', compiler: { name: 'Inno Setup', version: '7.1.1',
    distributionSha256: '8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0' } }, null, 2) + '\n');
console.log(`Installer: ${path.join(output, name)}\nSHA-256: ${sha256}`);
