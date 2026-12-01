# Services

This page lists each server service: purpose, configuration, routes, limits and state. Values come from the code in this repository. Limits not shown here are not in the code.

No service holds vault money or a recovery root. Each withdrawal service holds only its own operating key. It uses that key to send transactions, and it receives the withdrawal fee at its address.

All services listen on loopback. A reverse proxy (nginx) publishes the desktop routes under `https://vault.parano1d.me/app/...`.

| Public route | Service | Loopback |
|---|---|---|
| `/app/base-submitter/` | Base submitter | `127.0.0.1:8792/api/base-submitter/` |
| `/app/solana-mainnet/` | Solana withdrawal service | `127.0.0.1:8790/api/solana-mainnet/` |
| `/app/native-mainnet/` | Native gateway | `127.0.0.1:8794/` |
| `/app/deposits/history` | Deposit tracker | `127.0.0.1:8795/history` |
| `/download` (website) | Download gate | `127.0.0.1:8796/download` |
| (none; through the gateway) | Holder service | `127.0.0.1:8785/api/holder/` |
| (none) | NOID node RPC | `127.0.0.1:19601` |

nginx values below come from `server-migration/nginx-staging.conf`, `server-migration/install-deposit-tracker.py` and `download-gate/deploy.py`.

## Rate limits per client

The Base submitter, the Solana withdrawal service and the native gateway limit requests **per client** themselves (`ops/client-limit.mjs`). nginx limits stay in front as a coarse first filter.

- **Client = IP address.** IPv4 per address. IPv6 per **/56** (one home or mobile subscriber usually gets a /56 or a /64).
- **Trusted client header.** nginx puts the address it saw in `X-Real-IP`. A service trusts that header **only** from a loopback peer (nginx on the same host). From any other peer it uses the socket address and ignores the header.
- **nginx must set it:** `proxy_set_header X-Real-IP $remote_addr;` in every service location. A loopback request without a valid header is counted in one shared bucket named `unknown`, so it cannot use up real clients' quota. The service logs `client-ip-unknown` once when this happens.
- **Counted after cheap checks.** A request is counted only once it has the shape of a real one. Junk is refused before that without touching a chain, so it uses up nobody's limit.
- **Global ceilings only where operator money is at stake:** new Base jobs (after the NOID proof check), and Solana `withdraw` (after both NOID proofs were prepared). Other routes have no global refusal.
- **Windows.** Fixed one-minute windows in memory. Counts reset on restart. Up to twice a limit can pass across a window edge. At most 1,000 clients are tracked per minute; when full, a client not yet seen passes uncounted, so many addresses at once cannot get everyone refused.

---

## Base submitter

**Purpose:** sends the Base NOID proof stages for a withdrawal and pays the Base network fee up front. The vault pays the approved withdrawal fee in the last stage. Rule: the user pays the fee, the submitter never does. It serves the Base vault (mode `v2`, FeeReserveV2), the previous Base vault (mode `current`, FeeReserve) and the old Base vault (`legacy` route).

**Code:** `submitter/service.mjs` (HTTP, key file, storage, limits, logs), `independent-exit/submitter-core.mjs` (rules), `independent-exit/submitter-policy.mjs` (fee and recipient rules), `submitter/ledger.mjs` (loss guard), `submitter/stage-history.mjs`. Deploy folder: `node submitter/bundle.mjs . <outDir>`. Unit: `submitter/noid-base-submitter.service`.

**Configuration (environment):**

| Variable | Meaning | Default |
|---|---|---|
| `STATE_DIRECTORY` | Job journal folder (systemd `StateDirectory=`) | required |
| `CREDENTIALS_DIRECTORY` | Folder with the file `key`: one 32-byte hex private key (systemd `LoadCredential=`) | required |
| `BASE_RPC` | Base RPC endpoint | `https://mainnet.base.org` |
| `SUBMITTER_PORT` | Loopback port | `8792` |
| `SUBMITTER_ORIGINS` | Comma-separated web origins allowed to call | `https://vault.parano1d.me` |
| `SUBMITTER_V1_NEW_JOBS` | `1`: the previous Base vault (mode `current`) gets quotes and new withdrawals. `0`: those answer 400 "The previous Base vault no longer accepts new withdrawals through this service." A previous-vault job that already started still finishes (restart resume and the same request sent again are not refused). Any other value stops the service at start. Does not cover the `legacy` route | `1` (also when unset or empty) |

**Routes** (under `/api/base-submitter/`):

| Route | Body | Answer |
|---|---|---|
| `GET health` | | `{address, balanceWei, busy, paused}` |
| `POST quote` | `{vault, mode: "v2", "current" or "legacy"}` | `{relayer, feeWei}`; 503 when the submitter lacks funds |
| `POST submit` | `{version: 1, chainId: 8453, reviewed, calls}` | `{txid, transactions, outcome}`. `outcome` is `paid`, or `payoutFailed` (Base vault: the recipient refused; fee paid, amount stays in the vault) |
| `POST legacy` | `{version, chainId, reviewed, payout, reimbursement}` | `{payout, fee}` |
| `POST stages` | `{vault, txid}` | Public stage hashes of a closed, successful job |

The same request sent again returns the same result. Status codes: 400 refusal with a reason, 403 wrong origin or content type, 409 another withdrawal is running, 429 rate limit, new-job ceiling or 24-hour ban, 503 "send the same request again", busy check queue, or paused.

**How a new request is handled** (`independent-exit/submitter-core.mjs`):

1. Cheap refusals first: recipient (Base vault: payout check; previous vault: plain address or USDC rules), expiry, fee, vault counter, balances.
2. Then the NOID proof check (several Base `eth_call`s, seconds each). These checks run **outside** the one-job lock: 2 at a time, with up to 8 more waiting at most 20 seconds for a slot. Beyond that: 503 "The submitter is busy checking other withdrawals. Send the same request again in a few seconds."
3. The same request arriving several times at once is checked once.
4. A request whose NOID proof did not verify is refused from memory for 10 minutes (at most 1,000 kept), without any Base call.
5. Inside the lock: only quick re-checks, the new-job ceiling, the journal save and the stages.

If someone else creates the vault contract before the first stage (the factory's `create` is open to anyone), the job drops its create call and sends the 7 NOID proof stages from the same nonce. This is not a failed job.

Before every stage: Base vault jobs check the vault counter; previous-vault jobs check the recipient and the counter.

**Limits:**

| Limit | Value |
|---|---|
| Jobs at a time | 1 |
| Every POST, before its body is read | 300 per minute per client |
| `quote` | 10 per minute per client |
| `submit` + `legacy` | 6 per minute per client |
| `stages` | 20 per minute per client |
| New jobs, all clients together | 6 per minute (429 "Too many withdrawals are starting. Try again shortly.") |
| NOID proof checks | 2 at a time, 8 waiting, 20 s wait; then 503 busy |
| Request body | 4,000,000 characters |
| Origin | Must be in `SUBMITTER_ORIGINS`, or absent (the desktop app sends none) |
| Re-price a stuck stage | After 45 seconds, never above the user's fee ceiling |
| Minimum approval left to start | 1,500 blocks |
| Failed job | Bans its vault and recipient for 24 hours. Counts only when the job sent at least one transaction (`submitter/ledger.mjs`) |
| Pause | 3 such failed jobs within 24 hours write the `paused` file |
| nginx | 20 requests/minute per visitor, burst 10; body 4 MB; read timeout 300 s |

**State** (in `STATE_DIRECTORY`):

| File | Content |
|---|---|
| `current.json` | Full journal of the running or latest job, written whole and renamed into place |
| `history/<requestHash>.json` | Short record of each closed job (vault, recipient, asset, amount, fee, mode, done/failed, outcome, transaction hashes) |
| `paused` | Present = service paused. Only the operator removes it |

An interrupted job is finished at start-up and every 60 seconds, without waiting for the user.

---

## Solana withdrawal service

**Purpose:** takes the two NOID proofs of a Solana withdrawal, checks both in a private copy of the chain, then uploads them and sends the payout and fee transactions. It pays Solana transaction fees and buffer rent up front; the vault pays the fixed fee with the second approval.

**Code:** `multichain/solana-existing-vault-fees/relay-server.mjs` (HTTP, availability, runner for one NOID proof), `split-service.mjs` (two-approval quotes and bundles), `resolve-withdrawal.mjs` (recovery of paused bundles), `web/sol-fee-core.mjs` (transaction plan), `relay-transport.py` (transaction transport), `close-stuck-buffer.mjs` (operator tool).

**Start:** `node relay-server.mjs <config.json>`

**Configuration file** (fields from `relay-server.mjs` and `server-migration/prepare-service-inputs.mjs`):

| Field | Meaning |
|---|---|
| `network` | `mainnet` or `devnet` |
| `profile` | `{genesis, program, mint, chain}`. Genesis and program must match the built-in values |
| `port` | Loopback port (code default 8798; the server install uses 8790) |
| `transportPort`, `transport` | Transaction transport (server install: 8791) |
| `state` | State folder |
| `relayer` | Public address of the service's fee account |
| `payerKey`, `payerKeyJSON` | Path to the fee account key file; JSON byte array if true |
| `rpc` | Solana RPC |
| `rpcSpacingMs` | Minimum time between RPC calls |
| `recoveryWitnessRpc` | Second, independent HTTPS RPC used for recovery reads |
| `elf`, `elfSHA256` | Expected SHA-256 of the deployed program bytes; checked at runtime |
| `legacyService` | Optional loopback address of an older service (for `legacy-*` routes) |

**Environment:** `NOID_PYTHON` (Python used for NOID proof packing and preflight), `NOID_PREPARE_PROOF` (path to `ops/prepare-proof.py`), `NOID_PROOF_SOURCE`. The service needs the Python tools of the Parano1dX upstream checkout. It cannot run on a laptop without them (`DESIGN.md`).

**Routes:** `POST /api/<chain>/<route>`, JSON body with `chain`.

| Route | Public on `/app/solana-mainnet/` | What |
|---|---|---|
| `availability` | Yes | Ready or not, and why |
| `quote` | Yes | Two approvals, fixed fee, expiry = slot + 15,000 |
| `withdraw` | Yes | Takes the two NOID proofs (within 30 minutes of the quote), answers "queued", runs in the background |
| `status` | Yes | Progress of a bundle |
| `resume` | Yes | Continue a paused job; may resolve an expired one with two providers |
| `pending` | Yes | Open bundles of one vault |
| `info`, `rpc`, `legacy-*` | **No** | Internal or older routes |

**Limits:**

| Limit | Value |
|---|---|
| Withdrawals at a time | 1 for the whole service |
| Concurrent requests | 8 (`status` and `pending` do not take a slot, so a quote flood cannot hide a running withdrawal) |
| Every public request, before its body is read | 600 per minute per client |
| `quote` | 6 per minute per client |
| `availability` | 20 per minute per client |
| `pending` | 120 per minute per client |
| `status` | 60 per minute per withdrawal |
| `resume` | 10 per minute per withdrawal |
| `withdraw` | 6 per minute per withdrawal, counted after the bundle and approvals match |
| `withdraw`, all clients together | 20 per minute, counted only after both NOID proofs were prepared |
| NOID proof preparation | 45 seconds per NOID proof; bundle preflight 180 seconds |
| Body | `withdraw` 6,000,000 bytes; `legacy-pack` 3,000,000; others 20,000 |
| Host | Fixed allow list in code; Origin must be same-origin or absent |
| Ready | Program check passes and the fee account holds buffer rent + 4,000,000 lamports |
| One open bundle per vault | "Resume the saved withdrawal before reviewing another." |
| nginx `status`, `pending` | 300/minute per visitor, burst 100 |
| nginx `availability`, `resume` | 30/minute per visitor (burst 15) and 3,000/minute overall (burst 200) |
| nginx `quote`, `withdraw` | 12/minute per visitor (burst 12) and 1,200/minute overall (burst 200); `withdraw` body 6 MB, others 32 KB; read timeout 180 s |

Counting `status`, `resume` and `withdraw` per withdrawal means users behind one carrier NAT address do not share that quota. Solana reads are paced (`rpcSpacingMs`), not refused.

**Invalid NOID proof.** If a NOID proof of a bundle does not prepare because it is invalid, the service rejects the whole bundle: "The NOID proof could not be prepared. No transaction was submitted." The same bundle cannot be sent again; review a new withdrawal. A local failure (time-out, missing tool) leaves the bundle open for a retry.

**State** (in `state/<id>/`): `quote.json` (each approval), `bundle.json` (the two-approval bundle), `journal.json` (per NOID proof run), `job-key` (throwaway key of the NOID proof buffer), `instructions.json`, packed NOID proof files. Signed transactions are saved before each send. After a restart the service continues from the buffer's on-chain cursor.

**Quote clean-up:** a systemd timer (`noid-solana-quote-cleanup`, every 10 minutes) removes unused quotes older than 2 hours and unsent rejected withdrawals older than 6 hours, and writes a monitoring summary. The unit is in `server-migration/install-monitoring.py`. The `cleanup.py` script itself is **not in this repository**.

---

## Native gateway

**Purpose:** narrow desktop access to a NOID node. No keys, wallet roots, arbitrary URLs or general RPC.

**Code:** `native-gateway/service.mjs`, unit `native-gateway/noid-native-app.service`, deploy `native-gateway/deploy.py`, tests `native-gateway/test.mjs`.

**Configuration:** none by environment. Listens on `127.0.0.1:8794`. Upstream node fixed at `http://127.0.0.1:19601/`. Holder service fixed at `127.0.0.1:8785`. Genesis pinned (`860e7045…d610`), rechecked every 30 seconds.

**Routes:**

| Route | Accepts |
|---|---|
| `POST /` | JSON-RPC 2.0 with method `paranoid_<name>`, only: `getBlockHash`, `getBlockHeader`, `getBlockDetails`, `getChainInfo`, `getMempoolStats`, `getEpochAnchor`, `getSlotsByOwner`, `validateAddress`, `getSlotHintsSalted`, `getTx`, `getMempoolEntry`, `submitTxIntent`. Each with strict parameter checks |
| `POST /holder/<name>` | `pending`, `create`, `deposit`, `start`, `verify`, `native-challenge`, `native-challenge-renew`, `native-link`, passed to the holder service |

**Limits:**

| Limit | Value |
|---|---|
| Request | 608,000 bytes (holder routes other than `native-link`: 2,048) |
| Node reply | 16 MiB |
| Active upstream calls | 4 for the whole gateway (429 "Gateway busy; retry later") |
| Every request, before its body is read | 240 per minute per client |
| Reads | 120 per minute per client |
| Submissions | 3 per minute per client |
| Holder requests | 10 per minute per client |
| Ownership-proof checks (`native-link`) | 3 per minute per client |
| Origin | Absent, or exactly `https://signer.noid-vault.invalid` |
| nginx | 120 requests/minute per visitor, burst 40 |
| systemd | `IPAddressAllow=localhost` only, `MemoryMax=192M` |

**State:** none.

---

## Holder service

**Purpose:** checks the 10 NOID holder rule for new Base/Solana vaults, and links an external NOID wallet through an exact self-payment challenge.

**Code:** `multichain/phone/holder.py`, policy `multichain/phone/holder-policy.json` (`{"minimumNoid": 10}`), unit `multichain/phone/noid-holder.service`.

**Configuration:** `STATE_DIRECTORY` (database folder), `NOID_RESERVE_VERIFY` (path of the ownership-proof verifier binary). Node RPC fixed at `127.0.0.1:19601`. Allowed Host/Origin pairs are hard-coded.

**Routes:** `POST /api/holder/<mode>` for `base-history`, `native-history`, `pending`, `start`, `verify`, `create`, `deposit`, `native-status`, `native-challenge`, `native-challenge-renew`, `native-link`, `native-submit`. Body up to 2,048 bytes (610,000 for `native-submit` and `native-link`). The desktop app reaches only the eight routes the gateway allows.

**State:** `links.sqlite3` in `STATE_DIRECTORY`. Session cookie `__Host-noid-holder`.

---

## Deposit tracker

**Purpose:** read-only tracking of incoming deposits for the app's History tab. Display only.

**Code:** `deposit-tracker/service.py`. Install record: `server-migration/install-deposit-tracker.py`.

**Configuration:** `STATE_DIRECTORY`. RPC destinations are fixed in code: `https://base-rpc.publicnode.com`, `https://solana-rpc.publicnode.com`, the local NOID node.

**Route:** `POST /history`. Body 1 to 2,048 bytes, JSON, and **no** `Origin` header. The first request registers a watch; later requests return up to 100 records per page.

**What it tracks:**

| Asset | Source | Depth |
|---|---|---|
| Base USDC | Canonical Transfer logs | 600 blocks |
| SOL, Solana USDC | Finalized transactions | finalized |
| Native NOID | Retained receipts | 6 blocks |
| Base ETH | **Not tracked** (the Base RPCs refuse traces); explorer only | |

**Limits:** 10,000 watches in total; nginx 30/minute per visitor (burst 5) and 120/minute overall (burst 10), body 2 KB. The worker runs every 15 seconds.

**State:** `deposits.sqlite`. Back it up with SQLite's backup API. Do not delete and recreate it to clear an error.

---

## Download gate

See [Website and download](Website-and-download.md#invite-only-download).

---

## Balance alerts

Two one-shot scripts run by systemd timers every 5 minutes. Each sends a Telegram message when the state changes (seen on two runs in a row): low, down, fine again.

| Script | Watches | Settings |
|---|---|---|
| `submitter/balance-alert.mjs` | Base submitter balance and health | `HEALTH_URL` (default `http://127.0.0.1:8792/api/base-submitter/health`), `QUOTE_URL`, `SUBMITTER_ORIGIN`, `ALERT_BELOW_WEI` (floor, default 0.003 ETH), `TELEGRAM_API` |
| `submitter/solana-fee-alert.mjs` | Solana service fee account and availability | `AVAILABILITY_URL` (default `http://127.0.0.1:8790/api/solana-mainnet/availability`), `SOLANA_RPC`, `ALERT_HEADROOM_LAMPORTS` (default 5,000,000), `TELEGRAM_API` |

Both read `telegram-token` and `telegram-chat` from `CREDENTIALS_DIRECTORY` and keep `state.json` in `STATE_DIRECTORY`. Units: `submitter/*.service`, `submitter/*.timer`, and `server-migration/install-monitoring.py`.

A third alert for paused Solana withdrawals (`paused-alert.mjs`) is referenced by `install-monitoring.py`. Its script is **not in this repository**.

---

## NOID node

The gateway, holder and tracker use a NOID (Parano1d) node. The server install (`server-migration/install-node.py`) uses the official Parano1d 2.1.0 release, a fresh database, RPC on loopback and P2P on port 9600.
