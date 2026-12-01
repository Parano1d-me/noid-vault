import { Wallet, hexlify } from 'ethers';

// Derive a separate Base gas payer without changing existing vault addresses.
export async function baseGasAccount(root) {
  if (!(root instanceof Uint8Array) || root.length !== 32) {
    throw Error('Invalid vault root');
  }
  const material = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits']);
  const encoder = new TextEncoder();
  const salt = encoder.encode('NOID Reserve');
  for (let index = 0; index < 256; index++) {
    const info = encoder.encode(`Base gas account v1/${index}`);
    const secret = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info }, material, 256,
    ));
    try {
      return new Wallet(hexlify(secret));
    } catch (error) {
      // A uniformly derived 256-bit value may fall outside the secp256k1 scalar field.
      if (error.code !== 'INVALID_ARGUMENT') throw error;
    } finally {
      secret.fill(0);
    }
  }
  throw Error('Unable to derive Base gas account');
}
