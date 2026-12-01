import fs from 'node:fs';
import solc from 'solc';
import {Contract,Interface,Wallet,JsonRpcProvider,keccak256,getCreateAddress,formatEther} from 'ethers';
const source='/root/NOID/source-mainnet/experiments/native-vault';
const read=p=>JSON.parse(fs.readFileSync(p));
const published=read(source+'/results/optimized-evm/compiled.json');
const ref=read(source+'/results/base-sepolia/strong-public-normal-1/live-result.json');
const files=fs.readdirSync(source+'/evm').filter(f=>f.endsWith('.sol'));
const input={language:'Solidity',sources:Object.fromEntries(files.map(f=>[f,{content:fs.readFileSync(source+'/evm/'+f,'utf8')}])),settings:{optimizer:{enabled:true,runs:200},viaIR:true,evmVersion:'cancun',outputSelection:{'*':{'*':['abi','evm.bytecode.object','evm.deployedBytecode.object']}}}};
const compiled=JSON.parse(solc.compile(JSON.stringify(input)));
for(const n of ['VVerifier','Parano1dFactory','Parano1dVault']){
 if(compiled.contracts[n+'.sol'][n].evm.bytecode.object!==published[n+'.sol'][n].evm.bytecode.object)throw Error('Rebuild differs: '+n);
}
const p=new JsonRpcProvider('https://mainnet.base.org',undefined,{batchMaxCount:1,cacheTimeout:-1});
if((await p.getNetwork()).chainId!==8453n)throw Error('Wrong chain');
const signer=new Wallet(fs.readFileSync('/root/NOID/reserve-wallet/keys/base-relayer','utf8'),p);
const logFile='deploy-journal.json',log=fs.existsSync(logFile)?read(logFile):{};
async function deploy(n,args){
 const c=published[n+'.sol'][n];const data='0x'+c.evm.bytecode.object+new Interface(c.abi).encodeDeploy(args).slice(2);
 if(!log[n]){
  const nonce=await p.getTransactionCount(signer.address,'pending'),address=getCreateAddress({from:signer.address,nonce});
  const estimate=await p.estimateGas({from:signer.address,data});
  const gas=BigInt(await p.send('eth_gasPrice',[]));
  const gasLimit=estimate*110n/100n;
  if(gasLimit*gas>40000000000000n||gas>10000000n)throw Error('Requote deployment before spending');
  const raw=await signer.signTransaction({type:0,chainId:8453,nonce,data,gasLimit,gasPrice:gas});
  log[n]={address,hash:keccak256(raw),raw};
  fs.writeFileSync(logFile,JSON.stringify(log),{mode:0o600});
 }
 const record=log[n];
 let r=await p.getTransactionReceipt(record.hash);
 if(!r){if(!await p.getTransaction(record.hash))await p.broadcastTransaction(record.raw);r=await p.waitForTransaction(record.hash,1,120000)}
 if(r.status!==1||r.contractAddress!==record.address)throw Error('Deployment failed');
 const code=await p.getCode(record.address);
 if(code.length!==2+c.evm.deployedBytecode.object.length)throw Error('Code length mismatch');
 if(n==='VVerifier' && keccak256(code)!==ref.verifier.code_keccak256)throw Error('Verifier hash mismatch');
 return {address:record.address,hash:keccak256(code),tx:record.hash};
}
const verifier=await deploy('VVerifier',[]),factory=await deploy('Parano1dFactory',[verifier.address,ref.parameters]);
const check=new Contract(factory.address,published['Parano1dFactory.sol'].Parano1dFactory.abi,p);
if(await check.verifier()!==verifier.address||await check.parameters()!==ref.parameters)throw Error('Factory immutables mismatch');
const out={chainId:8453,sourceCommit:'11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c',parameters:ref.parameters,verifier,factory,bytecode:'0x'+published['Parano1dVault.sol'].Parano1dVault.evm.bytecode.object};
fs.writeFileSync('src/base-deployment.json',JSON.stringify(out,null,2));
console.log(JSON.stringify({...out,bytecode:undefined,balance:formatEther(await p.getBalance(signer.address))},null,2));await p.destroy();

