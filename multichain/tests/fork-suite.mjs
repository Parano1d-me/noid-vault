// Start a disposable loopback fork per network. All writes use that fork's unlocked development signers.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,existsSync} from 'node:fs';
import path from 'node:path';
import {JsonRpcProvider,Contract,ContractFactory,AbiCoder,ZeroAddress,hexlify,keccak256,Interface,Wallet} from 'ethers';
import {networks} from '../src/networks.mjs';
import {authorityDomain,digest} from '../src/intent.mjs';
import {rpc} from './network-snapshot.mjs';
import {createBackup,proveAfterRestore} from './recovered-proof.mjs';

const lab='/root/NOID';
const project=lab+'/source-mainnet/experiments/native-vault';
const python=lab+'/source/experiments/native-vault/.build/python/bin/python';
const anvil=lab+'/reserve-wallet/fork-tools/node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil';
const prover=project+'/.build/native/release/parano1dx-vault-prover';
const contracts=JSON.parse(readFileSync('evidence/temp/contracts.json'));
const samples=JSON.parse(readFileSync('evidence/network-snapshot.json')).networks;
const chain=process.argv[2], profile=process.argv[3]??'v1';
assert.ok(['v1','v2'].includes(profile));
const index=['ethereum','arbitrum','base','bsc'].indexOf(chain);
assert.ok(index>=0);
const net=networks[chain], sample=samples[chain];
const port=19600+index+(profile==='v1'?0:10);
const url='http://127.0.0.1:'+port;
const forkSource=net.forkRpc??net.rpc;
const child=spawn(anvil,['--host','127.0.0.1','--port',String(port),'--fork-url',forkSource,'--fork-block-number',String(sample.block),'--mnemonic',Wallet.createRandom().mnemonic.phrase,
  '--chain-id',String(net.id),'--hardfork','prague','--silent'],{stdio:['ignore','ignore','pipe']});
let anvilError='';child.stderr.on('data',buf=>{anvilError=(anvilError+buf).slice(-1500)});
const p=new JsonRpcProvider(url,undefined,{cacheTimeout:-1,batchMaxCount:1,pollingInterval:50});
const out={environment:'loopback Anvil fork, Prague EVM; rollup data fees quoted separately',profile,chain,chainId:net.id,
  forkBlock:sample.block,forkHash:sample.hash,assets:[],started:new Date().toISOString()};
const dir=mkdtempSync('evidence/temp/'+chain+'-'+profile+'-');
const abi=AbiCoder.defaultAbiCoder();
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const stringify=x=>JSON.stringify(x,(_,v)=>typeof v==='bigint'?String(v):v,2);
const backupCode=profile==='v2'?await createBackup():null;
async function proof(request,context='00'.repeat(32)){
  if(backupCode) return proveAfterRestore(backupCode,dir,authorityDomain(net.id).slice(2),request,context);
  execFileSync(prover,[dir,request,authorityDomain(net.id,profile==='v1').slice(2),context],{stdio:'ignore'});
  return JSON.parse(readFileSync(dir+'/native-proof.json'));
}
async function receipt(promise){
  const tx=await promise;
  const r=await p.getTransactionReceipt(tx.hash)??await tx.wait();
  assert.equal(r.status,1);
  return {gas:r.gasUsed,bytes:(tx.data.length-2)/2,hash:r.hash,data:tx.data};
}
const routers={ethereum:'0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',base:'0x2626664c2603336E57B271c5C0b26F421741e481',arbitrum:'0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',bsc:'0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2'};
// Use a normal swap on the fork to acquire the production token from local test currency.
async function fundToken(signer,asset,vault){
  const router=new Contract(routers[chain],['function WETH9() view returns(address)',
    'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns(uint256)'],signer);
  const wrapped=await router.WETH9();const input=10n**15n;
  const token=new Contract(asset.address,['function balanceOf(address) view returns(uint256)'],signer);
  const previous=await token.balanceOf(vault);
  for(const fee of [500,3000,100,10000]){
    const arg=[wrapped,asset.address,fee,vault,input,1,0];
    let expected;
    try{expected=await router.exactInputSingle.staticCall(arg,{value:input})}catch{continue}
    if(expected<2n)continue;
    await receipt(router.exactInputSingle(arg,{value:input,gasLimit:1500000n}));
    const received=await token.balanceOf(vault)-previous;
    assert.equal(received,expected);
    return received;
  }
  throw Error('No direct test acquisition route for '+asset.symbol);
}
async function lifecycle(signer,alternate,checker,vault,asset,recipient){
  const token=asset.type==='token'?new Contract(asset.address,['function balanceOf(address) view returns(uint256)'],p):null;
  const balance=async a=>token?token.balanceOf(a):BigInt(await p.send('eth_getBalance',[a,'latest']));
  const vaultAddr=await vault.getAddress();
  const start=await balance(vaultAddr);
  let deposited;
  if(token){deposited=await fundToken(signer,asset,vaultAddr)}
  else{deposited=1000000000000000n;await receipt(signer.sendTransaction({to:vaultAddr,value:deposited}))}
  assert.equal(await balance(vaultAddr)-start,deposited);
  const beforePay=await balance(recipient);
  const amount=deposited/2n,nonce=await vault.nonce(),expiry=sample.block+5000;
  const pay=[asset.address??ZeroAddress,recipient,amount,expiry];
  let request,context;
  if(profile==='v2'){
    [request,context]=await vault.digests(pay);
    assert.deepEqual(digest({chainId:net.id,vault:vaultAddr,parameters:await vault.parameters(),nonce,asset:pay[0],recipient,amount,expiry}),{request,context});
  }else{request=await vault.requestId(recipient,amount,expiry);context=await vault.requestContext(recipient,amount,expiry)}
  const gen=await proof(request.slice(2),context.slice(2));
  assert.equal(hexlify(Uint8Array.from(gen.authority_commitment)),await vault.authority());
  execFileSync(python,[lab+'/reserve-mainnet/ops/prepare-proof.py',path.resolve(dir)],{stdio:'pipe'});
  const f=JSON.parse(readFileSync(dir+'/evm-fixture.json'));
  const b=f.base;
  const values=[b.evaluations,b.roots,b.finalPolynomial,b.outputs,b.outerInverses,b.queryPowWitness];
  const auth=(payment,qs,cache)=>profile==='v2'?[payment,values,qs,cache]:[payment[1],payment[2],payment[3],values,qs,cache];
  const wrong=[...pay];wrong[2]+=1n;
  await assert.rejects(vault.authorize.staticCall(...auth(wrong,[],'0x')));
  const pieces=[await receipt(vault.authorize(...auth(pay,[],'0x'),{gasLimit:16000000}))];
  const cache=abi.encode([checker.interface.getFunction('prepareCache').outputs[0]],[await checker.prepareCache(values,request,context)]);
  for(let i=0;i<64;i+=12){
    const qs=f.queries.slice(i,i+12).map(q=>[q.leaves,q.paths,q.inverses]);
    const caller=(i===0||i===24)?alternate:signer;
    pieces.push(await receipt(vault.connect(caller).authorize(...auth(pay,qs,cache),{gasLimit:16000000})));
    if(i+12<64){assert.equal(await balance(recipient),beforePay);assert.equal(await vault.nonce(),nonce)}
  }
  assert.equal(await balance(recipient)-beforePay,amount);
  assert.equal(await balance(vaultAddr),start+deposited-amount);
  assert.equal(await vault.nonce(),nonce+1n);
  await assert.rejects(vault.authorize.staticCall(...auth(pay,[],'0x')));
  const gas=pieces.reduce((sum,r)=>sum+r.gas,0n);
  const result={asset:asset.symbol,address:pay[0],deposited,paid:amount,nonceBefore:nonce,nonceAfter:nonce+1n,gas,
    receipts:pieces.map(({gas,bytes,hash})=>({gas,bytes,hash})),executionFeeAtSampleWei:gas*BigInt(sample.gasPriceWei),
    checks:['deposit',profile==='v2'?'NR1 restore and phone WASM proof':'native reference authority','changed amount rejected','partial verification preserves balance','alternate relayer',
      'exact recipient and vault balances','one nonce consumed','replay rejected']};
  if(chain==='base'||chain==='arbitrum'){
    const baseFee=new Interface(['function getL1FeeUpperBound(uint256) view returns(uint256)']);
    const arbFee=new Interface(['function gasEstimateL1Component(address,bool,bytes) returns(uint64,uint256,uint256)']);
    let dataFee=0n;
    for(const part of pieces){
      const base=chain==='base';
      const to=base?'0x420000000000000000000000000000000000000F':'0x00000000000000000000000000000000000000C8';
      const call=base?baseFee.encodeFunctionData('getL1FeeUpperBound',[part.bytes+150]):arbFee.encodeFunctionData('gasEstimateL1Component',[vaultAddr,false,part.data]);
      const ret=await rpc(net.rpc,'eth_call',[{to,data:call},'0x'+sample.block.toString(16)]);
      if(base){dataFee+=BigInt(ret)}else{const [l1,fee]=arbFee.decodeFunctionResult('gasEstimateL1Component',ret);dataFee+=l1*fee}
    }
    result.l1DataFeeEstimateWei=dataFee;
    result.dataFeeMethod=chain==='base'?'Base oracle upper bound with 150-byte envelope allowance':'Arbitrum NodeInterface for each payload';
  }
  return result;
}
try{
  let ready=false;
  for(let i=0;i<150;i++){
    if(child.exitCode!==null)throw Error('fork exited '+anvilError);
    try{if((await fetch(url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'web3_clientVersion',params:[]}),headers:{'content-type':'application/json'}})).ok){ready=true;break}}catch{}
    await wait(200);
  }
  assert.ok(ready,'fork not ready '+anvilError);
  assert.match(await p.send('web3_clientVersion',[]),/anvil/i);
  const metadata=await p.send('anvil_metadata',[]);
  assert.equal(Number(metadata.forkedNetwork.forkBlockNumber),sample.block);
  assert.equal(metadata.forkedNetwork.forkBlockHash.toLowerCase(),sample.hash.toLowerCase());
  assert.equal(Number((await p.getNetwork()).chainId),net.id);
  const signer=await p.getSigner(0),alternate=await p.getSigner(1);
  const recipient=Wallet.createRandom().address;
  assert.equal(await p.getCode(recipient),'0x');
  async function deploy(name,args=[]){
    const c=contracts[name];
    const instance=await new ContractFactory(c.abi,c.bytecode,signer).deploy(...args,{gasLimit:14000000});
    const r=await instance.deploymentTransaction().wait();assert.equal(r.status,1);
    return instance;
  }
  const checker=await deploy('VVerifier');
  const meta=await proof('0'.repeat(64));
  const params=hexlify(Uint8Array.from(meta.parameter_id));
  const commitment=hexlify(Uint8Array.from(meta.authority_commitment));
  const args=[await checker.getAddress(),params];
  if(profile==='v2')args.push(net.assets.filter(a=>a.type==='token').map(a=>a.address));
  const factory=await deploy(profile==='v2'?'ReserveFactory':'Parano1dFactory',args);
  const address=await factory.addressOf(commitment,0);
  await receipt(factory.create(commitment,0,{gasLimit:4000000}));
  const vault=new Contract(address,contracts[profile==='v2'?'ReserveVault':'Parano1dVault'].abi,signer);
  assert.equal(await vault.authority(),commitment);
  out.runtimeHash=keccak256(await p.getCode(address));
  for(const asset of profile==='v2'?net.assets:net.assets.slice(0,1)){
    out.assets.push(await lifecycle(signer,alternate,checker,vault,asset,recipient));
    console.log(chain,profile,asset.symbol,'verified',String(out.assets.at(-1).gas));
  }
  out.passed=true;
}catch(error){
  out.error=String(error.info?.error?.message??error.error?.message??error.shortMessage??error.message).slice(0,1800);
  console.error(out.error, error.stack?.split('\n').filter(s=>s.includes('fork-suite')).join('\n'));process.exitCode=1;
}finally{
  out.finished=new Date().toISOString();
  writeFileSync('evidence/'+chain+'-'+profile+'.json',stringify(out)+'\n');
  p.destroy();child.kill('SIGTERM');
}
