import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {formatEther} from 'ethers';
import {networks} from '../src/networks.mjs';

const read=n=>JSON.parse(readFileSync('evidence/'+n+'.json'));
const samples=read('network-snapshot');
const rows=[];
for(const chain of ['ethereum','arbitrum','base','bsc']){
  for(const profile of ['v1','v2']){
    const doc=read(chain+'-'+profile);
    assert.equal(doc.passed,true);assert.equal(doc.forkHash,samples.networks[chain].hash);
    const expected=profile==='v2'?networks[chain].assets:networks[chain].assets.slice(0,1);
    assert.deepEqual(doc.assets.map(a=>a.asset),expected.map(a=>a.symbol));
    for(const [i,a] of doc.assets.entries()){
      assert.equal(a.receipts.length,7);
      assert.equal(new Set(a.receipts.map(r=>r.hash)).size,7);
      assert.equal(a.receipts.reduce((n,r)=>n+BigInt(r.gas),0n),BigInt(a.gas));
      assert.equal(BigInt(a.nonceAfter),BigInt(a.nonceBefore)+1n);
      assert.equal(BigInt(a.paid),BigInt(a.deposited)/2n);
      assert(a.checks.includes('replay rejected'));
      if(profile==='v2') assert(a.checks.includes('NR1 restore and phone WASM proof'));
      const peak=Math.max(...a.receipts.map(r=>Number(r.gas)));
      assert(peak<=16777216 && peak<=samples.networks[chain].blockGasLimit);
      const execution=BigInt(a.executionFeeAtSampleWei), data=BigInt(a.l1DataFeeEstimateWei??0);
      rows.push({chain,profile,asset:expected[i].symbol,totalGas:a.gas,peakGas:peak,
        payloadBytes:a.receipts.reduce((sum,r)=>sum+r.bytes,0),feeCurrency:networks[chain].gas,
        sampleFee:formatEther(execution+data),executionAtDoubleGasPriceWithDataHeldFixed:formatEther(2n*execution+data)});
    }
  }
}
const sol=['mainnet','devnet'].map(profile=>read('sol-'+profile+'-vm'));
for(const s of sol){
  assert.equal(s.passed,true);assert.equal(s.assets.length,3);
  assert(s.authorization.includes('NR1'));
  for(const [i,a] of s.assets.entries()){
    assert(a.maxV1Bytes<=4096 && a.maxComputeUnits<=1400000);
    assert(a.payoutUnits<a.depositUnits && a.nonceAfter===i+1 && a.replayRejected);
    if(i>0) assert(a.invalidDestinationRollbackAndRetry);
  }
}
const units=readFileSync('evidence/unit.tap','utf8');
assert.match(units,/# fail 0\b/);
const result={generated:new Date().toISOString(),evmBaselinePayouts:4,evmV2Payouts:13,
  solanaMainnetProfileVmPayouts:3,solanaDevnetProfileVmPayouts:3,productionAssetCasesInSimulation:16,
  evmFeeModel:'Pinned per-chain gas price times fork execution gas plus separately quoted L2 data charge. Sensitivity doubles the execution gas price only.',
  evm:rows,solana:sol.map(s=>({profile:s.profile,elfSha256:s.elfSha256,assets:s.assets}))};
writeFileSync('evidence/acceptance.json',JSON.stringify(result,null,2)+'\n');
console.log('Verified 4 reference EVM payouts, 13 v2 EVM payouts, 6 Solana VM payouts and the unit test report.');
