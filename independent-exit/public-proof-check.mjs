// Validate complete public proof calls before a test submitter advances gas.
import fs from 'node:fs/promises';
import { AbiCoder, Contract, Interface, ZeroAddress, getAddress, keccak256 } from 'ethers';
import { baseMainnet, baseReserve } from '../multichain/phone/base-config.mjs';
import { feeVault, isFeeMode } from './base-vaults.mjs';
import { feeDigest } from '../multichain/src/fee-intent.mjs';
import { legacyBaseAddress, legacyBaseDigest, legacyFactoryInterface, legacyVaultInterface } from '../multichain/phone/base-legacy.mjs';

const artifact = JSON.parse(await fs.readFile(new URL('./contracts.json', import.meta.url), 'utf8'));
const legacy = JSON.parse(await fs.readFile(new URL('../multichain/phone/legacy-base-deployment.json', import.meta.url), 'utf8'));
const currentInterface = new Interface(artifact.ReserveVault.abi);
const currentFactory = new Interface(artifact.ReserveFactory.abi);

export async function verifyPublicCalls(provider, payment, calls, { mode, create = false } = {}) {
  if ((mode !== 'legacy' && !isFeeMode(mode)) || typeof create !== 'boolean' || !Array.isArray(calls) || calls.length !== (create ? 8 : 7))
    throw Error('Invalid proof call sequence');
  if ((await provider.getNetwork()).chainId !== 8453n) throw Error('Unexpected Base network');
  const vault = getAddress(payment.vault), to = getAddress(payment.to);
  if (to === ZeroAddress || to === vault || !/^0x[0-9a-f]{64}$/i.test(payment.commitment) ||
      !/^[1-9][0-9]*$/.test(String(payment.amount)) || !/^(0|[1-9][0-9]*)$/.test(String(payment.nonce)) ||
      !/^[1-9][0-9]*$/.test(String(payment.expiry))) throw Error('Invalid reviewed payment');
  // 'current' and 'v2' are the two fee vaults: same ABI and verifier, their own factory and creation code.
  const fee = isFeeMode(mode), config = fee ? feeVault(mode).config : undefined;
  const factory = fee ? config.factory : legacy.factory.address;
  const factoryHash = fee ? config.factoryHash : legacy.factory.hash;
  const verifier = fee ? config.verifier : legacy.verifier.address;
  const verifierHash = fee ? config.verifierHash : legacy.verifier.hash;
  if ((fee ? baseReserve(payment.commitment, feeVault(mode).bytecode, config) : legacyBaseAddress(payment.commitment)) !== vault)
    throw Error('Vault does not match the authority');
  const [factoryCode, verifierCode] = await Promise.all([provider.getCode(factory), provider.getCode(verifier)]);
  if (keccak256(factoryCode) !== factoryHash || keccak256(verifierCode) !== verifierHash) throw Error('Unexpected Base contract code');
  const factoryInterface = fee ? currentFactory : legacyFactoryInterface;
  const vaultInterface = fee ? currentInterface : legacyVaultInterface;
  if (create) {
    const call = calls[0], decoded = factoryInterface.decodeFunctionData('create', call.data);
    if (getAddress(call.to) !== getAddress(factory) || decoded.owner.toLowerCase() !== payment.commitment.toLowerCase() || decoded.index !== 0n ||
        factoryInterface.encodeFunctionData('create', decoded).toLowerCase() !== call.data.toLowerCase()) throw Error('Invalid vault creation');
  }
  const token = payment.asset === 'ETH' ? ZeroAddress : baseMainnet.usdc;
  if (fee && (!['ETH', 'USDC'].includes(payment.asset) || !/^[1-9][0-9]*$/.test(String(payment.feeWei))))
    throw Error('Invalid submission fee or asset');
  const relayer = fee ? getAddress(payment.relayer) : undefined;
  const steps = calls.slice(create ? 1 : 0).map((call, index) => {
    const decoded = vaultInterface.decodeFunctionData('authorize', call.data);
    if (getAddress(call.to) !== vault || vaultInterface.encodeFunctionData('authorize', decoded).toLowerCase() !== call.data.toLowerCase())
      throw Error('Proof call target or encoding changed');
    const actual = fee ? decoded[0] : decoded;
    if (getAddress(actual.recipient) !== to || actual.amount !== BigInt(payment.amount) || actual.expiry !== BigInt(payment.expiry) ||
        (fee && (getAddress(actual.asset) !== getAddress(token) || getAddress(actual.relayer) !== relayer || actual.feeWei !== BigInt(payment.feeWei))) ||
        decoded.queries.length !== (index === 0 ? 0 : index === 6 ? 4 : 12) || (index === 0 ? decoded.cache !== '0x' : decoded.cache === '0x'))
      throw Error('Proof call differs from the approved payment');
    return decoded;
  });
  const first = steps[0];
  const args = fee ? [first[0], first.base, [], '0x'] : [first.recipient, first.amount, first.expiry, first.base, [], '0x'];
  const headerEncoding = vaultInterface.encodeFunctionData('authorize', args);
  for (const item of steps.slice(1)) {
    const next = fee ? [item[0], item.base, [], '0x'] : [item.recipient, item.amount, item.expiry, item.base, [], '0x'];
    if (vaultInterface.encodeFunctionData('authorize', next) !== headerEncoding) throw Error('Proof header changed');
  }
  const checker = new Contract(verifier, artifact.VVerifier.abi, provider);
  const base = first.base.toArray(true);
  if ((await checker.commitment(base)).toLowerCase() !== payment.commitment.toLowerCase()) throw Error('Proof authority mismatch');
  const digest = fee ? feeDigest({ chainId: 8453, vault, parameters: config.parameters, nonce: payment.nonce,
    asset: token, recipient: to, amount: payment.amount, expiry: payment.expiry, relayer, feeWei: payment.feeWei, domain: config.feeDomain }) : legacyBaseDigest(payment);
  const prepared = await checker.prepareCache(base, digest.request, digest.context, { gasLimit: 16000000 });
  const cache = AbiCoder.defaultAbiCoder().encode([checker.interface.getFunction('prepareCache').outputs[0]], [prepared]);
  let offset = 0;
  for (const item of steps.slice(1)) {
    if (item.cache !== cache || !(await checker.checkQueries(base, offset, item.queries.toArray(true), prepared.toArray(true), { gasLimit: 16000000 })))
      throw Error('Proof query verification failed');
    offset += item.queries.length;
  }
  return true;
}
