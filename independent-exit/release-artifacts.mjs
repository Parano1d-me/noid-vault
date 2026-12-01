// File-level checks for private, unsigned release candidates. No network or app launch.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { extractFile, listPackage, statFile, uncache } from '@electron/asar';
import yazl from 'yazl';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const hashFile = async file => hash(await fs.readFile(file));
export async function filesIn(directory, prefix = '') {
  const files = [];
  for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const name = path.posix.join(prefix, item.name);
    if (item.isDirectory()) files.push(...await filesIn(path.join(directory, item.name), name));
    else if (item.isFile()) files.push(name);
    else throw Error(`Unexpected link or special file: ${name}`);
  }
  return files;
}
export async function manifest(directory) {
  return (await Promise.all((await filesIn(directory)).map(async name => `${await hashFile(path.join(directory, name))}  ${name}`))).join('\n') + '\n';
}
export function parseManifest(text) {
  const entries = new Map();
  for (const line of text.trimEnd().split('\n')) {
    const match = /^([0-9a-f]{64})  ([^\r\n]+)$/.exec(line);
    if (!match) throw Error('Malformed SHA-256 manifest');
    const [, digest, name] = match;
    if (name.includes('\\') || name.includes(':') || name.startsWith('/') || name.split('/').some(part => !part || part === '.' || part === '..') || entries.has(name))
      throw Error('Unsafe or repeated manifest filename');
    entries.set(name, digest);
  }
  return entries;
}
export async function verifyManifest(directory, text) {
  const entries = parseManifest(text), names = await filesIn(directory);
  assert.deepEqual(names.sort(), [...entries.keys()].sort(), 'bundle files differ from the manifest');
  for (const [name, digest] of entries) assert.equal(await hashFile(path.join(directory, name)), digest, `Changed file: ${name}`);
}
export async function verifyAsar(stage, archive) {
  uncache(archive);
  const actual = [];
  for (const entry of listPackage(archive)) {
    const name = entry.replaceAll('\\', '/').replace(/^\//, ''), archivePath = path.normalize(name), stat = statFile(archive, archivePath, false);
    if ('link' in stat || stat.unpacked) throw Error(`Unexpected link or unpacked archive entry: ${name}`);
    if ('files' in stat) continue;
    actual.push(name);
    assert.equal(hash(extractFile(archive, archivePath, false)), await hashFile(path.join(stage, name)), `ASAR changed ${name}`);
  }
  assert.deepEqual(actual.sort(), (await filesIn(stage)).sort(), 'ASAR file list differs from the clean stage');
}
export async function writeArchive(bundle, destination) {
  const zip = new yazl.ZipFile();
  const output = pipeline(zip.outputStream, createWriteStream(destination));
  // DOS stores local calendar fields, so use the same local midnight in every zone
  // and omit UTC extended timestamps. Keep well inside the DOS range: yazl caches
  // its 1980/2107 bounds at import time, and a later TZ change can otherwise clamp
  // a boundary date to an instant with different local clock fields.
  // File order, modes, names, timestamps and compression level are all fixed.
  for (const name of await filesIn(bundle)) zip.addFile(path.join(bundle, name), `${path.basename(bundle)}/${name}`, {
    mtime: new Date(2000, 0, 1), mode: 0o100644, compressionLevel: 9, forceDosTimestamp: true,
  });
  zip.end();
  await output;
  return hashFile(destination);
}
export async function verifyRelease(directory) {
  const info = JSON.parse(await fs.readFile(path.join(directory, 'BUILD-INFO.json'), 'utf8'));
  assert.equal(info.schema, 1);
  assert.equal(info.signing, 'unsigned-private-candidate');
  assert.match(info.commit, /^[0-9a-f]{40}$/);
  assert.match(info.tree, /^[0-9a-f]{40}$/);
  assert.equal(info.bundle, 'NOID-Vault-Signer-win32-x64');
  assert.equal(info.archive.name, 'NOID-Vault-Signer-win32-x64-unsigned.zip');
  const sums = await fs.readFile(path.join(directory, 'SHA256SUMS.txt'), 'utf8');
  assert.equal(hash(sums), info.manifestSha256, 'manifest digest differs from build record');
  await verifyManifest(path.join(directory, info.bundle), sums);
  assert.equal(await hashFile(path.join(directory, info.archive.name)), info.archive.sha256, 'archive digest differs from build record');
  if (info.appVersion !== undefined) {
    assert.match(info.appVersion, /^\d+\.\d+\.\d+$/);
    const archive = path.join(directory, info.bundle, 'resources', 'app.asar');
    uncache(archive);
    const release = JSON.parse(extractFile(archive, 'release-info.json').toString());
    const app = JSON.parse(extractFile(archive, 'package.json').toString());
    assert.deepEqual(release, { version: info.appVersion, commit: info.commit });
    assert.equal(app.version, info.appVersion, 'packaged version differs from build record');
  }
  return info;
}
export function compareBuilds(first, second) {
  for (const field of ['commit', 'tree', 'committed', 'appVersion', 'manifestSha256']) assert.deepEqual(first[field], second[field], `Builders disagree: ${field}`);
  assert.deepEqual(first.inputs, second.inputs, 'Builders disagree: build inputs');
  assert.deepEqual(first.toolchain, second.toolchain, 'Builders disagree: toolchain');
  assert.deepEqual(first.archive, second.archive, 'Builders disagree: archive');
}
