// Test support for tests/solana-*.test.mjs: a canned Solana RPC and account builders. Not shipped with the signer.
import { getBytes } from 'ethers';
import { PublicKey } from '@solana/web3.js';
import { MAIN, PARAMS } from '../../../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { SOLANA_MAINNET } from '../config.mjs';

export const SYSTEM = '11111111111111111111111111111111';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const RELAYER = SOLANA_MAINNET.relayers[0];
export const RENT = { 0: 890880, 80: 1056640, 165: 1488440, 10902: 56032400 };
const entry = (owner, lamports, data) => ({ data: [Buffer.from(data).toString('base64'), 'base64'], executable: false, lamports, owner, rentEpoch: 0, space: data.length });

export const wallet = (lamports = 1000000) => entry(SYSTEM, lamports, Buffer.alloc(0));
export function vaultAccount({ commitment, nonce = 0, lamports = 50000000, program = MAIN.program, magic = 'BANKv001', parameters = PARAMS }) {
  const data = Buffer.alloc(80);
  data.write(magic, 0, 'latin1'); Buffer.from(getBytes(commitment)).copy(data, 8);
  data.writeBigUInt64LE(BigInt(nonce), 40); Buffer.from(getBytes(parameters)).copy(data, 48);
  return entry(program, lamports, data);
}
export function tokenAccount({ owner, amount = 0, mint = MAIN.mint, state = 1, program = TOKEN }) {
  const data = Buffer.alloc(165);
  new PublicKey(mint).toBuffer().copy(data, 0); new PublicKey(owner).toBuffer().copy(data, 32);
  data.writeBigUInt64LE(BigInt(amount), 64); data[108] = state;
  return entry(program, RENT[165], data);
}
// accounts: address -> account entry. Unknown addresses do not exist.
export function fakeRpc(accounts = {}, { slot = 469000000, genesis = MAIN.genesis, extra = {} } = {}) {
  const calls = [], levels = [];
  const rpc = async (method, params = []) => {
    calls.push(method);
    if (method === 'getMultipleAccounts') levels.push(params[1]?.commitment);
    if (extra[method]) return extra[method](params);
    if (method === 'getGenesisHash') return genesis;
    if (method === 'getSlot') return slot;
    if (method === 'getMinimumBalanceForRentExemption') return RENT[params[0]];
    if (method === 'getMultipleAccounts') return { context: { slot }, value: params[0].map(key => accounts[key] ?? null) };
    throw Error('Unexpected RPC call ' + method);
  };
  rpc.calls = calls; rpc.levels = levels;
  return rpc;
}
