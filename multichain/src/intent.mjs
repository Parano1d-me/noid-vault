import {AbiCoder,ZeroAddress,concat,getAddress,sha256,keccak256,toBeHex,toUtf8Bytes,zeroPadValue} from 'ethers';
export const version='NOID-Reserve/v2/withdraw/EVM';
export function authorityDomain(chainId,legacy=false){
  const prefix=legacy?'Parano1dX/network/EVM':'NOID-Reserve/v2/network/EVM';
  return sha256(concat([toUtf8Bytes(prefix),zeroPadValue(toBeHex(chainId),32)]));
}
export function encodeWithdrawal({chainId,vault,parameters,nonce,asset,recipient,amount,expiry}){
  if(BigInt(amount)<=0n || getAddress(recipient)===ZeroAddress || getAddress(recipient)===getAddress(vault))throw Error('Invalid payout');
  return AbiCoder.defaultAbiCoder().encode(
    ['string','uint256','address','bytes32','uint256','address','address','uint256','uint256'],
    [version,chainId,vault,parameters,nonce,asset,recipient,amount,expiry]);
}
export function digest(intent){
  const bytes=encodeWithdrawal(intent);
  return {request:sha256(bytes),context:keccak256(bytes)};
}
