// Test-only building blocks for vault-funded Base withdrawal requests.
// A separate submitter must advance the network fees and is paid the bound quote
// from vault ETH only when the final proof stage succeeds.
import fs from 'node:fs/promises';
import { Contract, Interface, ZeroAddress, formatEther, formatUnits, getAddress, hexlify, keccak256, parseUnits } from 'ethers';
import { prove } from '../src/prove.js';
import { feeDigest } from '../multichain/src/fee-intent.mjs';
import { baseMainnet } from '../multichain/phone/base-config.mjs';
import { buildBaseProofCalls } from '../multichain/phone/base-proof-plan.mjs';
import { inspectVault, expandPublicProof } from './core.mjs';
import { APPROVAL_BLOCKS, checkPayout } from './submitter-policy.mjs';
import { feeVault, isFeeMode } from './base-vaults.mjs';
import { shortAmount } from './amount-text.mjs';

const artifact = JSON.parse(await fs.readFile(new URL('./contracts.json', import.meta.url), 'utf8'));
const vaultAbi = ['function nonce() view returns(uint256)', 'function authority() view returns(bytes32)',
  'function parameters() view returns(bytes32)', 'function verifier() view returns(address)', 'function enabled(address) view returns(bool)'];

// Review APP-01: one bad provider must not set the vault counter or the expiry of an approval.
// Two providers may be a few blocks apart; more than this and the review is refused.
export const HEIGHT_SKEW = 60n;
export function sameVault(first, second) {
  if (first.vault !== second.vault || first.commitment !== second.commitment || first.nonce !== second.nonce || first.initialized !== second.initialized)
    throw Error('The two Base providers disagree about this vault. Nothing was approved; try again in a minute.');
}
// Expiry from the lower of the two block heights, so a far-future height cannot stretch it.
export function approvalExpiry(heights) {
  const [a, b] = heights.map(height => BigInt(height));
  if ((a > b ? a - b : b - a) > HEIGHT_SKEW) throw Error('The two Base providers disagree about the current block. Nothing was approved; try again in a minute.');
  return (a < b ? a : b) + APPROVAL_BLOCKS;
}
export function checkExpiryWindow(expiry, block, window = APPROVAL_BLOCKS) {
  if (BigInt(expiry) > BigInt(block) + window + HEIGHT_SKEW) throw Error('Withdrawal expiry out of range');
}
export const reviewHeights = (provider, witness) => Promise.all([provider.getBlockNumber(), (witness ?? provider).getBlockNumber()]);

// Why the vault cannot pay, in numbers the owner can act on; '' when it can. All values in the
// smallest unit (wei, USDC units). The withdrawal fee is always paid from vault ETH.
const eth = (value, round) => `${shortAmount(value, 18, round)} ETH`;
export function baseShortfall({ asset, eth: held, usdc, fee, value = 0n }) {
  const have = BigInt(held), cost = BigInt(fee), amount = BigInt(value), problems = [];
  if (have < cost || (asset === 'ETH' && have <= cost))
    problems.push(`Not enough ETH in the vault for the withdrawal fee. Fee: ${eth(cost, 'nearest')}. In vault: ${eth(have, 'down')}. ` +
      `Deposit at least ${eth(cost + (asset === 'ETH' ? amount : 0n) - have || 1n, 'up')} to this vault.`);
  else if (asset === 'ETH' && have < cost + amount)
    problems.push(`Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: ${eth(have - cost, 'down')}.`);
  if (asset === 'USDC' && BigInt(usdc) < amount)
    problems.push(`Amount is more than the vault holds. Maximum you can send now: ${shortAmount(usdc, 6, 'down')} USDC.`);
  return problems.join(' ');
}
// Max on the Send tab: all USDC, or all ETH after the quoted withdrawal fee. Never zero or less.
export function baseMax({ asset, eth: held, usdc, fee }) {
  if (!['ETH', 'USDC'].includes(asset)) throw Error('Unsupported asset for this vault');
  if (asset === 'ETH' ? BigInt(held) <= BigInt(fee) : BigInt(usdc) <= 0n)
    throw Error(baseShortfall({ asset, eth: held, usdc, fee }) || 'There is no USDC in this vault to send.');
  return asset === 'ETH' ? formatEther(BigInt(held) - BigInt(fee)) : formatUnits(usdc, 6);
}

export async function reviewReimbursed(state, provider, { asset, recipient, amount, submitter, feeWei, witness }) {
  if (!isFeeMode(state.mode) || !['ETH', 'USDC'].includes(asset)) throw Error('This fee mechanism requires a Base fee vault');
  const to = getAddress(recipient), relayer = getAddress(submitter);
  if (to === ZeroAddress || to === getAddress(state.vault) || relayer === ZeroAddress || relayer === getAddress(state.vault))
    throw Error('Invalid recipient or submitter');
  if (!/^(0|[1-9][0-9]*)$/.test(String(feeWei))) throw Error('Invalid quoted submission fee');
  const fee = BigInt(feeWei), value = parseUnits(amount, asset === 'ETH' ? 18 : 6);
  if (fee <= 0n || value <= 0n || fee >= 2n ** 256n || value >= 2n ** 256n) throw Error('Invalid amount or submission fee');
  if (BigInt(state.eth) < fee + (asset === 'ETH' ? value : 0n) || (asset === 'USDC' && BigInt(state.usdc) < value))
    throw Error(baseShortfall({ asset, eth: state.eth, usdc: state.usdc, fee, value }));
  const price = BigInt(await provider.send('eth_gasPrice', []));
  if (price <= 0n) throw Error('Base fee estimate unavailable');
  const lengths = state.initialized ? [10600,126900,126900,126900,126900,126900,57000] : [900,10600,126900,126900,126900,126900,126900,57000];
  const oracle = new Contract('0x420000000000000000000000000000000000000F',
    ['function getL1FeeUpperBound(uint256) view returns(uint256)'], provider);
  const dataFees = await Promise.all(lengths.map(length => oracle.getL1FeeUpperBound(length + 200)));
  const executionAllowance = 16000000n * BigInt(lengths.length) * price;
  const estimatedData = dataFees.reduce((sum, item) => sum + item, 0n);
  // A quote is untrusted. Refuse a fee far above this signer's own reading of network cost.
  if (fee > 2n * (executionAllowance + estimatedData)) throw Error('The quoted fee is far above the current network cost');
  // FeeReserveV2 pays the fee even when the recipient refuses the payout: refuse such a recipient now.
  if (state.mode === 'v2') await checkPayout(provider, { asset, to, vault: state.vault, amount: value });
  return { kind: 'reimbursed', mode: state.mode, vault: state.vault, commitment: state.commitment, nonce: state.nonce,
    asset, to, amount: String(value), relayer, feeWei: String(fee), expiry: String(approvalExpiry(await reviewHeights(provider, witness))),
    referenceExecutionWei: String(executionAllowance), referenceDataWei: String(estimatedData) };
}

export async function prepareReimbursed(root, provider, reviewed, { onProgress = () => {}, python = 'python' } = {}) {
  if (!isFeeMode(reviewed.mode)) throw Error('Invalid reviewed payment');
  const { config } = feeVault(reviewed.mode);
  const state = await inspectVault(root, provider, reviewed.mode);
  if (reviewed.kind !== 'reimbursed' || state.vault !== getAddress(reviewed.vault) || state.commitment !== reviewed.commitment ||
      state.nonce !== String(reviewed.nonce)) throw Error('Vault state changed since review');
  // Revalidate every user-facing field against the current balance.
  if (!['ETH', 'USDC'].includes(reviewed.asset) || !/^[1-9][0-9]*$/.test(String(reviewed.amount)) || !/^[1-9][0-9]*$/.test(String(reviewed.feeWei))) throw Error('Invalid reviewed payment');
  const amount = BigInt(reviewed.amount), fee = BigInt(reviewed.feeWei);
  if (amount >= 2n ** 256n || fee >= 2n ** 256n || BigInt(state.eth) < fee + (reviewed.asset === 'ETH' ? amount : 0n) ||
      (reviewed.asset === 'USDC' && BigInt(state.usdc) < amount)) throw Error('Vault balance changed');
  const recipient = getAddress(reviewed.to), relayer = getAddress(reviewed.relayer);
  if (recipient === ZeroAddress || recipient === state.vault || relayer === ZeroAddress || relayer === state.vault) throw Error('Invalid payment details');
  const [factoryCode, verifierCode, block] = await Promise.all([provider.getCode(config.factory), provider.getCode(config.verifier), provider.getBlockNumber()]);
  if (keccak256(factoryCode) !== config.factoryHash || keccak256(verifierCode) !== config.verifierHash ||
      BigInt(reviewed.expiry) < BigInt(block)) throw Error('Base contracts or withdrawal expiry changed');
  checkExpiryWindow(reviewed.expiry, block);
  if (reviewed.mode === 'v2') await checkPayout(provider, { asset: reviewed.asset, to: recipient, vault: state.vault, amount });
  if (state.initialized) {
    const vault = new Contract(state.vault, vaultAbi, provider);
    const [nonce, authority, parameters, verifier, usdc] = await Promise.all([vault.nonce(), vault.authority(), vault.parameters(), vault.verifier(), vault.enabled(baseMainnet.usdc)]);
    if (nonce !== BigInt(reviewed.nonce) || authority.toLowerCase() !== state.commitment.toLowerCase() || parameters !== baseMainnet.parameters ||
        getAddress(verifier) !== baseMainnet.verifier || !usdc) throw Error('Unexpected vault state');
  }
  const token = reviewed.asset === 'ETH' ? ZeroAddress : baseMainnet.usdc;
  const fields = { chainId: 8453, vault: state.vault, parameters: config.parameters, nonce: reviewed.nonce,
    asset: token, recipient, amount, expiry: reviewed.expiry, relayer, feeWei: fee, domain: config.feeDomain };
  const digest = feeDigest(fields);
  onProgress('Generating local proof');
  const wasm = await WebAssembly.compile(await fs.readFile(new URL('./prover.wasm', import.meta.url)));
  const packet = await prove(new Uint8Array(root), state.domain, digest.request.slice(2), wasm, digest.context.slice(2));
  if (hexlify(Uint8Array.from(packet.meta.authority_commitment)) !== state.commitment) throw Error('Proof authority changed');
  const fixture = await expandPublicProof(packet, { python, onProgress });
  const checker = new Contract(baseMainnet.verifier, artifact.VVerifier.abi, provider);
  onProgress('Checking proof against Base contracts');
  const calls = await buildBaseProofCalls({ vault: state.vault, owner: state.commitment,
    payment: [token, recipient, amount, reviewed.expiry, relayer, fee], nonce: reviewed.nonce, ...digest, fixture,
    factoryInterface: new Interface(artifact.ReserveFactory.abi), vaultInterface: new Interface(artifact.ReserveVault.abi),
    checker, initialized: state.initialized, expectedFeeWei: fee, config });
  return { version: 1, chainId: 8453, reviewed, request: digest.request, context: digest.context, calls };
}

export { verifyReimbursedReceipt } from './receipts.mjs';
