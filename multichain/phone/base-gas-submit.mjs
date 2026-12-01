import { Transaction, getAddress } from 'ethers';

// Persist the journal before the first broadcast. A retry always submits the same
// signed bytes and advances only after the prior transaction is confirmed.
export async function submitBaseGasJournal(journal, provider, persist, onProgress = () => {}, { beforeBroadcast } = {}) {
  if (journal.chainId !== 8453 || (await provider.getNetwork()).chainId !== 8453n)
    throw Error('Unexpected Base network');
  if (!Array.isArray(journal.transactions) || ![7, 8].includes(journal.transactions.length))
    throw Error('Invalid withdrawal journal');
  let previousNonce;
  for (const entry of journal.transactions) {
    const transaction = Transaction.from(entry.raw);
    if (transaction.hash !== entry.hash || transaction.chainId !== 8453n ||
        getAddress(transaction.from) !== getAddress(journal.account) ||
        transaction.nonce !== entry.nonce || transaction.value !== 0n ||
        (previousNonce !== undefined && transaction.nonce !== previousNonce + 1))
      throw Error('Withdrawal journal is inconsistent');
    previousNonce = transaction.nonce;
  }
  await persist(journal);
  for (let i = 0; i < journal.transactions.length; i++) {
    const entry = journal.transactions[i];
    let receipt = await provider.getTransactionReceipt(entry.hash);
    if (!receipt) {
      if (beforeBroadcast && !(await provider.getTransaction(entry.hash)))
        await beforeBroadcast(Transaction.from(entry.raw), i);
      try {
        const submitted = await provider.broadcastTransaction(entry.raw);
        if (submitted.hash !== entry.hash) throw Error('Unexpected transaction hash');
      } catch (error) {
        if (!(await provider.getTransaction(entry.hash)) && !(await provider.getTransactionReceipt(entry.hash)))
          throw error;
      }
      const deadline = Date.now() + 120000;
      while (!receipt && Date.now() < deadline) {
        receipt = await provider.getTransactionReceipt(entry.hash);
        if (!receipt) await new Promise(resolve => setTimeout(resolve, 1200));
      }
    }
    if (!receipt) throw Error('Transaction confirmation is pending. Resume the same withdrawal.');
    if (receipt.status !== 1 || receipt.hash !== entry.hash)
      throw Error('Base rejected the withdrawal transaction.');
    const block = await provider.getBlock(receipt.blockNumber);
    if (!block || block.hash !== receipt.blockHash)
      throw Error('Transaction confirmation changed. Resume the same withdrawal.');
    entry.blockNumber = receipt.blockNumber;
    entry.blockHash = receipt.blockHash;
    await persist(journal);
    onProgress(i + 1, journal.transactions.length);
  }
  return journal;
}
