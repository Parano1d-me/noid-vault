import assert from 'node:assert/strict';
import { Interface, Wallet, ZeroAddress } from 'ethers';
import { verifyWithdrawalOutcome } from '../independent-exit/core.mjs';

const vault = Wallet.createRandom().address, account = Wallet.createRandom().address, to = Wallet.createRandom().address;
const events = new Interface([
  'event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
  'event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount)',
]);
const log = (name, args) => ({ address: vault, ...events.encodeEventLog(events.getEvent(name), args) });
const receipt = { status: 1, to: vault, from: account, logs: [log('Withdrawn', [0, ZeroAddress, to, 100]), log('RelayFeePaid', [0, account, 0])] };
const provider = { getTransactionReceipt: async () => receipt };
const review = { mode: 'current', vault, account, asset: 'ETH', to, amount: '100', nonce: '0' };
const journal = { transactions: [{ hash: 'synthetic' }] };
await verifyWithdrawalOutcome(provider, review, journal);
await assert.rejects(verifyWithdrawalOutcome(provider, { ...review, to: Wallet.createRandom().address }, journal), /does not match/);
await assert.rejects(verifyWithdrawalOutcome(provider, { ...review, amount: '101' }, journal), /does not match/);
receipt.logs[1] = log('RelayFeePaid', [0, account, 1]);
await assert.rejects(verifyWithdrawalOutcome(provider, review, journal), /does not match/);
console.log('PASS reviewed receipt recipient, amount, and user-paid fee checks');
