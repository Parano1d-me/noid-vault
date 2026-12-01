// The JavaScript proof expander (independent-exit/expand.mjs) against its Python reference
// (prepare.py). Proofs are made from random throwaway roots; nothing real is used.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prove } from '../src/prove.js';
import { expand } from '../independent-exit/expand.mjs';

const signer = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'independent-exit');
const wasm = await WebAssembly.compile(await fs.readFile(path.join(signer, 'prover.wasm')));
const reference = await fs.readFile(path.join(signer, 'VParameters.sol'), 'utf8');
const hex = () => randomBytes(32).toString('hex');
const proof = () => prove(new Uint8Array(randomBytes(32)), hex(), hex(), wasm, hex());
const python = (() => { try { execFileSync('python', ['-c', 'from Crypto.Hash import keccak'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('expands a proof and refuses a changed one', async () => {
  const packet = await proof(), fixture = expand(packet, reference);
  assert.equal(fixture.queries.length, 64);
  for (const query of fixture.queries) assert.deepEqual([query.leaves.length, query.paths.length, query.inverses.length], [8, 8, 2]);
  assert.equal(fixture.base.evaluations.length, 268);
  assert.equal(fixture.request_id, Buffer.from(packet.meta.request_id).toString('hex'));
  assert.deepEqual(expand(packet, reference), fixture);

  const changed = edit => ({ ...packet, proof: edit(packet.proof) });
  const bump = name => text => text.replace(new RegExp(`"${name}":(\\[*)(\\d+)`), (all, open, value) => `"${name}":${open}${(BigInt(value) + 1n) % 2130706433n}`);
  for (const name of ['query_pow_witness_raw', 'public_raw', 'claims_raw', 'sibling_hashes', 'alpha', 'indices', 'hints_raw', 'query_inverse_hints_raw', 'outer_inverse_hints_raw']) {
    assert.notEqual(bump(name)(packet.proof), packet.proof, name + ' is in the proof');
    assert.throws(() => expand(changed(bump(name)), reference), /Proof expansion/, name);
  }
  // Values prepare.py would refuse or write differently: a byte above 255, a negative field word.
  assert.throws(() => expand(changed(text => text.replace(/"request_context":\[(\d+)/, (all, value) => `"request_context":[${Number(value) + 256}`)), reference), /Proof expansion/);
  assert.throws(() => expand({ ...packet, meta: { ...packet.meta, request_id: packet.meta.request_id.map((value, i) => i ? value : value + 256) } }, reference), /Proof expansion/);
  assert.throws(() => expand(changed(text => text.replace(/"outer_inverse_hints_raw":\[\[(\d+)/, (all, value) => `"outer_inverse_hints_raw":[[${BigInt(value) - 4294967296n}`)), reference), /Proof expansion/);
  // Proof parameters that differ from the reference the deployed verifier was built from.
  assert.throws(() => expand(packet, reference.replace('MERKLE_SALT_WORDS=20', 'MERKLE_SALT_WORDS=21')), /Unexpected proof parameters/);
  assert.throws(() => expand(changed(text => text.replace('"merkle_salt_words":20', '"merkle_salt_words":21')), reference), /Proof expansion/);
});

test('gives the same result as prepare.py', { skip: python ? false : 'needs python with pycryptodome on PATH' }, async () => {
  for (let n = 0; n < 3; n++) {
    const packet = await proof(), work = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-expand-test-'));
    if (n === 2) {
      // The prover adds inverse hints. Without them both sides must work the inverses out themselves.
      const exact = JSON.parse(packet.proof, (key, value, context) => typeof value === 'number' ? BigInt(context.source) : value);
      assert.ok(exact.query_inverse_hints_raw && exact.outer_inverse_hints_raw);
      delete exact.query_inverse_hints_raw; delete exact.outer_inverse_hints_raw;
      packet.proof = JSON.stringify(exact, (key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value);
    }
    try {
      await fs.writeFile(path.join(work, 'native-proof.json'), JSON.stringify(packet.meta));
      await fs.writeFile(path.join(work, 'evm-export.json'), packet.proof);
      execFileSync('python', [path.join(signer, 'expand.py'), work]);
      assert.deepEqual(JSON.parse(JSON.stringify(expand(packet, reference))), JSON.parse(await fs.readFile(path.join(work, 'evm-fixture.json'), 'utf8')));
    } finally { await fs.rm(work, { recursive: true, force: true }); }
  }
});
