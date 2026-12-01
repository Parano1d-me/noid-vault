import { Interface, ZeroAddress, getAddress } from 'ethers';

const events = new Interface([
  'event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
  'event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount)',
]);
const endpoint = 'https://mainnet.base.org';
// A second Base provider, run by a different operator than the first. A provider that is
// faulty or lying about a withdrawal is caught when the two do not tell the same story.
const witness = 'https://base-rpc.publicnode.com';

async function rpc(method, params, url = endpoint) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error('Independent Base verification is unavailable.');
  const data = await response.json();
  if (data.error || data.result === undefined) throw Error('Independent Base verification failed.');
  return data.result;
}

export async function verifyBaseReceipt(expected, usdc) {
  if (!['ETH', 'USDC'].includes(expected.asset)) throw Error('Unexpected Base asset.');
  if (await rpc('eth_chainId', []) !== '0x2105') throw Error('Unexpected Base network.');
  const receipt = await rpc('eth_getTransactionReceipt', [expected.signature]);
  if (!receipt || receipt.status !== '0x1' || receipt.transactionHash?.toLowerCase() !== expected.signature.toLowerCase() ||
      !receipt.to || !receipt.from || !Array.isArray(receipt.logs) ||
      getAddress(receipt.to) !== getAddress(expected.vault) ||
      getAddress(receipt.from) !== getAddress(expected.relayer)) {
    throw Error('Base has not confirmed this withdrawal.');
  }
  const parsed = receipt.logs.filter(log => getAddress(log.address) === getAddress(expected.vault))
    .map(log => { try { return events.parseLog(log); } catch { return null; } }).filter(Boolean);
  const withdrawal = parsed.find(event => event.name === 'Withdrawn');
  const fee = parsed.find(event => event.name === 'RelayFeePaid');
  const asset = expected.asset === 'ETH' ? ZeroAddress : usdc;
  if (!withdrawal || !fee || getAddress(withdrawal.args.asset) !== getAddress(asset) ||
      getAddress(withdrawal.args.recipient) !== getAddress(expected.to) ||
      withdrawal.args.amount !== BigInt(expected.amount) ||
      getAddress(fee.args.relayer) !== getAddress(expected.relayer) ||
      fee.args.weiAmount !== BigInt(expected.feeWei) ||
      fee.args.withdrawalNonce !== withdrawal.args.withdrawalNonce ||
      (expected.nonce !== undefined && withdrawal.args.withdrawalNonce !== BigInt(expected.nonce))) {
    throw Error('The Base receipt does not match the approved withdrawal.');
  }
  const [block, finalized] = await Promise.all([
    rpc('eth_getBlockByNumber', [receipt.blockNumber, false]),
    rpc('eth_getBlockByNumber', ['finalized', false]),
  ]);
  if (!block || block.hash.toLowerCase() !== receipt.blockHash.toLowerCase()) {
    throw Error('The Base receipt is no longer in the canonical chain.');
  }
  // The second provider must show the same outcome in the same block. If it cannot be reached,
  // or does not know the transaction yet, the receipt stands on the first provider alone and is
  // marked as not witnessed; the wallet checks again later.
  const other = await rpc('eth_getTransactionReceipt', [expected.signature], witness).catch(() => null);
  if (other && (other.status !== receipt.status || other.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase()))
    throw Error('Two Base providers disagree about this withdrawal. It is not confirmed.');
  return {
    witnessed: Boolean(other),
    canonical: true,
    finalized: Boolean(finalized && BigInt(finalized.number) >= BigInt(receipt.blockNumber)),
    block: Number(BigInt(receipt.blockNumber)),
    blockHash: receipt.blockHash,
  };
}
