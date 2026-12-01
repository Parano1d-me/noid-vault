import { Contract, Transaction, getAddress, keccak256 } from 'ethers';
import { baseGasAccount } from './base-gas-account.mjs';

export async function signBaseGasTransfer(root, reviewed, provider) {
  const account = await baseGasAccount(root);
  if ((await provider.getNetwork()).chainId !== 8453n || account.address !== getAddress(reviewed.account))
    throw Error('Gas account or network changed');
  const to = getAddress(reviewed.to);
  if (to === account.address || to === '0x0000000000000000000000000000000000000000')
    throw Error('Choose a different recipient');
  const value = BigInt(reviewed.value), gasLimit = BigInt(reviewed.gasLimit), gasPrice = BigInt(reviewed.gasPrice);
  if (value <= 0n || gasLimit <= 0n || gasPrice <= 0n ||
      gasLimit * gasPrice > BigInt(reviewed.maxExecutionFeeWei)) throw Error('Invalid reviewed gas transfer');
  const balance = await provider.getBalance(account.address);
  if (balance < value + BigInt(reviewed.maxExecutionFeeWei) + BigInt(reviewed.maxL1FeeWei))
    throw Error('The gas account balance changed');
  const nonce = await provider.getTransactionCount(account.address, 'pending');
  const raw = await account.signTransaction({ chainId: 8453, type: 0, nonce, to, value, gasLimit, gasPrice });
  const oracle = new Contract('0x420000000000000000000000000000000000000F',
    ['function getL1FeeUpperBound(uint256) view returns(uint256)'], provider);
  if (await oracle.getL1FeeUpperBound((raw.length - 2) / 2 + 200) > BigInt(reviewed.maxL1FeeWei))
    throw Error('The Base data fee exceeds the reviewed limit');
  return { account: account.address, raw, hash: keccak256(raw), to, value: String(value), nonce };
}

export async function submitBaseGasTransfer(journal, provider, persist) {
  if ((await provider.getNetwork()).chainId !== 8453n) throw Error('Unexpected Base network');
  const tx = Transaction.from(journal.raw);
  if (tx.chainId !== 8453n || tx.hash !== journal.hash || getAddress(tx.from) !== getAddress(journal.account) ||
      getAddress(tx.to) !== getAddress(journal.to) || tx.value !== BigInt(journal.value) || tx.nonce !== journal.nonce)
    throw Error('Gas transfer journal is inconsistent');
  await persist(journal);
  let receipt = await provider.getTransactionReceipt(journal.hash);
  if (!receipt) {
    try { await provider.broadcastTransaction(journal.raw); }
    catch (error) {
      if (!(await provider.getTransaction(journal.hash)) && !(await provider.getTransactionReceipt(journal.hash))) throw error;
    }
    const deadline = Date.now() + 120000;
    while (!receipt && Date.now() < deadline) {
      receipt = await provider.getTransactionReceipt(journal.hash);
      if (!receipt) await new Promise(resolve => setTimeout(resolve, 1200));
    }
  }
  if (!receipt) throw Error('Transfer confirmation is pending. Resume the same transfer.');
  const block = await provider.getBlock(receipt.blockNumber);
  if (receipt.status !== 1 || receipt.hash !== journal.hash || !block || block.hash !== receipt.blockHash)
    throw Error('The gas transfer was rejected or its confirmation changed.');
  return receipt;
}
