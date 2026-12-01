import {concat,decodeBase58,encodeBase58,getBytes,keccak256,sha256,toBeHex,toUtf8Bytes} from 'ethers';
import {networks} from './networks.mjs';

function publicKeyBytes(address) {
  const bytes=getBytes(toBeHex(decodeBase58(address),32));
  if(encodeBase58(bytes)!==address) throw Error('Expected a canonical 32-byte Solana address');
  return bytes;
}
function uint64(value) {
  if(typeof value==='number' && !Number.isSafeInteger(value)) throw Error('Use an integer string or bigint');
  const n=BigInt(value);
  if(n<0n || n>=1n<<64n) throw Error('Integer exceeds Solana u64');
  const bytes=new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0,n,true);
  return bytes;
}
export function solanaAuthorityDomain(genesis){
  if(![networks.solana.id,networks.solana.testId].includes(genesis)) throw Error('Unknown Solana genesis');
  return sha256(toUtf8Bytes('NOID-Reserve/v2/network/SOL/'+genesis));
}
export function solanaIntent({genesis,program,vault,recipient,parameters,nonce,mint,amount,expiry,relayer,feeLamports}){
  if(getBytes(parameters).length!==32) throw Error('Expected 32-byte proof parameters');
  if(BigInt(amount)<=0n || vault===recipient) throw Error('Invalid payment');
  const token=mint!==null;
  if ((relayer == null) !== (feeLamports == null) || (relayer && BigInt(feeLamports) <= 0n)) throw Error("Invalid relay fee");
  const message=concat([toUtf8Bytes('NOID-Reserve/v2/withdraw/SOL'),solanaAuthorityDomain(genesis),
    publicKeyBytes(program),publicKeyBytes(vault),parameters,uint64(nonce),Uint8Array.of(token?1:0),
    token?publicKeyBytes(mint):new Uint8Array(32),publicKeyBytes(recipient),uint64(amount),uint64(expiry),
    ...(relayer ? [toUtf8Bytes("/relay-fee/v1"),publicKeyBytes(relayer),uint64(feeLamports)] : [])]);
  return {request:sha256(message),context:keccak256(message)};
}
