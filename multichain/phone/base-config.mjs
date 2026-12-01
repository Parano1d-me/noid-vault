import { AbiCoder, concat, getCreate2Address, keccak256 } from 'ethers';
export const base = Object.freeze({
  chainId: 84532,
  factory: '0xA8A1D91BE590FeB05a4a11e6DD78df64C19cbA4E',
  verifier: '0xf4385f98FB5c9bdde905145353287a2309d96611',
  usdc: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
  factoryHash: '0xb792ae712a39cfec4c9705ee5f3eeb630a2e44d8823204c034334e2fa2a561bc',
  verifierHash: '0x107e504f3fee32c5bb845309165e2750a0757555428e7c9500d5d885784bbddd',
  vaultCreationHash: '0xdf5651967f93832ea854c87891ef0f1c027ca8f68b3435e0aa0ceda376f1c954',
  parameters: '0xa692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e',
  recipient: '0x85D68DfC5AC406b65Ad0F04412Cc8CD4C7C7afE0',
  sponsor: '0xB2141AE95333e474E0f0ad9EBEAE1B4CB7bf7880',
});
export const baseMainnet = Object.freeze({
  ...base,
  chainId: 8453,
  factory: '0x6229Dd4FDcbbc25dee4c449011e0728F26592a06',
  factoryHash: '0xbcba66b47439afa61f06bc69ef3aade2d07ba369b1ef85ff81db5d7092f1dff7',
  vaultCreationHash: '0x47c3f51c9b1502a85a285fc1cba3b959b697cd6113afcff5f89b1b243f642cf8',
  factoryCreationHash: '0x7ad12d22edbd06b69df68fa23e11886af48d0366d782f389c096ad980e347131',
  verifier: '0xd49617c1C0414ba1205524C24ca34DC440C03459',
  usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  sponsor: '0x0D84a9908E9a9f42801540b6bE00F37A27cbAb6e',
  recipient: '0x0D84a9908E9a9f42801540b6bE00F37A27cbAb6e',
  // The domain its NOID proofs sign (FeeReserve).
  feeDomain: 'NOID-Reserve/v3/withdraw/EVM/fee',
});
// FeeReserveV2 (SVC-01): pays the relayer fee first; a payout the recipient refuses stays in the
// vault. Same verifier, parameters and USDC as baseMainnet. Record: multichain/contracts/deployment-base-mainnet.json.
export const baseMainnetV2 = Object.freeze({
  ...baseMainnet,
  factory: '0x049592eF52C6cb74bCF8d8c514dC4E054F78Fbeb',
  factoryHash: '0x187e2317b80ed8f6cdec7664003a53686f49d654b9cda8089cb7edea4ad2c091',
  factoryCreationHash: '0xf8ac429ffaeff41006e377779ac39f83be18062fb0a4e51dcc960b6e9941ac55',
  vaultCreationHash: '0x9058e8ef766475d1156884b5628f01332017497ab5d99086faa7b0ca76fb3bf4',
  feeDomain: 'NOID-Reserve/v4/withdraw/EVM/fee',
});
export function baseReserve(commitment, bytecode, baseConfig = base) {
  const { vaultCreationHash, parameters, verifier, usdc, factory } = baseConfig;
  if (keccak256(bytecode) !== vaultCreationHash) throw Error('Unexpected reserve creation code');
  const abi = AbiCoder.defaultAbiCoder();
  const salt = keccak256(abi.encode(['bytes32', 'uint256', 'bytes32'], [commitment, 0, parameters]));
  const args = abi.encode(
    ['bytes32', 'bytes32', 'address', baseConfig.chainId === 8453 ? 'address' : 'address[]'],
    [commitment, parameters, verifier, baseConfig.chainId === 8453 ? usdc : [usdc]],
  );
  return getCreate2Address(factory, salt, keccak256(concat([bytecode, args])));
}
