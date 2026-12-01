# Architecture

This page shows the parts of NOID Vault, who holds what, how a withdrawal flows on each chain, and what each server is trusted for.

## Components

| Component | Where | Code | Role |
|---|---|---|---|
| Desktop app | Your Windows PC | `independent-exit/` | Holds the recovery root, builds NOID proofs, reviews and confirms every withdrawal |
| WASM prover | Inside the app | `independent-exit/prover.wasm`, `src/prove.js` | Builds the NOID proof (Parano1dX upstream) |
| Native WASM | Inside the app | `multichain/phone/reserve-native-simd.wasm` | Plans and builds native NOID payments |
| Base vault contract | Base mainnet | `multichain/contracts/FeeReserveV2.sol` | Checks the NOID proof. In the last stage: checks the balance, pays the withdrawal fee, then tries the payout |
| Previous Base vault contract | Base mainnet | `multichain/contracts/FeeReserve.sol` | Withdraw only. Checks the NOID proof, pays the recipient, then the withdrawal fee |
| Solana vault program | Solana mainnet | `multichain/streaming-mainnet/source/` | Checks the NOID proof, pays recipient |
| Base submitter | Server | `submitter/`, `independent-exit/submitter-core.mjs`, `submitter-policy.mjs` | Sends the Base NOID proof stages; repaid from the vault |
| Solana withdrawal service | Server | `multichain/solana-existing-vault-fees/relay-server.mjs`, `split-service.mjs` | Uploads both Solana NOID proofs; repaid from the vault |
| Native gateway | Server | `native-gateway/` | Narrow, filtered access to a NOID node |
| Holder service | Server | `multichain/phone/holder.py` | Checks the 10 NOID holder rule for new Base/Solana vaults |
| Deposit tracker | Server | `deposit-tracker/` | Read-only list of incoming deposits for History |
| Website and download gate | Server | `website-info/`, `landing/`, `download-gate/` | Static information site and public installer download (the invite gate in `download-gate/` is retired) |
| Public RPC providers | Third parties | `independent-exit/signer-config.mjs`, `solana/config.mjs` | Two per chain; the app reads chain state from both |
| Public NOID explorer | Third party | `independent-exit/native-witness.mjs` | Second view for native NOID confirmations |

## Who holds what

| Item | Desktop app | Servers | Chain |
|---|---|---|---|
| Recovery root | Yes, sealed on disk with the passkey and Windows account protection | **Never** | Never |
| Recovery code | Shown once at creation, then removed from the page | **Never** | Never |
| Vault funds | No | **Never** | Yes, in the vault contract or program |
| NOID proofs | Built here | Receive the public NOID proof only | Checked here |
| Withdrawal journal | Yes, encrypted and authenticated under a key from the root | Service keeps its own job journal (public data) | |
| Service operating keys | No | Yes (each service's own key, used to send transactions and receive the fee) | |
| Holder session cookie | Yes, in the main process, protected with the Windows account | Holder keeps the link record | |

## Overview diagram

```mermaid
flowchart LR
  subgraph PC["Your Windows PC"]
    App["NOID Vault app<br/>(recovery root, NOID prover)"]
  end
  subgraph Server["Withdrawal services (vault.parano1d.me /app/...)"]
    Sub["Base submitter"]
    Sol["Solana withdrawal service"]
    GW["Native gateway"]
    Hold["Holder service"]
    Dep["Deposit tracker"]
  end
  subgraph Chains["Public chains"]
    BaseV["Base vault contract"]
    SolV["Solana vault program"]
    Node["NOID node / chain"]
  end
  RPC["Two public RPCs per chain"]
  Exp["noidexplorer.org"]

  App -- "quote, NOID proof stages" --> Sub
  App -- "quote, two NOID proofs" --> Sol
  App -- "signed native intent, reads" --> GW
  GW --> Node
  GW -- "/holder/ routes" --> Hold
  App -- "public address only" --> Dep
  Sub -- "transactions" --> BaseV
  Sol -- "transactions" --> SolV
  App -- "read and verify" --> RPC
  RPC --- BaseV
  RPC --- SolV
  App -- "txid lookup" --> Exp
```

## Data flow per chain

### Base vault

1. The app asks the Base submitter for a **quote**: its address and a fixed withdrawal fee.
2. The app checks the submitter address is on its built-in allow list, and the fee is at most twice its own reading of network cost.
3. The app reads the vault on two Base providers. They must agree on vault, counter and block height.
4. Base vault only: the app checks that the recipient accepts the payout (`checkPayout` in `independent-exit/submitter-policy.mjs`). A recipient that would refuse is blocked here.
5. You review. The main process shows a confirmation dialog.
6. The app builds one NOID proof bound to recipient, amount, fee, submitter and expiry.
7. Second confirmation. The app saves an encrypted journal **before** anything is sent.
8. The app sends the public NOID proof stages to the submitter.
9. The submitter checks everything again and sends 7 transactions (8 for a new vault). The last one checks the vault balance, pays the withdrawal fee from vault ETH, then tries the payout with a gas cap. On the previous Base vault the last one pays the recipient first, then the fee.
10. The app checks the result events on two providers and waits for 600 Base blocks. On the Base vault the result is either `Withdrawn` (paid) or `PayoutFailed` (the recipient refused; the fee was paid and the amount stays in the vault).

Details: [Withdrawals: Base](Withdrawals-Base.md).

### Solana vault

1. The app asks the Solana service for a quote (two approvals).
2. The app reviews the quote on two Solana providers and recomputes both digests itself.
3. After the first confirmation it builds two NOID proofs: payment at counter `n`, fee at counter `n+1`.
4. Second confirmation. Journal saved. Both NOID proofs go to the service.
5. The service runs both in a private copy of the chain. Only if both pass does it send. About 170 transactions in total.
6. The app shows "Confirmed" only when both transactions are final on both providers.

Details: [Withdrawals: Solana](Withdrawals-Solana.md).

### Native NOID

1. The app reads wallet state through the native gateway.
2. The local planner returns the exact network fee. The app refuses a fee above 0.1 NOID.
3. You review and confirm. The app builds the signed intent locally and saves it in the journal.
4. The gateway passes the intent to the NOID node.
5. The app requires six confirmations and the same payment at noidexplorer.org in the same canonical block.

Details: [Withdrawals: native NOID](Withdrawals-native-NOID.md).

## Trust boundaries

The app treats every server answer as untrusted. It rechecks quotes and results against chain data from two providers.

| Party | Trusted for | Can never do | What it can do wrong |
|---|---|---|---|
| Desktop app on your PC | Everything. It holds the root | | A compromised PC can spend your funds |
| Base submitter | Sending the stages; availability | Change recipient, amount, fee or expiry (all bound into the NOID proof). Previous Base vault: take the fee unless the payout succeeds. Base vault: send the last stage with too little gas for the payout (the contract then reverts the stage) | Be slow, refuse, go offline. Hold a NOID proof until it expires. On the Base vault, if the recipient refuses the payment, the fee is still paid |
| Solana service | Sending both NOID proofs; returning transaction IDs | Change recipient, amount or fee. Take more than the approved fee | Be slow, refuse, keep the NOID proofs and send them later before expiry. Pay the recipient but not finish the fee step (its own loss) |
| Native gateway | Passing reads and the signed intent to a NOID node | Change the signed payment | Lie about state or censor. The app checks confirmations against the explorer too |
| Holder service | Deciding the 10 NOID rule for new Base/Solana vaults | Move funds or block withdrawals | Refuse eligibility. It sees public addresses and ownership proofs only |
| Deposit tracker | Nothing that moves money. Display only | Authorize, submit, confirm or clear a withdrawal | Show wrong or missing incoming entries |
| Public RPCs (two per chain) | Chain state and receipts | Sign anything | Lie or go down. The app needs both to agree; one lying provider is not enough |
| noidexplorer.org | A second view of native NOID receipts | Submit anything | Learns your IP address and the transaction ID. Its operator is not independently verified |

## Fixed endpoints in a release build

A release build ignores every endpoint its window sends. It uses only these built-in values:

| Setting | Value | File |
|---|---|---|
| Base providers | `https://mainnet.base.org`, `https://base-rpc.publicnode.com` | `independent-exit/signer-config.mjs` |
| Base withdrawal service | `https://vault.parano1d.me/app/base-submitter/` | same |
| Allowed Base submitter | `0x3fd6751F4a0b057edb123826d0f849c3e1b6f2F7` | same |
| Native gateway | `https://vault.parano1d.me/app/native-mainnet/` | `independent-exit/native-config.mjs` |
| Solana providers | `https://api.mainnet-beta.solana.com`, `https://solana-rpc.publicnode.com` | `independent-exit/solana/config.mjs` |
| Solana withdrawal service | `https://vault.parano1d.me/app/solana-mainnet/` | same |
| Allowed Solana service address | `BuRXNNYa7JWj6xWFTucHXkVKAhsk99a1EwYGyHQggVLq` | same |
| Deposit tracker | `https://vault.parano1d.me/app/deposits/history` | `independent-exit/incoming-history.mjs` |
| NOID explorer | `https://noidexplorer.org/api/v1/` | `independent-exit/native-witness.mjs` |

## Public contract and program addresses

| Item | Address |
|---|---|
| Base vault factory (FeeReserveV2) | `0x049592eF52C6cb74bCF8d8c514dC4E054F78Fbeb` (`multichain/contracts/deployment-base-mainnet.json`) |
| Previous Base vault factory (FeeReserve) | Withdraw only. Its address is in the app config (`multichain/phone/base-config.mjs`) |
| Base NOID proof verifier | `0xd49617c1C0414ba1205524C24ca34DC440C03459` |
| Base USDC (Circle) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Old Base vault factory | `0xA400721fd333e774B94bfBd2F0a6ba4ec3eb2f6A` (`src/base-deployment.json`) |
| Solana vault program | `EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP` |
| Solana USDC mint (Circle) | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| NOID genesis hash | `860e70453390bf815718e933aa4927167a13d098b0151391eefd722ee1add610` |

These are public network addresses, not your personal vault address.
