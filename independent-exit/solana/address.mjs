// Solana addresses for the signer, without @solana/web3.js: only ethers and @noble/curves,
// which the signer already ships. tests/solana-address.test.mjs proves equality with web3.js.
import { concat, decodeBase58, encodeBase58, getBytes, sha256, toBeHex, toUtf8Bytes } from 'ethers';
import { ed25519 } from '@noble/curves/ed25519';
import { SOLANA_MAINNET } from './config.mjs';

export const SYSTEM = '11111111111111111111111111111111';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const ASSOCIATED = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

// The 32 bytes of an address. Refuses anything that is not its one canonical spelling.
export function addressBytes(address) {
  if (typeof address !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw Error('Invalid Solana address');
  let bytes;
  try { bytes = getBytes(toBeHex(decodeBase58(address), 32)); } catch { throw Error('Invalid Solana address'); }
  if (encodeBase58(bytes) !== address) throw Error('Invalid Solana address');
  return bytes;
}

// True when 32 bytes are a point on the ed25519 curve, so a private key can exist for them.
export function onCurve(bytes) {
  try { ed25519.ExtendedPoint.fromHex(Uint8Array.from(bytes)); return true; } catch { return false; }
}

// A program-derived address: the first hash, counting the bump down from 255, that is not on the curve.
export function programAddress(seeds, program) {
  const id = addressBytes(program), marker = toUtf8Bytes('ProgramDerivedAddress');
  for (let bump = 255; bump >= 0; bump--) {
    const hash = getBytes(sha256(concat([...seeds, Uint8Array.of(bump), id, marker])));
    if (!onCurve(hash)) return encodeBase58(hash);
  }
  throw Error('No program address exists for these seeds');
}

export function vaultAddress(commitment, profile = SOLANA_MAINNET) {
  if (typeof commitment !== 'string' || !/^0x[0-9a-f]{64}$/.test(commitment)) throw Error('Invalid vault commitment');
  return programAddress([toUtf8Bytes('Parano1dX-vault'), getBytes(commitment)], profile.program);
}

// The standard token account of an owner for a mint.
export function tokenAddress(owner, mint) {
  return programAddress([addressBytes(owner), addressBytes(TOKEN), addressBytes(mint)], ASSOCIATED);
}
