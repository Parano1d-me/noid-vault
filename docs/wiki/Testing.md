# Testing

This page explains how to run the tests. There are three groups: pure tests (no chain, no network keys), fork tests (need a local Anvil fork of Base), and GUI/desktop tests (need a pinned Electron or Edge setup).

## Pure tests (what CI runs)

CI: `.github/workflows/tests.yml`, on every push and pull request, on `ubuntu-24.04` and `windows-2025`, with Node **22.18.0** and npm **11.6.2**.

```bash
npm install --global npm@11.6.2 --ignore-scripts --no-audit --no-fund
npm ci --ignore-scripts --no-audit --no-fund
files=$(ls tests/*.test.mjs | grep -vE '/(confirmation-view|desktop-ui|desktop-visual)\.test\.mjs$')
node --test --test-timeout=120000 $files native-gateway/test.mjs
```

- These need no chain, no secrets and no network keys.
- The three GUI test files are left out (see below).
- An earlier report gave **335 passing tests** in this set. New test files were added since. The current count was not re-run for this wiki: not verified.

Run one area:

```bash
node --test tests/keystore.test.mjs tests/passkey.test.mjs     # passkey and key store
node --test tests/solana-*.test.mjs                             # Solana client
node --test tests/submitter-*.test.mjs                          # Base submitter rules, limits, previous-vault switch
node --test tests/client-limit.test.mjs tests/solana-relay-limits.test.mjs   # per-client limits
node --test tests/vault-max.test.mjs                            # Max and "vault cannot pay" messages
node --test tests/native-*.test.mjs                             # native NOID
node --test native-gateway/test.mjs                             # gateway transport
```

Some of these start the real service process on loopback with a throwaway key and a canned RPC (for example `submitter-limits.test.mjs`).

## Python tests

| Command | Covers |
|---|---|
| `python tests/deposit-tracker.test.py` | Deposit tracker |
| `python -I -m unittest discover -s download-gate -p test_service.py -v` | Retired invite download gate |
| `python -I -m unittest discover -s website-info -p test_deploy.py -v` | Website deploy checks |
| `python -I -m unittest discover -s landing -p test_deploy_copy.py -v` | Landing copy deploy |

Other Python tests are in `tests/` (`holder-loopback.test.py`, `base-activity-history.test.py`, `prepare-user-route.test.py`) and `landing/`. They are not in the CI workflow.

## Fork tests (Base)

These need **Anvil** listening on `127.0.0.1:18589`, forked from Base mainnet at block **55600500**. The tests check that the endpoint is Anvil and that the block exists before they send anything.

Example start command (standard Anvil options; the exact command is not in the repository):

```bash
anvil --fork-url <a Base mainnet RPC> --fork-block-number 55600500 --port 18589
```

Then, from the repository root:

```bash
node tests/independent-journal.mjs
node tests/independent-receipt.mjs
node tests/independent-witness.mjs
node tests/reimbursed-fork.mjs
node tests/test-submitter-client.mjs
node tests/test-submitter-fork.mjs
node tests/submitter-service-fork.mjs
node tests/submitter-reprice-fork.mjs
node tests/legacy-reimbursed-fork.mjs
node tests/independent-native.mjs
node tests/independent-exit-fork.mjs
node tests/fee-reserve-v2-fork.mjs
```

`tests/fee-reserve-v2-fork.mjs` deploys FeeReserveV2 on the fork and checks its last stage with real NOID proofs from a random throwaway root. Scenarios include: ETH and USDC paid; a refusing or gas-burning recipient (`PayoutFailed`, fee paid, amount stays); a last stage with too little gas (reverts, nothing paid); reentrancy blocked; a NOID proof for the previous vault's domain refused; and a short vault (reverts "balance", no fee; after a top-up the same NOID proof finishes).

- They create random synthetic wallet material.
- They change fork state with `anvil_setBalance` and `anvil_setStorageAt`.
- They never send transactions to Base mainnet.

Other fork scripts: `tests/base-user-fork-e2e.mjs`, `tests/base-legacy-fork-e2e.mjs`, `tests/prepare-browser-fork.mjs`.

### Base vault end to end (needs a later fork block)

`tests/base-v2-fork-e2e.mjs` needs a fork taken **after** the FeeReserveV2 factory deploy (Base block 64120628). Its header uses block **64126000**:

```bash
anvil --fork-url <a Base mainnet RPC> --fork-block-number 64126000 --port 18589
node tests/base-v2-fork-e2e.mjs
```

It runs the app's own review and NOID proof code and the real submitter service process, with throwaway keys and a random root. It covers: ETH to a plain address with vault creation in the first stage; USDC; a refusing recipient (the app and the submitter refuse before anything is signed; when forced through, the job ends `payoutFailed`, fee paid, amount still in the vault); the previous Base vault still withdrawing; the vault counter moving mid-job; and someone else creating the pending vault before the first stage.

## GUI and desktop tests

| Test | Needs | Where it runs |
|---|---|---|
| `tests/desktop-ui.test.mjs`, `tests/desktop-visual.test.mjs`, `tests/confirmation-view.test.mjs` | Headless Microsoft Edge on hosted Windows | `signer-private-build.yml` |
| `independent-exit/test-desktop.mjs` | Electron runtime and the Anvil fork | From source (`cd independent-exit && npm ci && node test-desktop.mjs`) |
| `independent-exit/test-native-desktop.mjs` | Electron runtime. Starts its own synthetic loopback NOID node and holder service; no Anvil | From source, and in `signer-private-build.yml` |
| `independent-exit/test-release-build.mjs` | The built release executable | Hosted Windows CI only |
| `independent-exit/installer/test-installer.ps1` | A built installer | **Hosted Windows CI only. Never on your own computer** |

The desktop test accepts confirmation dialogs automatically, **only inside its isolated test process**.

## Release smoke test (read-only mainnet)

```powershell
node independent-exit/test-release-smoke.mjs --exe "<absolute path>\NOID-Vault-Signer.exe"
```

- Uses a generated throwaway recovery code, a virtual passkey authenticator and a temporary profile.
- Reads Base, Solana and NOID mainnet state.
- Requests no quote and sends no withdrawal. Does not touch your stored recovery code.
- Set `NOID_SCREENSHOTS` to a folder to keep pictures of the screens.

## Release verification tests

```bash
node --test independent-exit/test-release-artifacts.mjs tests/release-startup.test.mjs tests/app-version.test.mjs
```

## Development build for manual testing

Start the app from source with `NOID_TEST_MODE=1`. It accepts only loopback endpoints:

- a local Anvil fork (and an optional second local RPC),
- a local test submitter (allowed addresses in `NOID_TEST_SUBMITTERS`),
- local Solana stand-ins (`independent-exit/solana/fixtures/test-service.mjs` runs the real service code on a small local chain),
- a local synthetic NOID node.

The development form says: "Do not enter a real recovery code." The recovery code is typed at every start and never stored.

## Older and live scripts

`multichain/tests/`, `multichain/solana-vault-fees/` and `ops/` hold older prototype, devnet and live-network scripts. They are not part of CI. Some send real transactions or read live services. Read each script before you run it.
