// Re-run the recovered phone's public proof against the real deposit on an isolated mainnet fork.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {JsonRpcProvider,Wallet} from 'ethers';

const dir=path.resolve(process.argv[2]), intent=JSON.parse(fs.readFileSync(path.join(dir,'intent.json')));
if(intent.chain!=='base')throw Error('Expected a Base proof');
const fork=new JsonRpcProvider('http://127.0.0.1:18045',undefined,{cacheTimeout:-1});
if(!(await fork.send('web3_clientVersion',[])).toLowerCase().includes('anvil'))throw Error('Expected private Anvil instance');
await fork.send('anvil_reset',[{forking:{jsonRpcUrl:'https://mainnet.base.org'}}]);
const block=await fork.getBlockNumber();
const fee=new Wallet(fs.readFileSync('keys/fork-relayer','utf8'),fork);
if(fee.address.toLowerCase()===intent.to.toLowerCase())throw Error('Payout and fork fee payer must differ');
await fork.send('anvil_setBalance',[fee.address,'0xde0b6b3a7640000']);
const tmp=fs.mkdtempSync('jobs/replay-');
fs.copyFileSync(path.join(dir,'evm-fixture.json'),path.join(tmp,'evm-fixture.json'));
function run(mode){
 return JSON.parse(execFileSync('node',['ops/base.mjs',mode,tmp],{
   input:JSON.stringify(intent),encoding:'utf8',env:{...process.env,RESERVE_LOCAL_FORK:'1'}}));
}
const before=run('info'),beforeRecipient=await fork.getBalance(intent.to);
const after=run('withdraw'),afterRecipient=await fork.getBalance(intent.to);
if(BigInt(before.balance)-BigInt(after.balance)!==BigInt(intent.amount)||afterRecipient-beforeRecipient!==BigInt(intent.amount)||BigInt(after.nonce)!==BigInt(before.nonce)+1n)throw Error('Release reconciliation failed');
console.log(JSON.stringify({mode:'local Base mainnet fork',forkBlock:block,vault:after.vault,recipient:intent.to,recipientDeltaWei:String(afterRecipient-beforeRecipient),beforeNonce:before.nonce,afterNonce:after.nonce,sourceJob:path.basename(dir)}));
await fork.destroy();

