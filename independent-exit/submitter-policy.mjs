// Rules that keep the withdrawal fee on the user and off the submitter's own wallet.
// Submitter side: what a withdrawal costs to submit, the smallest fee it accepts, and
// which recipients it serves. Signer side: which submitter and which fee it will sign for.
// Background: private Base fee review of 14 Nov 2026 (R1, R3, R4).
import { Contract, getAddress } from 'ethers';
import { baseMainnet } from '../multichain/phone/base-config.mjs';

const ORACLE = '0x420000000000000000000000000000000000000F';
// Gas for the seven calls of one proof: 71.1M to 71.7M measured on a Base fork, plus headroom.
export const PROOF_GAS = 76000000n;
// Gas for creating a vault that does not exist yet: about 0.94M measured.
export const CREATE_GAS = 1000000n;
// Calldata bytes of the seven proof calls and of the create call, used for quotes.
export const PROOF_BYTES = [10600, 126900, 126900, 126900, 126900, 126900, 57000];
export const CREATE_BYTES = 900;
// ponytail: fixed gas budget instead of per-stage estimates; re-measure if the verifier or proof size changes.
// FeeReserveV2 (SVC-01) costs at most ~102k more in its final stage (a recipient may burn its 100k
// payout gas plus the 2300 stipend). That fits in the ~4M between the measured 71.7M and PROOF_GAS.
// Approval lifetimes in Base blocks. Base makes a block every 0.2 seconds (measured over
// three days, 14 November 2026), not every 2: 9000 blocks is 30 minutes. A legacy exit's fee
// proof runs after the payment and gets 70 minutes.
export const APPROVAL_BLOCKS = 9000n, LEGACY_FEE_BLOCKS = 21000n;
// The submitter starts only when this many blocks (5 minutes) remain. An approval that runs
// out halfway leaves the stages already sent as the submitter's loss.
export const MIN_BLOCKS_LEFT = 1500n;

export const callBytes = calls => calls.map(call => (call.data.length - 2) / 2);

// Gas the submitter budgets for a call sequence, and the Base data fee it expects for it.
// `bytes` lists the calldata size of every call it will send: 7 per proof, plus 1 for a create.
export function submissionGas(bytes) {
  if (!Array.isArray(bytes) || ![7, 8, 14, 15].includes(bytes.length)) throw Error('Invalid submission cost request');
  return BigInt(Math.floor(bytes.length / 7)) * PROOF_GAS + (bytes.length % 7 ? CREATE_GAS : 0n);
}
export async function dataFeeWei(provider, bytes) {
  const oracle = new Contract(ORACLE, ['function getL1FeeUpperBound(uint256) view returns(uint256)'], provider);
  const data = await Promise.all(bytes.map(size => oracle.getL1FeeUpperBound(size + 200)));
  return data.reduce((sum, item) => sum + item, 0n);
}
// What the submitter expects to pay at most: execution gas at this fee cap plus the data fee.
export async function submissionCostWei(provider, bytes, gasPrice) {
  if (BigInt(gasPrice) <= 0n) throw Error('Invalid submission cost request');
  return submissionGas(bytes) * BigInt(gasPrice) + await dataFeeWei(provider, bytes);
}
// The highest fee cap per gas that the user's approved fee still pays for. A stage is never
// signed above it, so re-pricing a stuck stage cannot move cost from the user to the submitter.
export async function feeCeiling(provider, bytes, feeWei) {
  return (BigInt(feeWei) - await dataFeeWei(provider, bytes)) / submissionGas(bytes);
}
// The submitter refuses anything below cost plus 10%. Its quotes add 25%, so a small
// price move between quote and submission does not turn a fair fee into a refusal.
export const minimumFeeWei = cost => cost * 110n / 100n;
export const quoteFeeWei = cost => cost * 125n / 100n;

async function usdcBlocked(provider, to, vault) {
  const usdc = new Contract(baseMainnet.usdc, ['function isBlacklisted(address) view returns(bool)', 'function paused() view returns(bool)'], provider);
  const [recipientBlocked, vaultBlocked, paused] = await Promise.all([usdc.isBlacklisted(to), usdc.isBlacklisted(vault), usdc.paused()]);
  return recipientBlocked || vaultBlocked || paused;
}
// FeeReserve (v1) vault: a payout that reverts in the last stage costs the submitter all earlier
// stages and earns no fee. Refuse the known ways to make it revert before spending anything.
export async function checkRecipient(provider, { asset, to, vault }) {
  if (asset === 'ETH') {
    if (await provider.getCode(to) !== '0x') throw Error('Recipient is a contract. This submitter only pays ETH to plain addresses.');
    return;
  }
  if (await usdcBlocked(provider, to, vault)) throw Error('USDC cannot be transferred for this withdrawal');
}

// FeeReserveV2 vault: the fee is paid even when the recipient refuses the payout, so this check
// protects the user, not the submitter. The app runs it before the NOID proof is made, the
// submitter before its first stage. ETH: the call the vault makes, from the vault, with the gas
// the vault gives the recipient (100k plus the 2300 stipend) on top of the 21000 base cost.
export const PAYOUT_CALL_GAS = 21000n + 100000n + 2300n;
export const PAYOUT_REFUSED = { ETH: 'This recipient cannot receive ETH from your vault. Choose another address.',
  USDC: 'USDC transfers to this recipient (or from your vault) are blocked right now.',
  UNCHECKED: 'The recipient could not be checked right now. Nothing was sent. Try again in a minute.' };
// ethers reports every JSON-RPC error of an eth_call as CALL_EXCEPTION, also a node that is down or
// rate limited. Only an execution failure (revert, out of gas, bad opcode) means the recipient refuses.
const EXECUTION_FAILED = /revert|out of gas|outofgas|invalid opcode|invalidfejump|stack (?:under|over)flow/i;
export const payoutReverted = error => error?.code === 'CALL_EXCEPTION' &&
  EXECUTION_FAILED.test(String(error.info?.error?.message ?? error.shortMessage ?? error.message ?? ''));
// Any other failure refuses too, as 'could not check': the payout is never assumed to work.
export async function checkPayout(provider, { asset, to, vault, amount }) {
  let blocked;
  try {
    if (asset === 'ETH') await provider.call({ from: vault, to, value: BigInt(amount), gasLimit: PAYOUT_CALL_GAS });
    else blocked = await usdcBlocked(provider, to, vault);
  } catch (error) {
    throw Error(asset === 'ETH' && payoutReverted(error) ? PAYOUT_REFUSED.ETH : PAYOUT_REFUSED.UNCHECKED);
  }
  if (blocked) throw Error(PAYOUT_REFUSED.USDC);
}

// Signer side. The quote comes from a network service and is not trusted: the submitter
// it names must be one this signer already knows. (The fee itself is capped in
// reviewReimbursed and reviewLegacyReimbursed, against the signer's own cost reading.)
export function checkSubmitter(relayer, allowedSubmitters) {
  if (!allowedSubmitters.map(address => getAddress(address)).includes(getAddress(relayer)))
    throw Error('The quote names a submitter this signer does not know');
}
