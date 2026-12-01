import fs from 'node:fs';
import {JsonRpcProvider,Wallet,Contract,AbiCoder,keccak256,sha256,formatEther} from 'ethers';
import deployment from '../src/base-deployment.json' with {type:'json'};
import {address,requestMessage} from '../src/network.js';
const repo='/root/NOID/source-mainnet/experiments/native-vault';
const compiled=JSON.parse(fs.readFileSync(repo+'/results/optimized-evm/compiled.json'));
const abi=n=>compiled[n+'.sol'][n].abi;
const fork=process.env.RESERVE_LOCAL_FORK==='1';
const provider=new JsonRpcProvider(fork?'http://127.0.0.1:18045':'https://mainnet.base.org',undefined,{batchMaxCount:1,cacheTimeout:-1});
const payer=new Wallet(fs.readFileSync(fork?'keys/fork-relayer':'/root/NOID/reserve-wallet/keys/base-relayer','utf8'),provider);
if((await provider.getNetwork()).chainId!==8453n)throw Error('Base mainnet chain ID required');
const d=JSON.parse(fs.readFileSync(0,'utf8')), mode=process.argv[2];
for(const {address,hash} of [deployment.factory,deployment.verifier])if(keccak256(await provider.getCode(address))!==hash)throw Error('Unexpected deployed code');
const f=new Contract(deployment.factory.address,abi('Parano1dFactory'),payer);
const verifier=new Contract(deployment.verifier.address,abi('VVerifier'),provider);
const vaddr=address('base',d.commitment), c='0x'+d.commitment;
if(await f.addressOf(c,0)!==vaddr)throw Error('Address derivation mismatch');
const vault=new Contract(vaddr,abi('Parano1dVault'),payer);
const gasOracle=new Contract('0x420000000000000000000000000000000000000F',['function getL1FeeUpperBound(uint256) view returns (uint256)'],provider);
function logTx(event){if(process.argv[3])fs.appendFileSync(process.argv[3]+'/base-transactions.jsonl',JSON.stringify(event)+'\n')}
async function relayBudget(price,batches=7){
 // Bounds include the signed transaction envelope and the largest measured calldata batch.
 const l1PerBatch=fork?0n:await gasOracle.getL1FeeUpperBound(125000);
 return price*(BigInt(batches)*11500000n+3500000n)+BigInt(batches)*l1PerBatch+6000000000000n;
}
async function info(){
 const initialized=(await provider.getCode(vaddr))!=='0x';
 if(initialized&&(await vault.authority()!==c||await vault.verifier()!==deployment.verifier.address||await vault.parameters()!==deployment.parameters))throw Error('Unexpected vault state');
 const budget=await relayBudget(BigInt(await provider.send('eth_gasPrice',[])));
 return {vault:vaddr,initialized,balance:String(await provider.getBalance(vaddr)),nonce:String(initialized?await vault.nonce():0),expiry:String(await provider.getBlockNumber()+2500),relayFunded:(await provider.getBalance(payer.address))>=budget,relayBudgetWei:String(budget)};
}
async function run(){
 const state=await info();if(mode==='info')return state;
 const price=BigInt(await provider.send('eth_gasPrice',[]));
 if(!fork&&price>10000000n)throw Error('Current fee exceeds the prototype relay budget');
 const opts={gasPrice:price,type:0,chainId:8453};
 async function mined(promise){
  const tx=await promise;logTx({state:'submitted',hash:tx.hash});const receipt=await tx.wait(1,150000);
  if(receipt)logTx({state:'mined',hash:tx.hash,status:receipt.status,gas:String(receipt.gasUsed)});
  if(receipt?.status!==1)throw Error('Unconfirmed transaction '+tx.hash);return tx.hash;
 }
 if(mode==='initialize'){
  if(state.initialized)throw Error('Already initialized');
  const signature=await mined(f.create(c,0,opts));
  return {signature,...await info()};
 }
 if(mode!=='withdraw'||!state.initialized)throw Error('Initialize this vault before withdrawal');
 const {amount,nonce,expiry,to,request,context}=d;
 if(nonce!==state.nonce||BigInt(amount)<=0n||BigInt(amount)>BigInt(state.balance))throw Error('Stale balance or nonce');
 if(BigInt(expiry)<=BigInt(await provider.getBlockNumber()))throw Error('Withdrawal expired. Review again.');
 const bytes=requestMessage('base',vaddr,to,amount,nonce,expiry);
 if(request!==sha256(bytes).slice(2)||context!==keccak256(bytes).slice(2))throw Error('Withdrawal binding mismatch');
 const fixture=JSON.parse(fs.readFileSync(process.argv[3]+'/evm-fixture.json')),b=fixture.base;
 const base=[b.evaluations,b.roots,b.finalPolynomial,b.outputs,b.outerInverses,b.queryPowWitness];
 const req='0x'+request,ctx='0x'+context;
 const coder=AbiCoder.defaultAbiCoder(),type=vault.interface.getFunction('authorize').inputs[3];
 const work=coder.encode(['bytes32','bytes32',type],[req,ctx,base]);
 const progress=async()=>Number(await vault.progress(sha256(work),keccak256(work)));
 const cache=coder.encode([verifier.interface.getFunction('prepareCache').outputs[0]],[await verifier.prepareCache(base,req,ctx)]);
 const payloads=[];
 if(await progress()===0)payloads.push([[],'0x']);
 for(let i=Math.max(0,await progress()-1);i<64;i+=12)payloads.push([fixture.queries.slice(i,i+12).map(q=>[q.leaves,q.paths,q.inverses]),cache]);
 const budget=await relayBudget(price,payloads.length);
 if(await provider.getBalance(payer.address)<budget)throw Error('Relay lacks fee margin to finish all withdrawal batches (budget '+formatEther(budget)+' ETH).');
 let signature;
 for(const [queries,cacheBytes] of payloads){
  await vault.authorize.staticCall(to,amount,expiry,base,queries,cacheBytes,{...opts,gasLimit:14000000n});
  signature=await mined(vault.authorize(to,amount,expiry,base,queries,cacheBytes,{...opts,gasLimit:14000000n}));
 }
 const after=await info();
 if(BigInt(after.nonce)!==BigInt(nonce)+1n)throw Error('Confirm nonce before retry');
 return {signature,...after};
}
try{console.log(JSON.stringify(await run()))}finally{await provider.destroy()}

