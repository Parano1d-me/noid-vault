import { AbiCoder, Contract, Interface, ZeroAddress, concat, getAddress, getCreate2Address, keccak256, sha256, solidityPacked } from 'ethers';
import deployment from './legacy-base-deployment.json' with { type: 'json' };
import { baseGasAccount } from './base-gas-account.mjs';

export const legacyBaseDomain = '24edbac56595965e2925ab3ed4ae936aad16a0ad99a307add446058011896a7c';
const baseTuple = '(uint256[268] evaluations,bytes[7] roots,uint256 finalPolynomial,uint256[12] outputs,uint256[3] outerInverses,uint256 queryPowWitness)';
const queryTuple = '(bytes[8] leaves,bytes[8] paths,uint256[2] inverses)';
export const legacyVaultInterface = new Interface([
  `function authorize(address recipient,uint256 amount,uint256 expiry,${baseTuple} base,${queryTuple}[] queries,bytes cache)`,
  'function nonce() view returns(uint256)', 'function authority() view returns(bytes32)',
  'function parameters() view returns(bytes32)', 'function verifier() view returns(address)',
]);
export const legacyFactoryInterface = new Interface(['function addressOf(bytes32 owner,uint256 index) view returns(address)', 'function create(bytes32 owner,uint256 index)']);

export function legacyBaseAddress(owner) {
  const abi = AbiCoder.defaultAbiCoder();
  const salt = keccak256(abi.encode(['bytes32','uint256','bytes32'], [owner,0,deployment.parameters]));
  const init = concat([deployment.bytecode,abi.encode(['bytes32','bytes32','address'],[owner,deployment.parameters,deployment.verifier.address])]);
  return getCreate2Address(deployment.factory.address,salt,keccak256(init));
}
export function legacyBaseDigest({vault,to,amount,nonce,expiry}) {
  const encoded=solidityPacked(['string','uint256','address','bytes32','uint256','address','uint256','uint256'],
    ['Parano1dX/v1/withdraw/EVM',8453,vault,deployment.parameters,nonce,to,amount,expiry]);
  return {request:sha256(encoded),context:keccak256(encoded)};
}
export async function legacyProofCalls({reviewed,fixture,checker,initialized}) {
  if (!Array.isArray(fixture.queries) || fixture.queries.length!==64) throw Error('Unexpected proof query count');
  const b=fixture.base, header=[b.evaluations,b.roots,b.finalPolynomial,b.outputs,b.outerInverses,b.queryPowWitness];
  const digest=legacyBaseDigest(reviewed);
  if ((await checker.commitment(header)).toLowerCase()!==reviewed.commitment.toLowerCase()) throw Error('Legacy proof authority mismatch');
  const prepared=await checker.prepareCache(header,digest.request,digest.context,{gasLimit:16000000});
  const cache=AbiCoder.defaultAbiCoder().encode([checker.interface.getFunction('prepareCache').outputs[0]],[prepared]);
  const calls=[];
  if (!initialized) calls.push({to:deployment.factory.address,data:legacyFactoryInterface.encodeFunctionData('create',[reviewed.commitment,0])});
  calls.push({to:reviewed.vault,data:legacyVaultInterface.encodeFunctionData('authorize',[reviewed.to,reviewed.amount,reviewed.expiry,header,[],'0x'])});
  for(let index=0;index<64;index+=12){
    const queries=fixture.queries.slice(index,index+12).map(q=>[q.leaves,q.paths,q.inverses]);
    if (!(await checker.checkQueries(header,index,queries,prepared.toArray(true),{gasLimit:16000000}))) throw Error('Legacy proof verification failed');
    calls.push({to:reviewed.vault,data:legacyVaultInterface.encodeFunctionData('authorize',[reviewed.to,reviewed.amount,reviewed.expiry,header,queries,cache])});
  }
  return calls;
}
export async function signLegacyBaseExit({root,reviewed,calls,provider,checker}) {
  const account=await baseGasAccount(root), vault=getAddress(reviewed.vault), recipient=getAddress(reviewed.to);
  if ((await provider.getNetwork()).chainId!==8453n || account.address!==getAddress(reviewed.account) ||
      legacyBaseAddress(reviewed.commitment)!==vault || recipient===vault || recipient===ZeroAddress || BigInt(reviewed.amount)<=0n ||
      getAddress(checker.target)!==deployment.verifier.address || checker.runner!==provider) throw Error('Unexpected legacy withdrawal details');
  const [factoryCode,verifierCode,code,balance,gasBalance,accountNonce,block]=await Promise.all([
    provider.getCode(deployment.factory.address),provider.getCode(deployment.verifier.address),provider.getCode(vault),
    provider.getBalance(vault),provider.getBalance(account.address),provider.getTransactionCount(account.address,'pending'),provider.getBlockNumber(),
  ]);
  if (keccak256(factoryCode)!==deployment.factory.hash || keccak256(verifierCode)!==deployment.verifier.hash ||
      balance<BigInt(reviewed.amount) || BigInt(block)>BigInt(reviewed.expiry)) throw Error('Legacy vault state changed');
  const initialized=code!=='0x';
  if (calls.length!==(initialized?7:8)) throw Error('Legacy vault deployment status changed');
  if(initialized){
    const contract=new Contract(vault,legacyVaultInterface,provider);
    const [nonce,authority,parameters,verifier]=await Promise.all([contract.nonce(),contract.authority(),contract.parameters(),contract.verifier()]);
    if(nonce!==BigInt(reviewed.nonce)||authority.toLowerCase()!==reviewed.commitment.toLowerCase()||parameters!==deployment.parameters||getAddress(verifier)!==deployment.verifier.address) throw Error('Legacy vault state changed');
  } else if(BigInt(reviewed.nonce)!==0n) throw Error('Legacy vault counter changed');
  const execution=BigInt(reviewed.maxExecutionFeeWei), l1=BigInt(reviewed.maxL1FeeWei);
  if(gasBalance<execution+l1) throw Error('The gas account needs more Base ETH');
  let total=0n, header, cache;
  const proofCalls=calls.slice(initialized?0:1);
  if(!initialized){
    const create=legacyFactoryInterface.decodeFunctionData('create',calls[0].data);
    if(getAddress(calls[0].to)!==deployment.factory.address||create.owner.toLowerCase()!==reviewed.commitment.toLowerCase()||create.index!==0n||legacyFactoryInterface.encodeFunctionData('create',create)!==calls[0].data) throw Error('Unexpected legacy vault creation');
  }
  const decoded=proofCalls.map((call,index)=>{
    const x=legacyVaultInterface.decodeFunctionData('authorize',call.data);
    if(getAddress(call.to)!==vault || getAddress(x.recipient)!==recipient || x.amount!==BigInt(reviewed.amount) || x.expiry!==BigInt(reviewed.expiry) || legacyVaultInterface.encodeFunctionData('authorize',x)!==call.data) throw Error('Legacy payment differs from review');
    const h=legacyVaultInterface.encodeFunctionData('authorize',[x.recipient,x.amount,x.expiry,x.base,[],'0x']);
    header??=h;
    if(header!==h || x.queries.length!==(index===0?0:index===6?4:12) || (index===0?x.cache!=='0x':x.cache==='0x')) throw Error('Invalid legacy proof stages');
    if(index>0){cache??=x.cache;if(cache!==x.cache) throw Error('Legacy proof cache changed');}
    return x;
  });
  const proof=decoded[0].base.toArray(true), digest=legacyBaseDigest(reviewed);
  if((await checker.commitment(proof)).toLowerCase()!==reviewed.commitment.toLowerCase()) throw Error('Legacy proof authority mismatch');
  const prepared=await checker.prepareCache(proof,digest.request,digest.context,{gasLimit:16000000});
  if(AbiCoder.defaultAbiCoder().encode([checker.interface.getFunction('prepareCache').outputs[0]],[prepared])!==cache) throw Error('Invalid legacy proof cache');
  let offset=0;
  for(const part of decoded.slice(1)){
    if(!(await checker.checkQueries(proof,offset,part.queries.toArray(true),prepared.toArray(true),{gasLimit:16000000}))) throw Error('Invalid legacy proof');
    offset+=part.queries.length;
  }
  const txs=[];
  for(let i=0;i<calls.length;i++){
    const limit=BigInt(reviewed.gasLimits[i]), price=BigInt(reviewed.gasPrice);
    if(limit<=0n||limit>16000000n||price<=0n)throw Error('Invalid gas budget');
    total+=limit*price;
    const raw=await account.signTransaction({chainId:8453,type:0,nonce:accountNonce+i,to:calls[i].to,data:calls[i].data,value:0,gasLimit:limit,gasPrice:price});
    txs.push({raw,hash:keccak256(raw),nonce:accountNonce+i});
  }
  if(total>execution)throw Error('Gas fees exceed the reviewed limit');
  const oracle=new Contract('0x420000000000000000000000000000000000000F',['function getL1FeeUpperBound(uint256) view returns(uint256)'],provider);
  let upper=0n;for(const tx of txs)upper+=await oracle.getL1FeeUpperBound((tx.raw.length-2)/2+200);
  if(upper>l1)throw Error('Base data fee exceeds the reviewed limit');
  return {chainId:8453,account:account.address,vault,transactions:txs};
}
