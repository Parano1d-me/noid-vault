// Produce an UNSIGNED, test-network-only Windows development bundle.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { packager } from '@electron/packager';
import { appFiles } from './build-files.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
await fs.mkdir(path.join(here, 'build'), { recursive: true });
await fs.mkdir(path.join(here, 'dist'), { recursive: true });
const stage = await fs.mkdtemp(path.join(here, 'build', 'signer-stage-'));
const out = await fs.mkdtemp(path.join(here, 'dist', 'unsigned-test-'));
// The app's files are derived from its imports (build-files.mjs), not kept by hand.
const { files } = await appFiles(repo);
for (const file of files) {
  const dest = path.join(stage, file); await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(path.join(repo, file), dest);
}
const dependencies = ['@bjorn3/browser_wasi_shim', 'ethers', '@adraffy/ens-normalize', '@noble/curves', '@noble/hashes', '@types/node', 'aes-js', 'tslib', 'ws'];
for (const dependency of dependencies) {
  const dest = path.join(stage, 'node_modules', dependency); await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.cp(path.join(repo, 'node_modules', dependency), dest, { recursive: true });
}
await fs.writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'noid-signer-test', version: '0.0.1', private: true,
  type: 'module', main: 'independent-exit/desktop/main.mjs', dependencies: { '@bjorn3/browser_wasi_shim': '0.4.2', ethers: '6.17.0' } }, null, 2));
const result = await packager({ dir: stage, out, name: 'NOID-Signer-TEST-ONLY', platform: 'win32', arch: 'x64',
  electronVersion: '45.3.1', asar: false, prune: false, overwrite: false });
async function entries(directory, prefix = '') {
  const result = [];
  for (const item of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const relative = path.posix.join(prefix, item.name), absolute = path.join(directory, item.name);
    if (item.isDirectory()) result.push(...await entries(absolute, relative));
    else if (item.isFile()) result.push(`${createHash('sha256').update(await fs.readFile(absolute)).digest('hex')}  ${relative}`);
    else throw Error('Unexpected packaged filesystem entry');
  }
  return result;
}
await fs.writeFile(path.join(out, 'TEST-ONLY-SHA256SUMS.txt'), (await entries(result[0])).join('\n') + '\n');
console.log(`Unsigned synthetic-test-only application: ${result[0]}`);
