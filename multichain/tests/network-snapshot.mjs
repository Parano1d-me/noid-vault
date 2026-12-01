import assert from 'node:assert/strict';
import {writeFileSync,mkdirSync} from 'node:fs';
import {Interface,keccak256} from 'ethers';
import {networks,tokenProgram} from '../src/networks.mjs';
const tokenAbi=new Interface(['function decimals() view returns(uint8)','function symbol() view returns(string)']);
const oracle=new Interface(['function getL1FeeUpperBound(uint256) view returns(uint256)']);
export async function rpc(url,method,params=[]) {
  for(let attempt=0;attempt<4;attempt++){
    try {
      const res=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(18000)});
      if(!res.ok) throw Error('HTTP '+res.status);
      const data=await res.json();
      if(data.error) throw Error(data.error.message);
      return data.result;
    } catch(error) {
      if(attempt===3) throw Error(method+' '+url+': '+error.message);
      await new Promise(resolve=>setTimeout(resolve,600*(attempt+1)));
    }
  }
}
async function snapshot(name,net){
  if(name==='solana'){
    assert.equal(await rpc(net.rpc,'getGenesisHash'),net.id);
    const tokens=net.assets.filter(t=>t.type==='token');
    const result=await rpc(net.rpc,'getMultipleAccounts',[tokens.map(t=>t.address),{encoding:'jsonParsed',commitment:'finalized'}]);
    for(const [i,a] of result.value.entries()){
      assert.equal(a.owner,tokenProgram);
      assert.equal(a.data.parsed.type,'mint');
      assert.equal(a.data.parsed.info.decimals,tokens[i].decimals);
      assert.equal(a.data.parsed.info.isInitialized,true);
    }
    return {genesis:net.id,slot:result.context.slot,assets:net.assets,verifiedMintOwner:tokenProgram};
  }
  const chain=Number(await rpc(net.rpc,'eth_chainId'));
  assert.equal(chain,net.id);
  const block=await rpc(net.rpc,'eth_getBlockByNumber',['latest',false]);
  const read=(to,data)=>rpc(net.rpc,'eth_call',[{to,data},block.number]);
  const assets=[];
  for(const asset of net.assets){
    if(asset.type==='native'){assets.push(asset);continue}
    const code=await rpc(net.rpc,'eth_getCode',[asset.address,block.number]);
    assert.notEqual(code,'0x',name+' '+asset.symbol);
    const decimals=Number(BigInt(await read(asset.address,tokenAbi.encodeFunctionData('decimals'))));
    assert.equal(decimals,asset.decimals);
    const symbol=tokenAbi.decodeFunctionResult('symbol',await read(asset.address,tokenAbi.encodeFunctionData('symbol')))[0];
    assets.push({...asset,onchainSymbol:symbol,codeHash:keccak256(code)});
  }
  const gasPrice=BigInt(await rpc(net.rpc,'eth_gasPrice'));
  const snapshot={chain,block:Number(BigInt(block.number)),hash:block.hash,gasPriceWei:String(gasPrice),
    blockGasLimit:Number(BigInt(block.gasLimit)),assets};
  if(name==='base'){
    const payer='0x0D84a9908E9a9f42801540b6bE00F37A27cbAb6e';
    const balance=BigInt(await rpc(net.rpc,'eth_getBalance',[payer,block.number]));
    const l1=BigInt(await read('0x420000000000000000000000000000000000000F',oracle.encodeFunctionData('getL1FeeUpperBound',[125000])));
    const budget=gasPrice*(7n*11500000n+3500000n)+7n*l1+6000000000000n;
    snapshot.legacyRelay={payer,balanceWei:String(balance),estimatedBudgetWei:String(budget),shortfallWei:String(budget>balance?budget-balance:0n),l1UpperBoundPerBatchWei:String(l1)};
  }
  return snapshot;
}
if(import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href){
  mkdirSync('evidence',{recursive:true});
  const rows=await Promise.all(Object.entries(networks).map(async ([k,v])=>[k,await snapshot(k,v)]));
  writeFileSync('evidence/network-snapshot.json',JSON.stringify({timestamp:new Date().toISOString(),networks:Object.fromEntries(rows)},null,2)+'\n');
  for(const [id,v] of rows)console.log(id,v.block??v.slot,v.assets.map(t=>t.symbol).join(','));
}
