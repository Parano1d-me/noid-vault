// Reuse the phone application's backup codec and WASM prover in the staging harness.
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {backup, restore} from '/root/NOID/reserve-mainnet/src/device.js';
import {prove} from '/root/NOID/reserve-mainnet/src/prove.js';

const wasm = await readFile('/root/NOID/reserve-mainnet/site/prover.wasm');
const fingerprint = createHash('sha256').update(wasm).digest('hex');
assert.equal(fingerprint, 'c46837030a930d89fd2005cecafa5f2fdf7d272dbe90fb3b53a1d83c2e6a0df2');
const compiled = await WebAssembly.compile(wasm);
export async function createBackup() {
  const seed = randomBytes(32);
  try { return await backup(seed); } finally { seed.fill(0); }
}
export async function proveAfterRestore(code, directory, network, request, context) {
  const seed = await restore(code);
  try {
    const result = await prove(seed, network, request, compiled, context);
    await writeFile(path.join(directory,'native-proof.json'), JSON.stringify(result.meta));
    if (result.proof) await writeFile(path.join(directory,'evm-export.json'), result.proof);
    return result.meta;
  } finally { seed.fill(0); }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [directory, network, request, context] = process.argv.slice(2);
  // Only the calling harness receives this ephemeral rehearsal backup through a local pipe.
  if (directory === '--create') {
    process.stdout.write(await createBackup());
  } else {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    await proveAfterRestore(Buffer.concat(chunks).toString().trim(), directory, network, request, context);
  }
}
