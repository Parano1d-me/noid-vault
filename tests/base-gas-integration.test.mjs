import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Interface, Transaction, ZeroAddress} from 'ethers';
import {baseGasAccount} from '../multichain/phone/base-gas-account.mjs';
import {buildBaseProofCalls} from '../multichain/phone/base-proof-plan.mjs';
import {signBaseGasPlan} from '../multichain/phone/base-gas-transactions.mjs';
import {baseMainnet} from '../multichain/phone/base-config.mjs';
import {feeDigest} from '../multichain/src/fee-intent.mjs';

const root = new Uint8Array(32).fill(19);
const account = await baseGasAccount(root);
const vault = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';
const owner = '0x'+'13'.repeat(32);
const factoryInterface = new Interface(['function create(bytes32 owner,uint256 index)']);
const vaultInterface = new Interface(['function authorize((address,address,uint256,uint256,address,uint256),(uint256[268],bytes[7],uint256,uint256[12],uint256[3],uint256),(bytes[8],bytes[8],uint256[2])[],bytes)']);
const base = {evaluations:Array(268).fill('0'),roots:Array(7).fill('0x'+'00'.repeat(64)),finalPolynomial:'0',outputs:Array(12).fill('0'),outerInverses:['0','0','0'],queryPowWitness:'0'};
const query = {leaves:Array(8).fill('0x00'),paths:Array(8).fill('0x00'),inverses:['0','0']};
const prepared = [1n]; prepared.toArray=()=>[1n];
const checker = {interface:new Interface(['function prepareCache() returns (tuple(uint256) cached)']),commitment:async()=>owner,prepareCache:async()=>prepared,checkQueries:async()=>true};

for (const initialized of [false,true]) for (const asset of ['ETH','USDC']) {
 test('synthetic module integration '+asset+' '+(initialized?'existing':'first-use'),async()=>{
   const amount='1000', expiry='900', nonce='0';
   const payment=[asset==='ETH'?ZeroAddress:baseMainnet.usdc,recipient,amount,expiry,account.address,0];
   const digest=feeDigest({chainId:8453,vault,parameters:baseMainnet.parameters,nonce,asset:payment[0],recipient,amount,expiry,relayer:account.address,feeWei:0,domain:baseMainnet.feeDomain});
   const calls=await buildBaseProofCalls({vault,owner,payment,nonce,...digest,fixture:{base,queries:Array(64).fill(query)},factoryInterface,vaultInterface,checker,initialized});
   const plan={chainId:8453,account:account.address,vault,commitment:owner,payment:{asset,to:recipient,amount,expiry},maxExecutionFeeWei:'128000000',transactions:calls.map((call,i)=>({...call,nonce:i,gasLimit:'16000000',gasPrice:'1'}))};
   const reviewed={vault,commitment:owner,...plan.payment,maxExecutionFeeWei:plan.maxExecutionFeeWei};
   const journal=await signBaseGasPlan(root,plan,reviewed);
   assert.equal(journal.transactions.length,initialized?7:8);
   for(const entry of journal.transactions) {
     const tx=Transaction.from(entry.raw);
     assert.equal(tx.from,account.address);
     assert.equal(tx.value,0n);
     assert.equal(tx.chainId,8453n);
   }
   assert.equal((await baseGasAccount(new Uint8Array(root))).address,account.address);
 });
}
