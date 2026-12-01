// Fixed Solana settings of the signer. Nothing here comes from the withdrawal service or the window.
export const SOLANA_MAINNET = Object.freeze({
  chain: 'solana-mainnet',
  name: 'Solana mainnet',
  genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  // The vault program that is live on mainnet. A vault address depends on it.
  program: 'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP',
  // Circle USDC.
  mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  parameters: '0xa692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e',
  // The only service addresses this signer will approve a fee for.
  relayers: Object.freeze(['BuRXNNYa7JWj6xWFTucHXkVKAhsk99a1EwYGyHQggVLq']),
  // Two Solana providers run by different operators. Results must agree on both.
  rpc: 'https://api.mainnet-beta.solana.com',
  witness: 'https://solana-rpc.publicnode.com',
  // The withdrawal service. It receives public withdrawal details and NOID proofs, never a secret.
  service: 'https://vault.parano1d.me/app/solana-mainnet/',
});

// What the signer accepts from a quote. A quote outside these limits is refused.
export const LIMITS = Object.freeze({
  // Solana charges 5,000 lamports per signature. The service bills 154 signatures per proof, two proofs.
  feePerSignature: 5000n,
  signaturesPerProof: 154n,
  // Rent of a new USDC account for the recipient, added to the fee when the chain lacks one.
  // It is read from chain (1,488,440 lamports in Nov 2026); this is the most the signer accepts.
  maxTokenSetup: 5000000n,
  // New quotes expire 15,000 slots ahead (owner's choice, 15 Nov 2026). Allow the existing
  // 1,500-slot provider skew. The duration varies with Solana's slot rate.
  maxExpirySlots: 16500n,
  // Leave enough margin for both proof runs and network delays at a fresh review.
  minExpirySlots: 6000n,
});

// A stored approval keeps the lifetime rules under which it was accepted. In particular, old
// 60,000-slot approvals and reviews with only 3,000 slots left must remain resumable.
export const SAVED_APPROVAL_LIMITS = Object.freeze({ ...LIMITS, minExpirySlots: 3000n, maxExpirySlots: 61500n });
