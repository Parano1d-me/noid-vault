import { getAddress } from 'ethers';
import { verifyWithdrawalOutcome } from './core.mjs';

// A second RPC can detect disagreement. Two URLs are not proof of independent operators.
export async function checkBaseWitness(primary, witness, reviewed, journal) {
  if (!witness) return false;
  if ((await primary.getNetwork()).chainId !== 8453n || (await witness.getNetwork()).chainId !== 8453n)
    throw Error('Unexpected Base witness network');
  const hash = reviewed.kind === 'gas-transfer' ? journal.hash : journal.transactions.at(-1).hash;
  const [one, two] = await Promise.all([primary.getTransactionReceipt(hash), witness.getTransactionReceipt(hash)]);
  if (!one || !two || one.status !== 1 || two.status !== 1 || one.hash !== hash || two.hash !== hash ||
      one.blockNumber !== two.blockNumber || one.blockHash !== two.blockHash ||
      getAddress(one.from) !== getAddress(two.from) || getAddress(one.to) !== getAddress(two.to))
    throw Error('Base RPCs disagree about the receipt');
  const [blockOne, blockTwo] = await Promise.all([primary.getBlock(one.blockNumber), witness.getBlock(two.blockNumber)]);
  if (!blockOne || !blockTwo || blockOne.hash !== one.blockHash || blockTwo.hash !== two.blockHash)
    throw Error('Base RPCs disagree about the canonical block');
  if (reviewed.kind === 'gas-transfer') {
    if (getAddress(two.from) !== getAddress(reviewed.account) || getAddress(two.to) !== getAddress(reviewed.to))
      throw Error('Base witness receipt does not match the transfer');
  } else await verifyWithdrawalOutcome(witness, reviewed, journal);
  return true;
}
