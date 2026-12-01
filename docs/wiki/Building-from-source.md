# Building from source

This page explains how to build the Windows app, check that a build is repeatable, verify a release against published hashes, and rebuild the WASM provers.

Main sources: `independent-exit/BUILD.md`, `independent-exit/installer/README.md`, `independent-exit/rebuild-wasm.sh`, `independent-exit/verify-release.mjs`, `.github/workflows/`.

> [!WARNING]
> All builds are **unsigned**. There is no code-signing step yet. Hashes check integrity and equality, not who published a file.

## Upstream code

| Part | Upstream | Pinned commit |
|---|---|---|
| NOID proof prover (`prover.wasm`) | **Parano1dX** (Apache-2.0), <https://git.parano1d.org/ignotusnemo/parano1dx>, workspace `experiments/native-vault`, binary `parano1dx-vault-prover` | `11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c` |
| Native NOID WASM (`reserve-native-simd.wasm`) | <https://github.com/noidwallet/noid-wallet> plus this repository's `multichain/phone/reserve_native.rs`, `reserve_verify.rs`, `reserve_tx_tree.rs` | `139921c901055a70b61831c3fcde4c440599cfb6` |
| Native chain node | **Parano1d** 2.1.0, <https://git.parano1d.org/ignotusnemo/parano1d> (used by the server, see `server-migration/install-node.py`) | release v2.1.0 |

Licenses and notices for the shipped protocol code are in `independent-exit/desktop/protocol-license.txt` and `protocol-notice.txt`. They ship in the app.

## Two bundles

| | Release bundle | Test bundle |
|---|---|---|
| Script | `build-release-windows.mjs` | `build-test-windows.mjs` |
| Mode | Always a release build (mainnet) | Always a development build (loopback only) |
| Output | `dist\wave3-candidate\NOID-Vault-Signer-win32-x64\` | `dist\unsigned-test-<random>\` |
| Inputs | All pinned | Copied from the installed `node_modules` |
| Repeatable | Yes, byte-identical | No |

## Prerequisites

- Windows, PowerShell
- **Node 22.18.0** and **npm 11.6.2** exactly. The script refuses other versions.
- git
- Network access to `registry.npmjs.org`, and once to `github.com` for the Electron zip.

## Build the release bundle

```powershell
cd independent-exit
npm install --global npm@11.6.2 --ignore-scripts --no-audit --no-fund
npm ci --ignore-scripts
node build-release-windows.mjs
node test-release-build.mjs
```

Notes:

- The build takes the source **from the last git commit**, not from the working folder. Uncommitted changes do not get in.
- To try uncommitted changes: `node build-release-windows.mjs --working-tree`. That bundle is marked "NOT A RELEASE" in `SOURCE.txt`.
- `--output dist\another-candidate` keeps a separate candidate.
- The build prints the SHA-256 of `SHA256SUMS.txt` and of the unsigned ZIP. Run it a second time: it must print the same values and "Identical to the previous build in this folder."
- `SOURCE.txt` and `BUILD-INFO.json` record the commit, tree, toolchain, input hashes and output hashes.
- `test-release-build.mjs` is meant for hosted Windows CI (it reads the final executable through Windows UI Automation).

Outputs in `dist\wave3-candidate\`:

| File | Content |
|---|---|
| `NOID-Vault-Signer-win32-x64\` | The app folder |
| `NOID-Vault-Signer-win32-x64-unsigned.zip` | Deterministic archive |
| `SHA256SUMS.txt` | SHA-256 of every file in the bundle |
| `SOURCE.txt`, `BUILD-INFO.json` | Provenance records |

## How inputs are pinned

| Input | Pinned by |
|---|---|
| App code | The git commit. Files are read out of git with the line endings git stores. The file list comes from imports (`build-files.mjs`) |
| npm packages the app imports | The **root** `package-lock.json`; installed fresh with `npm ci --ignore-scripts` in an empty folder |
| Electron 45.3.1 zip | `inputs.sha256`, value from Electron's published `SHASUMS256.txt` |
| `prover.wasm`, `reserve-native-simd.wasm`, `contracts.json`, `legacy-base-deployment.json`, `VParameters.sol`, fonts, images, license files | `inputs.sha256`. Every shipped non-code file must be listed with the right hash, or the build stops |
| Build tools (`@electron/packager`, `@electron/fuses`, `@electron/asar`, `yazl`) | `independent-exit/package-lock.json` |

To change a data file on purpose, put its new SHA-256 in `inputs.sha256` in the same commit. Hash the bytes git stores (LF), for example in Git Bash:

```bash
git -c core.autocrlf=false show HEAD:multichain/phone/legacy-base-deployment.json | sha256sum
```

## Build the installer

```powershell
./installer/install-toolchain.ps1 -Destination <tools folder>
node build-installer-windows.mjs dist/wave3-candidate <tools folder>\inno-7.1.1\ISCC.exe
```

- The bootstrap pins the official Inno Setup 7.1.1 x64 distribution by SHA-256 and checks its Authenticode publisher. No elevation needed.
- Output: `dist/wave3-candidate/installer/NOID-Vault-<version>-Setup.exe`, its SHA-256, and `INSTALLER-INFO.json`.
- The app version comes from `independent-exit/package.json` (currently `0.1.5`). The app footer shows the version and the seven-character source commit.
- **Never run the installer tests on your own computer.** They run only on GitHub-hosted Windows runners with synthetic data.

## Verify a release against published hashes

A hash proves equality only when the expected value comes from a **trusted, separate source**.

### Check a downloaded installer

1. Get the published SHA-256 for the exact version from the official website download section.
2. In PowerShell:

   ```powershell
   Get-FileHash .\NOID-Vault-<version>-Setup.exe -Algorithm SHA256
   ```

3. The two values must be equal.

### Rebuild and compare

1. Check out the exact commit of the release.
2. Build the release bundle as above.
3. Compare `manifestSha256` and `archive.sha256` in `dist\wave3-candidate\BUILD-INFO.json` with the published values.
4. Build the installer and compare `installer.sha256` in `INSTALLER-INFO.json`.

### Compare two independent builds

Expand each ZIP in its own folder, then:

```powershell
node verify-release.mjs <builder-1 folder> --compare <builder-2 folder>
```

The verifier rejects changed, missing or extra files and different source, input, toolchain or output identities. It refuses candidates built from uncommitted source.

### CI builders

`.github/workflows/signer-private-build.yml` (manual dispatch) builds on two fresh Windows runners. Each builds twice, compares with the hashes you give it, and checks the packaged app. A third job compares both. A green run proves equality for that commit and those inputs only.

## Rebuild the WASM provers

The Windows build does **not** compile Rust. It checks the two `.wasm` pins. A separate Linux check rebuilds them from source and compares bytes:

- Script: `independent-exit/rebuild-wasm.sh`
- Workflow: `.github/workflows/signer-wasm-rebuild.yml` (manual dispatch, `ubuntu-24.04`)
- Toolchain: Rust **1.96.0**, target `wasm32-wasip1`, `--locked --release`
- Native WASM uses `RUSTFLAGS=-C target-feature=+simd128`
- It never replaces the shipped files. It ends with `cmp` against both and prints "Both source rebuilds match the pinned shipped WASM bytes."

Important: the original binaries embed the Cargo path `/root/NOID/tools/cargo` in Rust panic locations. The script refuses any other `CARGO_HOME`. The workflow runs it under `sudo` on a disposable hosted VM. **Do not run it with elevated access on a personal workstation or an existing build host.**

Recorded results (`BUILD.md`): both binaries were reproduced byte-for-byte by the Linux workflow. Current pins in `inputs.sha256`:

| File | SHA-256 |
|---|---|
| `prover.wasm` | `c46837030a930d89fd2005cecafa5f2fdf7d272dbe90fb3b53a1d83c2e6a0df2` |
| `reserve-native-simd.wasm` | `eee41d2a6d07336df48222b9d1d1cf118798d16b73dd68f59113e5156d7dee5c` |

## Solana program

The vault program source is in `multichain/streaming-mainnet/source/`. The built program and build log are in `multichain/streaming-mainnet/results/`. Build command: `multichain/streaming-mainnet/build.sh` (cargo-build-sbf 4.6.0, platform-tools v1.58, `--features wide-transport`, `--locked`; rustc 1.96.0).

The deployed bytes equal `results/parano1dx_vault_solana.so` (sha256 `ed6714a71eb83971afcc2ae5a99821b70e47f0189840ea6e1b39511566d66516`). That `source/` rebuilds to exactly this file is **not yet shown** (`SOURCE.md`).

## Running the app from source

```powershell
npm ci --ignore-scripts            # in the repository root
cd independent-exit
npm ci --ignore-scripts
node node_modules\electron\install.js
```

With `--ignore-scripts`, Electron's own download step is skipped; the last line runs it. Then start Electron on the `independent-exit` folder (its `main` is `desktop/main.mjs`). Set `NOID_TEST_MODE=1` for the development build. The exact start command is not documented in the repository; `npx electron .` is a common way.

A build from source uses the same data folder as the release bundle. The two cannot run at the same time.

## Code signing

Not done. `BUILD.md` lists the conditions before a signing job is added: an approved publisher and account, a successful independent unsigned comparison for the exact commit, closed debugging paths kept, and signing only after packaging and fuses, with a separate signed manifest. Signing changes the executable bytes, so signed releases need fresh published hashes.
