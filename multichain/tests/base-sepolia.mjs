import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync,mkdirSync,renameSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {AbiCoder,Contract,ContractFactory,JsonRpcProvider,Wallet,ZeroAddress,hexlify,keccak256,Transaction} from 'ethers';
import {createBackup,proveAfterRestore} from './recovered-proof.mjs';
import {authorityDomain,digest} from '../src/intent.mjs';

process.umask(0o077);
const root='/root/NOID/reserve-multichain';
const privateDir='/root/NOID/multichain-test-keys';
const work=root+'/evidence/temp/base-sepolia';
mkdirSync(work,{recursive:true});
const addressUSDC='0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const chainId=84532;
const provider=new JsonRpcProvider('https://sepolia.base.org',undefined,{batchMaxCount:1,cacheTimeout:-1,pollingInterval:1200});
const payer=new Wallet(readFileSync(privateDir+'/evm-relay','utf8').trim(),provider);
assert.equal(payer.address,'0xB2141AE95333e474E0f0ad9EBEAE1B4CB7bf7880');
assert.equal(Number((await provider.getNetwork()).chainId),chainId);
const artifacts=JSON.parse(readFileSync(root+'/evidence/temp/contracts.json'));
const build=JSON.parse(readFileSync(root+'/evidence/build.json'));
const eth=ZeroAddress,abi=AbiCoder.defaultAbiCoder();
const usdc=new Contract(addressUSDC,['function balanceOf(address) view returns(uint256)','function decimals() view returns(uint8)','function symbol() view returns(string)','function transfer(address,uint256) returns(bool)'],payer);
assert.equal(await usdc.decimals(),6n);
assert.equal(await usdc.symbol(),'USDC');
const rootFile=privateDir+'/base-staging-NR1',recFile=privateDir+'/base-staging-recipient';
if(!existsSync(rootFile))writeFileSync(rootFile,await createBackup(),{flag:'wx'});
if(!existsSync(recFile))writeFileSync(recFile,Wallet.createRandom().privateKey,{flag:'wx'});
const recipient=new Wallet(readFileSync(recFile,'utf8')).address;
const out=root+'/evidence/base-sepolia-live.json';
const doc=existsSync(out)?JSON.parse(readFileSync(out)):{network:'Base Sepolia',chainId,payer:payer.address,recipient,assets:{},transactions:{}};
assert.equal(doc.recipient,recipient);
const json=o=>JSON.stringify(o,(_,v)=>typeof v==='bigint'?String(v):v,2)+'\n';
function save(){writeFileSync(out+'.new',json(doc));renameSync(out+'.new',out)}
async function send(label,request) {
  const file=work+'/'+label+'.signed';
  let raw;
  if(existsSync(file))raw=readFileSync(file,'utf8');
  else{
    const chain=Number(await provider.send('eth_chainId',[])); assert.equal(chain,chainId);
    const tx=await payer.populateTransaction({...request,chainId});
    raw=await payer.signTransaction(tx);writeFileSync(file,raw,{flag:'wx'});
  }
  const signed=Transaction.from(raw);
  assert.equal(signed.chainId,BigInt(chainId));
  let receipt=await provider.getTransactionReceipt(signed.hash);
  if(!receipt){
    try {await provider.broadcastTransaction(raw)} catch(e) {
      const pending=await provider.getTransaction(signed.hash);
      if(!pending && !await provider.getTransactionReceipt(signed.hash))throw Error(label+' '+(e.info?.error?.message??e.shortMessage??'submission failed'));
    }
    receipt=await provider.waitForTransaction(signed.hash,1,120000);
  }
  assert.equal(receipt?.status,1,label);
  doc.transactions[label]={hash:receipt.hash,block:receipt.blockNumber,blockHash:receipt.blockHash,gas:receipt.gasUsed.toString(),deployed:receipt.contractAddress};
  save();console.log(label,receipt.hash);return receipt;
}
async function deploy(name,args){
  const artifact=artifacts[name];assert.equal(keccak256(artifact.bytecode),build.contracts[name].creationHash);
  const factory=new ContractFactory(artifact.abi,artifact.bytecode,payer);
  const r=await send('deploy-'+name,await factory.getDeployTransaction(...args));
  const code=await provider.getCode(r.contractAddress);
  assert(code.length>2);
  return new Contract(r.contractAddress,artifact.abi,payer);
}
async function proof(dir,req,ctx){
  mkdirSync(dir,{recursive:true});
  return proveAfterRestore(readFileSync(rootFile,'utf8'),dir,authorityDomain(chainId).slice(2),req,ctx);
}
const balance=(address,token,block='latest')=>token?usdc.balanceOf(address,{blockTag:block}):provider.getBalance(address,block);
async function main(){
  const meta=await proof(work,'0'.repeat(64),'0'.repeat(64));
  const commitment=hexlify(Uint8Array.from(meta.authority_commitment)),params=hexlify(Uint8Array.from(meta.parameter_id));
  const checker=await deploy('VVerifier',[]);
  const factory=await deploy('ReserveFactory',[checker.target,params,[addressUSDC]]);
  const addr=await factory.addressOf(commitment,0);
  await send('create',await factory.create.populateTransaction(commitment,0));
  const vault=new Contract(addr,artifacts.ReserveVault.abi,payer);
  assert.equal(await vault.verifier(),checker.target);assert.equal(await vault.authority(),commitment);assert.equal(await vault.parameters(),params);
  assert(await vault.enabled(addressUSDC));
  doc.verifier=checker.target;doc.factory=factory.target;doc.vault=addr;doc.runtimeHashes={};
  for(const a of [checker.target,factory.target,addr])doc.runtimeHashes[a]=keccak256(await provider.getCode(a));
  save();
  for(const [symbol,token,total,amounts] of [['ETH',false,30000000000000n,[10000000000000n,20000000000000n]],['USDC',true,1000000n,[370000n,630000n]]]){
    const a=doc.assets[symbol]??={payments:[]};
    if(a.complete)continue;
    if(!doc.transactions['deposit-'+symbol] && token && await usdc.balanceOf(payer.address)<total){
      // Acquire only test USDC from the official Base Sepolia router using a bounded amount of faucet ETH.
      const router=new Contract('0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4',[
        'function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns(uint256)',
        'function WETH9() view returns(address)'
      ],payer);
      const input=800000000000000n, weth=await router.WETH9();
      assert.equal(weth,'0x4200000000000000000000000000000000000006');
      for(const fee of [100,500,3000,10000]){
        const args=[weth,addressUSDC,fee,payer.address,input,total,0n];
        try{await router.exactInputSingle.staticCall(args,{value:input})}catch{continue}
        await send('acquire-test-USDC',await router.exactInputSingle.populateTransaction(args,{value:input,gasLimit:600000}));break;
      }
      if(await usdc.balanceOf(payer.address)<total){a.state='awaiting one issuer test USDC';save();continue}
    }
    const deposit=await send('deposit-'+symbol,token?await usdc.transfer.populateTransaction(addr,total):{to:addr,value:total});
    const initial=await balance(addr,token,deposit.blockNumber-1);
    assert.equal(await balance(addr,token,deposit.blockNumber)-initial,total);
    a.deposit={units:String(total),hash:deposit.hash};save();
    for(let round=0;round<amounts.length;round++){
      if(a.payments[round]) continue;
      const label=symbol+'-'+round,dir=work+'/'+label;
      mkdirSync(dir,{recursive:true});
      const intentPath=dir+'/intent.json';
      if(!existsSync(intentPath))writeFileSync(intentPath,json({nonce:String(await vault.nonce()),expiry:await provider.getBlockNumber()+25000}));
      const {nonce,expiry}=JSON.parse(readFileSync(intentPath));
      const amount=amounts[round],pay=[token?addressUSDC:eth,recipient,amount,expiry];
      const {request,context}=digest({chainId,vault:addr,parameters:params,nonce:BigInt(nonce),asset:pay[0],recipient,amount,expiry});
      const fixture=dir+'/evm-fixture.json';
      if(!existsSync(fixture)){
        const bound=await vault.digests(pay);assert.deepEqual([...bound],[request,context]);
        const keys=await proof(dir,request.slice(2),context.slice(2));assert.equal(hexlify(Uint8Array.from(keys.authority_commitment)),commitment);
        execFileSync('/root/NOID/source/experiments/native-vault/.build/python/bin/python',['/root/NOID/reserve-mainnet/ops/prepare-proof.py',dir],{stdio:'pipe'});
      }
      const f=JSON.parse(readFileSync(fixture)),b=f.base;
      const base=[b.evaluations,b.roots,b.finalPolynomial,b.outputs,b.outerInverses,b.queryPowWitness];
      const cache=abi.encode([checker.interface.getFunction('prepareCache').outputs[0]],[await checker.prepareCache(base,request,context,{gasLimit:16000000})]);
      let receipt=await send(label+'-init',await vault.authorize.populateTransaction(pay,base,[],'0x',{gasLimit:16000000}));
      const start=receipt.blockNumber-1;
      const before=await balance(recipient,token,start),vaultBefore=await balance(addr,token,start);
      for(let i=0;i<64;i+=12){
        const chunk=f.queries.slice(i,i+12).map(q=>[q.leaves,q.paths,q.inverses]);
        receipt=await send(label+'-'+i,await vault.authorize.populateTransaction(pay,base,chunk,cache,{gasLimit:16000000}));
        if(i+12<64){
          assert.equal(await vault.nonce({blockTag:receipt.blockNumber}),BigInt(nonce));
          assert.equal(await balance(recipient,token,receipt.blockNumber),before);
        }
      }
      const end=receipt.blockNumber;
      assert.equal(await balance(recipient,token,end)-before,amount);
      assert.equal(vaultBefore-await balance(addr,token,end),amount);
      assert.equal(await vault.nonce({blockTag:end}),BigInt(nonce)+1n);
      a.payments[round]={round:round+1,units:String(amount),nonceAfter:String(BigInt(nonce)+1n),restoredNR1:true,recipientCredit:String(amount),vaultDebit:String(amount),hash:receipt.hash,block:end};
      save();
    }
    a.complete=true;a.state='verified';save();
  }
}
try {await main()} catch(e){console.error(e.info?.error?.message??e.shortMessage??String(e));process.exitCode=1} finally{provider.destroy()}
