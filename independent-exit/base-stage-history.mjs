export const baseTransactionHash = value => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);

// Display metadata only. Invalid/missing stage metadata must never invalidate
// an otherwise valid final payment response or alter recovery verification.
export function baseStageHashes(values, finalHash) {
  if (!baseTransactionHash(finalHash) || !Array.isArray(values) || ![7, 8].includes(values.length) ||
      !values.every(baseTransactionHash)) return [];
  const hashes = values.map(value => value.toLowerCase());
  if (new Set(hashes).size !== hashes.length || hashes.at(-1) !== finalHash.toLowerCase()) return [];
  return hashes;
}

export function baseTransactionExplorer(hash) {
  if (!baseTransactionHash(hash)) throw Error('No valid transaction ID is available');
  return `https://basescan.org/tx/${hash}`;
}
