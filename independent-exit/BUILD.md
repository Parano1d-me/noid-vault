# Building the signer app for Windows

Two bundles can be built. Both are **unsigned**.

| | Release bundle | Test bundle |
|---|---|---|
| Script | `build-release-windows.mjs` | `build-test-windows.mjs` |
| Mode | always a release build (Base, Solana and NOID mainnet) | always a development build (loopback only) |
| Output | `dist\wave3-candidate\NOID-Vault-Signer-win32-x64\` | `dist\unsigned-test-<random>\` |
| Inputs | all pinned, see below | copied from the installed `node_modules` |
| Repeatable | yes, byte-identical | no |

The release bundle is for the owner's own use until it is signed and published with its
hashes. This file is about the release bundle.

## Build (PowerShell)

Needs Node 22.18.0 and npm 11.6.2 (the script refuses other versions), git, and network access
to registry.npmjs.org and, once, to github.com for the Electron zip.

```powershell
cd independent-exit
npm install --global npm@11.6.2 --ignore-scripts --no-audit --no-fund
npm ci --ignore-scripts
node build-release-windows.mjs
node test-release-build.mjs
```

`npm ci` installs the build tools (packager, fuses, Playwright for the check).

The build takes the source **from the last git commit**, not from the files in the folder.
Uncommitted changes do not get in. To try out changes before they are committed:

```powershell
node build-release-windows.mjs --working-tree
```

That bundle is marked "NOT A RELEASE" in `dist\wave3-candidate\SOURCE.txt`.
Use `--output dist\another-candidate` to keep a separate candidate. The build refuses
the accepted `dist\release` and `dist\wave2-accepted*` locations. Their existing binaries
remain available while the owner tests a new candidate. Pass that candidate directory as
the optional argument to `test-release-build.mjs` or `verify-release.mjs` when checking it.

The build prints the SHA-256 of `dist\wave3-candidate\SHA256SUMS.txt` and the deterministic unsigned ZIP.
`SOURCE.txt` and `BUILD-INFO.json` record the commit, tree, toolchain, input hashes and output
hashes. The machine-readable record also records the host and CI runner image when available.
Those host fields are evidence, not reproducible output. Run the build a
second time: it must print the same value and "Identical to the previous build in this
folder."

With `--ignore-scripts`, Electron's own download step is skipped. The release build and
its check do not need it. To run the app from source after a fresh `npm ci`:
`node node_modules\electron\install.js`.

## What goes in, and how each input is pinned

| Input | Pinned by | Checked |
|---|---|---|
| The app's own code | the git commit: files are read out of git, with the line endings git stores. The file list is read from imports and the local page's asset map (`build-files.mjs`); the whole `desktop` folder ships, including the dynamically loaded passkey module's dependencies | the build stops if a shipped code file uses `child_process` (the app must start no other program) |
| npm packages the app imports (today `ethers`, `@bjorn3/browser_wasi_shim`, `@noble/curves` and what they need: 12 packages) | the **root** `package-lock.json`: same versions as when run from source | installed fresh with `npm ci --ignore-scripts` in an empty folder; npm checks each download against the lockfile's integrity value; the build then checks that exactly the expected packages are there |
| Electron 45.3.1 (`electron-v45.3.1-win32-x64.zip`) | `inputs.sha256`, value from Electron's published `SHASUMS256.txt` | hashed before use; the packager is given only this file |
| `prover.wasm`, `reserve-native-simd.wasm`, `contracts.json`, `multichain/contracts/fee-reserve-v2.json` (FeeReserveV2 creation code, 0.1.4), `legacy-base-deployment.json`, `VParameters.sol` | `inputs.sha256` | every shipped file that is not `.mjs`, `.js`, `.cjs`, `.html` or `.css` must be listed there with the right hash, or the build stops |
| Build tools (`@electron/packager`, `@electron/fuses`, `@electron/asar`, `yazl`) | `independent-exit/package-lock.json` | by `npm ci`; executing build scripts must match the selected source snapshot |

Nothing is copied from an existing `node_modules`. No install script runs. There is no
Python in the app: the proof expander is `expand.mjs`.

To add a data file or change one on purpose: put its new SHA-256 in `inputs.sha256` in the
same commit. Hash the bytes git stores, in Git Bash for example
`git -c core.autocrlf=false show HEAD:multichain/phone/legacy-base-deployment.json | sha256sum`.
A Windows checkout can hold the same file with CRLF line endings, which gives another hash. To move to another Electron version: change it in `package.json`, take the
new hash from that release's `SHASUMS256.txt`, and decide every fuse the build names.

## The build mode is fixed at build time

The bundle's entry file `release.mjs` is written by the build. It removes every `NOID_`
variable before the app loads, so `NOID_TEST_MODE=1` (and `NOID_TEST_USER_DATA`,
`NOID_TEST_SUBMITTERS`) do nothing in a release bundle. Running from source is unchanged:
`NOID_TEST_MODE=1` still gives the development build there.

Inside the exe these Electron switches are fixed as well (fuses):

- `ELECTRON_RUN_AS_NODE` does nothing.
- `NODE_OPTIONS` and `NODE_EXTRA_CA_CERTS` do nothing.
- App code is loaded only from `resources\app.asar`, and only if it has the hash stored
  in the exe. A changed `app.asar` does not start.

The Node command-line inspector fuse is disabled. The generated release entry also
refuses Node inspector and Chromium remote-debugging port/pipe switches, removes those
Chromium switches immediately and exits before importing wallet code. There is no
application environment variable that bypasses this guard. Source development tests use
an ordinary test runtime; the shipped executable has no debug-enabled variant.

Normal Chromium options such as `--user-data-dir` retain their existing behavior. Closing
these debugging paths does not turn the app into protection against malware already
running as the Windows user or an administrator.

The release bundle keeps the package name `noid-independent-signer`. So it uses the same
data folder as the app run from source (`%APPDATA%\noid-independent-signer\noid-vault-signer`)
and the two cannot run at the same time.

## Repeatable output

`dist\wave3-candidate\SHA256SUMS.txt` lists the SHA-256 of every file in the bundle. Two builds
of the same commit on this machine give the same list. What is the same: every file's
bytes, file names, folder names. What is not compared: file dates on disk (they are not
part of any file).

The archive fixes file ordering, permissions, timestamps and compression. Build output is
compared before signing. `BUILD-INFO.json` separately records host-specific provenance.
The new private CI workflow checks a second machine; until a successful run is recorded,
cross-machine equality remains unverified.

## What the build does not do

- **No code signing.** The exe is unsigned; Windows will warn. A signing step goes after
  the fuses and before the hash list (marked in the script). Signing changes the exe, so
  there will then be two lists: unsigned (anyone can rebuild) and signed (what is handed out).
- No installer. Output includes the folder and `NOID-Vault-Signer-win32-x64-unsigned.zip`.
- No auto-update. The app downloads no code at run time.
- The Windows packaging step verifies the two `.wasm` pins rather than recompiling Rust.
  Both pinned binaries were independently reproduced by the separate Linux workflow;
  the exact run and input revisions are recorded below.
- The build compares every packed `app.asar` file byte-for-byte with the clean stage and
  rejects missing, extra, linked or unpacked files.

## Check

`node test-release-build.mjs` starts the built exe with `NOID_TEST_MODE=1`,
`NOID_TEST_USER_DATA`, `NOID_TEST_SUBMITTERS` and `ELECTRON_RUN_AS_NODE=1` set and an empty
throwaway data folder. It passes only if the hash list matches the bundle, the fuses are
set, the wallet setup screen shows, the app reports a release build, the development
controls are missing, and no `NOID_` variable reached the app. It also checks that the
passkey module loads from the bundle, Base, Solana and NOID are in the vault selector, new
wallet creation is available, and password
unlock/setup are refused. It types no recovery code and sends nothing.

For the complete passkey and read-only wallet smoke test against the packaged executable:

```powershell
node test-release-smoke.mjs --exe "$PWD\dist\wave3-candidate\NOID-Vault-Signer-win32-x64\NOID-Vault-Signer.exe"
```

That test uses a generated
throwaway recovery code, a virtual authenticator and a temporary data folder. It reads
mainnet state but requests no quote and sends no withdrawal.

## Private independent builders

`.github/workflows/signer-private-build.yml` runs only by manual dispatch in the private
code repository. It grants `contents: read`, uses commit-pinned Actions and does not sign,
publish a release, create a public repository, or request signing credentials. Artifacts
remain private and expire after three days. GitHub runner images are updated by GitHub;
the workflow fixes the Windows image family and records the actual image version.

After committing, build locally and take `manifestSha256` and `archive.sha256` from
`dist/wave3-candidate/BUILD-INFO.json`. Dispatch the workflow **at that same commit** with those
two hashes. Each of two fresh Windows runners builds twice, compares its outputs with the
local hashes, and checks the packaged app. A third job compares both downloaded copies.
A green run proves equality for this commit and these inputs, not all future builds.

The artifacts contain the ZIP, manifest and provenance records. After downloading each
builder into its own folder, expand the ZIP in that folder and run:

```powershell
node verify-release.mjs C:\Downloads\builder-1 --compare C:\Downloads\builder-2
```

The verifier rejects changed, missing or extra bundle files and differing source/input/
toolchain/output identities. It refuses uncommitted release candidates. Hashes establish
equality only when the reference digest comes from a trusted, separate source; these
unsigned records do not authenticate a publisher. No GitHub attestation claim is made.

## WASM source provenance and rebuild

`rebuild-wasm.sh` and the separate manually dispatched `signer-wasm-rebuild.yml` are the
source-rebuild check. They build on a fresh Linux host with Rust 1.96.0 and `wasm32-wasip1`,
compare bytes to both committed WASM files and never replace them.
The original binaries embed `/root/NOID/tools/cargo` in Rust dependency panic paths.
The workflow uses that exact Cargo home on its disposable hosted VM; the script refuses
another path. It runs the rebuild under `sudo` to recreate that path while retaining the
pinned Rust toolchain installed by the preceding step. Do not run it with elevated access
on a personal workstation or an existing production build host.

- Prover source: `https://git.parano1d.org/ignotusnemo/parano1dx.git`, commit
  `11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c`, workspace `experiments/native-vault`,
  package/binary `parano1dx-vault-prover`, release, locked dependencies, no RUSTFLAGS.
  Read-only provenance inspection found the original server output exactly matches
  `c46837030a930d89fd2005cecafa5f2fdf7d272dbe90fb3b53a1d83c2e6a0df2`; its Cargo fingerprint
  records Rust 1.96.0 and an empty flag list. The source checkout was clean.
- Native SIMD source: `https://github.com/noidwallet/noid-wallet`, commit
  `139921c901055a70b61831c3fcde4c440599cfb6`, plus this repository's
  `multichain/phone/reserve_native.rs` and `reserve_verify.rs`; the existing native recipe
  specifies `RUSTFLAGS=-C target-feature=+simd128`, release and locked dependencies.

The independent Linux rebuild succeeded in
run 43699500853 (private repository)
at repository commit `08305d18147685c905348dff579b9f9abdccb45d`. Both downloaded binaries
were compared locally with the shipped files and matched byte-for-byte:

- `prover.wasm`: `c46837030a930d89fd2005cecafa5f2fdf7d272dbe90fb3b53a1d83c2e6a0df2`
- `reserve-native-simd.wasm`: `c8e5cade9eddb680f6ceb877b8fe2182b55dfbbd16d8bca003499aefd1dbd576`

The private audit repository retains the compiler, source/input hashes, result and run
record under `wave3-evidence/wasm-source-rebuild`. This establishes reproduction for those
exact inputs and that run. Changed Rust sources, dependencies, compiler or binary pins need
a new comparison. On mismatch keep the shipped pins, investigate the difference, and review
any proposed replacement separately.

## Signing remains blocked, not simulated

Preparation is private and unsigned. No publisher identity, signing account or provider
has been selected, and there is no purchasing or signing operation in either workflow.
Before adding any signing job, require all of the following explicitly:

1. Approved legal publisher, provider/account and budget; credential access limited to a
   protected signing job, with no key material in the repository or artifacts.
2. Successful independent unsigned comparison for the exact candidate commit, plus the
   approved application checks and a documented WASM rebuild result or unresolved gap.
3. Preserve the closed debugging paths: inspect fuse disabled, release startup guard active.
   Require successful exact-hardened-EXE checks; never reopen debugging to run the
   packaged test. Source integration tests are separately labeled.
4. Sign only after packaging and fuse changes. Verify Authenticode status, exact publisher
   and timestamp on the result; retain the unsigned artifact and create a separate signed
   manifest. Never describe an unsigned digest or a successful build as a valid signature.

No public distribution or GitHub Release upload is included in this preparation.


## Native archival confirmation verifier (16 November 2026)

The read-only `verifyArchivedInclusion` method parses the saved intent with the pinned
`noid_tx` SDK, recomputes its logical transaction ID, rejects coinbase and contract/terminal
transactions, and checks the ordered block transaction list against the current canonical
node header's transaction root. `reserve_tx_tree.rs` is unchanged protocol code from commit
848209d5db75137483cb41a94b310ad11463473f; provenance is in reserve_tx_tree.NOTICE. Full license
and notices ship in the app. No new dependency or custom hash implementation was introduced.

Resume can use this path after the node prunes its index and detailed receipt. Exact payment
fields are decoded locally from the saved intent and must match the saved review. Completion
also requires six confirmations, exact explorer receipt agreement and fresh checks of the same
canonical block. Uncertainty retains the authenticated journal. Resume never creates a new
proof; it retries the saved intent only after positively checking its unchanged unspent inputs.

Strict source rebuild43797318870 at7ca2019 passed all seven Rust tests and reproduced both
WASM binaries. Downloaded files were compared locally byte-for-byte. New native WASM SHA-256:
eee41d2a6d07336df48222b9d1d1cf118798d16b73dd68f59113e5156d7dee5c.
The existing prover is unchanged. The earlier hashes above describe historical versions.
The rebuild emits an unsigned synthetic intent for real-WASM tests; it is never submitted.
Final app/build evidence is under the audit repository's wave3-evidence/native-hardening.


## Exact hardened candidate checks

`test-release-build.mjs` runs only on hosted Windows CI. It reads the final PE fuses and
manifest, launches the unmodified executable with a disposable profile, and reads its
first-start screen through Windows UI Automation. It verifies that test environment
variables and a NODE_OPTIONS preload cannot change release startup. It then launches
that same executable with inspector, remote-debugging port/pipe and automatic DevTools
requests, checking that each exits before initializing the wallet profile or publishing
a debugger. No inspector attachment, patched fuse or shipped testing bridge is used.

The packaged native WASM is tested after extracting a copy of the integrity-checked ASAR
under Node. Detailed Electron/IPC/payment integration tests still run against the source
test runtime on the remote runner; those are complementary evidence, not claims of
programmatic access to a hardened production process. Windows Hello, real payments and
final signed clean-machine acceptance remain separate owner checks.
