<p align="center"><img src="../../website-info/proof-knot.webp" width="320" alt="The NOID proof knot: a green ribbed tube tied in a knot, the artwork of NOID Vault"></p>

# NOID Vault wiki

NOID Vault is a self-custody vault for Windows. It holds ETH and USDC on Base, SOL and USDC on Solana, and NOID on the native NOID chain.

The Windows desktop app keeps the vault's **recovery root** on your own PC. To withdraw, the app builds a **NOID proof** on your PC. The NOID proof is hash-based. It proves ownership without revealing the secret. It is designed to resist quantum attacks on elliptic-curve signatures.

Only the NOID proof leaves your PC. The secret stays home.

Withdrawal fees are paid from the vault itself: ETH on Base, SOL on Solana. The native NOID wallet pays its own network fee. There is no second wallet to fund.

On the Base vault the withdrawal fee is paid in the last stage, before the payout is tried. If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault. The app checks the recipient before it builds the NOID proof. See [Withdrawals: Base](Withdrawals-Base.md).

The app version in this source tree is **0.1.5** (`independent-exit/package.json`).

Server services carry withdrawals on chain. They never hold vault money and never see your recovery root.

> [!WARNING]
> **Status: testing.**
> - The NOID proof cryptography and this code have **NOT** had an independent security audit.
> - The Windows installer is **not code-signed**. Windows shows an unknown-publisher warning.
> - **Use small amounts only.**
> - Nobody can reverse a confirmed transfer. Never share your recovery code.

## Pages

| Page | What it covers |
|---|---|
| [How the NOID proof works](How-the-NOID-proof-works.md) | Recovery root, NOID proof, what is bound into it, what the on-chain verifier checks |
| [Architecture](Architecture.md) | Components, who holds what, data flow per chain, trust boundaries |
| [Desktop app](Desktop-app.md) | Install, create or restore, passkey unlock, deposit, withdraw, history |
| [Withdrawals: Base](Withdrawals-Base.md) | Base vault, previous Base vault and old Base vault: steps, fees, confirmations, errors |
| [Withdrawals: Solana](Withdrawals-Solana.md) | Solana vault: two NOID proofs, fees, finality, errors |
| [Withdrawals: native NOID](Withdrawals-native-NOID.md) | Native NOID wallet: payment, fee, confirmations, errors |
| [Recovery](Recovery.md) | Recovery code, restore on a new PC, lost PC |
| [Building from source](Building-from-source.md) | Prerequisites, repeatable build, verify a release, WASM rebuild |
| [Services](Services.md) | Each server service: purpose, config, routes, limits, state |
| [Running your own services](Running-your-own-services.md) | Run your own submitter, relay or gateway and point a build at it |
| [Operations](Operations.md) | Runbooks in this repository: pause file, alerts, stuck NOID proof buffer, deploys |
| [Website and download](Website-and-download.md) | Static website, release witness, public download |
| [Testing](Testing.md) | Pure tests, fork tests, GUI tests |
| [Security model](Security-model.md) | Threat model, trust boundaries, known limitations, reporting |
| [Known issues](Known-issues.md) | Public known limitations and open issues |
| [FAQ](FAQ.md) | Short answers |
| [Glossary](Glossary.md) | Terms used in this wiki |

## Repository map

| Folder | Content |
|---|---|
| `independent-exit/` | The Windows desktop app (Electron), build scripts, installer, Base and Solana client code |
| `independent-exit/solana/` | Solana client code of the app (review, NOID proofs, result check, resume) |
| `multichain/src/` | Shared intent code: what each NOID proof is bound to |
| `src/prove.js` | Glue that runs the WASM prover |
| `multichain/contracts/` | Base vault contract sources: `FeeReserveV2.sol` (Base vault), `FeeReserve.sol` (previous Base vault) |
| `multichain/streaming-mainnet/source/` | Solana vault program source |
| `submitter/` | Base submitter service, alerts |
| `multichain/solana-existing-vault-fees/` | Solana withdrawal service (relay, split service, stuck-buffer tool) |
| `native-gateway/` | Native NOID app gateway |
| `multichain/phone/holder.py` | Holder service (10 NOID eligibility) |
| `deposit-tracker/` | Read-only incoming deposit tracker |
| `website-info/`, `landing/`, `download-gate/` | Static website, landing copy, retired invite gate |
| `server-migration/` | Server install records |
| `tests/`, `.github/workflows/` | Tests and CI |

## Upstream credit

- The NOID proof prover comes from **Parano1dX** (Apache-2.0): <https://git.parano1d.org/ignotusnemo/parano1dx>
- The native chain is **Parano1d**.

See [Building from source](Building-from-source.md) for the exact upstream commits.

## License

This repository is released under Apache-2.0.

## Security contact

Report security problems to **dev@parano1d.me**. See [Security model](Security-model.md) and `../../SECURITY.md`.
