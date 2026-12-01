import assert from 'node:assert/strict';
import { Wallet } from 'ethers';
import { verifyLegacyPayment } from '../independent-exit/legacy-reimbursed.mjs';
const vault = Wallet.createRandom().address;
const txid = '0x' + '12'.repeat(32);
const provider = {
  getTransactionReceipt: async () => ({ status: 1, hash: txid, to: vault }),
  getTransaction: async () => ({ hash: '0x' + '34'.repeat(32), to: vault }),
};
await assert.rejects(verifyLegacyPayment(provider, { vault }, txid), /receipt does not match/);
console.log('PASS legacy receipt rejects a different transaction hash');
