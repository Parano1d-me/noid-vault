import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {ContractFactory, Interface, ZeroAddress, formatEther, keccak256} from 'ethers';
import {rpc} from './network-snapshot.mjs';
const prefix='evidence/';
const read=n=>JSON.parse(readFileSync(prefix+n+'.json'));
const selected=process.argv[2]??'all';
async function base(){
  const base=read('base-sepolia-live');
  const url='https://base-sepolia-rpc.publicnode.com';
  const block=n=>'0x'+n.toString(16);
  assert.equal(Number(await rpc(url,'eth_chainId')),84532);
  const receipts={};
  for(const [key,t] of Object.entries(base.transactions)){
    const r=await rpc(url,'eth_getTransactionReceipt',[t.hash]);
    assert.equal(r.status,'0x1');
    assert.equal(r.transactionHash,t.hash);
    assert.equal(r.blockHash,t.blockHash);
    assert.equal(r.from.toLowerCase(),base.payer.toLowerCase());
    assert.equal(BigInt(r.gasUsed),BigInt(t.gas));
    receipts[key]=r;
  }
  const u='0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const abi=new Interface(['function balanceOf(address) view returns(uint256)','function nonce() view returns(uint256)','function parameters() view returns(bytes32)','function verifier() view returns(address)','function authority() view returns(bytes32)','function enabled(address) view returns(bool)','event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)']);
  const call=async(to,method,args,tag)=>abi.decodeFunctionResult(method,await rpc(url,'eth_call',[{to,data:abi.encodeFunctionData(method,args)},tag]))[0];
  const params=await call(base.vault,'parameters',[],'latest');
  const artifacts=read('temp/contracts');
  const code={};
  for(const [id,addr] of [['VVerifier',base.verifier],['ReserveFactory',base.factory],['ReserveVault',base.vault]]){
    code[id]=keccak256(await rpc(url,'eth_getCode',[addr,'latest']));assert.equal(code[id],base.runtimeHashes[addr]);
    if(id==='ReserveVault')continue;
    const args=id==='VVerifier'?[]:[base.verifier,params,[u]];
    const want=await new ContractFactory(artifacts[id].abi,artifacts[id].bytecode).getDeployTransaction(...args);
    const sent=await rpc(url,'eth_getTransactionByHash',[receipts['deploy-'+id].transactionHash]);
    assert.equal(sent.input.toLowerCase(),want.data.toLowerCase());
  }
  assert.equal(await call(base.vault,'verifier',[],'latest'),base.verifier);
  assert(await call(base.vault,'enabled',[u],'latest'));
  const out={chainId:84532,verificationRpc:url,codeHashes:code,assets:{}};
  assert.deepEqual(Object.keys(base.assets).sort(),['ETH','USDC']);
  for(const [symbol,a] of Object.entries(base.assets)){
    assert(a.complete && a.payments.length===2);
    const bal=async(addr,tag)=>symbol==='ETH'?BigInt(await rpc(url,'eth_getBalance',[addr,tag])):await call(u,'balanceOf',[addr],tag);
    const deposit=receipts['deposit-'+symbol];
    const dn=Number(deposit.blockNumber);
    assert.equal(await bal(base.vault,block(dn))-await bal(base.vault,block(dn-1)),BigInt(a.deposit.units));
    const payments=[];
    for(const [i,p] of a.payments.entries()){
      const proof=Object.entries(receipts).filter(([key])=>key.startsWith(symbol+'-'+i+'-')).map(([,v])=>v);
      assert.equal(proof.length,7);
      const first=Number(proof[0].blockNumber),last=Number(proof.at(-1).blockNumber);
      assert.equal(proof.at(-1).transactionHash,p.hash);
      const log=proof.at(-1).logs.filter(l=>l.address.toLowerCase()===base.vault.toLowerCase()).map(l=>abi.parseLog(l)).find(l=>l?.name==='Withdrawn');
      assert(log);assert.equal(log.args.recipient,base.recipient);assert.equal(log.args.asset,symbol==='ETH'?ZeroAddress:u);
      assert.equal(log.args.amount,BigInt(p.units));assert.equal(log.args.withdrawalNonce+1n,BigInt(p.nonceAfter));
      assert.equal(await bal(base.recipient,block(last))-await bal(base.recipient,block(first-1)),BigInt(p.units));
      assert.equal(await bal(base.vault,block(first-1))-await bal(base.vault,block(last)),BigInt(p.units));
      const gas=proof.reduce((v,r)=>v+BigInt(r.gasUsed),0n);
      const execution=proof.reduce((v,r)=>v+BigInt(r.gasUsed)*BigInt(r.effectiveGasPrice),0n);
      const data=proof.reduce((v,r)=>v+BigInt(r.l1Fee),0n);
      const headers=await Promise.all([first,last].map(n=>rpc(url,'eth_getBlockByNumber',[block(n),false])));
      payments.push({transaction:p.hash,block:last,units:p.units,nonceAfter:p.nonceAfter,transactions:proof.length,
        secondsFromFirstToLast:Number(headers[1].timestamp)-Number(headers[0].timestamp),
        gas:String(gas),executionFeeWei:String(execution),l1DataFeeWei:String(data),executionPlusL1TestETH:formatEther(execution+data)});
    }
    out.assets[symbol]={deposit:deposit.transactionHash,units:a.deposit.units,payments};
  }
  const safe=Number((await rpc(url,'eth_getBlockByNumber',['safe',false])).number);
  const finalized=Number((await rpc(url,'eth_getBlockByNumber',['finalized',false])).number);
  const last=Math.max(...Object.values(receipts).map(r=>Number(r.blockNumber)));
  Object.assign(out,{vault:base.vault,highestReceiptBlock:last,safeBlock:safe,finalizedBlock:finalized,allSafe:safe>=last,allFinalized:finalized>=last});
  return out;
}
async function sol(){
  const s=read('solana-devnet-live'),d=read('solana-devnet-deployment');
  const u='https://api.devnet.solana.com';
  assert.equal(await rpc(u,'getGenesisHash'),s.genesis);
  const opts={commitment:'finalized',encoding:'base64'};
  const acc=async a=>(await rpc(u,'getAccountInfo',[a,opts])).value;
  const executable=await acc(d.program_id),data=await acc(d.program_data);
  assert(executable.executable && data.owner===executable.owner);
  const bytes=Buffer.from(data.data[0],'base64');
  assert.equal(bytes[12],0);
  const sha=(await import('node:crypto')).createHash('sha256').update(bytes.subarray(45)).digest('hex');
  assert.equal(sha,d.elf_sha256);
  const entries=Object.entries(s.transactions);
  for(let i=0;i<entries.length;i+=200){
    const slice=entries.slice(i,i+200);
    const list=(await rpc(u,'getSignatureStatuses',[slice.map(([,v])=>v.signature),{searchTransactionHistory:true}])).value;
    for(const [idx,v] of list.entries()){
      assert.equal(v?.err,null);assert.equal(v.confirmationStatus,'finalized',slice[idx][0]);
    }
  }
  const vault=await acc(s.vault), counter=Number(Buffer.from(vault.data[0],'base64').readBigUInt64LE(40));
  const out={genesis:s.genesis,program:s.program,sha256:sha,immutable:true,vault:s.vault,verificationRpc:u,
    finalizedVaultTransactions:entries.length,finalizedVaultNonce:counter,assets:{}};
  const pubUSDC='4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
  assert.deepEqual(Object.keys(s.assets).sort(),['SOL','USDC']);
  const tx=async sig=>await rpc(u,'getTransaction',[sig,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:1}]);
  for(const [symbol,a] of Object.entries(s.assets)){
    assert(a.complete && a.payments.length===2);
    const isToken=symbol==='USDC';
    const delta=(r,owner)=>{
      if(!isToken){
        const i=r.transaction.message.accountKeys.indexOf(owner);assert(i>=0);
        return r.meta.postBalances[i]-r.meta.preBalances[i];
      }
      const sum=k=>r.meta[k].filter(t=>t.mint===pubUSDC&&t.owner===owner).reduce((v,t)=>v+Number(t.uiTokenAmount.amount),0);
      return sum('postTokenBalances')-sum('preTokenBalances');
    };
    const deposit=await tx(a.deposit.signature); assert(deposit && !deposit.meta.err);
    assert.equal(delta(deposit,s.vault),a.deposit.units);
    const payments=[];
    for(const p of a.payments){
      const r=await tx(p.signature),close=await tx(p.closeSignature);
      assert(r && !r.meta.err && close && !close.meta.err);
      assert.equal(delta(r,s.recipient),p.units);assert.equal(delta(r,s.vault),-p.units);
      const refund=deltaNative(close,s.payer)+close.meta.fee;
      assert.equal(refund,p.bufferRentLamports);
      payments.push({signature:p.signature,slot:r.slot,units:p.units,nonceAfter:p.nonceAfter,proofFrames:p.frames,
        finalComputeUnits:r.meta.computeUnitsConsumed,refundedBufferLamports:refund,payoutTxFeeLamports:r.meta.fee});
    }
    out.assets[symbol]={deposit:a.deposit.signature,depositUnits:a.deposit.units,payments};
  }
  assert.equal(counter,Object.values(out.assets).reduce((v,a)=>v+a.payments.length,0));
  return out;
}
function deltaNative(tx,owner){const i=tx.transaction.message.accountKeys.indexOf(owner);assert(i>=0);return tx.meta.postBalances[i]-tx.meta.preBalances[i]}
for(const [id,fn] of [['base',base],['solana',sol]]){
  if(selected!==id&&selected!=='all')continue;
  const result=await fn();result.checkedAt=new Date().toISOString();
  const file=prefix+id+'-public-acceptance.json';writeFileSync(file+'.new',JSON.stringify(result,null,2)+'\n');renameSync(file+'.new',file);
  console.log(id,JSON.stringify({assets:Object.keys(result.assets),finality:result.allFinalized??true}));
}
