// The wallet's receipt check asks two Base providers. No network: fetch is replaced.
import assert from 'node:assert/strict';
import { AbiCoder, Interface, ZeroAddress, zeroPadValue, toBeHex } from 'ethers';
import { verifyBaseReceipt } from '../multichain/phone/base-receipt.mjs';

const vault = '0x' + '11'.repeat(20), to = '0x' + '22'.repeat(20), relayer = '0x' + '33'.repeat(20), usdc = '0x' + '44'.repeat(20);
const signature = '0x' + 'aa'.repeat(32), blockHash = '0x' + 'bb'.repeat(32);
const events = new Interface([
  'event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
  'event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount)',
]);
const topic = value => zeroPadValue(value, 32), abi = AbiCoder.defaultAbiCoder();
const receipt = { status: '0x1', transactionHash: signature, to: vault, from: relayer, blockNumber: '0x64', blockHash, logs: [
  { address: vault, topics: [events.getEvent('Withdrawn').topicHash, topic(toBeHex(7)), topic(ZeroAddress), topic(to)], data: abi.encode(['uint256'], [1000n]) },
  { address: vault, topics: [events.getEvent('RelayFeePaid').topicHash, topic(toBeHex(7)), topic(relayer)], data: abi.encode(['uint256'], [50n]) },
] };
const expected = { asset: 'ETH', vault, to, amount: '1000', relayer, feeWei: '50', nonce: '7', signature };

let second, calls;
globalThis.fetch = async (url, options) => {
  const { method } = JSON.parse(options.body), witness = url !== 'https://mainnet.base.org';
  calls.push((witness ? 'witness:' : 'primary:') + method);
  if (witness) {
    if (second === 'down') throw Error('unreachable');
    assert.equal(method, 'eth_getTransactionReceipt');
    return { ok: true, json: async () => ({ result: second }) };
  }
  const result = { eth_chainId: '0x2105', eth_getTransactionReceipt: receipt, eth_getBlockByNumber: { hash: blockHash, number: '0x64' } }[method];
  return { ok: true, json: async () => ({ result }) };
};
async function check(value) { second = value; calls = []; return verifyBaseReceipt(expected, usdc); }

assert.equal((await check(receipt)).witnessed, true);
assert(calls.includes('witness:eth_getTransactionReceipt'));
assert.equal((await check(null)).witnessed, false);          // second provider does not know it yet
assert.equal((await check('down')).witnessed, false);        // second provider unreachable
await assert.rejects(check({ ...receipt, blockHash: '0x' + 'cc'.repeat(32) }), /providers disagree/);
await assert.rejects(check({ ...receipt, status: '0x0' }), /providers disagree/);
console.log('PASS wallet receipt check: agreement is marked, an unreachable second provider is tolerated, disagreement is refused');
