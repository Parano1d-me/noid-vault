import assert from 'node:assert/strict';
import test from 'node:test';
import { Interface, ZeroAddress, zeroPadValue, toBeHex } from 'ethers';
import { checkBaseConfirmations, checkBaseExpiredUnused } from '../independent-exit/base-finality.mjs';
import { baseMainnet } from '../multichain/phone/base-config.mjs';

const h=d=>'0x'+d.repeat(64),txid=h('a'),blockHash=h('b');
const vault='0x'+'11'.repeat(20),to='0x'+'22'.repeat(20),relayer='0x'+'33'.repeat(20);
const events=new Interface(['event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
  'event PayoutFailed(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
  'event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount)']);
const log=(name,args)=>({address:vault,...events.encodeEventLog(events.getEvent(name),args)});
const review={kind:'reimbursed',mode:'current',asset:'ETH',vault,to,relayer,nonce:'7',amount:'1000',feeWei:'50',expiry:'100'};
const receipt=(asset='ETH')=>({hash:txid,status:1,to:vault,from:relayer,blockNumber:100,blockHash,logs:[
  log('Withdrawn',[7,asset==='ETH'?ZeroAddress:baseMainnet.usdc,to,1000]),log('RelayFeePaid',[7,relayer,50])]});
function provider({finalized=100,latest=699,asset='ETH',chainId=8453n,change=()=>{}}={}){
  const state={receipt:receipt(asset),finalized,latest,chainId,nonce:7n,code:'0x6000',calls:[],blocks:new Map([[100,{number:100,hash:blockHash}]])};
  if(finalized!==100)state.blocks.set(finalized,{number:finalized,hash:h('c')});
  if(latest!==100)state.blocks.set(latest,{number:latest,hash:h('c')});
  const api={getNetwork:async()=>({chainId:state.chainId}),
    getTransactionReceipt:async id=>{state.calls.push(['receipt',id]);await change('receipt',state);return structuredClone(state.receipt);},
    getBlock:async tag=>{state.calls.push(['block',tag]);await change(tag,state);return structuredClone(state.blocks.get(tag==='finalized'?state.finalized:tag==='latest'?state.latest:tag)??null);},
    send:async(method,params)=>{state.calls.push([method,params]);
      assert.deepEqual(params[1],{blockHash:state.blocks.get(state.finalized).hash,requireCanonical:true});
      if(method==='eth_getCode'){assert.equal(params[0],vault);await change('eth_getCode',state);return state.code;}
      assert.equal(method,'eth_call');assert.equal(params[0].to,vault);assert.equal(params[0].data,'0xaffed0e0');
      await change('eth_call',state);return zeroPadValue(toBeHex(state.nonce),32);}};
  return {api,state};
}
const check=(a,b,reviewed=review)=>checkBaseConfirmations({providers:[a.api,b.api],reviewed,txid});
const unused=(a,b,reviewed=review)=>checkBaseExpiredUnused({providers:[a.api,b.api],reviewed});

test('exact ETH and USDC completion requires 600 confirmations on both providers without finality',async()=>{
  for(const asset of ['ETH','USDC']){
    const a=provider({asset,latest:700,finalized:99}),b=provider({asset,latest:699,finalized:99});
    assert.deepEqual(await check(a,b,{...review,asset}),{confirmed:true,confirmations:600,requiredConfirmations:600,txid,outcome:'paid',blockNumber:100,blockHash,latestHeads:[{number:700,hash:h('c')},{number:699,hash:h('c')}]});
    for(const p of [a,b]){assert.equal(p.state.calls.filter(([kind])=>kind==='receipt').length,2);assert.ok(!p.state.calls.some(([,tag])=>tag==='finalized'||tag==='safe'));}
  }
});

// FeeReserveV2 (SVC-01): a refused payout is a closed, verified outcome for a v2 review only.
test('a v2 PayoutFailed receipt confirms as payoutFailed; a v1 review and a missing fee event still refuse it',async()=>{
  const failed=p=>{p.state.receipt.logs=[log('PayoutFailed',[7,ZeroAddress,to,1000]),log('RelayFeePaid',[7,relayer,50])];return p;};
  const v2={...review,mode:'v2'};
  const a=failed(provider({latest:700})),b=failed(provider({latest:700}));
  const result=await check(a,b,v2);assert.equal(result.confirmed,true);assert.equal(result.outcome,'payoutFailed');
  await assert.rejects(check(failed(provider({latest:700})),failed(provider({latest:700}))),/does not match/);
  const noFee=p=>{p.state.receipt.logs=p.state.receipt.logs.slice(0,1);return p;};
  await assert.rejects(check(noFee(failed(provider({latest:700}))),noFee(failed(provider({latest:700}))),v2),/does not match/);
  const both=p=>{p.state.receipt.logs.unshift(log('Withdrawn',[7,ZeroAddress,to,1000]));return p;};
  await assert.rejects(check(both(failed(provider({latest:700}))),both(failed(provider({latest:700}))),v2),/does not match/);
  assert.equal((await check(provider({latest:700}),provider({latest:700}),v2)).outcome,'paid');
});

test('a lagging latest head returns pending and never changes receipts',async()=>{
  for(const [x,y] of [[698,699],[699,698],[698,698],[99,699],[100,699]]){
    const a=provider({latest:x}),b=provider({latest:y}),saved=JSON.stringify([a.state.receipt,b.state.receipt]);
    assert.equal((await check(a,b)).confirmed,false);assert.equal(JSON.stringify([a.state.receipt,b.state.receipt]),saved);
  }
});

test('wrong network, duplicate/missing provider and wrong review cannot bypass confirmation depth',async()=>{
  const a=provider();await assert.rejects(check(a,provider({chainId:1n})),/not on Base/);
  await assert.rejects(checkBaseConfirmations({providers:[a.api],reviewed:review,txid}),/Two Base providers/);
  await assert.rejects(checkBaseConfirmations({providers:[a.api,a.api],reviewed:review,txid}),/Two Base providers/);
  await assert.rejects(check(a,provider(),{...review,kind:'legacy-reimbursed'}),/reviewed Base/);
});

test('unsupported/missing latest tags, malformed heads and RPC errors fail closed',async()=>{
  for(const change of [tag=>{if(tag==='latest')throw Error('unsupported tag');},(tag,s)=>{if(tag==='latest')s.blocks.delete(699);},
    (tag,s)=>{if(tag==='latest')s.blocks.set(699,{number:'699',hash:h('c')});},tag=>{if(tag==='receipt')throw Error('unavailable');}])
    await assert.rejects(check(provider(),provider({change})));
});

test('missing, altered or wrongly identified receipts and noncanonical blocks are rejected',async()=>{
  for(const change of [s=>{s.receipt=null;},s=>{s.receipt.hash=h('d');},s=>{s.receipt.status=0;},
    s=>{s.receipt.logs[0]=log('Withdrawn',[7,ZeroAddress,to,1001]);},s=>{s.receipt.logs[1]=log('RelayFeePaid',[7,relayer,51]);},
    s=>{s.blocks.set(100,{number:100,hash:h('d')});},s=>{s.blocks.set(100,{number:101,hash:blockHash});}]){
    const a=provider(),b=provider();change(b.state);await assert.rejects(check(a,b));
  }
});

test('different canonical payment blocks or equal-height confirmation depth hashes are disagreements',async()=>{
  let a=provider(),b=provider();b.state.receipt.blockHash=h('d');b.state.blocks.set(100,{number:100,hash:h('d')});await assert.rejects(check(a,b),/disagree/);
  a=provider({latest:101});b=provider({latest:101});b.state.blocks.set(101,{number:101,hash:h('d')});await assert.rejects(check(a,b),/disagree/);
});

test('re-inclusion during head reads never combines old and new receipt blocks',async()=>{
  const change=(tag,s)=>{if(tag==='latest'){s.receipt.blockNumber=101;s.receipt.blockHash=h('d');s.blocks.set(101,{number:101,hash:h('d')});}};
  await assert.rejects(check(provider({latest:102,change}),provider({latest:102,change})),/inclusion changed/);
});

test('receipt disappearance or changed payment after head reads remains uncertain',async()=>{
  for(const action of [s=>{s.receipt=null;},s=>{s.receipt.logs[0]=log('Withdrawn',[7,ZeroAddress,to,5]);}])
    await assert.rejects(check(provider(),provider({change:(tag,s)=>{if(tag==='latest')action(s);}})));
});

test('599 confirmations stays pending and 600 completes, counting inclusion as one',async()=>{
  for(const [latest,expected] of [[98,0],[99,0],[100,1],[698,599],[699,600],[700,601]]){
    const result=await check(provider({latest}),provider({latest}));
    assert.equal(result.confirmations,expected);
    assert.equal(result.confirmed,expected>=600);
  }
});

test('head reorg during receipt recheck cannot clear recovery state',async()=>{
  let reads=0;
  const b=provider({change:(tag,s)=>{if(tag==='receipt' && ++reads===2)s.blocks.set(699,{number:699,hash:h('d')});}});
  await assert.rejects(check(provider(),b),/latest head changed/);
});

test('unused recovery requires expiry margin crossed on both finalized heads and pinned unchanged nonces',async()=>{
  const a=provider({finalized:1601}),b=provider({finalized:1602});assert.equal(await unused(a,b),true);
  assert.equal(a.state.calls.filter(([method])=>method==='eth_call').length,1);
  assert.equal(await unused(provider({finalized:1600}),b),false,'exact margin is not past expiry');
  assert.equal(await unused(a,provider({finalized:1599})),false);
  b.state.nonce=8n;assert.equal(await unused(a,b),false,'counter advanced');
  a.state.nonce=6n;assert.equal(await unused(a,provider({finalized:1601})),false,'counter behind');
});

test('unsupported pinned calls, nonce malformation and finalized reorg retain recovery state',async()=>{
  const a=provider({finalized:1601});
  await assert.rejects(unused(a,provider({finalized:1601,change:tag=>{if(tag==='eth_call')throw Error('unsupported blockHash');}})));
  const bad=provider({finalized:1601});bad.api.send=async()=> '0x01';await assert.rejects(unused(a,bad),/Invalid Base finalized nonce/);
  const reorg=provider({finalized:1601,change:(tag,s)=>{if(tag==='eth_call')s.blocks.set(1601,{number:1601,hash:h('d')});}});
  await assert.rejects(unused(a,reorg),/inclusion changed/);
  await assert.rejects(unused(a,provider({finalized:1601}),{...review,expiry:'-1'}),/Invalid saved Base/);
});

test('an undeployed first vault implies nonce zero only from exact empty code at both pinned finalized blocks',async()=>{
  const a=provider({finalized:1601}),b=provider({finalized:1602});a.state.code=b.state.code='0x';
  assert.equal(await unused(a,b,{...review,nonce:'0'}),true);
  assert.equal(a.state.calls.filter(([method])=>method==='eth_call').length,0,'no nonce call to an absent contract');
  assert.equal(a.state.calls.filter(([method])=>method==='eth_getCode').length,1);
  assert.equal(await unused(a,b),false,'missing code cannot erase a previously used vault nonce');
  b.state.code='0x6000';b.state.nonce=1n;assert.equal(await unused(a,b,{...review,nonce:'0'}),false);
});

test('malformed or unsupported code reads never become an unused vault; empty-code reorgs are caught',async()=>{
  const a=provider({finalized:1601});
  for(const code of [null,undefined,'','0X','0x0','0xzz',42]){
    const b=provider({finalized:1601});b.state.code=code;
    await assert.rejects(unused(a,b,{...review,nonce:'0'}),/Invalid Base finalized vault code/);
  }
  const unsupported=provider({finalized:1601,change:tag=>{if(tag==='eth_getCode')throw Error('unsupported pinned code');}});
  await assert.rejects(unused(a,unsupported,{...review,nonce:'0'}),/unsupported pinned code/);
  a.state.code='0x';
  const reorg=provider({finalized:1601,change:(tag,s)=>{if(tag==='eth_getCode'){s.code='0x';s.blocks.set(1601,{number:1601,hash:h('d')});}}});
  await assert.rejects(unused(a,reorg,{...review,nonce:'0'}),/inclusion changed/);
});
