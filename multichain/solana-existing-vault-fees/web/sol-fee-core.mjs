// Browser-owned signing and a resumable transport for the unchanged NOID streaming verifier.
import {PublicKey, Transaction, TransactionInstruction, SystemProgram} from '@solana/web3.js';
import {ed25519} from '@noble/curves/ed25519';
import {Buffer} from 'buffer';
import {getBytes, hexlify, sha256, keccak256, encodeBase58} from 'ethers';
import {solanaIntent} from '../../src/solana-intent.mjs';

export const MAIN = Object.freeze({genesis:'5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  program:'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP', mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'});
export const LEGACY_MAIN = Object.freeze({...MAIN,program:'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP'});
export const PARAMS='0xa692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e';
export const TOKEN=new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA=new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const JOB_BYTES=10902;
const pk=k=>new PublicKey(k), cat=(...v)=>Buffer.concat(v.map(x=>Buffer.from(x)));
const u32=n=>{const b=Buffer.alloc(4); b.writeUInt32LE(n);return b;};
const u64=n=>{const b=Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n));return b;};
export const b64=b=>Buffer.from(b).toString('base64');
export const un64=s=>Buffer.from(s,'base64');
const meta=(key,w=false,s=false)=>({pubkey:pk(key),isWritable:w,isSigner:s});
const ix=(program,data,keys)=>new TransactionInstruction({programId:pk(program),data:Buffer.from(data),keys});
export const tokenAddress=(owner,mint)=>PublicKey.findProgramAddressSync([pk(owner).toBuffer(),TOKEN.toBuffer(),pk(mint).toBuffer()],ATA)[0].toBase58();
export const vaultAddress=(commitment,profile=MAIN)=>PublicKey.findProgramAddressSync([Buffer.from('Parano1dX-vault'),getBytes(commitment)],pk(profile.program))[0].toBase58();
export const accountBytes=a=>a ? un64(a.data[0]) : Buffer.alloc(0);
export async function gasKey(root,jobId) {
  if (!(root instanceof Uint8Array) || root.length!==32 || (jobId && !/^[a-f0-9]{32}$/.test(jobId))) throw Error('Invalid gas account derivation');
  const material=await crypto.subtle.importKey('raw',root,'HKDF',false,['deriveBits']);
  const secret=new Uint8Array(await crypto.subtle.deriveBits({name:'HKDF',hash:'SHA-256',
    salt:new TextEncoder().encode('NOID Reserve'),info:new TextEncoder().encode(jobId?'Solana proof account v1/'+jobId:'Solana gas account v1/0')},material,256));
  return {secret,address:new PublicKey(ed25519.getPublicKey(secret)).toBase58(),destroy(){secret.fill(0);}};
}

// SIP transaction v1 serializes the message FIRST, followed by the signatures.
// Account compilation uses the existing Solana SDK; only the new wire envelope is encoded here.
export function messageV1(payer,instructions,blockhash) {
  const t=new Transaction({feePayer:pk(payer),recentBlockhash:blockhash}).add(...instructions);
  const m=t.compileMessage();
  if(m.accountKeys.length>64 || m.instructions.length>64 || m.header.numRequiredSignatures>12) throw Error('Transaction envelope exceeds limits');
  const headers=[],payload=[];
  for(const i of m.compiledInstructions) {
    const h=Buffer.alloc(4);h[0]=i.programIdIndex;h[1]=i.accountKeyIndexes.length;h.writeUInt16LE(i.data.length,2);
    headers.push(h);payload.push(Buffer.from(i.accountKeyIndexes),i.data);
  }
  return {keys:m.accountKeys.slice(0,m.header.numRequiredSignatures).map(k=>k.toBase58()),
    bytes:cat([0x81,m.header.numRequiredSignatures,m.header.numReadonlySignedAccounts,m.header.numReadonlyUnsignedAccounts],
      u32(28),pk(blockhash).toBuffer(),[m.instructions.length,m.accountKeys.length],...m.accountKeys.map(k=>k.toBuffer()),
      u32(1400000),u32(2097152),u32(262144),...headers,...payload)};
}
export function signV1(payer,instructions,blockhash,keys) {
  const m=messageV1(payer,instructions,blockhash);
  const sigs=m.keys.map(address=>{const key=keys.find(k=>k.address===address);if(!key)throw Error('Missing local signer');return ed25519.sign(m.bytes,key.secret);});
  const raw=cat(m.bytes,...sigs);
  if(raw.length>4096)throw Error('Transaction exceeds 4096 bytes');
  return {raw:b64(raw),signature:encodeBase58(sigs[0]),wireBytes:raw.length};
}
export function legacyFeeMessage(payer,blockhash) {
  const t=new Transaction({feePayer:pk(payer),recentBlockhash:blockhash}).add(SystemProgram.transfer({fromPubkey:pk(payer),toPubkey:pk(payer),lamports:1}));
  return b64(t.serializeMessage());
}
export const rpcClient=api=>(method,params=[])=>api('rpc',{method,params});
export async function accounts(rpc,keys,commitment='confirmed') {
  return rpc('getMultipleAccounts',[keys,{encoding:'base64',commitment}]);
}
export async function snapshot(rpc,commitment,profile=MAIN) {
  const vault=vaultAddress(commitment,profile),token=tokenAddress(vault,profile.mint);
  const [v,t]=(await accounts(rpc,[vault,token])).value;
  const rent=await rpc('getMinimumBalanceForRentExemption',[80]);
  const d=accountBytes(v),td=accountBytes(t);
  const initialized=!!v && v.owner===profile.program;
  if(v && !(initialized ? d.length===80 && d.subarray(0,8).toString()==='BANKv001' && hexlify(d.subarray(8,40))===commitment && hexlify(d.subarray(48))===PARAMS : v.owner===SystemProgram.programId.toBase58() && !d.length)) throw Error('Unexpected vault account');
  if(t && !(t.owner===TOKEN.toBase58() && td.length===165 && new PublicKey(td.subarray(0,32)).toBase58()===profile.mint && new PublicKey(td.subarray(32,64)).toBase58()===vault && td[108]===1))throw Error('Unexpected USDC account');
  return {vault,initialized,vaultLamports:v?.lamports||0,nonce:initialized?d.readBigUInt64LE(40).toString():'0',tokenAccount:token,rentLamports:String(rent),
    balances:{SOL:String(Math.max(0,(v?.lamports||0)-rent)),USDC:t?td.readBigUInt64LE(64).toString():'0'}};
}
export function digest(r,profile=MAIN) {
  if(r.feeLamports)throw Error('This verifier requires a separate fee proof');
  const repayment=r.kind==='migration-fee'&&r.asset==='SOL'&&!r.feeLamports;
  if(vaultAddress(r.commitment,profile)!==r.vault || !['SOL','USDC'].includes(r.asset) || r.to===r.vault || (r.to===r.account&&!repayment))throw Error('Check the withdrawal recipient and vault');
  return solanaIntent({genesis:profile.genesis,program:profile.program,vault:r.vault,recipient:r.to,parameters:PARAMS,
    nonce:r.nonce,mint:r.asset==='USDC'?profile.mint:null,amount:r.amount,expiry:r.expiry,
    ...(r.feeLamports ? {relayer:r.account,feeLamports:r.feeLamports} : {})});
}
export async function quote(rpc,st,payer,to,asset,profile=MAIN) {
  if(await rpc('getGenesisHash',[])!==profile.genesis)throw Error('Wrong Solana network');
  const bh=(await rpc('getLatestBlockhash',[{commitment:'confirmed'}])).value;
  const fee=(await rpc('getFeeForMessage',[legacyFeeMessage(payer,bh.blockhash),{commitment:'confirmed'}])).value;
  if(!Number.isSafeInteger(fee)||fee<=0||fee>50000)throw Error('Network fee estimate unavailable');
  const [bufferRent,walletRent,tokenRent]=await Promise.all([10902,0,165].map(n=>rpc('getMinimumBalanceForRentExemption',[n])));
  const address=asset==='USDC'?tokenAddress(to,profile.mint):to;
  const [gas,dest]=(await accounts(rpc,[payer,address])).value;
  if(gas&&(gas.owner!==SystemProgram.programId.toBase58()||accountBytes(gas).length))throw Error('Unexpected gas account');
  if(asset==='USDC'&&dest){
    const d=accountBytes(dest);
    if(dest.owner!==TOKEN.toBase58()||d.length!==165||new PublicKey(d.subarray(0,32)).toBase58()!==profile.mint||new PublicKey(d.subarray(32,64)).toBase58()!==to||d[108]!==1)
      throw Error('The recipient USDC account is unavailable or frozen.');
  }
  // The operator no longer pays to open a recipient's USDC account: the recipient could close it again and keep the rent.
  if(asset==='USDC'&&!dest)throw Error('The recipient must open a USDC account first. Your vault funds have not moved.');
  // Includes a conservative upper bound of 150 packet signatures plus setup/open signatures.
  const maxFees=fee*154, tokenSetup=asset==='USDC'&&!dest?tokenRent:0;
  const vaultSetup=st.initialized?0:Math.max(0,Number(st.rentLamports)-st.vaultLamports);
  return {feePerSignature:fee,maxFees,bufferRent,walletRent,tokenSetup,vaultSetup,minimumRecipientLamports:asset==='SOL'?walletRent:0, // the recipient may empty its wallet after the quote
    required:bufferRent+walletRent+maxFees+tokenSetup+vaultSetup, balance:gas?.lamports||0};
}
function createAta(payer,owner,mint) {
  return ix(ATA,[1],[meta(payer,true,true),meta(tokenAddress(owner,mint),true),meta(owner),meta(mint),meta(SystemProgram.programId),meta(TOKEN)]);
}
export function streamPlan(r,packed,jobAddress,profile=MAIN) {
  const hash=digest(r,profile),base=un64(packed.base),deltas=packed.deltas.map(un64);
  if(base.length!==9332 || deltas.length!==64 || deltas.some(d=>d.length<12 || d.length>8000))throw Error('Unexpected proof framing');
  const blob=cat(base,...deltas),ends=[];let total=base.length;
  for(const d of deltas){total+=d.length;ends.push(total);}
  const extras=r.asset==='USDC'?[meta(profile.mint),meta(tokenAddress(r.vault,profile.mint),true),meta(tokenAddress(r.to,profile.mint),true),meta(TOKEN)]:[];
  const steps=[];
  if(!r.initialized)steps.push({kind:'setup',instructions:[ix(profile.program,cat([0],getBytes(r.commitment)),[meta(r.account,true,true),meta(r.vault,true),meta(SystemProgram.programId)])]});
  if(r.asset==='USDC')steps.push({kind:'token',instructions:[createAta(r.account,r.to,profile.mint)]});
  steps.push({kind:'open',instructions:[SystemProgram.createAccount({fromPubkey:pk(r.account),newAccountPubkey:pk(jobAddress),
    lamports:r.quote.bufferRent,space:JOB_BYTES,programId:pk(profile.program)}),ix(profile.program,cat([1],getBytes(sha256(base)),getBytes(hash.request),getBytes(keccak256(base)),getBytes(hash.context)),[meta(jobAddress,true,true),meta(r.account,false,true)])]});
  let offset=0;
  while(offset<blob.length) {
    let end=Math.min(offset+3500,blob.length);const completed=ends.filter(v=>v>offset&&v<=end);if(completed.length>2)end=completed[1];
    const instructions=[ix(profile.program,cat([r.feeLamports?6:2],u64(r.nonce),u64(r.amount),u64(r.expiry),u32(offset),
      ...(r.feeLamports?[u64(r.feeLamports)]:[]),blob.subarray(offset,end)),
      [meta(r.vault,true),meta(r.to,true),meta(jobAddress,true),meta(r.account,!!r.feeLamports,true),...extras])];
    if(end===blob.length)instructions.push(closeJob(r.account,jobAddress,profile));
    steps.push({kind:end===blob.length?'payout':'frame',offset,end,instructions});offset=end;
  }
  if(steps.length>153)throw Error('Proof exceeds the reviewed fee bound');
  return steps;
}
export const closeJob=(payer,job,profile=MAIN)=>ix(profile.program,[5],[meta(job,true),meta(payer,true,true)]);
export const gasTransfer=(payer,to,lamports)=>SystemProgram.transfer({fromPubkey:pk(payer),toPubkey:pk(to),lamports:BigInt(lamports)});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function matchesJob(entry,journal,profile) {
  const d=accountBytes(entry),r=journal.reviewed,h=digest(r,profile);
  if(!entry)return false;
  if(entry.owner!==profile.program || (d.length!==JOB_BYTES && !(d.length===218 && entry.space===JOB_BYTES)) || d.subarray(0,8).toString()!=='STRMv001' ||
    new PublicKey(d.subarray(49,81)).toBase58()!==r.account || hexlify(d.subarray(81,113))!==h.request || hexlify(d.subarray(166,198))!==h.context ||
    hexlify(d.subarray(17,49))!==sha256(un64(journal.packed.base)) || hexlify(d.subarray(134,166))!==keccak256(un64(journal.packed.base)))throw Error('Proof account does not match this withdrawal');
  return true;
}
export async function runStream({rpc,emit,root,payerKey,jobKey,journal,save,progress,profile=MAIN}) {
  if(await rpc('getGenesisHash',[])!==profile.genesis)throw Error('Wrong Solana network');
  const r=journal.reviewed,gas=payerKey||await gasKey(root),job=jobKey||await gasKey(root,journal.id);
  try {
    if(gas.address!==r.account || job.address!==journal.job)throw Error('Recovery belongs to a different gas account');
    const steps=streamPlan(r,journal.packed,job.address,profile);
    const current=await snapshot(rpc,r.commitment,profile);
    if(current.nonce!==r.nonce && !(journal.done.length===steps.length && BigInt(current.nonce)===BigInt(r.nonce)+1n) && journal.pending?.index!==steps.length-1)
      throw Error('Vault changed. Check existing transaction receipts.');
    let recent, recentAt=0;
    for(let index=journal.done.length;index<steps.length;index++) {
      const step=steps[index];progress({stage:'network',index,total:steps.length});
      const resuming=!!journal.pending;
      if(!journal.pending) {
        if(!recent || Date.now()-recentAt>25000){
          if(await rpc('getSlot',[{commitment:'confirmed'}])>Number(r.expiry))throw Error('Approval expired. Reclaim the proof buffer before reviewing again.');
          recent=(await rpc('getLatestBlockhash',[{commitment:'confirmed'}])).value;recentAt=Date.now();
        }
        const bh=recent;
        journal.pending={...signV1(gas.address,step.instructions,bh.blockhash,[gas,job]),lastHeight:bh.lastValidBlockHeight,index};
        journal.networkStartedAt??=Date.now();save(journal); // Durable BEFORE broadcast.
      }
      if(journal.pending.index!==index)throw Error('Inconsistent saved withdrawal');
      const signed=journal.pending;let observed=false;
      if(!resuming)await emit(signed.raw).catch(error=>{if(!/timeout|temporarily|fetch|network/i.test(error.message))throw error;});
      for(let poll=0;poll<180;poll++) {
        const status=(poll===0 && resuming || poll%6===5 || ['setup','token'].includes(step.kind)) ? (await rpc('getSignatureStatuses',[[signed.signature],{searchTransactionHistory:true}])).value[0] : null;
        if(status?.err)throw Error('Transaction rejected. Your unfinished proof buffer can be reclaimed.');
        if(status && ['confirmed','finalized'].includes(status.confirmationStatus)){observed=true;break;}
        if(step.kind==='open'||step.kind==='frame'||step.kind==='payout') {
          const acc=(await rpc('getMultipleAccounts',[[job.address,r.vault],{encoding:'base64',commitment:'confirmed',dataSlice:{offset:0,length:218}}])).value;
          const valid=matchesJob(acc[0],journal,profile),v=accountBytes(acc[1]);
          if(step.kind==='open'&&valid)observed=true;
          if(step.kind==='frame'&&valid&&accountBytes(acc[0]).readUInt32LE(9)===step.end)observed=true;
          if(step.kind==='payout'&&!acc[0]&&acc[1]?.owner===profile.program&&v.length===80&&v.readBigUInt64LE(40)===BigInt(r.nonce)+1n)observed=true;
          if(observed)break;
        }
        if(poll%8===7 || poll===0&&resuming)await emit(signed.raw).catch(error=>{if(!/blockhash|timeout|temporarily|fetch|network/i.test(error.message))throw error;});
        if(poll%20===19 && await rpc('getBlockHeight',[{commitment:'finalized'}])>signed.lastHeight) {
          const finalStatus=(await rpc('getSignatureStatuses',[[signed.signature],{searchTransactionHistory:true}])).value[0];
          const entries=(await accounts(rpc,[job.address,r.vault,tokenAddress(r.to,profile.mint)],'finalized')).value;
          const vd=accountBytes(entries[1]);
          const sameNonce=entries[1]?.owner===profile.program && vd.length===80 && vd.readBigUInt64LE(40)===BigInt(r.nonce);
          const unused=(step.kind==='open'&&!entries[0]&&sameNonce) ||
            (['frame','payout'].includes(step.kind)&&sameNonce&&matchesJob(entries[0],journal,profile)&&accountBytes(entries[0]).readUInt32LE(9)===step.offset) ||
            (step.kind==='setup'&&(!entries[1]||entries[1].owner===SystemProgram.programId.toBase58())&&!accountBytes(entries[1]).length) ||
            (step.kind==='token'&&!entries[2]);
          // A fresh signature is safe only after expiry AND a finalized, unchanged cursor.
          if(!finalStatus&&unused){journal.pending=null;save(journal);recent=null;index--;observed='expired';break;}
          throw Error('Transaction expired or confirmation is delayed. Resume to check its status; no new withdrawal was created.');
        }
        await delay(120);
      }
      if(!observed)throw Error('Confirmation is taking longer. Keep this withdrawal and resume it.');
      if(observed==='expired')continue;
      journal.done.push({signature:signed.signature,index,kind:step.kind,lastHeight:signed.lastHeight});journal.pending=null;save(journal);
    }
    journal.includedAt??=Date.now();save(journal);progress({stage:'finalizing',index:steps.length,total:steps.length});
    // Receipt validation uses the actual finalized payout, not an acknowledgement from our server.
    const sig=journal.done.at(-1).signature;let tx;
    for(let i=0;i<180;i++) {
      tx=await rpc('getTransaction',[sig,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
      if(tx)break;await delay(1000);
    }
    if(!tx)throw Error('Payment included; final confirmation is pending. Resume to check again.');
    verifyPayout(tx,r,job.address,profile);
    const signatures=journal.done.map(x=>x.signature);
    const statuses=(await rpc('getSignatureStatuses',[signatures,{searchTransactionHistory:true}])).value;
    if(statuses.some(s=>!s||s.err||s.confirmationStatus!=='finalized'))throw Error('Waiting for all transaction receipts to finalize. Resume to check again.');
    journal.finalizedAt=Date.now();journal.signature=sig;save(journal);return journal;
  } finally {gas.destroy();job.destroy();}
}
export function verifyPayout(tx,r,job,profile=MAIN) {
  const keys=tx.transaction.message.accountKeys,m=tx.meta;
  if(m.err||keys[0]!==r.account||!keys.includes(profile.program))throw Error('Unexpected payout receipt');
  const j=keys.indexOf(job);if(j<0||m.postBalances[j]!==0)throw Error('Proof buffer refund not confirmed');
  const src=r.asset==='SOL'?r.vault:tokenAddress(r.vault,profile.mint),dst=r.asset==='SOL'?r.to:tokenAddress(r.to,profile.mint);
  const delta=address=>{
    const i=keys.indexOf(address);if(i<0)throw Error('Missing payout account');
    if(r.asset==='SOL')return BigInt(m.postBalances[i])-BigInt(m.preBalances[i]);
    const balance=side=>m[side].filter(t=>t.accountIndex===i&&t.mint===profile.mint).reduce((a,t)=>a+BigInt(t.uiTokenAmount.amount),0n);
    return balance('postTokenBalances')-balance('preTokenBalances');
  };
  const fee=BigInt(r.feeLamports||0);
  const repayment=r.kind==='migration-fee'&&r.asset==='SOL'&&r.to===r.account&&!fee;
  if(delta(src)!==-BigInt(r.amount)-(r.asset==='SOL'?fee:0n)||(!repayment&&delta(dst)!==BigInt(r.amount)))throw Error('Payout amount differs from approval');
  if(r.asset==='USDC'){
    const v=keys.indexOf(r.vault);
    if(v<0||BigInt(m.preBalances[v])-BigInt(m.postBalances[v])!==fee)throw Error('Vault SOL fee differs from approval');
  }
  const gasDelta=BigInt(m.postBalances[0])-BigInt(m.preBalances[0]);
  if(gasDelta!==BigInt(m.preBalances[j])+fee+(repayment?BigInt(r.amount):0n)-BigInt(m.fee))throw Error('Relayer reimbursement or buffer refund differs from approval');
  return true;
}
