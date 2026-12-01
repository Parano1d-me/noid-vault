// Fork test for FeeReserveV2 (SVC-01: relayer fee first, payout tried and cannot revert the final stage).
// Local Anvil only, started separately:
//   anvil --fork-url https://mainnet.base.org --fork-block-number 55600500 --port 18589
// Proofs are real NOID proofs from a random throwaway root. Nothing real is used or sent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {AbiCoder,Contract,ContractFactory,Interface,JsonRpcProvider,Wallet,ZeroAddress,hexlify,keccak256,sha256,toBeHex,zeroPadValue} from 'ethers';
import solc from 'solc';
import {prove} from '../src/prove.js';
import {authorityDomain} from '../multichain/src/intent.mjs';
import {feeDigest} from '../multichain/src/fee-intent.mjs';
import {baseMainnet} from '../multichain/phone/base-config.mjs';
import {expand} from '../independent-exit/expand.mjs';

const provider=new JsonRpcProvider('http://127.0.0.1:18589',8453,{batchMaxCount:1,cacheTimeout:-1,pollingInterval:50});
assert.match(await provider.send('web3_clientVersion',[]),/anvil/i);
assert.equal((await provider.getBlock(55600500))?.number,55600500);
const v2=JSON.parse(fs.readFileSync('multichain/contracts/fee-reserve-v2.json'));
const v1=JSON.parse(fs.readFileSync('tests/fixtures/base/base-fee-contracts.json'));
const reference=fs.readFileSync('independent-exit/VParameters.sol','utf8').replaceAll('\r\n','\n');
const wasm=await WebAssembly.compile(fs.readFileSync('independent-exit/prover.wasm'));
const domain=authorityDomain(8453).slice(2);
const coder=AbiCoder.defaultAbiCoder();
const big=toBeHex(10n**21n);
const fee=10n**13n, GAS=16_000_000;

const relayer=new Wallet(Wallet.createRandom().privateKey,provider);
await provider.send('anvil_setBalance',[relayer.address,big]);
const verifier=new Contract(baseMainnet.verifier,v2.VVerifier.abi,provider);
const usdc=new Contract(baseMainnet.usdc,['function balanceOf(address) view returns(uint256)','function blacklister() view returns(address)',
  'function blacklist(address)','function isBlacklisted(address) view returns(bool)'],provider);

const root=crypto.getRandomValues(new Uint8Array(32));
const identity=await prove(new Uint8Array(root),domain,'0'.repeat(64),wasm);
const owner=hexlify(Uint8Array.from(identity.meta.authority_commitment));

const factory=await new ContractFactory(v2.FeeReserveV2Factory.abi,v2.FeeReserveV2Factory.bytecode,relayer)
  .deploy(baseMainnet.verifier,baseMainnet.parameters,baseMainnet.usdc).then(c=>c.waitForDeployment());
const vaultAddress=await factory.addressOf(owner,0);
await (await factory.create(owner,0)).wait();
const vault=new Contract(vaultAddress,v2.FeeReserveV2.abi,provider);
assert.equal(await vault.authority(),owner);
await provider.send('anvil_setBalance',[vaultAddress,toBeHex(10n**18n)]);
const ETH_CAP=await vault.ETH_PAYOUT_GAS();

// The v4 message, computed here independently of the contract.
function v4Digest(vaultAddr,nonce,p) {
  const msg=coder.encode(['string','uint256','address','bytes32','uint256','address','address','uint256','uint256','address','uint256'],
    ['NOID-Reserve/v4/withdraw/EVM/fee',8453,vaultAddr,baseMainnet.parameters,nonce,...p]);
  return {request:sha256(msg),context:keccak256(msg)};
}
async function expiry(){return BigInt(await provider.getBlockNumber())+100000n;}
// One proof plus its expanded calls. digest: the message the proof signs (v4 by default).
async function withdrawal(target,{asset=ZeroAddress,recipient,amount,feeWei=fee,digest}) {
  const p=[asset,recipient,amount,await expiry(),relayer.address,feeWei];
  const nonce=await target.nonce();
  const own=await target.digests(p);
  if(target===vault) assert.deepEqual([own[0],own[1]],Object.values(v4Digest(vaultAddress,nonce,p)));
  const signed=digest?digest(p,nonce):{request:own[0],context:own[1]};
  const packet=await prove(new Uint8Array(root),domain,signed.request.slice(2),wasm,signed.context.slice(2));
  const fixture=expand(packet,reference), b=fixture.base;
  const header=[b.evaluations,b.roots,b.finalPolynomial,b.outputs,b.outerInverses,b.queryPowWitness];
  // The cache comes from what the vault itself will hash (its own digests). A proof for another
  // message (test i) already fails here, so it gets no cache.
  const prepared=digest?null:await verifier.prepareCache(header,own[0],own[1],{gasLimit:GAS});
  const cache=digest?'0x':coder.encode([verifier.interface.getFunction('prepareCache').outputs[0]],[prepared]);
  const chunks=[];
  for(let o=0;o<64;o+=12) chunks.push(fixture.queries.slice(o,o+12).map(q=>[q.leaves,q.paths,q.inverses]));
  const data=i=>target.interface.encodeFunctionData('authorize',i===0?[p,header,[],'0x']:[p,header,chunks[i-1],cache]);
  return {p,nonce,header,signed,prepared,chunks,data,target};
}
const FINAL=6;
async function send(w,i,gasLimit=GAS){return (await relayer.sendTransaction({to:w.target.target,data:w.data(i),gasLimit})).wait();}
async function stages(w,from,to){for(let i=from;i<=to;i++) await send(w,i);}
function events(target,receipt){return receipt.logs.filter(l=>l.address.toLowerCase()===target.target.toLowerCase()).map(l=>target.interface.parseLog(l));}
async function balances(...a){return Promise.all(a.map(x=>provider.getBalance(x)));}
// Runs the final stage and returns gas, events and the relayer/vault ETH deltas.
async function final(w,gasLimit=GAS){
  const [r0,v0]=await balances(relayer.address,w.target.target);
  const receipt=await send(w,FINAL,gasLimit);
  const [r1,v1b]=await balances(relayer.address,w.target.target);
  return {receipt,gas:receipt.gasUsed,ev:events(w.target,receipt),relayerNet:r1-r0+receipt.gasUsed*receipt.gasPrice,vaultDelta:v1b-v0};
}
function names(ev){return ev.map(e=>e.name);}
async function revertReason(tx){
  try{await provider.call(tx);return null;}catch(e){return e.reason??e.revert?.args?.[0]??e.shortMessage;}
}
const REVERT='0x60006000fd';       // PUSH1 0 PUSH1 0 REVERT
const BURN='0x5b5f56';             // JUMPDEST PUSH0 JUMP: loops until all gas is gone
const fresh=()=>Wallet.createRandom().address;
async function contractAt(code){const a=fresh();await provider.send('anvil_setCode',[a,code]);return a;}

// Sets the vault's USDC balance in fork storage (slot found once by trying the mapping indexes).
let usdcSlot;
async function setUsdc(units){
  for(let index=0;index<64&&!usdcSlot;index++){
    const slot=keccak256(coder.encode(['address','uint256'],[vaultAddress,index]));
    const old=await provider.send('eth_getStorageAt',[baseMainnet.usdc,slot,'latest']);
    await provider.send('anvil_setStorageAt',[baseMainnet.usdc,slot,zeroPadValue(toBeHex(777777),32)]);
    if(await usdc.balanceOf(vaultAddress)===777777n) usdcSlot=slot;
    else await provider.send('anvil_setStorageAt',[baseMainnet.usdc,slot,toBeHex(BigInt(old),32)]);
  }
  assert(usdcSlot,'could not fund USDC on the fork');
  await provider.send('anvil_setStorageAt',[baseMainnet.usdc,usdcSlot,zeroPadValue(toBeHex(units),32)]);
  assert.equal(await usdc.balanceOf(vaultAddress),units);
}
// The final stage reverts with reason: the relayer only pays gas, the vault and nonce are unchanged.
async function refusedFinal(w,reason){
  assert.equal(await revertReason({from:relayer.address,to:w.target.target,data:w.data(FINAL),gasLimit:GAS}),reason);
  const [r0,v0]=await balances(relayer.address,w.target.target), u0=await usdc.balanceOf(w.target.target);
  const receipt=await send(w,FINAL).catch(e=>e.receipt);
  assert.equal(receipt.status,0);
  const [r1,v1b]=await balances(relayer.address,w.target.target);
  assert.equal(r1-r0,-receipt.gasUsed*receipt.gasPrice,'no fee paid');
  assert.equal(v1b,v0); assert.equal(await usdc.balanceOf(w.target.target),u0);
  assert.equal(await w.target.nonce(),w.nonce);
}

let failures=0; const results=[]; const gasLog={};
async function scenario(name,fn){
  const t=Date.now();
  try{await fn();results.push(['PASS',name]);console.log('PASS',name,`(${((Date.now()-t)/1000).toFixed(0)} s)`);}
  catch(e){failures++;results.push(['FAIL',name]);console.log('FAIL',name,e);}
}

await scenario('a) ETH to an EOA: recipient paid, fee paid, Withdrawn',async()=>{
  const to=fresh(), amount=10n**12n;
  const w=await withdrawal(vault,{recipient:to,amount}); await stages(w,0,FINAL-1);
  const r=await final(w);
  assert.equal(await provider.getBalance(to),amount);
  assert.equal(r.relayerNet,fee);
  assert.equal(r.vaultDelta,-(amount+fee));
  assert.deepEqual(names(r.ev),['Withdrawn','RelayFeePaid']);
  assert.equal(r.ev[0].args.withdrawalNonce,w.nonce); assert.equal(r.ev[1].args.weiAmount,fee);
  assert.equal(await vault.nonce(),w.nonce+1n);
  gasLog.v2EthEoa=r.gas;
});

await scenario('b) USDC to an EOA: paid, fee paid in ETH',async()=>{
  await setUsdc(100000n);
  const to=fresh(), amount=20000n;
  const w=await withdrawal(vault,{asset:baseMainnet.usdc,recipient:to,amount}); await stages(w,0,FINAL-1);
  const r=await final(w);
  assert.equal(await usdc.balanceOf(to),amount);
  assert.equal(await usdc.balanceOf(vaultAddress),80000n);
  assert.equal(r.relayerNet,fee); assert.equal(r.vaultDelta,-fee);
  assert.deepEqual(names(r.ev),['Withdrawn','RelayFeePaid']);
  gasLog.v2UsdcEoa=r.gas;
});

await scenario('c) ETH to a contract that reverts: stage succeeds, fee paid, PayoutFailed, funds stay, nonce advanced; next withdrawal works',async()=>{
  const bad=await contractAt(REVERT), amount=10n**12n;
  const w=await withdrawal(vault,{recipient:bad,amount}); await stages(w,0,FINAL-1);
  const r=await final(w);
  assert.equal(r.receipt.status,1);
  assert.deepEqual(names(r.ev),['PayoutFailed','RelayFeePaid']);
  assert.equal(r.ev[0].args.recipient,bad); assert.equal(r.ev[0].args.amount,amount); assert.equal(r.ev[0].args.asset,ZeroAddress);
  assert.equal(r.relayerNet,fee); assert.equal(r.vaultDelta,-fee);
  assert.equal(await provider.getBalance(bad),0n);
  assert.equal(await vault.nonce(),w.nonce+1n);
  // The same proof cannot be replayed: the stage was deleted and the nonce moved on.
  assert.equal(await revertReason({from:relayer.address,to:vaultAddress,data:w.data(FINAL)}),'initialize first');
  gasLog.v2EthReverting=r.gas;
  const to=fresh();
  const w2=await withdrawal(vault,{recipient:to,amount}); await stages(w2,0,FINAL-1);
  const r2=await final(w2);
  assert.deepEqual(names(r2.ev),['Withdrawn','RelayFeePaid']);
  assert.equal(await provider.getBalance(to),amount);
});

await scenario('d) code placed on the recipient between the last query stage and the final stage: fee paid, PayoutFailed',async()=>{
  const to=fresh(), amount=10n**12n;
  const w=await withdrawal(vault,{recipient:to,amount}); await stages(w,0,FINAL-1);
  assert.equal(await provider.getCode(to),'0x');
  await provider.send('anvil_setCode',[to,REVERT]);
  const r=await final(w);
  assert.equal(r.receipt.status,1);
  assert.deepEqual(names(r.ev),['PayoutFailed','RelayFeePaid']);
  assert.equal(r.relayerNet,fee); assert.equal(r.vaultDelta,-fee);
  assert.equal(await provider.getBalance(to),0n);
});

await scenario('e) recipient that burns all gas: payout fails, gas stays bounded',async()=>{
  const burner=await contractAt(BURN), amount=10n**12n;
  const w=await withdrawal(vault,{recipient:burner,amount}); await stages(w,0,FINAL-1);
  const r=await final(w);
  assert.deepEqual(names(r.ev),['PayoutFailed','RelayFeePaid']);
  assert.equal(r.relayerNet,fee);
  gasLog.v2EthBurner=r.gas;
  // At most the cap plus the 2300 stipend more than a normal payout to a new EOA (a: which also paid 25k for the new account).
  assert(r.gas<gasLog.v2EthEoa+ETH_CAP+2300n,`burner final stage used ${r.gas}`);
  console.log('   burner final stage',String(r.gas),'gas; EOA final stage',String(gasLog.v2EthEoa));
});

await scenario('f) final stage with too little gas: reverts, nothing paid, stage still resumable',async()=>{
  const to=fresh(), amount=10n**12n;
  const w=await withdrawal(vault,{recipient:to,amount}); await stages(w,0,FINAL-1);
  const tx={from:relayer.address,to:vaultAddress,data:w.data(FINAL)};
  const estimate=await provider.estimateGas(tx);
  const low=estimate-60000n;
  assert.equal(await revertReason({...tx,gasLimit:low}),'gas');
  const [r0,v0]=await balances(relayer.address,vaultAddress);
  const receipt=await send(w,FINAL,low).catch(e=>e.receipt);
  assert.equal(receipt.status,0);
  const [r1,v1b]=await balances(relayer.address,vaultAddress);
  assert.equal(r1-r0,-receipt.gasUsed*receipt.gasPrice,'relayer got no fee');
  assert.equal(v1b,v0); assert.equal(await provider.getBalance(to),0n);
  assert.equal(await vault.nonce(),w.nonce);
  const r=await final(w);
  assert.deepEqual(names(r.ev),['Withdrawn','RelayFeePaid']);
  assert.equal(await provider.getBalance(to),amount);
  console.log('   final-stage estimate',String(estimate),'refused at',String(low));
});

await scenario('g) reentrancy from the recipient into authorize: blocked by the paying flag',async()=>{
  const source=`// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;
contract Reenter {
  address immutable vault; address immutable payload; bool public reentered; bytes32 public reasonHash; bool public called;
  constructor(address v,address p){vault=v;payload=p;}
  receive() external payable {(bool ok,bytes memory r)=vault.call(payload.code);called=true;reentered=ok;reasonHash=keccak256(r);}
}`;
  const out=JSON.parse(solc.compile(JSON.stringify({language:'Solidity',sources:{'R.sol':{content:source}},
    settings:{optimizer:{enabled:true,runs:200},evmVersion:'cancun',outputSelection:{'*':{'*':['abi','evm.bytecode.object']}}}})));
  const c=out.contracts['R.sol'].Reenter;
  const payloadAt=fresh();
  const attacker=await new ContractFactory(c.abi,c.evm.bytecode.object,relayer).deploy(vaultAddress,payloadAt).then(x=>x.waitForDeployment());
  const amount=10n**12n;
  const w=await withdrawal(vault,{recipient:attacker.target,amount}); await stages(w,0,FINAL-1);
  // The reentrant call starts a new withdrawal that names the attacker as relayer, so msg.sender passes;
  // only the paying flag stops it. Outside the payout the same call passes the relayer check and
  // reaches the verifier (which then refuses it, since this proof is not for that message).
  const evil=[ZeroAddress,fresh(),1n,await expiry(),attacker.target,0n];
  const reentry=vault.interface.encodeFunctionData('authorize',[evil,w.header,[],'0x']);
  await provider.send('anvil_setCode',[payloadAt,reentry]);
  const outside=await revertReason({from:attacker.target,to:vaultAddress,data:reentry,gasLimit:GAS});
  assert.notEqual(outside,'relayer');
  console.log('   same call outside the payout gets past the relayer check, then:',outside);
  const r=await final(w);
  assert.deepEqual(names(r.ev),['Withdrawn','RelayFeePaid']);
  assert.equal(await attacker.called(),true);
  assert.equal(await attacker.reentered(),false);
  const relayerError=new Interface(['error Error(string)']).encodeErrorResult('Error',['relayer']);
  assert.equal(await attacker.reasonHash(),keccak256(relayerError));
  assert.equal(await provider.getBalance(attacker.target),amount);
});

await scenario('h) USDC payout failure (recipient blacklisted by USDC on the fork): PayoutFailed, fee paid',async()=>{
  const to=fresh(), amount=10000n;
  const blacklister=await usdc.blacklister();
  await provider.send('anvil_impersonateAccount',[blacklister]);
  await provider.send('anvil_setBalance',[blacklister,big]);
  const hash=await provider.send('eth_sendTransaction',[{from:blacklister,to:baseMainnet.usdc,data:usdc.interface.encodeFunctionData('blacklist',[to])}]);
  let mined; for(let i=0;i<100&&!mined;i++){mined=await provider.send('eth_getTransactionReceipt',[hash]);if(!mined)await new Promise(r=>setTimeout(r,50));}
  assert.equal(mined?.status,'0x1');
  await provider.send('anvil_stopImpersonatingAccount',[blacklister]);
  assert.equal(await usdc.isBlacklisted(to),true);
  const before=await usdc.balanceOf(vaultAddress);
  const w=await withdrawal(vault,{asset:baseMainnet.usdc,recipient:to,amount}); await stages(w,0,FINAL-1);
  const r=await final(w);
  assert.deepEqual(names(r.ev),['PayoutFailed','RelayFeePaid']);
  assert.equal(r.ev[0].args.asset,baseMainnet.usdc);
  assert.equal(r.relayerNet,fee); assert.equal(r.vaultDelta,-fee);
  assert.equal(await usdc.balanceOf(vaultAddress),before);
  assert.equal(await usdc.balanceOf(to),0n);
  assert.equal(await vault.nonce(),w.nonce+1n);
});

await scenario('i) a v3-domain proof (made for FeeReserve) does not verify on a V2 vault',async()=>{
  const v3=(p,nonce)=>feeDigest({chainId:8453,vault:vaultAddress,parameters:baseMainnet.parameters,nonce,
    asset:p[0],recipient:p[1],amount:p[2],expiry:p[3],relayer:p[4],feeWei:p[5],domain:baseMainnet.feeDomain});
  const to=fresh(), amount=10n**12n;
  const w=await withdrawal(vault,{recipient:to,amount,digest:v3});
  assert.notEqual(w.signed.request,(await vault.digests(w.p))[0]);
  // The proof itself is valid under the v3 message it was made for.
  const v3cache=await verifier.prepareCache(w.header,w.signed.request,w.signed.context,{gasLimit:GAS});
  assert.equal(await verifier.checkQueries(w.header,0,w.chunks[0],v3cache.toArray(true),{gasLimit:GAS}),true);
  const [v0]=await balances(vaultAddress);
  // The vault prepares its cache from its own v4 message, which the v3 proof does not match.
  const reason=await revertReason({from:relayer.address,to:vaultAddress,data:w.data(0),gasLimit:GAS});
  assert.equal(reason,'query grinding');
  console.log('   v3 proof refused at stage 0 with:',reason);
  const receipt=await send(w,0).catch(e=>e.receipt);
  assert.equal(receipt.status,0);
  assert.equal(await vault.nonce(),w.nonce);
  assert.equal((await balances(vaultAddress))[0],v0);
});

await scenario('j) ETH amount above the vault balance: reverts "balance", no fee, nonce unchanged; after a top-up the same proof finishes',async()=>{
  await provider.send('anvil_setBalance',[vaultAddress,toBeHex(10n**15n)]);
  const to=fresh(), amount=2n*10n**15n;
  const w=await withdrawal(vault,{recipient:to,amount}); await stages(w,0,FINAL-1);
  await refusedFinal(w,'balance');
  await provider.send('anvil_setBalance',[vaultAddress,toBeHex(10n**16n)]);
  const r=await final(w);
  assert.deepEqual(names(r.ev),['Withdrawn','RelayFeePaid']);
  assert.equal(await provider.getBalance(to),amount); assert.equal(r.relayerNet,fee);
  assert.equal(await provider.getBalance(vaultAddress),10n**16n-amount-fee);
});

await scenario('k) USDC amount above the vault USDC: reverts "balance", no fee, nonce unchanged; after a top-up the same proof finishes',async()=>{
  await setUsdc(5000n);
  const to=fresh(), amount=6000n;
  const w=await withdrawal(vault,{asset:baseMainnet.usdc,recipient:to,amount}); await stages(w,0,FINAL-1);
  await refusedFinal(w,'balance');
  await setUsdc(6000n);
  const r=await final(w);
  assert.deepEqual(names(r.ev),['Withdrawn','RelayFeePaid']);
  assert.equal(await usdc.balanceOf(to),amount); assert.equal(await usdc.balanceOf(vaultAddress),0n);
  assert.equal(r.relayerNet,fee);
});

await scenario('l) vault holds the ETH amount but not amount+fee: reverts, no fee; exactly amount+fee finishes',async()=>{
  const to=fresh(), amount=10n**12n;
  const w=await withdrawal(vault,{recipient:to,amount}); await stages(w,0,FINAL-1);
  await provider.send('anvil_setBalance',[vaultAddress,toBeHex(amount+fee-1n)]);
  await refusedFinal(w,'balance');
  await provider.send('anvil_setBalance',[vaultAddress,toBeHex(amount+fee)]);
  const r=await final(w);
  assert.deepEqual(names(r.ev),['Withdrawn','RelayFeePaid']);
  assert.equal(await provider.getBalance(to),amount); assert.equal(await provider.getBalance(vaultAddress),0n);
});

await scenario('gas: final stage on the deployed FeeReserve (before) for comparison',async()=>{
  const oldFactory=new Contract(baseMainnet.factory,v1.ReserveFactory.abi,relayer);
  const oldAddress=await oldFactory.addressOf(owner,0);
  await (await oldFactory.create(owner,0)).wait();
  await provider.send('anvil_setBalance',[oldAddress,toBeHex(10n**18n)]);
  const old=new Contract(oldAddress,v1.ReserveVault.abi,provider);
  const to=fresh(), amount=10n**12n;
  const w=await withdrawal(old,{recipient:to,amount}); await stages(w,0,FINAL-1);
  const r=await final(w);
  assert.equal(await provider.getBalance(to),amount); assert.equal(r.relayerNet,fee);
  gasLog.v1EthEoa=r.gas;
});

root.fill(0);
await provider.destroy();
console.log(JSON.stringify({environment:'isolated Anvil fork of Base at 55600500',results,finalStageGas:Object.fromEntries(Object.entries(gasLog).map(([k,v])=>[k,String(v)]))},null,1));
process.exit(failures?1:0);
