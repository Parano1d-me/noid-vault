// Development-only legacy vault payout followed by a separately authorized fee.
// The two proofs must be journaled before either is released to a submitter.
import fs from 'node:fs/promises';
import { Contract, ZeroAddress, getAddress, hexlify, keccak256, parseUnits } from 'ethers';
import { prove } from '../src/prove.js';
import { baseMainnet } from '../multichain/phone/base-config.mjs';
import { legacyBaseDigest, legacyProofCalls, legacyVaultInterface } from '../multichain/phone/base-legacy.mjs';
import { inspectVault, expandPublicProof } from './core.mjs';
import { APPROVAL_BLOCKS, LEGACY_FEE_BLOCKS } from './submitter-policy.mjs';
import { approvalExpiry, checkExpiryWindow, reviewHeights } from './reimbursed.mjs';

const artifact = JSON.parse(await fs.readFile(new URL('./contracts.json', import.meta.url), 'utf8'));
const deployment = JSON.parse(await fs.readFile(new URL('../multichain/phone/legacy-base-deployment.json', import.meta.url), 'utf8'));

export async function reviewLegacyReimbursed(state, provider, { recipient, amount, submitter, feeWei, witness }) {
  if (state.mode !== 'legacy') throw Error('Choose the legacy Base vault');
  const to = getAddress(recipient), relayer = getAddress(submitter);
  if (to === ZeroAddress || to === state.vault || relayer === ZeroAddress || relayer === state.vault)
    throw Error('Invalid recipient or submitter');
  if (!/^[1-9][0-9]*$/.test(String(feeWei))) throw Error('Invalid quoted submission fee');
  const fee = BigInt(feeWei), value = parseUnits(amount, 18);
  if (value <= 0n || value >= 2n ** 256n || fee >= 2n ** 256n || value + fee > BigInt(state.eth))
    throw Error('Legacy vault ETH must cover the payment and quoted fee');
  // The lower of the two providers' heights (review APP-01).
  const block = approvalExpiry(await reviewHeights(provider, witness)) - APPROVAL_BLOCKS;
  const price = BigInt(await provider.send('eth_gasPrice', []));
  if (price <= 0n) throw Error('Base fee estimate unavailable');
  const single = [10600,126900,126900,126900,126900,126900,57000];
  const lengths = [...(state.initialized ? [] : [900]), ...single, ...single];
  const oracle = new Contract('0x420000000000000000000000000000000000000F',
    ['function getL1FeeUpperBound(uint256) view returns(uint256)'], provider);
  const fees = await Promise.all(lengths.map(length => oracle.getL1FeeUpperBound(length + 200)));
  // A quote is untrusted. Refuse a fee far above this signer's own reading of network cost.
  if (fee > 2n * (16000000n * BigInt(lengths.length) * price + fees.reduce((sum, item) => sum + item, 0n)))
    throw Error('The quoted fee is far above the current network cost');
  return { kind: 'legacy-reimbursed', mode: 'legacy', vault: state.vault, commitment: state.commitment, nonce: state.nonce,
    asset: 'ETH', to, amount: String(value), relayer, feeWei: String(fee), expiry: String(block + APPROVAL_BLOCKS),
    feeExpiry: String(block + LEGACY_FEE_BLOCKS), referenceExecutionWei: String(16000000n * BigInt(lengths.length) * price),
    referenceDataWei: String(fees.reduce((sum, item) => sum + item, 0n)) };
}

export async function prepareLegacyReimbursed(root, provider, reviewed, { python = 'python', onProgress = () => {} } = {}) {
  const state = await inspectVault(root, provider, 'legacy');
  if (reviewed.kind !== 'legacy-reimbursed' || state.vault !== getAddress(reviewed.vault) ||
      state.commitment !== reviewed.commitment || state.nonce !== String(reviewed.nonce)) throw Error('Legacy vault changed since review');
  const to = getAddress(reviewed.to), relayer = getAddress(reviewed.relayer);
  if (to === ZeroAddress || to === state.vault || relayer === ZeroAddress || relayer === state.vault ||
      !/^[1-9][0-9]*$/.test(String(reviewed.amount)) || !/^[1-9][0-9]*$/.test(String(reviewed.feeWei))) throw Error('Invalid legacy payment');
  const amount = BigInt(reviewed.amount), fee = BigInt(reviewed.feeWei), nonce = BigInt(reviewed.nonce);
  if (amount >= 2n ** 256n || fee >= 2n ** 256n || amount + fee > BigInt(state.eth)) throw Error('Legacy vault balance changed');
  const [factoryCode, verifierCode, block] = await Promise.all([provider.getCode(deployment.factory.address), provider.getCode(deployment.verifier.address), provider.getBlockNumber()]);
  if (keccak256(factoryCode) !== deployment.factory.hash || keccak256(verifierCode) !== deployment.verifier.hash ||
      BigInt(reviewed.expiry) < BigInt(block) || BigInt(reviewed.feeExpiry) <= BigInt(reviewed.expiry)) throw Error('Legacy contracts or expiry changed');
  checkExpiryWindow(reviewed.expiry, block);
  checkExpiryWindow(reviewed.feeExpiry, block, LEGACY_FEE_BLOCKS);
  if (state.initialized) {
    const vault = new Contract(state.vault, legacyVaultInterface, provider);
    const [counter, authority, parameters, verifier] = await Promise.all([vault.nonce(), vault.authority(), vault.parameters(), vault.verifier()]);
    if (counter !== nonce || authority.toLowerCase() !== state.commitment.toLowerCase() || parameters !== deployment.parameters || getAddress(verifier) !== deployment.verifier.address)
      throw Error('Unexpected legacy vault state');
  }
  const wasm = await WebAssembly.compile(await fs.readFile(new URL('./prover.wasm', import.meta.url)));
  const checker = new Contract(baseMainnet.verifier, artifact.VVerifier.abi, provider);
  async function makeProof(label, payment, initialized) {
    onProgress(`Generating ${label} proof locally`);
    const digest = legacyBaseDigest(payment);
    const packet = await prove(new Uint8Array(root), state.domain, digest.request.slice(2), wasm, digest.context.slice(2));
    if (hexlify(Uint8Array.from(packet.meta.authority_commitment)) !== state.commitment) throw Error('Legacy proof authority changed');
    const fixture = await expandPublicProof(packet, { python, onProgress });
    return { payment, ...digest, calls: await legacyProofCalls({ reviewed: payment, fixture, checker, initialized }) };
  }
  const common = { vault: state.vault, commitment: state.commitment };
  const payout = await makeProof('payout', { ...common, to, amount: String(amount), nonce: String(nonce), expiry: String(reviewed.expiry) }, state.initialized);
  const reimbursement = await makeProof('fee', { ...common, to: relayer, amount: String(fee), nonce: String(nonce + 1n), expiry: String(reviewed.feeExpiry) }, true);
  return { version: 1, chainId: 8453, reviewed, payout, reimbursement };
}

import { verifyLegacyPayment } from './receipts.mjs';
export { verifyLegacyPayment };

// The submitter receives the payout proof and the fee proof together. The fee proof is
// only valid at the vault counter after the payout, so the contract itself keeps the fee
// behind the payout. Holding it back in the signer protected nobody and let any user
// leave the submitter unpaid (BASE-FEE-REVIEW-2026-11-14.md, R2).
export function legacyForSubmitter(prepared) {
  const review = prepared?.reviewed, payout = prepared?.payout?.payment, fee = prepared?.reimbursement?.payment;
  if (prepared?.version !== 1 || prepared.chainId !== 8453 || review?.kind !== 'legacy-reimbursed' || !payout || !fee ||
      payout.vault !== review.vault || fee.vault !== review.vault || payout.commitment !== review.commitment || fee.commitment !== review.commitment ||
      getAddress(payout.to) !== getAddress(review.to) || getAddress(fee.to) !== getAddress(review.relayer) ||
      BigInt(payout.amount) !== BigInt(review.amount) || BigInt(fee.amount) !== BigInt(review.feeWei) ||
      BigInt(payout.nonce) !== BigInt(review.nonce) || BigInt(fee.nonce) !== BigInt(review.nonce) + 1n ||
      BigInt(payout.expiry) !== BigInt(review.expiry) || BigInt(fee.expiry) !== BigInt(review.feeExpiry))
    throw Error('Legacy proofs differ from the reviewed payment');
  return { version: 1, chainId: 8453, reviewed: review, payout: prepared.payout, reimbursement: prepared.reimbursement };
}

// Agreement at a common finalized height detects inconsistent RPC views. It
// does not prove that the two endpoints have independent operators.
export async function checkLegacyFinality(primary, witness, one, two) {
  const [networkOne, networkTwo, finalOne, finalTwo] = await Promise.all([
    primary.getNetwork(), witness.getNetwork(), primary.getBlock('finalized'), witness.getBlock('finalized'),
  ]);
  if (networkOne.chainId !== 8453n || networkTwo.chainId !== 8453n) throw Error('Legacy RPC is not Base mainnet');
  if (!one || !two || one.blockHash !== two.blockHash || one.blockNumber !== two.blockNumber)
    throw Error('Base RPCs disagree about the legacy receipt');
  if (!finalOne || !finalTwo || finalOne.number < one.blockNumber || finalTwo.number < two.blockNumber)
    throw Error('Legacy payout is not finalized on both RPCs');
  const commonHeight = Math.min(finalOne.number, finalTwo.number);
  const [commonOne, commonTwo] = await Promise.all([primary.getBlock(commonHeight), witness.getBlock(commonHeight)]);
  if (!finalOne.hash || !finalTwo.hash || !commonOne?.hash || !commonTwo?.hash || commonOne.number !== commonHeight || commonTwo.number !== commonHeight ||
      commonOne.hash !== commonTwo.hash || (finalOne.number === commonHeight && finalOne.hash !== commonOne.hash) ||
      (finalTwo.number === commonHeight && finalTwo.hash !== commonTwo.hash) || (commonHeight === one.blockNumber && commonOne.hash !== one.blockHash))
    throw Error('Base RPCs disagree about the finalized chain');
}

// The signer's own check that a legacy payment is in a finalized block on two RPCs.
export async function verifyLegacyFinal(primary, witness, payment, txid, expectedData) {
  if (!primary || !witness || primary === witness) throw Error('Two separately configured Base RPCs are required');
  const [one, two] = await Promise.all([verifyLegacyPayment(primary, payment, txid, expectedData), verifyLegacyPayment(witness, payment, txid, expectedData)]);
  await checkLegacyFinality(primary, witness, one, two);
}
