// Verify a downloaded private candidate, optionally compare another independently built copy.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareBuilds, verifyRelease } from './release-artifacts.mjs';

const args = process.argv.slice(2), directory = path.resolve(args.shift() || path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist/wave3-candidate'));
let reference;
if (args.length) {
  if (args.shift() !== '--compare' || args.length !== 1) throw Error('Usage: node verify-release.mjs [candidate-directory] [--compare reference-directory]');
  reference = path.resolve(args[0]);
}
const info = await verifyRelease(directory);
if (!info.committed) throw Error('This candidate contains uncommitted source; it is not eligible for release preparation');
if (reference) { compareBuilds(info, await verifyRelease(reference)); console.log('Independent build matches: same source, inputs, unsigned files and archive.'); }
console.log(`Verified unsigned private candidate ${info.commit}: ${info.manifestSha256}`);
console.log('This checks integrity and equality, not publisher identity. Obtain the expected digest from a trusted separate source.');
