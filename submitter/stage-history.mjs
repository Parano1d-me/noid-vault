const hash = value => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value);
export function stageHistory(records, body) {
  const { vault, txid } = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (typeof vault !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(vault) || !hash(txid))
    throw Object.assign(Error('Invalid history lookup'), { status: 400 });
  const matches = records.filter(record => ['current', 'v2'].includes(record?.mode) && record.done === true && !record.failed &&
    typeof record.vault === 'string' && record.vault.toLowerCase() === vault.toLowerCase() &&
    Array.isArray(record.payout) && [7, 8].includes(record.payout.length) && record.payout.every(hash) &&
    record.payout.at(-1).toLowerCase() === txid.toLowerCase());
  const transactions = matches.length === 1 ? matches[0].payout.map(value => value.toLowerCase()) : [];
  // outcome is the service's own record ('paid' or 'payoutFailed'); the app checks the receipt itself.
  const outcome = matches.length === 1 && ['paid', 'payoutFailed'].includes(matches[0].outcome) ? matches[0].outcome : undefined;
  return { vault, txid, transactions: new Set(transactions).size === transactions.length ? transactions : [], ...(outcome ? { outcome } : {}) };
}
