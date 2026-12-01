// The two Base fee vaults of one recovery code. Same NOID proof identity, other contract.
//   'v2'      FeeReserveV2: the Base vault. New deposits go here.
//   'current' FeeReserve (v1): shown as the previous Base vault, withdraw only. The name stays
//             'current' so saved journals, history and the withdrawal service keep working.
// Both have the same ABI; they differ in factory, creation code and signed domain (v3 / v4).
import fs from 'node:fs/promises';
import { baseMainnet, baseMainnetV2 } from '../multichain/phone/base-config.mjs';

const v1 = JSON.parse(await fs.readFile(new URL('./contracts.json', import.meta.url), 'utf8'));
const v2 = JSON.parse(await fs.readFile(new URL('../multichain/contracts/fee-reserve-v2.json', import.meta.url), 'utf8'));

export const FEE_MODES = ['current', 'v2'];
export const isFeeMode = mode => FEE_MODES.includes(mode);
export function feeVault(mode) {
  if (mode === 'v2') return { config: baseMainnetV2, bytecode: v2.FeeReserveV2.bytecode };
  if (mode === 'current') return { config: baseMainnet, bytecode: v1.ReserveVault.bytecode };
  throw Error('Choose a supported vault');
}
