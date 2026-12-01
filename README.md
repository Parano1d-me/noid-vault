<p align="center"><img src="website-info/vault-logo.png" width="96" height="96" alt="NOID Vault logo: a green vault door with a 1 in a ring"></p>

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

## Screenshots

The pictures use made-up example data, not a real vault.

![NOID Vault wallet screen: the Base vault with its ETH and USDC balances, the Receive, Send and History tabs, and the deposit address](docs/images/app-wallet.png)

![Send tab: ETH selected, the amount filled in with Max, and a recipient address on the Base network](docs/images/app-send.png)

![Review before the NOID proof is made: from, to, amount, withdrawal fee, total, how long the approval stays valid, and the note that a refused payment still costs the withdrawal fee](docs/images/app-review.png)

More screens are on the [Desktop app](docs/wiki/Desktop-app.md) wiki page.

## Supported assets

| Network | Assets | Withdrawal fee paid in |
|---|---|---|
| Base | ETH, USDC | ETH from the vault |
| Solana | SOL, USDC | SOL from the vault |
| Parano1d (native NOID) | NOID | NOID (network fee) |

## Download

The current release is **NOID Vault 0.1.5** for Windows (x64). Download it from
<https://parano1d.me/download>.

Check the installer before you run it:

```powershell
Get-FileHash .\NOID-Vault-0.1.5-Setup.exe -Algorithm SHA256
```

It must print `09d53e888e382a68b5165c16e499527a363fdc39cdadcd797633a2ed5a307e17`.
The installer is unsigned, so Windows shows an unknown-publisher warning. You can also build
the same installer yourself and compare the hash (see [Building from source](docs/wiki/Building-from-source.md)).

## Contracts and programs on chain

| What | Network | Address |
|---|---|---|
| Base vault factory (FeeReserveV2, current) | Base | `0x049592eF52C6cb74bCF8d8c514dC4E054F78Fbeb` |
| NOID proof verifier | Base | `0xd49617c1C0414ba1205524C24ca34DC440C03459` |
| Solana vault program | Solana | `EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP` |

Vaults made by the previous Base vault factory still work, withdraw-only.
The contract sources are in `multichain/contracts/`; the deployment record of the current factory is
`multichain/contracts/deployment-base-mainnet.json`.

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
| `website-info/`, `landing/`, `download-gate/` | Static website and the (retired) invite download gate |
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

### The two WASM files

The app ships two pre-built WebAssembly files. Both can be rebuilt from source with
`independent-exit/rebuild-wasm.sh` (Linux, Rust 1.96.0; the script explains its requirements and
compares the result with the shipped bytes).

| File | What it does | Built from | SHA-256 |
|---|---|---|---|
| `independent-exit/prover.wasm` | Makes the NOID proof | Parano1dX commit `11b17282` | `c46837030a930d89fd2005cecafa5f2fdf7d272dbe90fb3b53a1d83c2e6a0df2` |
| `multichain/phone/reserve-native-simd.wasm` | Plans native NOID payments | noid-wallet commit `139921c9` (`core` crate) plus `multichain/phone/reserve_native.rs` and `reserve_verify.rs` | `eee41d2a6d07336df48222b9d1d1cf118798d16b73dd68f59113e5156d7dee5c` |

An independent rebuild matched the shipped `prover.wasm` byte for byte. The rebuild of the current
`reserve-native-simd.wasm` has not been re-checked yet (an earlier version was reproduced).

## Documentation

- [Wiki home](docs/wiki/Home.md) and [FAQ](docs/wiki/FAQ.md)
- [How the NOID proof works](docs/wiki/How-the-NOID-proof-works.md)
- [Architecture](docs/wiki/Architecture.md) and [Security model](docs/wiki/Security-model.md)
- [Running your own services](docs/wiki/Running-your-own-services.md)
- [Known issues](docs/wiki/Known-issues.md)

## Contributing

Bug reports and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Security

Please report security problems privately to **dev@parano1d.me**. See [SECURITY.md](SECURITY.md).

## Credits and license

The NOID proof prover comes from [Parano1dX](https://git.parano1d.org/ignotusnemo/parano1dx)
(Apache-2.0). The native chain is [Parano1d](https://github.com/ignotusnemo/parano1d).
The native NOID payment planner is built from [noid-wallet](https://github.com/noidwallet/noid-wallet).
Third-party notices are in [NOTICE](NOTICE).

NOID Vault is licensed under the [Apache License 2.0](LICENSE).
