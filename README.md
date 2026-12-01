# NOID Vault

A desktop vault for ETH and USDC on Base, SOL and USDC on Solana, and native NOID.
You withdraw with a **NOID proof**: a hash-based proof that shows you own the vault without
revealing the secret. It is designed to resist quantum attacks on elliptic-curve signatures.

> **Status: early, unaudited software.**
> The NOID proof cryptography and this code have **not** had an independent security audit.
> The Windows installer is **not** code-signed. Use small amounts only.

## How it works, in short

- The **desktop app** (Windows, Electron) keeps the vault's recovery root on your own PC,
  locked with a passkey (Windows Hello). Your recovery code is shown once, when you create the wallet.
- To withdraw, the app shows you the recipient, amount and fee, asks you to confirm, and makes a
  NOID proof that binds exactly those values.
- A **withdrawal service** carries the NOID proof on chain. The withdrawal fee is paid from the vault.
  The services never hold vault money or your secret. The NOID proof fixes the recipient,
  amount and fee, so a service can delay or refuse a withdrawal, but not change it.

Read more in the [wiki](docs/wiki/Home.md).

## What is in this repository

| Folder | What |
|---|---|
| `independent-exit/` | The desktop app, its build, installer and release checks |
| `multichain/src/`, `src/` | Shared withdrawal intent code and NOID proof glue |
| `submitter/` | Base withdrawal service |
| `multichain/solana-existing-vault-fees/` | Solana withdrawal service (relay) |
| `multichain/solana-vault-fees/` | Inputs the Solana relay runtime is built from |
| `native-gateway/`, `multichain/phone/` | Native NOID gateway, holder service and native WASM sources |
| `deposit-tracker/` | Incoming deposit history service |
| `multichain/contracts/`, `multichain/streaming-mainnet/source/` | Base contracts and Solana vault program source |
| `website-info/`, `landing/`, `download-gate/` | Static website and the invite download gate |
| `server-migration/`, `ops/` | Server install and operations scripts |
| `tests/` | Test suite |
| `docs/wiki/` | Documentation |

## Quick start for developers

Requirements: Node.js 22.18.0, npm 11. Some tests also need Python 3 and a local Anvil fork
(see [Testing](docs/wiki/Testing.md)).

```sh
npm ci --ignore-scripts
files=$(ls tests/*.test.mjs | grep -vE '/(confirmation-view|desktop-ui|desktop-visual)\.test\.mjs$')
node --test --test-timeout=120000 $files native-gateway/test.mjs
```

To build the app and check a release against published hashes, see
[Building from source](docs/wiki/Building-from-source.md).

## Security

Please report security problems privately to **dev@parano1d.me**. See [SECURITY.md](SECURITY.md).

## Credits and license

The NOID proof prover comes from [Parano1dX](https://git.parano1d.org/ignotusnemo/parano1dx)
(Apache-2.0). The native chain is [Parano1d](https://github.com/ignotusnemo/parano1d).
Third-party notices are in [NOTICE](NOTICE).

NOID Vault is licensed under the [Apache License 2.0](LICENSE).
