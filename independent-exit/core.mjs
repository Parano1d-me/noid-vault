// Local building blocks for a separately distributed signer. This module is not
// a complete signer: a trusted UI, authenticated journal, and packaging are required.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Contract, Interface, JsonRpcProvider, ZeroAddress, getAddress, hexlify, parseUnits } from 'ethers';
import { prove } from '../src/prove.js';
import { authorityDomain } from '../multichain/src/intent.mjs';
import { feeDigest } from '../multichain/src/fee-intent.mjs';
import { baseMainnet, baseReserve } from '../multichain/phone/base-config.mjs';
import { baseGasAccount } from '../multichain/phone/base-gas-account.mjs';
import { buildBaseProofCalls } from '../multichain/phone/base-proof-plan.mjs';
import { prepareBaseUserWithdrawal } from '../multichain/phone/base-user-withdrawal.mjs';
import { legacyBaseAddress, legacyBaseDigest, legacyBaseDomain, legacyVaultInterface, legacyProofCalls, signLegacyBaseExit } from '../multichain/phone/base-legacy.mjs';
import { signBaseGasTransfer } from '../multichain/phone/base-gas-transfer.mjs';
import { expand } from './expand.mjs';
import { feeVault, isFeeMode } from './base-vaults.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const artifact = JSON.parse(await fs.readFile(path.join(here, 'contracts.json'), 'utf8'));
const verifierAbi = artifact.VVerifier.abi;

export function connectBase(url) {
  const parsed = new URL(url);
  if (parsed.username || parsed.password || !['https:', 'http:'].includes(parsed.protocol) ||
      (parsed.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)))
    throw Error('Use an HTTPS Base RPC or a local test endpoint');
  return new JsonRpcProvider(url, 8453, { batchMaxCount: 1, cacheTimeout: -1 });
}

// Public identity derivation is local so unlocking does not depend on a network.
export async function inspectVaultIdentity(root, mode) {
  if (mode !== 'legacy' && !isFeeMode(mode)) throw Error('Choose a supported vault');
  const domain = mode === 'legacy' ? legacyBaseDomain : authorityDomain(8453).slice(2);
  const wasm = await WebAssembly.compile(await fs.readFile(path.join(here, 'prover.wasm')));
  const identity = await prove(new Uint8Array(root), domain, '0'.repeat(64), wasm);
  const commitment = hexlify(Uint8Array.from(identity.meta.authority_commitment));
  const vault = mode === 'legacy' ? legacyBaseAddress(commitment) : baseReserve(commitment, feeVault(mode).bytecode, feeVault(mode).config);
  return { mode, domain, commitment, vault };
}

export async function inspectVault(root, provider, mode) {
  if ((await provider.getNetwork()).chainId !== 8453n) throw Error('Expected Base mainnet');
  const identity = await inspectVaultIdentity(root, mode), { vault } = identity;
  const [code, eth, usdc] = await Promise.all([
    provider.getCode(vault), provider.getBalance(vault),
    isFeeMode(mode) ? new Contract(baseMainnet.usdc, ['function balanceOf(address) view returns(uint256)'], provider).balanceOf(vault) : 0n,
  ]);
  const initialized = code !== '0x';
  const nonce = initialized ? await new Contract(vault, ['function nonce() view returns(uint256)'], provider).nonce() : 0n;
  return { ...identity, initialized, nonce: String(nonce), eth: String(eth), usdc: String(usdc) };
}

export async function inspect(root, provider, mode) {
  const state = await inspectVault(root, provider, mode);
  const account = (await baseGasAccount(root)).address;
  return { ...state, account, gas: String(await provider.getBalance(account)) };
}

// Input is collected and later reviewed entirely by a separately trusted UI.
export async function reviewWithdrawal(state, provider, { asset, recipient, amount }) {
  if (!['ETH', 'USDC'].includes(asset) || (state.mode === 'legacy' && asset !== 'ETH')) throw Error('Unsupported asset for this vault');
  const to = getAddress(recipient);
  if (to === ZeroAddress || to === getAddress(state.vault)) throw Error('Choose a different recipient');
  const units = parseUnits(amount, asset === 'ETH' ? 18 : 6);
  if (units <= 0n || units > BigInt(asset === 'ETH' ? state.eth : state.usdc)) throw Error('Amount exceeds the vault balance');
  const price = BigInt(await provider.send('eth_gasPrice', []));
  if (price <= 0n) throw Error('Invalid network gas price');
  const lengths = state.initialized ? [10600,126900,126900,126900,126900,126900,57000] : [900,10600,126900,126900,126900,126900,126900,57000];
  const oracle = new Contract('0x420000000000000000000000000000000000000F', ['function getL1FeeUpperBound(uint256) view returns(uint256)'], provider);
  let l1 = 0n;
  for (const length of lengths) l1 += await oracle.getL1FeeUpperBound(length + 200);
  const block = await provider.getBlockNumber();
  return { mode: state.mode, commitment: state.commitment, vault: state.vault, account: state.account,
    asset, to, amount: String(units), nonce: state.nonce, expiry: String(BigInt(block) + 2400n),
    gasPrice: String(price), gasLimits: lengths.map(() => '16000000'),
    maxExecutionFeeWei: String(16000000n * BigInt(lengths.length) * price), maxL1FeeWei: String(l1) };
}

export async function reviewGasTransfer(state, provider, { recipient, amount }) {
  const to = getAddress(recipient);
  if (to === ZeroAddress || to === getAddress(state.account)) throw Error('Choose a different recipient');
  const value = parseUnits(amount, 18);
  if (value <= 0n) throw Error('Enter a positive amount');
  const price = BigInt(await provider.send('eth_gasPrice', []));
  if (price <= 0n) throw Error('Invalid network gas price');
  const estimated = await provider.estimateGas({ from: state.account, to, value });
  const gasLimit = (estimated * 120n + 99n) / 100n;
  const execution = gasLimit * price;
  const oracle = new Contract('0x420000000000000000000000000000000000000F', ['function getL1FeeUpperBound(uint256) view returns(uint256)'], provider);
  const l1 = await oracle.getL1FeeUpperBound(500);
  if (await provider.getBalance(state.account) < value + execution + l1) throw Error('The gas account needs enough ETH for the transfer and fees');
  return { kind: 'gas-transfer', account: state.account, vault: state.vault, mode: state.mode, to, value: String(value),
    gasLimit: String(gasLimit), gasPrice: String(price), maxExecutionFeeWei: String(execution), maxL1FeeWei: String(l1) };
}

export async function prepareGasTransfer(root, provider, reviewed) {
  if (reviewed.kind !== 'gas-transfer') throw Error('Expected a reviewed gas account transfer');
  return signBaseGasTransfer(root, reviewed, provider);
}

// A successful final call is not enough: verify the actual payment event.
export async function verifyWithdrawalOutcome(provider, reviewed, journal) {
  const final = journal.transactions.at(-1);
  const receipt = await provider.getTransactionReceipt(final.hash);
  if (!receipt || receipt.status !== 1 || getAddress(receipt.to) !== getAddress(reviewed.vault) ||
      getAddress(receipt.from) !== getAddress(reviewed.account)) throw Error('Final withdrawal receipt does not match the review');
  if (reviewed.mode === 'legacy') {
    const vault = new Contract(reviewed.vault, legacyVaultInterface, provider);
    if (await vault.nonce() <= BigInt(reviewed.nonce)) throw Error('Legacy vault nonce did not advance');
    return;
  }
  const events = new Interface([
    'event Withdrawn(uint256 indexed withdrawalNonce,address indexed asset,address indexed recipient,uint256 amount)',
    'event RelayFeePaid(uint256 indexed withdrawalNonce,address indexed relayer,uint256 weiAmount)',
  ]);
  const parsed = receipt.logs.filter(log => getAddress(log.address) === getAddress(reviewed.vault))
    .map(log => { try { return events.parseLog(log); } catch { return null; } }).filter(Boolean);
  const withdrawal = parsed.find(event => event.name === 'Withdrawn');
  const fee = parsed.find(event => event.name === 'RelayFeePaid');
  const asset = reviewed.asset === 'ETH' ? ZeroAddress : baseMainnet.usdc;
  if (!withdrawal || !fee || withdrawal.args.withdrawalNonce !== BigInt(reviewed.nonce) ||
      getAddress(withdrawal.args.asset) !== getAddress(asset) || getAddress(withdrawal.args.recipient) !== getAddress(reviewed.to) ||
      withdrawal.args.amount !== BigInt(reviewed.amount) || fee.args.withdrawalNonce !== BigInt(reviewed.nonce) ||
      getAddress(fee.args.relayer) !== getAddress(reviewed.account) || fee.args.weiAmount !== 0n)
    throw Error('Withdrawal event does not match the approved payment');
}

// Expands the proof into the query paths the Base contracts check, in this process
// (expand.mjs, a port of prepare.py). No Python and no other program is started.
// The parameter reference must equal the one the deployed verifier was built from; a
// Windows checkout may give the file CRLF line endings, which mean nothing here.
export async function expandPublicProof(packet, { onProgress = () => {} } = {}) {
  onProgress('Expanding public proof locally');
  const reference = (await fs.readFile(path.join(here, 'VParameters.sol'), 'utf8')).replaceAll('\r\n', '\n');
  return expand(packet, reference);
}

export async function prepareWithdrawal(root, provider, reviewed, { python = 'python', onProgress = () => {} } = {}) {
  const state = await inspect(root, provider, reviewed.mode);
  if (state.commitment !== reviewed.commitment || state.vault !== reviewed.vault || state.account !== reviewed.account || state.nonce !== reviewed.nonce)
    throw Error('Vault state or account changed since review');
  const legacy = reviewed.mode === 'legacy';
  const token = reviewed.asset === 'ETH' ? ZeroAddress : baseMainnet.usdc;
  const digest = legacy ? legacyBaseDigest(reviewed) : feeDigest({ chainId: 8453, vault: reviewed.vault, parameters: baseMainnet.parameters,
    nonce: reviewed.nonce, asset: token, recipient: reviewed.to, amount: reviewed.amount, expiry: reviewed.expiry, relayer: reviewed.account, feeWei: 0, domain: baseMainnet.feeDomain });
  onProgress('Generating local proof');
  const wasm = await WebAssembly.compile(await fs.readFile(path.join(here, 'prover.wasm')));
  const packet = await prove(new Uint8Array(root), state.domain, digest.request.slice(2), wasm, digest.context.slice(2));
  if (hexlify(Uint8Array.from(packet.meta.authority_commitment)) !== state.commitment) throw Error('Proof authority changed');
    const fixture = await expandPublicProof(packet, { python, onProgress });
    const checker = new Contract(baseMainnet.verifier, verifierAbi, provider);
    onProgress('Checking proof against Base contracts');
    const calls = legacy ? await legacyProofCalls({ reviewed, fixture, checker, initialized: state.initialized }) : await buildBaseProofCalls({
      vault: state.vault, owner: state.commitment, payment: [token, reviewed.to, reviewed.amount, reviewed.expiry, reviewed.account, 0],
      nonce: reviewed.nonce, ...digest, fixture, factoryInterface: new Contract(baseMainnet.factory, artifact.ReserveFactory.abi, provider).interface,
      vaultInterface: new Contract(state.vault, artifact.ReserveVault.abi, provider).interface, checker, initialized: state.initialized });
    return legacy ? await signLegacyBaseExit({ root, reviewed, calls, provider, checker }) : await prepareBaseUserWithdrawal({ root, reviewed, calls, vaultCode: artifact.ReserveVault.bytecode, provider, checker });
}
