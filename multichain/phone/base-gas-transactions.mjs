import { AbiCoder, Interface, ZeroAddress, getAddress, keccak256 } from 'ethers';
import { baseMainnet } from './base-config.mjs';
import { baseGasAccount } from './base-gas-account.mjs';
import { feeDigest } from '../src/fee-intent.mjs';

const baseTuple = '(uint256[268] evaluations,bytes[7] roots,uint256 finalPolynomial,uint256[12] outputs,uint256[3] outerInverses,uint256 queryPowWitness)';
const queryTuple = '(bytes[8] leaves,bytes[8] paths,uint256[2] inverses)';
const paymentTuple = '(address asset,address recipient,uint256 amount,uint256 expiry,address relayer,uint256 feeWei)';
const vaultInterface = new Interface([
  `function authorize(${paymentTuple} payment,${baseTuple} base,${queryTuple}[] queries,bytes cache)`,
]);
const factoryInterface = new Interface(['function create(bytes32 owner,uint256 index)']);

function unsigned(value, name) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw Error(`Invalid ${name}`);
  if (!/^(0|[1-9][0-9]*)$/.test(String(value))) throw Error(`Invalid ${name}`);
  const result = BigInt(value);
  if (result >= (1n << 256n)) throw Error(`Invalid ${name}`);
  return result;
}

// The caller must bind plan fields to the user's review and independently derive the
// vault address from its commitment. Proof verification, current chain state, L1
// data fees, durable retry recovery and submission are also the caller's work.
export function validateBaseGasPlan(plan, account, reviewed) {
  if (!reviewed || getAddress(plan.vault) !== getAddress(reviewed.vault) ||
      plan.commitment.toLowerCase() !== reviewed.commitment.toLowerCase() ||
      plan.payment.asset !== reviewed.asset ||
      getAddress(plan.payment.to) !== getAddress(reviewed.to) ||
      unsigned(plan.payment.amount, 'amount') !== unsigned(reviewed.amount, 'reviewed amount') ||
      unsigned(plan.payment.expiry, 'expiry') !== unsigned(reviewed.expiry, 'reviewed expiry') ||
      unsigned(plan.maxExecutionFeeWei, 'execution fee budget') !== unsigned(reviewed.maxExecutionFeeWei, 'reviewed execution fee budget')) {
    throw Error('The plan differs from the reviewed withdrawal');
  }
  if (plan.chainId !== baseMainnet.chainId || getAddress(plan.account) !== getAddress(account))
    throw Error('The plan belongs to a different network or gas account');
  const vault = getAddress(plan.vault);
  const recipient = getAddress(plan.payment.to);
  const asset = plan.payment.asset === 'ETH' ? ZeroAddress : baseMainnet.usdc;
  if (!['ETH', 'USDC'].includes(plan.payment.asset) || recipient === ZeroAddress || recipient === vault)
    throw Error('Invalid Base payment');
  const amount = unsigned(plan.payment.amount, 'amount');
  const expiry = unsigned(plan.payment.expiry, 'expiry');
  if (amount === 0n) throw Error('Invalid Base payment');
  if (!/^0x[0-9a-fA-F]{64}$/.test(plan.commitment)) throw Error('Invalid commitment');
  if (!Array.isArray(plan.transactions) || ![7, 8].includes(plan.transactions.length))
    throw Error('Expected seven proof transactions and optional vault creation');
  const executionBudget = unsigned(plan.maxExecutionFeeWei, 'execution fee budget');
  const firstNonce = unsigned(plan.transactions[0].nonce, 'gas account nonce');
  let cost = 0n;
  let proofHeader;
  let proofCache;
  const requests = plan.transactions.map((tx, index) => {
    const to = getAddress(tx.to);
    const nonce = unsigned(tx.nonce, 'gas account nonce');
    const gasLimit = unsigned(tx.gasLimit, 'gas limit');
    const gasPrice = unsigned(tx.gasPrice, 'gas price');
    if (nonce !== firstNonce + BigInt(index) || nonce > BigInt(Number.MAX_SAFE_INTEGER))
      throw Error('Gas account nonces must be consecutive');
    if (gasLimit === 0n || gasLimit > 16000000n || gasPrice === 0n)
      throw Error('Invalid transaction gas');
    if (unsigned(tx.value ?? 0, 'transaction value') !== 0n ||
        (tx.chainId !== undefined && tx.chainId !== baseMainnet.chainId))
      throw Error('Unexpected transaction value or network');
    const creation = plan.transactions.length === 8 && index === 0;
    if (creation) {
      const decoded = factoryInterface.decodeFunctionData('create', tx.data);
      if (to !== baseMainnet.factory || decoded.owner.toLowerCase() !== plan.commitment.toLowerCase() ||
          decoded.index !== 0n || factoryInterface.encodeFunctionData('create', decoded).toLowerCase() !== tx.data.toLowerCase())
        throw Error('Vault creation differs from the reviewed plan');
    } else {
      const decoded = vaultInterface.decodeFunctionData('authorize', tx.data);
      const payment = decoded.payment;
      if (to !== vault || payment.asset !== asset || payment.recipient !== recipient ||
          payment.amount !== amount || payment.expiry !== expiry ||
          payment.relayer !== getAddress(account) || payment.feeWei !== 0n ||
          vaultInterface.encodeFunctionData('authorize', decoded).toLowerCase() !== tx.data.toLowerCase())
        throw Error('Proof transaction differs from the reviewed payment');
      const step = index - (plan.transactions.length === 8 ? 1 : 0);
      const header = vaultInterface.encodeFunctionData('authorize', [payment, decoded.base, [], '0x']);
      proofHeader ??= header;
      if (header !== proofHeader || decoded.queries.length !== (step === 0 ? 0 : step === 6 ? 4 : 12) ||
          (step === 0 ? decoded.cache !== '0x' : decoded.cache === '0x'))
        throw Error('Incomplete or inconsistent proof transaction sequence');
      if (step > 0) {
        proofCache ??= decoded.cache;
        if (decoded.cache !== proofCache) throw Error('Proof cache changed between transactions');
      }
    }
    cost += gasLimit * gasPrice;
    return { to, data: tx.data, value: 0n, nonce: Number(nonce), gasLimit, gasPrice,
      chainId: baseMainnet.chainId, type: 0 };
  });
  if (cost > executionBudget) throw Error('Execution fees exceed the reviewed budget');
  return requests;
}

export async function verifyBaseGasProofPlan(plan, reviewed, checker) {
  validateBaseGasPlan(plan, plan.account, reviewed);
  const steps = plan.transactions.slice(plan.transactions.length === 8 ? 1 : 0)
    .map(tx => vaultInterface.decodeFunctionData('authorize', tx.data));
  const header = steps[0].base.toArray(true);
  if ((await checker.commitment(header)).toLowerCase() !== plan.commitment.toLowerCase())
    throw Error('Proof authority does not match the vault');
  const payment = steps[0].payment;
  const digest = feeDigest({ chainId: baseMainnet.chainId, vault: plan.vault,
    parameters: baseMainnet.parameters, nonce: reviewed.nonce, asset: payment.asset,
    recipient: payment.recipient, amount: payment.amount, expiry: payment.expiry,
    relayer: payment.relayer, feeWei: payment.feeWei, domain: baseMainnet.feeDomain });
  const options = { gasLimit: 16000000 };
  const cache = await checker.prepareCache(header, digest.request, digest.context, options);
  const encoded = AbiCoder.defaultAbiCoder().encode([checker.interface.getFunction('prepareCache').outputs[0]], [cache]);
  let offset = 0;
  for (const step of steps.slice(1)) {
    if (step.cache !== encoded || !(await checker.checkQueries(header, offset, step.queries.toArray(true), cache.toArray(true), options)))
      throw Error('The withdrawal proof is invalid');
    offset += step.queries.length;
  }
}

// Nothing is broadcast here. Persist the returned immutable journal before submission,
// then retry the same raw bytes and confirm each receipt before advancing to the next.
export async function signBaseGasPlan(root, plan, reviewed) {
  const account = await baseGasAccount(root);
  const requests = validateBaseGasPlan(plan, account.address, reviewed);
  const transactions = [];
  for (const request of requests) {
    const raw = await account.signTransaction(request);
    transactions.push({ raw, hash: keccak256(raw), nonce: request.nonce });
  }
  return { chainId: baseMainnet.chainId, account: account.address, vault: getAddress(plan.vault), transactions };
}
