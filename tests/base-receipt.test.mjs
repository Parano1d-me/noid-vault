import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Interface, ZeroAddress } from 'ethers';
import { verifyBaseReceipt } from '../multichain/phone/base-receipt.mjs';
const abi = new Interface(['event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)', 'event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount)']);
const vault='0x1111111111111111111111111111111111111111';
const to='0x2222222222222222222222222222222222222222';
const relayer='0x3333333333333333333333333333333333333333';
const usdc='0x4444444444444444444444444444444444444444';
const hash='0x'+'12'.repeat(32), blockHash='0x'+'34'.repeat(32);
const expected={vault,to,relayer,asset:'ETH',amount:'42',feeWei:'7',nonce:'2',signature:hash};
function makeLog(name, values) {return {address:vault,...abi.encodeEventLog(abi.getEvent(name),values)}}
const receipt={status:'0x1',transactionHash:hash,to:vault,from:relayer,blockNumber:'0x100',blockHash,logs:[makeLog('Withdrawn',[2,ZeroAddress,to,42]),makeLog('RelayFeePaid',[2,relayer,7])]};
function setup(overrides={}) {globalThis.fetch=async (_url,req)=>{const method=JSON.parse(req.body).method;const result=({eth_chainId:'0x2105',eth_getTransactionReceipt:receipt,eth_getBlockByNumber:{hash:blockHash,number:'0x100'},...overrides})[method];return {ok:true,json:async()=>({result})};};}
test('independently verifies payment events, canonical block and finality',async()=>{setup();const r=await verifyBaseReceipt(expected,usdc);assert.equal(r.finalized,true);});
test('rejects invented receipt, altered payment and wrong block',async()=>{setup({eth_getTransactionReceipt:null});await assert.rejects(()=>verifyBaseReceipt(expected,usdc));setup();await assert.rejects(()=>verifyBaseReceipt({...expected,amount:'43'},usdc));setup({eth_getBlockByNumber:{hash:'0x'+'99'.repeat(32),number:'0x100'}});await assert.rejects(()=>verifyBaseReceipt(expected,usdc));});
