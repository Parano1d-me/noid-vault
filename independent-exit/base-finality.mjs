// App-only payment confirmation and expired-approval recovery gates.
// Shared submitter inclusion semantics are unchanged.
// These helpers never submit payments or change recovery journals.
import { Interface, getAddress } from 'ethers';
import { verifyReimbursedReceipt } from './receipts.mjs';
import { isFeeMode } from './base-vaults.mjs';

const hash = value => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
const number = value => Number.isSafeInteger(value) && value >= 0;
const uint = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) < (1n << 256n);
const identity = block => {
  if (!block || !number(block.number) || !hash(block.hash)) throw Error('Invalid Base block evidence');
  return { number: block.number, hash: block.hash.toLowerCase() };
};
const same = (a, b) => a.number === b.number && a.hash === b.hash;
const nonceInterface = new Interface(['function nonce() view returns(uint256)']);
// Count the payment block as confirmation 1. This is L2 depth, not L1 finality.
export const BASE_PAYMENT_CONFIRMATIONS = 600;

async function sources(providers, reviewed, methods) {
  if (!Array.isArray(providers) || providers.length !== 2 || providers[0] === providers[1] ||
      providers.some(p => !p || !['getNetwork', 'getBlock', ...methods].every(name => typeof p[name] === 'function')))
    throw Error('Two Base providers are required to verify the payment');
  if (reviewed?.kind !== 'reimbursed' || !isFeeMode(reviewed.mode) || !['ETH', 'USDC'].includes(reviewed.asset))
    throw Error('Expected a reviewed Base vault payment');
  for (const provider of providers)
    if ((await provider.getNetwork()).chainId !== 8453n) throw Error('Verification provider is not on Base mainnet');
}

async function receiptIdentity(provider, reviewed, txid) {
  // Exact recipient, asset, amount, nonce, relayer and fee, using the unchanged
  // shared verifier. The receipt is also checked against the current chain.
  const { receipt, outcome } = await verifyReimbursedReceipt(provider, reviewed, txid);
  if (!hash(receipt.hash) || receipt.hash.toLowerCase() !== txid.toLowerCase() ||
      !number(receipt.blockNumber) || !hash(receipt.blockHash)) throw Error('Base receipt identity does not match the payment');
  const result = { number: receipt.blockNumber, hash: receipt.blockHash.toLowerCase(), outcome };
  if (!same(identity(await provider.getBlock(result.number)), result)) throw Error('Base payment block is not canonical');
  return result;
}

async function heads(providers, tag = 'finalized') {
  // Expired-unused recovery still requires finalized state; payment completion
  // explicitly requests latest for the owner-approved confirmation policy.
  const result = await Promise.all(providers.map(async provider => {
    const head = identity(await provider.getBlock(tag));
    if (!same(head, identity(await provider.getBlock(head.number)))) throw Error(`Base ${tag} head is not canonical`);
    return head;
  }));
  if (result[0].number === result[1].number && result[0].hash !== result[1].hash)
    throw Error(`Base providers disagree about the ${tag} head`);
  return result;
}

/** false means a valid agreed payment is waiting for 600 confirmations. Unknown,
 * missing, unsupported or conflicting evidence throws. Only true permits the
 * caller to clear its journal; this helper never changes that journal itself. */
export async function checkBaseConfirmations({ providers, reviewed, txid }) {
  await sources(providers, reviewed, ['getTransactionReceipt']);
  if (!hash(txid)) throw Error('Invalid Base payment transaction ID');
  const before = await Promise.all(providers.map(provider => receiptIdentity(provider, reviewed, txid)));
  if (!same(before[0], before[1]) || before[0].outcome !== before[1].outcome) throw Error('Base providers disagree about the payment block');
  const latestHeads = await heads(providers, 'latest');
  // Pin inclusion throughout this attempt. Re-inclusion during head reads must
  // be assessed by another check, never combined with evidence for the old block.
  const after = await Promise.all(providers.map(provider => receiptIdentity(provider, reviewed, txid)));
  if (after.some((block, i) => !same(block, before[i])) || !same(after[0], after[1]))
    throw Error('Base payment inclusion changed while checking confirmations');
  for (const [i, provider] of providers.entries())
    if (!same(latestHeads[i], identity(await provider.getBlock(latestHeads[i].number))))
      throw Error('Base latest head changed while checking confirmations');
  const confirmations = Math.max(0, Math.min(...latestHeads.map(head => head.number - before[0].number + 1)));
  return { confirmed: confirmations >= BASE_PAYMENT_CONFIRMATIONS, confirmations,
    requiredConfirmations: BASE_PAYMENT_CONFIRMATIONS, txid, outcome: before[0].outcome,
    blockNumber: before[0].number, blockHash: before[0].hash, latestHeads };
}

/** Recovery without a known payment txid: both finalized views must be beyond
 * the existing expiry+1500 margin and still have the reviewed nonce. */
export async function checkBaseExpiredUnused({ providers, reviewed }) {
  await sources(providers, reviewed, ['send']);
  if (!uint(reviewed.expiry) || !uint(reviewed.nonce)) throw Error('Invalid saved Base approval');
  const vault = getAddress(reviewed.vault), finalizedHeads = await heads(providers);
  if (finalizedHeads.some(head => BigInt(head.number) <= BigInt(reviewed.expiry) + 1500n)) return false;
  const nonces = await Promise.all(providers.map(async (provider, i) => {
    // EIP-1898 ties this state read to the exact checked finalized block. Never
    // retry it at latest if a provider cannot support this form.
    const block = { blockHash: finalizedHeads[i].hash, requireCanonical: true };
    const code = await provider.send('eth_getCode', [vault, block]);
    if (typeof code !== 'string' || !/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) throw Error('Invalid Base finalized vault code');
    // A first withdrawal may expire before the vault contract is created. Only
    // positively verified absence of code at this pinned block implies nonce 0.
    if (code === '0x') return 0n;
    const output = await provider.send('eth_call', [{ to: vault, data: nonceInterface.encodeFunctionData('nonce') },
      block]);
    if (typeof output !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(output)) throw Error('Invalid Base finalized nonce');
    return nonceInterface.decodeFunctionResult('nonce', output)[0];
  }));
  for (const [i, provider] of providers.entries())
    if (!same(finalizedHeads[i], identity(await provider.getBlock(finalizedHeads[i].number))))
      throw Error('Base finalized inclusion changed during recovery');
  return nonces.every(nonce => nonce === BigInt(reviewed.nonce));
}
