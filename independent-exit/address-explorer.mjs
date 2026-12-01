// Only fixed public address pages may be opened outside the signer.
// The caller supplies the unlocked backend identity, never a renderer URL.
import { addressBytes } from './solana/address.mjs';

export function addressExplorer({ mode, vault } = {}) {
  if (typeof vault !== 'string') throw Error('No wallet address is available');
  if (mode === 'current' || mode === 'v2' || mode === 'legacy') {
    if (/^0x[0-9a-fA-F]{40}$/.test(vault)) return `https://basescan.org/address/${vault}`;
  } else if (mode === 'solana') {
    addressBytes(vault);
    return `https://solscan.io/account/${vault}`;
  } else if (mode === 'native') {
    if (/^o1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(vault)) return `https://noidexplorer.org/address/${vault}`;
  }
  throw Error('No supported explorer address is available');
}
