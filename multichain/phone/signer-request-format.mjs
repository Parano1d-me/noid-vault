// Public, untrusted payment requests. This format never contains wallet secrets.
const fields = ['version', 'network', 'vault', 'operation', 'asset', 'recipient', 'amount'];
export function parseSignerRequest(input) {
  if (typeof input !== 'string' || input.length > 2048) throw Error('Invalid payment request');
  let value;
  try { value = JSON.parse(input); } catch { throw Error('Invalid payment request'); }
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).length !== fields.length ||
      fields.some(key => !Object.hasOwn(value, key)) || value.version !== 1 ||
      !['base', 'noid'].includes(value.network) || !['current', 'legacy', 'native'].includes(value.vault) ||
      !['vault', 'gas-transfer'].includes(value.operation) || typeof value.recipient !== 'string' || typeof value.amount !== 'string')
    throw Error('Invalid payment request');
  if (value.network === 'noid') {
    if (value.vault !== 'native' || value.operation !== 'vault' || value.asset !== 'NOID' ||
        !/^o1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(value.recipient) || !/^\d+(?:\.\d{1,6})?$/.test(value.amount))
      throw Error('Invalid NOID payment request');
  } else {
    if (!['current', 'legacy'].includes(value.vault) || !['ETH', 'USDC'].includes(value.asset) ||
        (value.vault === 'legacy' && value.operation === 'vault' && value.asset !== 'ETH') ||
        (value.operation === 'gas-transfer' && value.asset !== 'ETH') || !/^0x[0-9a-fA-F]{40}$/.test(value.recipient) ||
        !(value.asset === 'ETH' ? /^\d+(?:\.\d{1,18})?$/ : /^\d+(?:\.\d{1,6})?$/).test(value.amount))
      throw Error('Invalid Base payment request');
  }
  if (value.amount.length > 80 || !/[1-9]/.test(value.amount)) throw Error('Invalid payment amount');
  return Object.fromEntries(fields.map(key => [key, value[key]]));
}
