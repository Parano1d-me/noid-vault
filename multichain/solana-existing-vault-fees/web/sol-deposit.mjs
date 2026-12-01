import {PublicKey, Transaction, TransactionInstruction, SystemProgram} from '@solana/web3.js';
import {Buffer} from 'buffer';
import {parseUnits} from 'ethers';
import {MAIN, TOKEN, snapshot, tokenAddress, accountBytes} from './sol-fee-core.mjs';

export const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const pk = value => new PublicKey(value);
const meta = (key, write = false, sign = false) => ({pubkey:pk(key),isWritable:write,isSigner:sign});
export function depositUnits(value) {
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value)) throw Error('Enter a USDC amount with up to 6 decimal places.');
  const units = parseUnits(value,6);
  if (units <= 0n || units > 18446744073709551615n) throw Error('Enter a positive USDC amount.');
  return units.toString();
}
function tokenBalance(account, owner, mint) {
  const data = accountBytes(account);
  if (!account || account.owner !== TOKEN.toBase58() || data.length !== 165 ||
      pk(data.subarray(0,32)).toBase58() !== mint || pk(data.subarray(32,64)).toBase58() !== owner || data[108] !== 1)
    throw Error('The USDC account is missing, unavailable or frozen.');
  return data.readBigUInt64LE(64);
}
export function depositInstructions(sender, vault, mint, units) {
  const source = tokenAddress(sender,mint), destination = tokenAddress(vault,mint);
  const data = Buffer.alloc(10); data[0] = 12; data.writeBigUInt64LE(BigInt(units),1); data[9] = 6;
  return [
    new TransactionInstruction({programId:ATA,data:Buffer.from([1]),keys:[
      meta(sender,true,true),meta(destination,true),meta(vault),meta(mint),meta(SystemProgram.programId),meta(TOKEN)]}),
    new TransactionInstruction({programId:TOKEN,data,keys:[meta(source,true),meta(mint),meta(destination,true),meta(sender,false,true)]}),
  ];
}
export async function usdcReceivingStatus(rpc,{commitment,vault},profile=MAIN) {
  if(await rpc('getGenesisHash',[])!==profile.genesis)throw Error('The connection is not on the expected Solana network.');
  const st=await snapshot(rpc,commitment.startsWith('0x')?commitment:'0x'+commitment,profile);
  if(st.vault!==vault)throw Error('The deposit address does not match your vault.');
  const destination=tokenAddress(vault,profile.mint);
  const a=(await rpc('getAccountInfo',[destination,{encoding:'base64',commitment:'confirmed'}])).value;
  if(a)tokenBalance(a,vault,profile.mint);
  const setupLamports=a?0:await rpc('getMinimumBalanceForRentExemption',[165]);
  if(!Number.isSafeInteger(setupLamports)||setupLamports<0)throw Error('USDC setup cost is unavailable.');
  return {ready:!!a,vault,destination,mint:profile.mint,setupLamports};
}
export async function quoteUSDCSetup(rpc,{commitment,vault,sender},profile=MAIN) {
  const status=await usdcReceivingStatus(rpc,{commitment,vault},profile);
  if(status.ready)return status;
  if(!PublicKey.isOnCurve(pk(sender).toBytes())||sender===vault)throw Error('Choose your sending wallet account to pay the setup cost.');
  const a=(await rpc('getAccountInfo',[sender,{encoding:'base64',commitment:'confirmed'}])).value;
  if(a&&(a.owner!==SystemProgram.programId.toBase58()||accountBytes(a).length))throw Error('The connected account cannot pay this setup transaction.');
  const bh=(await rpc('getLatestBlockhash',[{commitment:'confirmed'}])).value;
  const transaction=new Transaction({feePayer:pk(sender),recentBlockhash:bh.blockhash}).add(depositInstructions(sender,vault,profile.mint,'1')[0]);
  const feeLamports=(await rpc('getFeeForMessage',[transaction.serializeMessage().toString('base64'),{commitment:'confirmed'}])).value;
  if(!Number.isSafeInteger(feeLamports)||feeLamports<=0)throw Error('Network fee estimate unavailable.');
  const totalLamports=status.setupLamports+feeLamports,balanceLamports=a?.lamports||0;
  return {...status,sender,transaction,feeLamports,totalLamports,balanceLamports,canAfford:balanceLamports>=totalLamports,lastValidBlockHeight:bh.lastValidBlockHeight};
}
export function verifyUSDCSetupReceipt(tx,saved) {
  if(!tx?.meta || tx.meta.err || tx.transaction?.signatures?.[0]!==saved.signature)throw Error('USDC setup is not confirmed.');
  const payer=tx.transaction.message.accountKeys[0];
  const match=tx.transaction.message.instructions.some(ix=>{
    const info=ix.parsed?.info;
    return ix.programId===ATA.toBase58()&&ix.parsed?.type==='createIdempotent'&&info?.account===saved.destination&&
      info?.wallet===saved.vault&&info?.mint===saved.mint&&info?.source===saved.sender&&info?.tokenProgram===TOKEN.toBase58();
  });
  if(!payer?.signer||payer.pubkey!==saved.sender||!match)throw Error('This transaction does not match the USDC account setup.');
  return {feeLamports:tx.meta.fee,confirmedAt:tx.blockTime?tx.blockTime*1000:Date.now()};
}
export async function quoteDeposit(rpc, {commitment,vault,sender,amount}, profile = MAIN) {
  const units = depositUnits(amount);
  if (!PublicKey.isOnCurve(pk(sender).toBytes()) || sender === vault) throw Error('Connect the Phantom account you want to deposit from.');
  if (await rpc('getGenesisHash',[]) !== profile.genesis) throw Error('The connection is not on the expected Solana network.');
  const st = await snapshot(rpc,commitment.startsWith('0x') ? commitment : '0x'+commitment,profile);
  if (st.vault !== vault) throw Error('The deposit address does not match your vault.');
  const source = tokenAddress(sender,profile.mint), destination = tokenAddress(vault,profile.mint);
  const [wallet,sourceAccount,destinationAccount,mintAccount] = (await rpc('getMultipleAccounts',[
    [sender,source,destination,profile.mint],{encoding:'base64',commitment:'confirmed'}])).value;
  if (!wallet || wallet.owner !== SystemProgram.programId.toBase58() || accountBytes(wallet).length)
    throw Error('Your connected Phantom account needs SOL to pay deposit fees.');
  const mintData = accountBytes(mintAccount);
  if (!mintAccount || mintAccount.owner !== TOKEN.toBase58() || mintData.length !== 82 || mintData[44] !== 6 || mintData[45] !== 1)
    throw Error('Could not verify the USDC mint.');
  const balance = tokenBalance(sourceAccount,sender,profile.mint);
  if (balance < BigInt(units)) throw Error('Not enough USDC in the connected Phantom account.');
  if (destinationAccount) tokenBalance(destinationAccount,vault,profile.mint);
  const setup = destinationAccount ? 0 : await rpc('getMinimumBalanceForRentExemption',[165]);
  const bh = (await rpc('getLatestBlockhash',[{commitment:'confirmed'}])).value;
  const transaction = new Transaction({feePayer:pk(sender),recentBlockhash:bh.blockhash})
    .add(...depositInstructions(sender,vault,profile.mint,units));
  const fee = (await rpc('getFeeForMessage',[transaction.serializeMessage().toString('base64'),{commitment:'confirmed'}])).value;
  if (![setup,fee,bh.lastValidBlockHeight,wallet.lamports].every(Number.isSafeInteger) || fee <= 0 || setup < 0)
    throw Error('Deposit fee estimate unavailable. Please try again.');
  if (wallet.lamports < setup + fee) throw Error('Not enough SOL in Phantom for the deposit setup and network fee. Your vault SOL is not used for this deposit.');
  return {transaction,amount:units,sender,vault,source,destination,mint:profile.mint,
    balance:balance.toString(),setupLamports:setup,feeLamports:fee,lastValidBlockHeight:bh.lastValidBlockHeight};
}
export function verifyDepositReceipt(tx, saved) {
  if (!tx || !tx.meta || tx.meta.err || tx.transaction?.signatures?.[0] !== saved.signature)
    throw Error('Deposit confirmation is unavailable or the transaction failed.');
  const payer = tx.transaction.message.accountKeys?.[0];
  const match = tx.transaction.message.instructions?.some(ix => {
    const info = ix.parsed?.info;
    return ix.programId === TOKEN.toBase58() && ix.parsed?.type === 'transferChecked' &&
      info?.source === saved.source && info?.destination === saved.destination && info?.authority === saved.sender &&
      info?.mint === saved.mint && info?.tokenAmount?.amount === saved.amount && info?.tokenAmount?.decimals === 6;
  });
  if (!payer?.signer || payer.pubkey !== saved.sender || !match)
    throw Error('This transaction does not match the USDC deposit. Check the transaction in Phantom.');
  return {feeLamports:tx.meta.fee,confirmedAt:tx.blockTime ? tx.blockTime*1000 : Date.now()};
}
