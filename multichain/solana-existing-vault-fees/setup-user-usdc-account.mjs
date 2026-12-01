// User-authorized diagnostic: create only this existing vault's canonical USDC ATA.
// Strictly capped at 0.00149344 SOL from the existing test relay; never transfers USDC.
import fs from 'node:fs';
import {Connection,Keypair,PublicKey,Transaction} from '@solana/web3.js';
import {encodeBase58} from 'ethers';
import {MAIN,TOKEN,accountBytes,tokenAddress} from './web/sol-fee-core.mjs';
import {depositInstructions} from './web/sol-deposit.mjs';
if(!process.argv.includes('--execute-approved-setup'))throw Error('Explicit approved setup flag required');
const vault='7cYYWYgR4afQU433zm6kMFnw8RXxSCG9xLyrFUc3jDzs',payerAddress='AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
const destination=tokenAddress(vault,MAIN.mint),cap=1493440;
const conn=new Connection('https://api.mainnet-beta.solana.com','confirmed');
if(await conn.getGenesisHash()!==MAIN.genesis)throw Error('Wrong network');
const v=await conn.getAccountInfo(new PublicKey(vault));
if(!v || v.owner.toBase58()!==MAIN.program || v.data.length!==80 || v.data.subarray(0,8).toString()!=='BANKv001')throw Error('Unexpected vault');
const file='results/user-usdc-account-setup-journal.json';
let j=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):null;
const checkAccount=a=>{
  if(!a || a.owner.toBase58()!==TOKEN.toBase58() || a.data.length!==165 || new PublicKey(a.data.subarray(0,32)).toBase58()!==MAIN.mint ||
     new PublicKey(a.data.subarray(32,64)).toBase58()!==vault || a.data[108]!==1)throw Error('Unexpected USDC token account');
};
const current=await conn.getAccountInfo(new PublicKey(destination));
if(current && !j){checkAccount(current);console.log(JSON.stringify({alreadyCreated:true,vault,destination,noFundsSpent:true}));process.exit(0);}
if(!j){
  const rent=await conn.getMinimumBalanceForRentExemption(165),bh=await conn.getLatestBlockhash('confirmed');
  const tx=new Transaction({feePayer:new PublicKey(payerAddress),recentBlockhash:bh.blockhash})
    .add(depositInstructions(payerAddress,vault,MAIN.mint,'1')[0]); // ATA setup only. No transfer instruction.
  const fee=(await conn.getFeeForMessage(tx.compileMessage(),'confirmed')).value;
  if(!Number.isSafeInteger(fee) || fee<=0 || rent+fee>cap)throw Error('Setup exceeds the approved cost; nothing sent');
  if(await conn.getBalance(new PublicKey(payerAddress))<cap)throw Error('Insufficient test relay funds');
  const signer=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync('/root/NOID/reserve-wallet/keys/sol-main-fee'))));
  try{
    if(signer.publicKey.toBase58()!==payerAddress)throw Error('Unexpected payer');
    tx.sign(signer);j={vault,destination,payer:payerAddress,rentLamports:rent,estimatedFeeLamports:fee,signature:encodeBase58(tx.signature),
      raw:tx.serialize().toString('base64'),...bh};
    fs.writeFileSync(file,JSON.stringify(j),{mode:0o600,flag:'wx'});
  }finally{signer.secretKey.fill(0);}
}
if(j.vault!==vault || j.destination!==destination || j.payer!==payerAddress || j.rentLamports+j.estimatedFeeLamports>cap)throw Error('Journal mismatch');
let status=(await conn.getSignatureStatuses([j.signature],{searchTransactionHistory:true})).value[0];
if(!status){
  if(await conn.getBlockHeight('confirmed')>j.lastValidBlockHeight)throw Error('Setup transaction expired; check the saved signature before retrying');
  await conn.sendRawTransaction(Buffer.from(j.raw,'base64'),{skipPreflight:false,preflightCommitment:'confirmed',maxRetries:3});
}
if(status?.err)throw Error('Setup transaction failed');
if(status?.confirmationStatus!=='finalized'){
  const result=await conn.confirmTransaction({signature:j.signature,blockhash:j.blockhash,lastValidBlockHeight:j.lastValidBlockHeight},'finalized');
  if(result.value.err)throw Error('Setup transaction failed');
}
const a=await conn.getAccountInfo(new PublicKey(destination),'finalized');checkAccount(a);
const tx=await conn.getTransaction(j.signature,{commitment:'finalized',maxSupportedTransactionVersion:0});
if(!tx || tx.meta?.err || tx.meta?.fee>j.estimatedFeeLamports)throw Error('Unexpected setup receipt');
const evidence={finalized:true,vault,USDCAccount:destination,signature:j.signature,rentLamports:a.lamports,networkFeeLamports:tx.meta.fee,
  totalSOL:(a.lamports+tx.meta.fee)/1e9,USDCBalance:a.data.readBigUInt64LE(64).toString(),USDCTransferred:false,vaultAddressUnchanged:true,paidBy:payerAddress};
fs.writeFileSync('results/user-usdc-account-setup.json',JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence));
