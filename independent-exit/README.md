# NOID Vault desktop signer

## Two builds since 14 November 2026

- **Development build** (`NOID_TEST_MODE=1`, and always the packaged test bundle):
  everything below. It accepts only a loopback Anvil fork and a loopback test submitter,
  and for Solana only loopback stand-ins (three fields on the development form; empty
  means no Solana vault in that session). It opens on the development form, where a
  recovery code is typed at every start and never stored. The button "Open the wallet
  screen" shows the release screen on the fork.
- **Release build** (started without `NOID_TEST_MODE`): Base, Solana and native NOID mainnet.
  It uses only the settings in `signer-config.mjs` (two Base providers, the withdrawal
  service address, the allowed submitter address) and `solana/config.mjs` (two Solana
  providers, the Solana withdrawal service address, the allowed service address) and
  ignores every endpoint its window sends. It withdraws ETH or USDC from the Base vault
  and ETH from the old Base vault, with the fee paid from vault ETH, and SOL or USDC from
  the Solana vault, with the fee paid from vault SOL. Native NOID uses the pinned
  `native-config.mjs` gateway and the local planner's exact network fee. There are no
  release gas-account paths, pasted requests or typed-code unlock. Check:
  `node independent-exit/test-release-smoke.mjs` (read-only on Base, Solana and NOID mainnet,
  throwaway code; set `NOID_SCREENSHOTS` to a folder to keep pictures of the screens).

Release screen (15 November 2026): balances, a Receive tab with the vault address as the
deposit address, a Send tab (form, review, progress while the NOID proof is made and
sent, result with the transaction id), a switch between the Base vault, the old Base
vault, the Solana vault and the NOID wallet, and one reminder with its own Resume button for each
unfinished vault, including vaults other than the one currently selected. The
window only shows and asks. Every withdrawal is still confirmed twice in a dialog of the
main process, which shows the same rows as the review plus the technical details.

Unlock derives the local addresses without contacting any network. Balances initially
show as not loaded; Refresh or selecting a network reads that network. A Base outage
does not prevent unlocking or using NOID or Solana. Failed reads leave the wallet
unlocked with an explanatory notice.

Native NOID payments use the existing recovery-root derivation and bundled WASM
planner/prover. The exact fee and total leaving the wallet are shown before approval.
The app saves the signed intent before submission, reuses that same intent on Resume,
and requires six confirmations with the exact saved inputs, outputs, amount and fee.
Before completion, release builds also require noidexplorer.org to show the same
payment in the same canonical block. The app retains the journal if either source
is unavailable or they disagree. The explorer operator is not independently verified;
it receives the public transaction ID and this computer's IP address. Balances still
come from the configured mainnet node.
Verified node receipts are saved in the authenticated withdrawal journal before
waiting for the explorer. For older pruned history, the app checks the saved intent
and the block's transaction tree against the node's canonical header using the
pinned NOID implementation. Missing or contradictory evidence keeps the record.
Resume only retries the same signed intent when neither inclusion nor a mempool
entry is present and all original inputs still exist unchanged.
`test-native-desktop.mjs` uses only synthetic loopback services and temporary data.

New wallets are generated locally in the main process. The owner must confirm saving
the compatible NR1 recovery code before passkey storage; that code is then removed
from the page. New profiles open in native NOID and preserve the website's existing
10 NOID holder policy for Base/Solana deposits. A protected, owner-bound marker
distinguishes newly created profiles from existing restored profiles. The latter
retain their prior app access; this does not retroactively add a deposit gate.
Withdrawals and native receiving remain available regardless of holder eligibility.
The owner can prove the integrated NOID wallet locally without making a payment, or
link an external wallet through the existing exact self-payment challenge. Only public
addresses/proofs go to the holder service; its cookie stays in the main process and is
protected on disk with the Windows account. No recovery root is sent.

Solana in the app (15 November 2026; design and open points in `solana/DESIGN.md`):

- The Solana vault comes from the same stored recovery code. The screen shows SOL and
  USDC and the deposit address. The balance is what can be spent: the vault's Solana
  account minimum is not part of it.
- A new USDC receiving account is created by an external sending wallet that
  supports program-owned recipients. The sender pays that setup; no app gas
  account is created. The app shows the derived token account and pinned Circle
  mint. The old website had no separate USDC setup action. The withdrawal service
  initializes the vault on its first withdrawal. This follows the standard
  [sender-created associated account flow](https://solana.com/docs/payments/send-payments/verify-address).
- A withdrawal uses two NOID proofs made on this computer, one for the payment and one
  for the fee, sent to the withdrawal service at
  `https://vault.parano1d.me/app/solana-mainnet/`. That address answers since 15 Nov
  2026, about 15:00 (seen from the release check: "ready", and a refused quote for an
  empty vault). When the app cannot reach it, it says "Solana withdrawals are not
  available right now" and only shows balances and the deposit address.
- The service's quote is checked on two Solana providers before anything is proven
  (`solana/review.mjs`). The fee is 0.00154 SOL, more only when the recipient needs a new
  USDC account. A withdrawal takes about 6 to 10 minutes; the screen shows four steps.
- "Confirmed" is shown only after both transactions are final on both providers
  (`solana/verify.mjs`). The journal is written before the proofs leave the computer.
  One unfinished withdrawal per vault; Base, old Base, Solana and native NOID keep separate
  authenticated journals. Older single-file journals migrate without changing their
  authenticated contents. A Solana journal is resumed only with that vault open. The journal goes only when the chain says so:
  confirmed, or the approval can no longer pay the recipient. It never goes on the
  service's word, because the two proofs the service was given stay valid until the
  approval ends. A refused withdrawal blocks another withdrawal from the same vault
  until it is resolved; other vaults remain usable. New Solana quotes use 15,000 slots
  and the app requires at least 6,000 slots left when reviewing one. The stuck cases are in `solana/withdraw.mjs` and
  `tests/solana-withdraw.test.mjs`.
- Tested with stand-ins only (`solana/fixtures/test-service.mjs`: the real service code
  on a small local chain). No Solana withdrawal has run through the app on mainnet.

Stored recovery code (`keystore.mjs`, `passkey.mjs`, and `PASSKEY.md`):

- On first start, restore a recovery code or create and back up a new one, then create a passkey with Windows Hello or a
  compatible security key. The release app has no app-password fallback. Development
  builds retain the password flow for automated tests.
- The passkey's PRF output derives an AES-256-GCM key through HKDF. Electron
  `safeStorage` wraps the encrypted root with the Windows account's DPAPI protection.
  The root stays in the main process after setup; the window handles the PRF output
  briefly and clears its buffer after IPC. JavaScript memory clearing is best effort.
- The permanent passkey identity is `https://signer.noid-vault.invalid/`, served from
  local files. Other HTTPS origins are refused. Changing this identity later requires
  entering the recovery code again.
- A previous password store is never opened with a password by the release app.
  It explains how to choose "Forget this device", then enter the recovery code again.
  Forget asks for confirmation in the main process and removes the local recovery
  store; it does not move funds or delete pending withdrawal journals.
- A missing passkey or replaced computer requires the recovery code again. An app
  that is already unlocked is not protected from malware running as that user.
- Lock, closing the window and a failed open clear the held root. There is no auto-lock
  timer (owner's existing choice). The release window has no developer tools or menu.

The Windows release build is **unsigned**. Its clean build is repeatable on this
machine; see `BUILD.md` for pinned inputs, checks and remaining release work. Base
withdrawals were previously tested with real funds. Solana withdrawals have been
exercised on local stand-ins, and passkey integration with a virtual authenticator;
Windows Hello worked in a separate probe on this laptop. A real setup/unlock in the
final bundle and a real Solana withdrawal still require the owner. The website still
handles the reusable root until it stops unlocking.

The rest of this file describes the development build.

This is **not a production signer**. Do not enter real recovery codes. The
desktop prototype accepts only a loopback Anvil fork and checks its client
version before accepting a recovery code. The existing website and production
deployment are unchanged; the website still handles the reusable root.

The local core derives the same current and legacy Base vaults from a recovery
root. For current-vault withdrawals it prepares the public proof locally, binds
an approved submitter and fixed fee, and the final contract call pays the fee
from vault ETH. The submitter advances gas; no new user gas wallet is needed.
The test app uses only a synthetic loopback submitter and Base fork. The fixed
quote can differ from actual gas costs; incomplete stages still need a reviewed
recovery and reimbursement policy. Earlier gas-account derivation remains for
recovery of existing gas-account ETH and a legacy exit using an already funded
account. The prototype UI requires independent native confirmation. An
encrypted and authenticated local journal supports resuming the same signed
transactions, using a key derived from the recovery root. Old authenticated
version-1 journals remain readable and are encrypted when updated. Protect the
containing directory with OS permissions; Windows ACL enforcement is not yet
implemented.

Both bundles use the JavaScript proof expander (`expand.mjs`); no Python or
PyInstaller runtime is shipped. `prepare.py` remains the test reference. The generated
parameters must match the bundled reference, and the deployed factory and verifier
code are checked before signing. Code signing and independent release verification
remain separate release tasks; see `BUILD.md`.

`submitter-store.mjs` is an experimental SQLite journal component, not an
integrated submitter. It commits signed transaction sequences before use,
serializes jobs per sender, and records ordered receipts. Its caller must
independently verify proofs, finalized canonical receipts and chain nonces;
it has no automatic reorganization or stuck-transaction recovery. It stores
signed transactions in plaintext and has no production access-control or
encryption setup. The test demonstrates process exit recovery, not power-loss
durability. Node's built-in SQLite API is experimental. Do not use this store
with real funds until the service integration and storage protections are reviewed.

The website must also stop decrypting or receiving the reusable recovery root
for the critical browser-code risk to be resolved. A signer in parallel with
the current website does not provide that protection for users who continue to
unlock the website. Migration and existing-wallet compatibility must be tested
before any production change. The prototype has a reimbursed current-vault Base
withdrawal, a two-proof legacy exit paid from vault ETH, recovery of previously
funded gas-account ETH, and a native NOID direct-node path. The legacy flow
keeps its fee proof in the encrypted journal until the intended payout is
finalized and checked against two configured RPCs. The test uses two clients
connected to one Anvil fork; independent providers, real finality, and safe
production release remain unverified. The former gas-account legacy exit remains
available for already funded accounts.
The development native path requires a local synthetic node. The release native
path is pinned to the mainnet gateway and has read-only mainnet coverage plus
synthetic payment coverage. An owner-controlled real app payment is still pending;
the earlier browser/core pilot is not evidence of a desktop mainnet payment.
Confirmation is checked using one configured node, so a dishonest node remains a
risk. Base L1 data charges can change after review.

A separate staged website preview, `../multichain/phone/signer-request.html`,
creates a public payment request for manual paste into the test signer. It does
not request a recovery code. The signer treats the request as untrusted, checks
that it matches the unlocked wallet, and displays its own confirmation. The
preview is not integrated into the live wallet; the existing website still
handles secrets and the critical finding remains open. A second Base RPC may be
configured to check receipts and canonical-block agreement. The signer retains
the pending journal on disagreement. Two endpoints do not establish provider
independence, and pre-signing state and native NOID still rely on one provider.

Synthetic tests, from the repository root, with Anvil on 127.0.0.1:18589 forked
at Base block 55600500 (the tests check Anvil and the block before sending):

```
node tests/independent-journal.mjs
node tests/independent-receipt.mjs
node tests/independent-witness.mjs
node tests/signer-request.test.mjs
node tests/reimbursed-fork.mjs
node tests/test-submitter-client.mjs
node tests/test-submitter-fork.mjs
node tests/submitter-store.test.mjs
node tests/legacy-reimbursed-fork.mjs
node tests/legacy-finality.test.mjs
node tests/independent-native.mjs
node tests/independent-exit-fork.mjs
cd independent-exit
npm ci
node test-desktop.mjs
node test-native-desktop.mjs
```

The fork tests create random synthetic wallet material and alter fork state;
they do not send transactions to Base mainnet. The desktop test automatically
accepts confirmation dialogs **only within its isolated test process**.
The native desktop test starts its own synthetic loopback node and holder service;
it no longer needs Anvil. It covers offline unlock, exact payment review, restart,
retained uncertain receipts, new-wallet backups and both holder-linking methods.

To build the unsigned Windows synthetic-test bundle, from `independent-exit`:

```powershell
node build-test-windows.mjs
```

It copies installed dependencies and is for synthetic tests. For the clean repeatable
release bundle, follow `BUILD.md`. Run its read-only passkey and wallet smoke check with:

```powershell
node test-release-smoke.mjs --exe "C:\path\to\NOID-Vault-Signer.exe"
```

The smoke check creates a temporary profile and a virtual authenticator. It sends no
live quote, proof or withdrawal and does not touch the owner's stored recovery code.
