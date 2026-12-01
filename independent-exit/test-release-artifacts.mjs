import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createPackage } from '@electron/asar';
import { compareBuilds, hashFile, manifest, parseManifest, verifyAsar, verifyManifest, writeArchive } from './release-artifacts.mjs';
const execute = promisify(execFile);

async function checkArchiveDates(file) {
  const zip = await fs.readFile(file), end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50, 'fixture ZIP end record');
  const count = zip.readUInt16LE(end + 10);
  let central = zip.readUInt32LE(end + 16);
  assert.equal(count, 2);
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(central), 0x02014b50);
    assert.equal(zip.readUInt16LE(central + 12), 0, 'central DOS clock must be midnight');
    assert.equal(zip.readUInt16LE(central + 14), 0x2821, 'central DOS date must be January 1, 2000');
    const local = zip.readUInt32LE(central + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    assert.equal(zip.readUInt16LE(local + 10), 0, 'local DOS clock must be midnight');
    assert.equal(zip.readUInt16LE(local + 12), 0x2821, 'local DOS date must be January 1, 2000');
    // ASCII fixture names need no extra fields; in particular no UTC timestamp.
    assert.equal(zip.readUInt16LE(local + 28), 0);
    assert.equal(zip.readUInt16LE(central + 30), 0);
    central += 46 + zip.readUInt16LE(central + 28) + zip.readUInt16LE(central + 30) + zip.readUInt16LE(central + 32);
  }
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-release-artifacts-'));
  t.after(async () => { assert(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep)); await fs.rm(dir, { recursive: true, force: true }); });
  const bundle = path.join(dir, 'bundle'); await fs.mkdir(bundle);
  await fs.writeFile(path.join(bundle, 'a.txt'), 'example\n');
  await fs.mkdir(path.join(bundle, 'nested/deeper'), { recursive: true }); await fs.writeFile(path.join(bundle, 'nested/deeper/b.txt'), 'other content');
  return { dir, bundle };
}
test('manifest rejects changed, missing and extra files, duplicate and escaping paths', async t => {
  const { bundle } = await fixture(t), sums = await manifest(bundle);
  await verifyManifest(bundle, sums);
  await fs.writeFile(path.join(bundle, 'a.txt'), 'changed');
  await assert.rejects(verifyManifest(bundle, sums), /Changed file/);
  await fs.writeFile(path.join(bundle, 'a.txt'), 'example\n'); await fs.writeFile(path.join(bundle, 'extra'), 'unexpected');
  await assert.rejects(verifyManifest(bundle, sums), /bundle files/);
  await fs.unlink(path.join(bundle, 'extra')); await fs.unlink(path.join(bundle, 'a.txt'));
  await assert.rejects(verifyManifest(bundle, sums), /bundle files/);
  for (const name of ['../file', '/absolute', 'C:/file', 'a\\b', 'a/./b']) assert.throws(() => parseManifest('0'.repeat(64) + '  ' + name + '\n'), /Unsafe/);
  assert.throws(() => parseManifest(sums + sums), /repeated/);
});
test('ASAR comparison rejects content changes and extra packed files', async t => {
  const { dir, bundle } = await fixture(t), archive = path.join(dir, 'app.asar');
  await createPackage(bundle, archive); await verifyAsar(bundle, archive);
  await fs.writeFile(path.join(bundle, 'a.txt'), 'changed');
  await assert.rejects(verifyAsar(bundle, archive), /ASAR changed/);
  await fs.writeFile(path.join(bundle, 'a.txt'), 'example\n'); await fs.unlink(path.join(bundle, 'a.txt'));
  await assert.rejects(verifyAsar(bundle, archive));
});
test('archive bytes ignore filesystem timestamps and timezone', async t => {
  const { dir, bundle } = await fixture(t), first = path.join(dir, 'first.zip'), second = path.join(dir, 'second.zip');
  const zone = process.env.TZ;
  try {
    process.env.TZ = 'Pacific/Honolulu'; await writeArchive(bundle, first);
    await fs.utimes(path.join(bundle, 'a.txt'), new Date(), new Date());
    process.env.TZ = 'Asia/Shanghai'; await writeArchive(bundle, second);
    assert.equal(await hashFile(first), await hashFile(second));
    await checkArchiveDates(first); await checkArchiveDates(second);
  } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; }
});

test('archive bytes match fresh builders across startup and runtime timezones', async t => {
  const { dir, bundle } = await fixture(t), reference = path.join(dir, 'reference.zip');
  const expected = await writeArchive(bundle, reference);
  // Include UTC (the hosted builder), the owner zone, offsets on both sides of
  // UTC, a fractional offset and DST. Import yazl before optional runtime TZ changes.
  const zones = ['UTC', 'Asia/Shanghai', 'Pacific/Honolulu', 'Pacific/Kiritimati', 'Asia/Kathmandu', 'America/New_York'];
  const script = `import { writeArchive } from ${JSON.stringify(new URL('./release-artifacts.mjs', import.meta.url).href)};
    if (process.argv[3]) process.env.TZ = process.argv[3];
    await writeArchive(process.argv[1], process.argv[2]);`;
  for (const [index, zone] of zones.entries()) {
    for (const runtime of ['', 'Asia/Shanghai', 'Pacific/Honolulu']) {
      const destination = path.join(dir, `child-${index}-${runtime.replaceAll('/', '-') || 'startup'}.zip`);
      await execute(process.execPath, ['--input-type=module', '-e', script, bundle, destination, runtime], { env: { ...process.env, TZ: zone } });
      assert.equal(await hashFile(destination), expected, `startup ${zone}; runtime ${runtime || 'unchanged'}`);
      await checkArchiveDates(destination);
    }
  }
});
test('independent build comparison requires matching source, inputs, tools and output', () => {
  const one = { commit: 'a', tree: 'b', committed: true, manifestSha256: 'c', inputs: { wasm: 'd' }, toolchain: { node: 'e' }, archive: { sha256: 'f' }, host: 'local' };
  compareBuilds(one, { ...one, host: 'independent runner' });
  for (const field of ['commit', 'tree', 'committed', 'manifestSha256', 'inputs', 'toolchain', 'archive']) assert.throws(() => compareBuilds(one, { ...one, [field]: 'changed' }), /Builders disagree/);
});
