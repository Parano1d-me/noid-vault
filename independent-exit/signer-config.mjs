// Fixed settings of the signer. A release build uses only the values below and ignores
// every endpoint its window sends. Started with NOID_TEST_MODE=1 it is the development
// build, which accepts only loopback endpoints.
export const MAINNET = Object.freeze({
  rpc: 'https://mainnet.base.org',
  // Second Base provider, run by another operator. Receipts must agree on both.
  witness: 'https://base-rpc.publicnode.com',
  // The withdrawal service. It receives public withdrawal details and proofs, never a secret.
  submitter: 'https://vault.parano1d.me/app/base-submitter/',
  // The only addresses this signer will sign a fee for.
  submitters: Object.freeze(['0x3fd6751F4a0b057edb123826d0f849c3e1b6f2F7']),
});

const loopback = ['127.0.0.1', 'localhost', '[::1]'];
function local(url, message) {
  let parsed;
  try { parsed = new URL(url); } catch { throw Error(message); }
  if (parsed.protocol !== 'http:' || !loopback.includes(parsed.hostname)) throw Error(message);
  return url;
}

// The Base endpoints a session may use.
export function sessionEndpoints(test, input = {}) {
  if (!test) return { rpc: MAINNET.rpc, witness: MAINNET.witness };
  return { rpc: local(input.rpc, 'Development build accepts only a local Anvil fork'),
    witness: input.witness ? local(input.witness, 'Development witness must be local Anvil') : undefined };
}
