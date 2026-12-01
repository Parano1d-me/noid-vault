import assert from 'node:assert/strict';
import {test} from 'node:test';
import {networks} from '../src/networks.mjs';
import {parseAmount,displayAmount} from '../src/amounts.mjs';

for(const [chain,registry] of Object.entries(networks)){
  for(const {symbol,decimals} of registry.assets){
    test(chain+' '+symbol+' preserves one smallest unit through phone input and display',()=>{
      const smallest='0.'+'0'.repeat(decimals-1)+'1';
      assert.equal(parseAmount(chain,symbol,smallest),1n);
      assert.equal(displayAmount(chain,symbol,1n),smallest);
      assert.equal(parseAmount(chain,symbol,'1'),10n**BigInt(decimals));
      assert.throws(()=>parseAmount(chain,symbol,smallest+'1'));
    });
  }
}
test('ambiguous symbols and invalid amounts remain distinguishable',()=>{
  assert.throws(()=>parseAmount('arbitrum','USDT','1'));
  for(const invalid of ['1e3','-1','+1','0','0.000000',' 1','1,000','',1]) assert.throws(()=>parseAmount('base','USDC',invalid));
  const solMax=2n**64n-1n;
  assert.equal(parseAmount('solana','SOL',displayAmount('solana','SOL',solMax)),solMax);
  assert.throws(()=>parseAmount('solana','SOL',displayAmount('solana','SOL',solMax+1n)));
});
