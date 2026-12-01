// Integration test for the Base mainnet deployment on a local fork only.
import fs from 'node:fs';import {execFileSync} from 'node:child_process';
import {Wallet,JsonRpcProvider,sha256,keccak256} from 'ethers';
import {networks,address,hex,requestMessage} from '../src/network.js';
import {prove} from '../src/prove.js';import {backup,restore} from '../src/device.js';
const p=new JsonRpcProvider('http://127.0.0.1:18045',undefined,{cacheTimeout:-1});
const fee=new Wallet(fs.readFileSync('keys/fork-relayer','utf8'),p);
await p.send('anvil_setBalance',[fee.address,'0xde0b6b3a7640000']);
const wasm=await WebAssembly.compile(fs.readFileSync('site/prover.wasm'));
const seed=crypto.getRandomValues(new Uint8Array(32)), code=await backup(seed),zero='0'.repeat(64);
const data=await prove(seed.slice(),networks.base.domain,zero,wasm);
const commitment=hex(data.meta.authority_commitment),vault=address('base',commitment);
const dir=fs.mkdtempSync('jobs/fork-');
function call(mode,extra={}){
 return JSON.parse(execFileSync('node',['ops/base.mjs',mode,dir],{env:{...process.env,RESERVE_LOCAL_FORK:'1'},input:JSON.stringify({chain:'base',commitment,...extra}),encoding:'utf8'}));
}
const deployed=call('initialize');
const amount=2500000000000n;
await (await fee.sendTransaction({to:vault,value:amount})).wait();
seed.fill(0);
const recovered=await restore(code);
const again=await prove(recovered.slice(),networks.base.domain,zero,wasm);
if(address('base',hex(again.meta.authority_commitment))!==vault)throw Error('Recovery address mismatch');
const state=call('info'),to=Wallet.createRandom().address,msg=requestMessage('base',vault,to,amount,state.nonce,state.expiry);
const request=sha256(msg).slice(2),context=keccak256(msg).slice(2);
const {proof,meta}=await prove(recovered,networks.base.domain,request,wasm,context);
fs.writeFileSync(dir+'/evm-export.json',proof);fs.writeFileSync(dir+'/native-proof.json',JSON.stringify(meta));
execFileSync('/root/NOID/source/experiments/native-vault/.build/python/bin/python',['/root/NOID/source-mainnet/experiments/native-vault/evm/prepare.py',dir]);
const result=call('withdraw',{to,amount:String(amount),nonce:state.nonce,expiry:state.expiry,request,context});
if(result.balance!=='0'||result.nonce!=='1'||await p.getBalance(to)!==amount)throw Error('Balance mismatch');
console.log(JSON.stringify({environment:'local Base mainnet fork',vault,restored:true,withdrawn:String(amount),nonce:result.nonce},null,2));
await p.destroy();

