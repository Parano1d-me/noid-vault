import {test} from 'node:test';
import assert from 'node:assert/strict';
import {getAddress,ZeroAddress} from 'ethers';
import {networks} from '../src/networks.mjs';
import {authorityDomain,digest} from '../src/intent.mjs';
test('all requested assets appear exactly once per network',()=>{
  const wanted={ethereum:['ETH','USDC','USDT'],arbitrum:['ETH','USDC','USDT0'],base:['ETH','USDC','USDT'],bsc:['BNB','ETH','USDC','USDT'],solana:['SOL','USDC','USDT']};
  for(const [key,net] of Object.entries(networks)){
    assert.deepEqual(net.assets.map(a=>a.symbol),wanted[key]);
    assert.equal(net.assets.filter(a=>a.type==='native').length,1);
    assert.equal(net.assets[0].symbol,net.gas);
    if(key!=='solana')for(const asset of net.assets.slice(1))assert.ok(getAddress(asset.address));
    assert.equal(new Set(net.assets.slice(1).map(a=>a.address)).size,net.assets.length-1);
  }
});
const addr=n=>'0x'+n.repeat(40);
const intent={chainId:1,vault:addr('1'),parameters:'0x'+'01'.repeat(32),nonce:0n,asset:ZeroAddress,recipient:addr('2'),amount:10n**18n,expiry:999n};
for(const [field,value] of Object.entries({...intent,chainId:8453,vault:addr('3'),parameters:'0x'+'02'.repeat(32),nonce:1,asset:addr('4'),recipient:addr('5'),amount:7,expiry:1000})){
  test('proof binds '+field,()=>{
    const a=digest(intent),b=digest({...intent,[field]:value});
    assert.notEqual(a.request,b.request); assert.notEqual(a.context,b.context);
  });
}
test('distinct authority branches across chain and version',()=>{
  const domains=Object.values(networks).filter(n=>typeof n.id==='number').flatMap(n=>[authorityDomain(n.id,true),authorityDomain(n.id)]);
  assert.equal(new Set(domains).size,8);
});
test('invalid payouts cannot be reviewed',()=>{
  for(const v of [{amount:0},{amount:-1},{recipient:ZeroAddress},{recipient:intent.vault}])assert.throws(()=>digest({...intent,...v}));
});
