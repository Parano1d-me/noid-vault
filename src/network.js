import {PublicKey} from '@solana/web3.js';
import {Buffer} from 'buffer';
import {getCreate2Address,keccak256,AbiCoder,concat,getBytes,hexlify,sha256,solidityPacked,getAddress} from 'ethers';
import deployment from './base-deployment.json' with {type:'json'};
export const networks={
 'sol-devnet':{label:'Solana devnet',decimals:9,domain:'2660f6abec724a80f1ed8083e5aa9081ef004d9b5b8e49bd4385da4826c06646',program:'FB9ytgt5LKnfPFDUHjy2Ebyup4pHvnqiWjoeJPz9iPeG'},
 sol:{label:'Solana mainnet',decimals:9,domain:'0357f1896efa3c6d5f0193cba4f4811c50991e9cbb6bc28266e6b611b1a589c4'},
 base:{label:'Base mainnet',decimals:18,domain:'24edbac56595965e2925ab3ed4ae936aad16a0ad99a307add446058011896a7c'}};
export const parameters='0xa692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e';
export const program='AAShbSii66RcXpMAHMXLmBHuEBdeRkKSfEDFp8ihrHsf';
const abi=AbiCoder.defaultAbiCoder();
export function address(chain,commitment){
 const c=getBytes('0x'+commitment);
 if(c.length!==32)throw Error('Invalid commitment');
 if(chain==='sol'||chain==='sol-devnet')return PublicKey.findProgramAddressSync([Buffer.from('Parano1dX-vault'),Buffer.from(c)],new PublicKey(networks[chain].program??program))[0].toBase58();
 if(chain!=='base')throw Error('Unknown network');
 const salt=keccak256(abi.encode(['bytes32','uint256','bytes32'],[c,0,parameters]));
 return getCreate2Address(deployment.factory.address,salt,keccak256(concat([deployment.bytecode,abi.encode(['bytes32','bytes32','address'],[c,parameters,deployment.verifier.address])])));
}
export function requestMessage(chain,vault,to,amount,nonce,expiry){
 if(chain==='base')return solidityPacked(['string','uint256','address','bytes32','uint256','address','uint256','uint256'],['Parano1dX/v1/withdraw/EVM',8453,vault,parameters,nonce,getAddress(to),amount,expiry]);
 const u64=n=>{const v=BigInt(n);if(v<0n||v>=1n<<64n)throw Error('Invalid uint64');const a=new Uint8Array(8);new DataView(a.buffer).setBigUint64(0,v,true);return a};
 return concat([Buffer.from('Parano1dX/v1/withdraw/SOL'), '0x'+networks[chain].domain,new PublicKey(networks[chain].program??program).toBytes(),new PublicKey(vault).toBytes(),parameters,u64(nonce),new PublicKey(to).toBytes(),u64(amount),u64(expiry),new Uint8Array(40)]);
}
export const hex=a=>hexlify(new Uint8Array(a)).slice(2);
