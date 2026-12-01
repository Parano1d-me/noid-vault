import { Contract, getAddress, keccak256 } from 'ethers';
import { baseMainnet, baseReserve } from './base-config.mjs';
import { baseGasAccount } from './base-gas-account.mjs';
import { signBaseGasPlan, verifyBaseGasProofPlan } from './base-gas-transactions.mjs';

const vaultAbi = [
  'function nonce() view returns(uint256)',
  'function authority() view returns(bytes32)',
  'function parameters() view returns(bytes32)',
  'function verifier() view returns(address)',
  'function enabled(address) view returns(bool)',
];

// Prepare signed transactions only after checking live state and the user's review.
export async function prepareBaseUserWithdrawal({ root, reviewed, calls, vaultCode, provider, checker }) {
  const account = await baseGasAccount(root);
  if ((await provider.getNetwork()).chainId !== 8453n ||
      getAddress(reviewed.account) !== account.address ||
      getAddress(checker.target) !== baseMainnet.verifier || checker.runner !== provider ||
      getAddress(baseReserve(reviewed.commitment, vaultCode, baseMainnet)) !== getAddress(reviewed.vault))
    throw Error('Withdrawal account or vault does not match');
  const [factoryCode, verifierCode, deployedCode, balance, accountNonce, block] = await Promise.all([
    provider.getCode(baseMainnet.factory), provider.getCode(baseMainnet.verifier),
    provider.getCode(reviewed.vault), provider.getBalance(account.address),
    provider.getTransactionCount(account.address, 'pending'), provider.getBlockNumber(),
  ]);
  if (keccak256(factoryCode) !== baseMainnet.factoryHash || keccak256(verifierCode) !== baseMainnet.verifierHash)
    throw Error('Unexpected Base contract code');
  const initialized = deployedCode !== '0x';
  if (calls.length !== (initialized ? 7 : 8)) throw Error('Vault deployment status changed');
  if (BigInt(block) > BigInt(reviewed.expiry)) throw Error('Withdrawal expired');
  if (initialized) {
    const vault = new Contract(reviewed.vault, vaultAbi, provider);
    const [nonce, authority, parameters, verifier, usdc] = await Promise.all([
      vault.nonce(), vault.authority(), vault.parameters(), vault.verifier(), vault.enabled(baseMainnet.usdc),
    ]);
    if (nonce !== BigInt(reviewed.nonce) || authority.toLowerCase() !== reviewed.commitment.toLowerCase() ||
        parameters !== baseMainnet.parameters || getAddress(verifier) !== baseMainnet.verifier || !usdc)
      throw Error('Vault state differs from the reviewed withdrawal');
  } else if (BigInt(reviewed.nonce) !== 0n) throw Error('Vault counter changed');
  const available = reviewed.asset === 'ETH'
    ? await provider.getBalance(reviewed.vault)
    : reviewed.asset === 'USDC'
      ? await new Contract(baseMainnet.usdc, ['function balanceOf(address) view returns(uint256)'], provider).balanceOf(reviewed.vault)
      : 0n;
  if (available < BigInt(reviewed.amount)) throw Error('The vault balance changed');
  const execution = BigInt(reviewed.maxExecutionFeeWei);
  const l1 = BigInt(reviewed.maxL1FeeWei);
  if (balance < execution + l1) throw Error('The gas account needs more Base ETH');
  const plan = {
    chainId: 8453, account: account.address, vault: reviewed.vault, commitment: reviewed.commitment,
    payment: { asset: reviewed.asset, to: reviewed.to, amount: reviewed.amount, expiry: reviewed.expiry },
    maxExecutionFeeWei: reviewed.maxExecutionFeeWei,
    transactions: calls.map((call, index) => ({ ...call, nonce: accountNonce + index,
      gasLimit: reviewed.gasLimits[index], gasPrice: reviewed.gasPrice })),
  };
  await verifyBaseGasProofPlan(plan, reviewed, checker);
  const journal = await signBaseGasPlan(root, plan, reviewed);
  const oracle = new Contract('0x420000000000000000000000000000000000000F',
    ['function getL1FeeUpperBound(uint256) view returns(uint256)'], provider);
  let upperL1 = 0n;
  for (const entry of journal.transactions)
    upperL1 += await oracle.getL1FeeUpperBound((entry.raw.length - 2) / 2 + 200);
  if (upperL1 > l1) throw Error('The Base data fee exceeds the reviewed limit');
  return journal;
}
