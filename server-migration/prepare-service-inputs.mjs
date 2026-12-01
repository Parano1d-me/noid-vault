// Run only on the new host. Creates operating keys locally; prints public addresses only.
import fs from 'node:fs';
import path from 'node:path';
import {createHash, randomBytes} from 'node:crypto';
import {createRequire} from 'node:module';
const SOURCE='/opt/noid/releases/e90bb51';
const require=createRequire(SOURCE+'/package.json');
const {Wallet}=require('ethers');
const {Keypair,PublicKey}=require('@solana/web3.js');
if(process.getuid()!==0)throw Error('Root required');
process.umask(0o077);
const program='EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP';
const loader=new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const programData=PublicKey.findProgramAddressSync([new PublicKey(program).toBuffer()],loader)[0].toBase58();
const expected='ed6714a71eb83971afcc2ae5a99821b70e47f0189840ea6e1b39511566d66516';
let elf;
for(const url of ['https://api.mainnet-beta.solana.com','https://solana-rpc.publicnode.com']){
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getMultipleAccounts',params:[[program,programData],{encoding:'base64',commitment:'finalized'}]}),signal:AbortSignal.timeout(45000)});
  if(!response.ok)throw Error('Program read failed at '+new URL(url).hostname);
  const result=await response.json();
  const [p,d]=result.result?.value??[];
  if(!p?.executable||p.owner!==loader.toBase58()||d?.owner!==loader.toBase58())throw Error('Unexpected verifier accounts');
  const pointer=Buffer.from(p.data[0],'base64'),bytes=Buffer.from(d.data[0],'base64');
  if(!pointer.equals(Buffer.concat([Buffer.from([2,0,0,0]),new PublicKey(programData).toBuffer()])))throw Error('Program data pointer mismatch');
  if(bytes.length<=45||bytes.readUInt32LE(0)!==3||bytes[12]!==0)throw Error('Verifier is not immutable');
  elf=bytes.subarray(45);
  if(createHash('sha256').update(elf).digest('hex')!==expected)throw Error('Deployed verifier checksum mismatch');
}
const assets='/opt/noid/assets';fs.mkdirSync(assets,{recursive:true,mode:0o755});fs.chmodSync(assets,0o755);
fs.writeFileSync(assets+'/solana-existing.so',elf,{mode:0o644});
fs.chmodSync(assets+'/solana-existing.so',0o644);
for(const role of ['base','solana'])fs.mkdirSync('/etc/noid/credentials/'+role,{recursive:true,mode:0o700});
const baseKey='/etc/noid/credentials/base/key',solKey='/etc/noid/credentials/solana/key';
if(!fs.existsSync(baseKey))fs.writeFileSync(baseKey,'0x'+randomBytes(32).toString('hex')+'\n',{flag:'wx',mode:0o600});
if(!fs.existsSync(solKey)){
  const pair=Keypair.generate();fs.writeFileSync(solKey,JSON.stringify(Array.from(pair.secretKey)),{flag:'wx',mode:0o600});
}
const base=new Wallet(fs.readFileSync(baseKey,'utf8').trim()).address;
const solana=Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(solKey,'utf8')))).publicKey.toBase58();
const config={network:'mainnet',profile:{genesis:'5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',program,mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',chain:'solana-mainnet'},port:8790,transportPort:8791,state:'/var/lib/noid-solana-existing-fees',rpc:'https://api.mainnet-beta.solana.com',rpcSpacingMs:300,transport:'http://127.0.0.1:8791',relayer:solana,payerKey:'/run/credentials/noid-solana-existing-fees.service/key',payerKeyJSON:true,elf:assets+'/solana-existing.so',elfSHA256:expected,recoveryWitnessRpc:'https://solana-rpc.publicnode.com'};
// Old website-only relay is excluded by the approved server-move plan.
fs.mkdirSync('/opt/noid/config',{recursive:true,mode:0o755});fs.chmodSync('/opt/noid/config',0o755);
for(const [file,value] of [['solana.json',config],['sol-rpc.json',{http_url:'https://api.mainnet-beta.solana.com',websocket_url:'wss://api.mainnet-beta.solana.com'}],['service-addresses.json',{base,solana,elfSHA256:expected,keysGeneratedOnNewHost:true}]]){
  const target=path.join('/opt/noid/config',file);
  fs.writeFileSync(target,JSON.stringify(value,null,2)+'\n',{mode:0o644});fs.chmodSync(target,0o644);
}
console.log(JSON.stringify({base,solana,elfSHA256:expected,keysGeneratedOnNewHost:true}));
