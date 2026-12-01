import assert from 'node:assert/strict';
import { parseSignerRequest } from '../multichain/phone/signer-request-format.mjs';
const base = { version: 1, network: 'base', vault: 'current', operation: 'vault', asset: 'ETH', recipient: '0x' + '12'.repeat(20), amount: '0.000001' };
const parse = request => parseSignerRequest(JSON.stringify(request));
assert.deepEqual(parse(base), base);
assert.equal(parse({ ...base, vault: 'legacy', operation: 'gas-transfer' }).operation, 'gas-transfer');
assert.equal(parse({ ...base, network: 'noid', vault: 'native', asset: 'NOID', recipient: 'o1' + 'a'.repeat(58) }).network, 'noid');
for (const bad of [
  { ...base, root: 'not allowed' }, { ...base, version: 2 }, { ...base, network: 'noid' },
  { ...base, vault: 'legacy', asset: 'USDC' }, { ...base, operation: 'gas-transfer', asset: 'USDC' },
  { ...base, amount: '0' }, { ...base, amount: '1e3' }, { ...base, amount: '0.0000000000000000001' },
  { ...base, recipient: '0x1234' },
]) assert.throws(() => parse(bad));
assert.throws(() => parseSignerRequest('x'.repeat(2049)));
console.log('PASS bounded public signer request validation');
