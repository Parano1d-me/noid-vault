import assert from 'node:assert/strict';
import { checkLegacyFinality } from '../independent-exit/legacy-reimbursed.mjs';

const receipt = { blockNumber: 100, blockHash: '0xpayout' };
function rpc({ chainId = 8453n, height = 110, hash = '0xcommon', missing = false } = {}) {
  return {
    async getNetwork() { return { chainId }; },
    async getBlock(tag) {
      if (tag === 'finalized') return { number: height, hash: height === 100 ? '0xpayout' : hash };
      return missing ? null : { number: tag, hash: tag === 100 ? '0xpayout' : hash };
    },
  };
}
await checkLegacyFinality(rpc({ height: 110 }), rpc({ height: 115 }), receipt, receipt);
await checkLegacyFinality(rpc({ height: 100 }), rpc({ height: 115 }), receipt, receipt);
await assert.rejects(checkLegacyFinality(rpc(), rpc({ chainId: 1n }), receipt, receipt), /not Base/);
await assert.rejects(checkLegacyFinality(rpc(), rpc({ height: 99 }), receipt, receipt), /not finalized/);
await assert.rejects(checkLegacyFinality(rpc(), rpc(), receipt, { ...receipt, blockHash: '0xother' }), /disagree/);
await assert.rejects(checkLegacyFinality(rpc(), rpc({ hash: '0xdifferent' }), receipt, receipt), /disagree/);
await assert.rejects(checkLegacyFinality(rpc(), rpc({ missing: true }), receipt, receipt), /disagree/);
const equivocal = rpc();
equivocal.getBlock = async tag => tag === 'finalized' ? { number: 110, hash: '0xother' } : { number: tag, hash: '0xcommon' };
await assert.rejects(checkLegacyFinality(rpc(), equivocal, receipt, receipt), /disagree/);
await assert.rejects(checkLegacyFinality(rpc({ height: 100 }), rpc({ height: 100 }), { ...receipt, blockHash: '0xother' }, { ...receipt, blockHash: '0xother' }), /disagree/);
console.log('PASS legacy finality checks network, common finalized block, and receipt agreement');
