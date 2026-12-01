// Explicit, bounded mainnet test funding; idempotent signed-transaction journal.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Connection,Keypair,PublicKey,Transaction,SystemProgram,TransactionInstruction} from '@solana/web3.js';
import {encodeBase58} from 'ethers';
import {MAIN,TOKEN,tokenAddress,vaultAddress} from './web/sol-fee-core.mjs';
if(!process.argv.includes('--mainnet'))throw Error('Explicit mainnet funding flag required');
const R=path.dirname(fileURLToPath(import.meta.url)),dir=R+'/mainnet-smoke',c=JSON.parse(fs.readFileSync(dir+'/config.json')),f=JSON.parse(fs.readFileSync(dir+'/public.json'));
if(c.profile.program!==MAIN.program||f.vault!==vaultAddress(f.commitment))throw Error('Test vault profile mismatch');
const conn=new Connection(c.rpc,'finalized');if(await conn.getGenesisHash()!==MAIN.genesis)throw Error('Wrong network');
const payer=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(c.payerKey))));
if(payer.publicKey.toBase58()!==c.relayer)throw Error('Wrong operator');
const file=dir+'/funding.json',journal=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{};
const save=()=>{fs.writeFileSync(file+'.new',JSON.stringify(journal),{mode:0o600});fs.renameSync(file+'.new',file);};
const pk=s=>new PublicKey(s),meta=(s,w=false,sign=false)=>({pubkey:pk(s),isWritable:w,isSigner:sign});
const ata=pk(tokenAddress(f.vault,MAIN.mint)),payerAta=pk(tokenAddress(c.relayer,MAIN.mint));
if(!journal.SOL && await conn.getBalance(payer.publicKey)<71000000)throw Error('Wait for the requested relay/test funding; no transfer made');
if(!journal.USDC && BigInt((await conn.getTokenAccountBalance(payerAta)).value.amount)<100n)throw Error('Native test USDC funding missing');
async function send(name,instructions){
  let j=journal[name];
  if(!j){
    const bh=await conn.getLatestBlockhash(),tx=new Transaction({feePayer:payer.publicKey,...bh}).add(...instructions);tx.sign(payer);
    j=journal[name]={signature:encodeBase58(tx.signature),raw:tx.serialize().toString('base64'),...bh};save();
  }
  let s=(await conn.getSignatureStatuses([j.signature],{searchTransactionHistory:true})).value[0];
  if(!s){
    if(await conn.getBlockHeight()>j.lastValidBlockHeight)throw Error('Funding transaction expired. Reconcile its signature before retrying.');
    await conn.sendRawTransaction(Buffer.from(j.raw,'base64'),{skipPreflight:false,maxRetries:3});
    const confirmed=await conn.confirmTransaction({signature:j.signature,blockhash:j.blockhash,lastValidBlockHeight:j.lastValidBlockHeight},'finalized');
    if(confirmed.value.err)throw Error('Funding transaction failed');
  }else if(s.err)throw Error('Funding transaction failed');
  else if(s.confirmationStatus!=='finalized')await conn.confirmTransaction({signature:j.signature,blockhash:j.blockhash,lastValidBlockHeight:j.lastValidBlockHeight},'finalized');
  j.finalized=true;save();console.log(JSON.stringify({testFunding:name,signature:j.signature}));
}
try{
  await send('SOL',[SystemProgram.transfer({fromPubkey:payer.publicKey,toPubkey:pk(f.vault),lamports:8000000})]);
  const associated=new TransactionInstruction({programId:pk('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),data:Buffer.from([1]),keys:[meta(c.relayer,true,true),meta(ata,true),meta(f.vault),meta(MAIN.mint),meta(SystemProgram.programId),meta(TOKEN)]});
  const data=Buffer.alloc(10);data[0]=12;data.writeBigUInt64LE(100n,1);data[9]=6;
  const transfer=new TransactionInstruction({programId:TOKEN,data,keys:[meta(payerAta,true),meta(MAIN.mint),meta(ata,true),meta(c.relayer,false,true)]});
  await send('USDC',[associated,transfer]);
}finally{payer.secretKey.fill(0);}
