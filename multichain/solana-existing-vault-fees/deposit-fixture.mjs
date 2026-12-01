import {Buffer} from 'buffer';
import {Keypair,PublicKey,SystemProgram} from '@solana/web3.js';
import {MAIN,PARAMS,TOKEN,vaultAddress,tokenAddress} from './web/sol-fee-core.mjs';
export const commitment='11'.repeat(32),vault=vaultAddress('0x'+commitment),sender=Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey.toBase58();
export const source=tokenAddress(sender,MAIN.mint),destination=tokenAddress(vault,MAIN.mint);
export const signature='3'.repeat(88);
export function fixture(){
  const options={existing:false,sol:10000000,usdc:1000000n,frozen:false,wrongNetwork:false};
  const account=(owner,data,lamports=1500000)=>({owner,data:[data.toString('base64'),'base64'],lamports,executable:false});
  function token(owner,amount){const b=Buffer.alloc(165);new PublicKey(MAIN.mint).toBuffer().copy(b);new PublicKey(owner).toBuffer().copy(b,32);b.writeBigUInt64LE(amount,64);b[108]=options.frozen?2:1;return account(TOKEN.toBase58(),b);}
  const getAccount=key=>{
    if(key===sender)return account(SystemProgram.programId.toBase58(),Buffer.alloc(0),options.sol);
    if(key===source)return token(sender,options.usdc);
    if(key===destination)return options.existing?token(vault,0n):null;
    if(key===MAIN.mint){const b=Buffer.alloc(82);b[44]=6;b[45]=1;return account(TOKEN.toBase58(),b);}
    if(key===vault){const b=Buffer.alloc(80);b.write('BANKv001');Buffer.from(commitment,'hex').copy(b,8);Buffer.from(PARAMS.slice(2),'hex').copy(b,48);return account(MAIN.program,b);}
    throw Error('Unexpected account '+key);
  };
  const rpc=async(method,params=[])=>{
    if(method==='getGenesisHash')return options.wrongNetwork?'wrong':MAIN.genesis;
    if(method==='getMultipleAccounts')return {value:params[0].map(getAccount)};
    if(method==='getAccountInfo')return {value:getAccount(params[0])};
    if(method==='getMinimumBalanceForRentExemption')return params[0]===165?1488440:1056640;
    if(method==='getLatestBlockhash')return {value:{blockhash:'11111111111111111111111111111111',lastValidBlockHeight:999999}};
    if(method==='getFeeForMessage')return {value:5000};
    throw Error('Unexpected RPC '+method);
  };
  const receipt=amount=>({blockTime:1794650000,meta:{err:null,fee:5000},transaction:{signatures:[signature],message:{accountKeys:[{pubkey:sender,signer:true}],instructions:[{
    programId:TOKEN.toBase58(),parsed:{type:'transferChecked',info:{source,destination,authority:sender,mint:MAIN.mint,tokenAmount:{amount,decimals:6}}}
  }]}}});
  return {options,rpc,receipt};
}
