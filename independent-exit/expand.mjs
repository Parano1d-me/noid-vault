// Expands a NOID proof into the query paths the Base contracts check. A port of the part
// of prepare.py the signer uses, so the app needs no Python. All proof values are public;
// this code never sees a wallet secret. tests/expand.test.mjs compares it with prepare.py.
import { createHash } from 'node:crypto';
import { keccak256 } from 'ethers';

const P = 2130706433n, MASK = (1n << 32n) - 1n;
function modpow(base, exponent, modulus) {
  let out = 1n; base %= modulus;
  for (; exponent; exponent >>= 1n) { if (exponent & 1n) out = out * base % modulus; base = base * base % modulus; }
  return out;
}
const ONE = (1n << 32n) % P, RI = modpow(ONE, P - 2n, P);
const check = (condition, message) => { if (!condition) throw Error('Proof expansion: ' + message); };
const hybrid = bytes => Buffer.concat([createHash('sha256').update(bytes).digest(), Buffer.from(keccak256(bytes).slice(2), 'hex')]);
const raw = value => value * ONE % P;
// Limbs are 32-bit words. Anything else in a proof is refused (stricter than prepare.py).
const pack = limbs => limbs.reduce((sum, limb, i) => { check(typeof limb === 'bigint' && limb >= 0n && limb <= MASK, 'field word out of range'); return sum + (limb << (32n * BigInt(i))); }, 0n);
const unpack = value => Array.from({ length: 8 }, (_, i) => (value >> (32n * BigInt(i))) & MASK);
const sub = (a, b) => { const y = unpack(b); return pack(unpack(a).map((x, i) => (((x - y[i]) % P) + P) % P)); };
function mul(a, b) {
  const x = unpack(a), y = unpack(b);
  return pack(Array.from({ length: 8 }, (_, i) => {
    let sum = 0n;
    for (let j = 0; j < 8; j++) sum += x[j] * y[(i - j + 8) % 8] * (j > i ? 3n : 1n);
    return sum * RI % P;
  }));
}
const scale = (a, b) => pack(unpack(a).map(x => x * b * RI % P));
function epow(a, n) {
  let out = ONE;
  for (; n; n >>= 1n) { if (n & 1n) out = mul(out, a); a = mul(a, a); }
  return out;
}
function inv(a) { const result = epow(a, P ** 8n - 2n); check(mul(a, result) === ONE, 'inverse'); return result; }
const bpow = (a, n) => raw(modpow(a * RI % P, n, P));
const little = (value, bytes) => { const out = Buffer.alloc(bytes); for (let i = 0; i < bytes; i++) out[i] = Number((value >> (8n * BigInt(i))) & 255n); check(value >> (8n * BigInt(bytes)) === 0n && value >= 0n, 'number out of range'); return out; };
const fromLittle = bytes => bytes.reduceRight((sum, byte) => (sum << 8n) | BigInt(byte), 0n);
const fieldbytes = values => Buffer.concat(values.map(value => little(value, 4)));
const words = values => Buffer.concat(values.map(value => little(value, 8)));
const root = cap => words(cap.cap[0]);
const hex = value => '0x' + value.toString(16);
const zip = (a, b) => { check(Array.isArray(a) && Array.isArray(b), 'list expected'); return Array.from({ length: Math.min(a.length, b.length) }, (_, i) => [a[i], b[i]]); };
// A list of byte values, as prepare.py's bytes(): whole numbers from 0 to 255 only.
const bytes = list => { check(Array.isArray(list) && list.every(value => value >= 0 && value <= 255 && Number.isInteger(Number(value))), 'byte list'); return Buffer.from(list.map(Number)); };

function challenger(domain) {
  let input = domain, output = Buffer.alloc(0);
  const byte = () => {
    if (!output.length) { output = hybrid(input); input = output; }
    const value = output[output.length - 1]; output = output.subarray(0, -1); return value;
  };
  const wide = () => fromLittle(Array.from({ length: 64 }, byte));
  return {
    observe(bytes) { input = Buffer.concat([input, bytes]); output = Buffer.alloc(0); }, byte, wide,
    ext() { let n = wide(); const limbs = []; for (let i = 0; i < 8; i++) { limbs.push(raw(n % P)); n /= P; } return pack(limbs); },
    get input() { return input; },
  };
}

function comb(n, k) { let out = 1n; for (let i = 1n; i <= k; i++) out = out * (n - k + i) / i; return out; }
function subset(n) {
  let rank = n % comb(4096n, 64n), at = 4095n, c = comb(at, 64n);
  const out = Array(64).fill(0);
  for (let k = 64n; k > 0n; k--) {
    while (c > rank) { c = c * (at - k) / at; at -= 1n; }
    out[Number(k) - 1] = Number(at); rank -= c;
    if (k > 1n) { c = c * k / at; at -= 1n; }
  }
  check(rank === 0n && new Set(out).size === 64, 'query subset');
  return out;
}

function paths(indices, leaves, siblings, height, expected) {
  const nodes = new Map(); let front = new Map(), used = 0;
  for (const [index, leaf] of zip(indices, leaves)) {
    const digest = hybrid(Buffer.concat([Buffer.from('Parano1dX/leaf'), leaf]));
    if (front.has(index)) check(front.get(index).equals(digest), 'repeated leaf');
    front.set(index, digest); nodes.set(`0,${index}`, digest);
  }
  for (let level = 0; level < height; level++) {
    const parents = new Map();
    for (const parent of [...new Set([...front.keys()].map(i => i >> 1))].sort((a, b) => a - b)) {
      const children = [];
      for (const child of [2 * parent, 2 * parent + 1]) {
        let digest = front.get(child);
        if (!digest) { check(used < siblings.length, 'Merkle siblings missing'); digest = siblings[used++]; nodes.set(`${level},${child}`, digest); }
        children.push(digest);
      }
      const digest = hybrid(Buffer.concat([Buffer.from('Parano1dX/node'), ...children]));
      parents.set(parent, digest); nodes.set(`${level + 1},${parent}`, digest);
    }
    front = parents;
  }
  check(used === siblings.length && front.size === 1 && front.get(0)?.equals(expected), 'Merkle correspondence');
  return indices.map(i => Buffer.concat(Array.from({ length: height }, (_, l) => nodes.get(`${l},${(i >> l) ^ 1}`))));
}

// The Solidity parameter library these proof parameters stand for. It must equal the
// reference the deployed verifier was built from.
function parameters(x) {
  const profile = x.profile;
  const fn = (name, values) => `function ${name}(uint256 i) internal pure returns(uint256) { uint256[${values.length}] memory v=[uint256(${values[0]}),${values.slice(1).join(',')}];return v[i];}\n`;
  let out = '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.30;\nlibrary VP {\n';
  out += `function parameterDomain() internal pure returns(bytes memory) {return bytes("${profile.parameter_domain}");}\n`;
  out += `function authorityDomain() internal pure returns(bytes memory) {return bytes("${profile.authority_domain}");}\n`;
  out += `uint256 internal constant MERKLE_SALT_WORDS=${profile.merkle_salt_words};\nuint256 internal constant QUERY_GRINDING_BITS=${profile.query_grinding_bits};\n`;
  for (const [name, seed] of Object.entries(x.seeds)) out += `function ${name}Seed() internal pure returns(bytes memory) {return hex"${seed}";}\n`;
  out += `function preprocessedRoot() internal pure returns(bytes memory) {return hex"${x.preprocessed_cap}";}\n`;
  for (const [name, key] of [['generator', 'generators_raw'], ['capacity', 'capacity_raw'], ['quotientShift', 'quotient_shifts_raw'], ['quotientDenominator', 'quotient_denominator_inverses_raw']])
    out += fn(name, x[key]);
  for (const name of ['external', 'internal']) {
    const data = Buffer.concat(x[`${name}_matrix_columns_raw`].flat().map(value => little(value, 4).reverse()));
    out += `function ${name}Matrix() internal pure returns(bytes memory) {return hex"${data.toString('hex')}";}\n`;
  }
  const matrix = x.internal_matrix_columns_raw;
  for (let col = 0; col < 24; col++) for (let row = 0; row < 24; row++) check(row === col || matrix[col][row] === ONE, 'internal matrix');
  out += fn('internalDiagonal', Array.from({ length: 24 }, (_, i) => (((matrix[i][i] - ONE) % P) + P) % P));
  return out + `uint256 internal constant FIELD_GENERATOR=${x.field_generator_raw};\n}\n`;
}

// packet: what prove() returns ({ meta, proof }). reference: the text of VParameters.sol.
export function expand(packet, reference) {
  // Every number as an exact integer: the proof carries 64-bit words.
  const x = JSON.parse(packet.proof, (key, value, context) => typeof value === 'number' ? BigInt(context.source) : value);
  const p = x.proof, f = p.opening_proof[1], profile = x.profile;
  const salt = profile.merkle_salt_words, grinding = profile.query_grinding_bits;
  check(salt === 20n && grinding === 12n, 'profile');
  const claims = x.claims_raw.flat(3).map(pack);
  check(claims.length === 268, 'claims');
  const fromHex = text => Buffer.from(text, 'hex');
  const roots = ['random', 'trace', 'quotient_chunks'].map(name => root(p.commitments[name])).concat(f.commit_phase_commits.map(root));
  const c = challenger(Buffer.concat([Buffer.from(profile.parameter_domain), bytes(x.request_context)]));
  c.observe(fromHex(x.seeds.stark)); c.observe(roots[1]); c.observe(fromHex(x.preprocessed_cap));
  c.observe(fieldbytes(x.public_raw)); const alpha = c.ext();
  c.observe(roots[2]); c.observe(roots[0]); const zeta = c.ext();
  c.observe(fromHex(x.seeds.pcs)); c.observe(Buffer.concat(claims.map(value => little(value, 32)))); const pa = c.ext();
  c.observe(fromHex(x.seeds.fri)); const betas = [];
  for (const r of roots.slice(3)) { c.observe(r); betas.push(c.ext()); }
  const top = f.final_poly[0], final = pack(Array.isArray(top) ? top : top.value); c.observe(little(final, 32));
  c.byte(); const seal = c.input, powWitness = x.query_pow_witness_raw; check(powWitness >= 0n && powWitness < P, 'query work');
  const low = (1n << grinding) - 1n;
  const badPow = Array.from({ length: 32 }, (_, i) => i).find(candidate => BigInt(hybrid(Buffer.concat([seal, little(BigInt(candidate), 4)])).readUInt32BE(60)) & low);
  check(badPow !== undefined, 'no invalid work value');
  c.observe(little(powWitness, 4)); const qstate = c.wide();
  check((qstate & low) === 0n, 'query work');
  const indices = subset(qstate >> grinding);
  const ref = x.transcript, same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
  check(alpha === pack(ref.alpha) && zeta === pack(ref.zeta) && pa === pack(ref.pcs_alpha) && same(betas, ref.betas.map(pack)) && same(indices, ref.indices.map(Number)), 'transcript correspondence');
  const query = Array.from({ length: 64 }, () => ({ leaves: [], paths: [] }));
  const allRoots = [...roots.slice(0, 3), fromHex(x.preprocessed_cap), ...roots.slice(3)];
  const record = (leaves, ps) => zip(query, zip(leaves, ps)).forEach(([q, [leaf, path]]) => { q.leaves.push('0x' + leaf.toString('hex')); q.paths.push('0x' + path.toString('hex')); });
  f.input_openings.forEach((o, batch) => {
    const leaves = zip(o.opened_values, o.opening_proof[0]).map(([rows, salts]) => fieldbytes(zip(rows, salts).flatMap(([row, s]) => [...row, ...s])));
    record(leaves, paths(indices, leaves, o.opening_proof[1].sibling_hashes.map(words), 12, allRoots[batch]));
  });
  zip(f.commit_phase_openings, [2, 2, 2, 2]).forEach(([o], r) => {
    const cumulative = 2 * (r + 1);
    const leaves = zip(x.hints_raw[r], o.opening_proof[0]).map(([values, s]) => fieldbytes([...values.flat(), ...s[0]]));
    record(leaves, paths(indices.map(i => i >> cumulative), leaves, o.opening_proof[1].sibling_hashes.map(words), 12 - cumulative, allRoots[4 + r]));
  });
  zip(indices, query).forEach(([i, q], qi) => {
    const rev = BigInt(parseInt(i.toString(2).padStart(12, '0').split('').reverse().join(''), 2));
    const point = x.field_generator_raw * bpow(x.generators_raw[12], rev) * RI % P;
    const denominators = [sub(zeta, point), sub(scale(zeta, x.generators_raw[6]), point)];
    let inverses;
    if ('query_inverse_hints_raw' in x) {
      inverses = x.query_inverse_hints_raw[qi].map(pack);
      check(mul(denominators[0], inverses[0]) === ONE && mul(denominators[1], inverses[1]) === ONE, 'query inverse');
    } else inverses = denominators.map(inv);
    q.inverses = inverses.map(hex);
  });
  const outerDenominators = [sub(zeta, ONE), sub(zeta, bpow(x.generators_raw[7], 127n)), sub(epow(zeta, 128n), ONE)];
  const outerInverses = 'outer_inverse_hints_raw' in x ? x.outer_inverse_hints_raw.map(pack) : outerDenominators.map(inv);
  check(same(zip(outerDenominators, outerInverses).map(([d, v]) => mul(d, v)), [ONE, ONE, ONE]), 'outer inverse');
  if (parameters(x) !== reference) throw Error('Unexpected proof parameters');
  return {
    base: { evaluations: claims.map(hex), roots: roots.map(r => '0x' + r.toString('hex')), finalPolynomial: hex(final), outputs: x.public_raw.slice(0, 12).map(Number),
      outerInverses: outerInverses.map(hex), queryPowWitness: Number(powWitness), queryIndices: '0x' + Buffer.concat(indices.map(i => little(BigInt(i), 2))).toString('hex') },
    queries: query, invalid_query_pow_witness: badPow, request_id: bytes(packet.meta.request_id).toString('hex'),
    reference: { alpha: hex(alpha), zeta: hex(zeta), pcsAlpha: hex(pa), betas: betas.map(hex), indices },
  };
}
