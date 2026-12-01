import { AbiCoder, sha256, keccak256, getAddress, ZeroAddress } from 'ethers';
// The signed domain names the vault contract, so every caller states it: there is no default.
// v3: FeeReserve (pays the recipient, then the fee). v4: FeeReserveV2 (fee first, payout may fail).
export const FEE_V3 = 'NOID-Reserve/v3/withdraw/EVM/fee', FEE_V4 = 'NOID-Reserve/v4/withdraw/EVM/fee';
export const FEE_DOMAINS = [FEE_V3, FEE_V4];
export function feeDigest({
  chainId,
  vault,
  parameters,
  nonce,
  asset,
  recipient,
  amount,
  expiry,
  relayer,
  feeWei,
  domain,
}) {
  if (
    BigInt(amount) <= 0n ||
    BigInt(feeWei) < 0n ||
    getAddress(recipient) === ZeroAddress ||
    getAddress(recipient) === getAddress(vault) ||
    getAddress(relayer) === ZeroAddress ||
    !FEE_DOMAINS.includes(domain)
  )
    throw Error('Invalid withdrawal or relayer');
  const msg = AbiCoder.defaultAbiCoder().encode(
    [
      'string',
      'uint256',
      'address',
      'bytes32',
      'uint256',
      'address',
      'address',
      'uint256',
      'uint256',
      'address',
      'uint256',
    ],
    [
      domain,
      chainId,
      vault,
      parameters,
      nonce,
      asset,
      recipient,
      amount,
      expiry,
      relayer,
      feeWei,
    ],
  );
  return { request: sha256(msg), context: keccak256(msg) };
}
