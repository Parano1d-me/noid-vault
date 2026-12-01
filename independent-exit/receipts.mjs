// Receipt checks shared by the signer and the submitter. Kept free of prover and
// file imports so a server process can load them.
import { Contract, Interface, ZeroAddress, getAddress } from 'ethers';
import { baseMainnet } from '../multichain/phone/base-config.mjs';
import { legacyVaultInterface } from '../multichain/phone/base-legacy.mjs';

// FeeReserveV2 ('v2'): the payout may fail without reverting. Then PayoutFailed replaces Withdrawn,
// the fee is still paid and the amount stays in the vault. Returns the receipt and its outcome:
// 'paid', or 'payoutFailed' (v2 only). Anything else does not match and throws.
export async function verifyReimbursedReceipt(provider, reviewed, txid) {
  const receipt = await provider.getTransactionReceipt(txid);
  if (!receipt || receipt.status !== 1 || getAddress(receipt.to) !== getAddress(reviewed.vault) ||
      getAddress(receipt.from) !== getAddress(reviewed.relayer)) throw Error('Submission receipt does not match the review');
  const block = await provider.getBlock(receipt.blockNumber);
  if (!block || block.hash !== receipt.blockHash) throw Error('Submission receipt is not canonical');
  const events = new Interface(['event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
    'event PayoutFailed(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
    'event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount)']);
  const logs = receipt.logs.filter(log => getAddress(log.address) === getAddress(reviewed.vault))
    .map(log => { try { return events.parseLog(log); } catch { return null; } }).filter(Boolean);
  const payouts = logs.filter(event => event.name === 'Withdrawn' || (reviewed.mode === 'v2' && event.name === 'PayoutFailed'));
  const withdrawal = payouts.length === 1 ? payouts[0] : undefined, fee = logs.find(event => event.name === 'RelayFeePaid');
  const asset = reviewed.asset === 'ETH' ? ZeroAddress : baseMainnet.usdc;
  if (!withdrawal || !fee || withdrawal.args.withdrawalNonce !== BigInt(reviewed.nonce) ||
      getAddress(withdrawal.args.asset) !== getAddress(asset) || getAddress(withdrawal.args.recipient) !== getAddress(reviewed.to) ||
      withdrawal.args.amount !== BigInt(reviewed.amount) || fee.args.withdrawalNonce !== BigInt(reviewed.nonce) ||
      getAddress(fee.args.relayer) !== getAddress(reviewed.relayer) || fee.args.weiAmount !== BigInt(reviewed.feeWei))
    throw Error('Receipt does not match the approved payment and fee');
  return { receipt, outcome: withdrawal.name === 'Withdrawn' ? 'paid' : 'payoutFailed' };
}

// Legacy vault has no event. Check the final call, canonical receipt and nonce.
// `expectedData` is the exact final proof call that was prepared for this payment. The proof
// inside it is bound to the vault counter, so matching it ties the receipt to that one payment.
export async function verifyLegacyPayment(provider, payment, txid, expectedData) {
  const [receipt, tx] = await Promise.all([provider.getTransactionReceipt(txid), provider.getTransaction(txid)]);
  if (!receipt || receipt.status !== 1 || !tx || receipt.hash !== txid || tx.hash !== txid || getAddress(receipt.to) !== getAddress(payment.vault) ||
      getAddress(tx.to) !== getAddress(payment.vault)) throw Error('Legacy payment receipt does not match');
  const block = await provider.getBlock(receipt.blockNumber);
  if (!block || block.hash !== receipt.blockHash) throw Error('Legacy payment receipt is not canonical');
  const decoded = legacyVaultInterface.decodeFunctionData('authorize', tx.data);
  if (getAddress(decoded.recipient) !== getAddress(payment.to) || decoded.amount !== BigInt(payment.amount) ||
      decoded.expiry !== BigInt(payment.expiry) || decoded.queries.length !== 4 ||
      (expectedData !== undefined && tx.data.toLowerCase() !== String(expectedData).toLowerCase())) throw Error('Legacy payment differs from approval');
  const vault = new Contract(payment.vault, legacyVaultInterface, provider);
  if (await vault.nonce() <= BigInt(payment.nonce)) throw Error('Legacy vault counter did not advance');
  return receipt;
}
