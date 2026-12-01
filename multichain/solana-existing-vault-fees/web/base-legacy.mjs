import { AbiCoder, Interface, concat, getCreate2Address, keccak256, sha256, solidityPacked } from 'ethers';
import deployment from './legacy-base-deployment.json' with { type: 'json' };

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
