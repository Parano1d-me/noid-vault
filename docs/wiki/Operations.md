# Operations

Runbooks that exist in this repository. They are written for the operator of the services. Paths are the defaults in the code and systemd units.

General rules from the repository:

- Services run as systemd units with `DynamicUser=yes`, read-only code, and keys handed over with `LoadCredential=`.
- The server runtime is installed from an immutable release archive. Do not edit code in place.
- Installers and deploy scripts refuse to overwrite existing units or routes. They back up and restore on failure.
- Never archive the credentials folder into source or diagnostic bundles.
- Health checks never submit transactions.

## Logs

```sh
journalctl -u noid-base-submitter
journalctl -u noid-base-submitter-alert
journalctl -u noid-solana-existing-fees
journalctl -u noid-native-app
```

The Base submitter logs one JSON line per request: time, route, status, duration and error text. It never logs keys. At start it logs a `started` line with its port, allowed origins, `v1NewJobs`, address and balance.

---

## Base submitter: pause file

**What it is.** A failed Base job bans its vault and its recipient for 24 hours. Only a failed job that sent at least one transaction counts. A job closed before its first signature (for example, a stage that would revert) cost the submitter nothing and does not count. When **3** such jobs fail within 24 hours, the submitter writes a file named `paused` in its state folder (`submitter/ledger.mjs`, `submitter/service.mjs`). While it exists:

- `quote`, `submit` and `legacy` answer 503: "Base withdrawals are paused for a safety check. Your vault funds have not moved."
- `GET health` shows `paused: true`.

Only the operator removes it.

**Steps:**

1. Check `GET /api/base-submitter/health` on loopback: `paused` should be `true`.
2. Read the closed-job records in `history/` in the state folder (default `/var/lib/private/noid-base-submitter/`). Each failed record has the vault, recipient, amount, fee and the transaction hashes.
3. Check those transactions on a Base explorer. Find why they failed.
4. Fix the cause, or accept the risk.
5. Delete the `paused` file as root.
6. Check `health` again: `paused: false`.

The 24-hour ban per vault and recipient clears by itself.

## Base submitter: low balance alert

`submitter/balance-alert.mjs` runs every 5 minutes (`noid-base-submitter-alert.timer`). It asks the service for a quote the way the app does. It warns at twice what the service needs to keep quoting, never under `ALERT_BELOW_WEI` (default 0.003 ETH). It also warns when the service refuses to quote for lack of funds, and when the service stops answering. A new state must show on two checks in a row.

**Steps on "low":** send ETH on Base to the submitter address in the message. Withdrawals continue once quotes work again.

**Steps on "down":** check `systemctl status noid-base-submitter` and the logs. If the service restarts, it finishes an interrupted job by itself.

Test: `node tests/balance-alert.test.mjs`.

## Base submitter: stop new previous-vault withdrawals

The previous Base vault (FeeReserve, mode `current`) is withdraw only in the app. The submitter can stop taking **new** jobs for it (`SUBMITTER_V1_NEW_JOBS` in `submitter/service.mjs`, `submitter/README.md`).

1. First make sure the funds in the previous Base vault were moved to the Base vault.
2. Set `Environment=SUBMITTER_V1_NEW_JOBS=0` in the unit or a drop-in.
3. Restart the service. The `started` log line shows `v1NewJobs: false`.

Then `quote` and `submit` for mode `current` answer 400: "The previous Base vault no longer accepts new withdrawals through this service." A previous-vault job that already started still finishes (restart resume and the same request sent again are not refused). Any value other than `0` or `1` stops the service at start. The `legacy` route is not covered.

To undo: set `1` (or remove the line) and restart.

Test: `node --test tests/submitter-v1-switch.test.mjs`.

## Base submitter: busy and limits

- "The submitter is busy checking other withdrawals. Send the same request again in a few seconds." (503): the NOID proof check queue is full (2 running, 8 waiting). It clears by itself.
- "Too many withdrawals are starting. Try again shortly." (429): more than 6 new jobs in one minute for all clients together.
- Per-client limits: see [Services](Services.md#base-submitter).

## Client address header check

The services count limits per client from nginx's `X-Real-IP` header (`ops/client-limit.mjs`). If nginx does not send it, every request lands in one shared bucket named `unknown` and the service logs one line with `"event":"client-ip-unknown"`.

**Steps if you see it:** check that every service location in nginx has `proxy_set_header X-Real-IP $remote_addr;`, reload nginx, and restart the service so the one-time warning can show again.

## Base submitter: stop and remove

1. Move any ETH out of the submitter address first.
2. `systemctl disable --now noid-base-submitter`
3. Delete the unit file, the code folder, the key folder and the state folder.

Base withdrawals through the app stop until a submitter is back.

---

## Solana service: low balance alert

`submitter/solana-fee-alert.mjs` runs every 5 minutes (`noid-solana-fee-alert.timer`). The service accepts a withdrawal while its fee account holds the rent of one NOID proof buffer plus 4,000,000 lamports. The alert warns `ALERT_HEADROOM_LAMPORTS` (default 5,000,000) earlier.

**Steps on "low":** send SOL to the fee account address in the message.

## Solana service: paused withdrawal

A withdrawal is "paused" when a run fails after the bundle preflight passed. The service saves every signed transaction before it sends it.

- The app calls `resume` by itself (up to 3 times), and the user can press **Resume**.
- `resume` on a paused bundle first tries to **resolve** it: with two recovery providers (`rpc` and `recoveryWitnessRpc`), it checks whether both approvals can no longer execute and their NOID proof buffers are gone. Then it marks the bundle `resolved`. "Resolved" never means paid or rejected; the receipts must be checked separately.
- Otherwise it continues the run from the buffer's on-chain cursor.

A paused-withdrawal Telegram alert (`noid-solana-paused-alert`) exists on the server. Its script is not in this repository.

## Stuck Solana NOID proof buffer

When a NOID proof run fails halfway, its buffer account can stay open. About 0.056 SOL rent stays locked in it. The service does not close it by itself. `multichain/solana-existing-vault-fees/close-stuck-buffer.mjs` closes it by hand and returns the rent to the fee account.

**When it is safe.** The tool closes a buffer only when **no** transaction of that approval can succeed any more:

- the journal stage is `paused` (not still being worked on), and
- the buffer belongs to this approval (owner, size, magic bytes, fee account, request and context digests all match), and
- the **finalized** vault counter is past the approval's counter, **or** the finalized slot is past its expiry.

The payout and the buffer close run in one transaction. So a buffer that still exists means this approval's payout never ran.

**Steps:**

1. Find the withdrawal part ID (32 hex characters): the folder name in the service state folder that holds the paused `journal.json`.
2. Run it next to `relay-server.mjs`, with the service's config file. **Dry run** first (sends nothing):

   ```sh
   node close-stuck-buffer.mjs <config.json> <withdrawal part id>
   ```

   It prints the buffer, its rent, the vault counter, the expiry and the reason it is closable, or why it is not.
3. If the reason is correct, close it (this is a mainnet transaction, signed with the fee account key):

   ```sh
   node close-stuck-buffer.mjs <config.json> <withdrawal part id> --send
   ```

4. The tool prints the close transaction signature, waits for finality, and checks the refund equals the buffer rent minus the network fee. It records `bufferClosed` in the journal.

**Guards in the tool:**

- It refuses if the service changed the journal in the last 2 minutes.
- It stops if the service changes the journal while it runs.
- It only signs the program's `closeJob` instruction. It never prints the key.
- If the close is sent but not finalized yet, run the tool again later; it checks the chain first.

Tests: `tests/solana-stuck-buffer.test.mjs`, `multichain/solana-existing-vault-fees/test-close-buffer-vm.py`.

## Solana quote clean-up

A timer (`noid-solana-quote-cleanup`, every 10 minutes) removes unused quotes older than 2 hours and unsent rejected withdrawals older than 6 hours. It runs with the relay's state identity but without credentials or network. Unit: `server-migration/install-monitoring.py`. The script is not in this repository.

---

## Deploys and rollbacks

| What | Command | Notes |
|---|---|---|
| Base submitter bundle | `node submitter/bundle.mjs . <outDir>` | Builds the deploy folder |
| Native gateway | `python3 deploy.py --expected-nginx-sha256 HASH` (as root) | Backs up nginx, unit and runtime; installs; checks loopback and public genesis; restores on failure. Refuses an existing gateway route; upgrades need a separately reviewed update |
| Website + invite download | `python3 download-gate/deploy.py stage --commit <40-hex> --bundle-sha256 <64-hex>`, then `activate --expected-nginx-sha256 <hash>` | Stage checks the pinned installer and website hashes and starts the gate. Activate checks the reviewed nginx hash, backs up, switches the site, reloads; exceptions restore nginx and the prior site. The script refuses to run on any host other than the production server |
| Landing copy | `python3 deploy-copy.py --stage …`, `--activate …`, `--rollback <backup folder>` | See `landing/COPY-DEPLOYMENT.md` |
| Landing host | `python3 deploy-landing.py --stage / --activate / --update / --rollback <folder>` | |
| Retire old vault web pages | `python3 retire-vault-pages.py --apply / --rollback <folder>` | Keeps every `/app/` route |
| Old information-site deploy | `website-info/deploy.py` | **Retired.** Do not use |

Before a website change, pause the external release witness, publish the approved baseline from the local artifact manifest, activate, check, then resume the witness. See [Website and download](Website-and-download.md#release-witness).

Every script compares a reviewed nginx SHA-256 before it writes. Do not run two nginx deployments at the same time.

## Invite codes

Run privately, outside Git:

```text
python -I download-gate/codes.py --registry PRIVATE/invites.json --output PRIVATE/new-invites.txt --count 10
python -I download-gate/codes.py --registry PRIVATE/invites.json --revoke INVITATION_ID
```

- Share one code per tester. Keep the output private.
- Keep the latest registry, including revoked entries.
- Upload only the hash registry to the server's invite credential file, root-owned, mode `0600`.
- Restart **only** `noid-download.service`.
- Never commit either private file.

## Deposit tracker database

- State: `deposits.sqlite`.
- Back it up with SQLite's backup API before a migration. Keep watch cursors and row IDs.
- Do not delete and recreate it to clear an error.

## Server move

`server-migration/` records how the services were moved to a dedicated server: node install with a fresh database, fresh operating keys created on the server, service install with separate identities, nginx routes and monitoring. Finish old pending withdrawals before an app with new service addresses is used. These are records for that move, not a general installer.
