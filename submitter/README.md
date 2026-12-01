# Base withdrawal submitter

Pays the Base gas for a user's withdrawal proof up front and is paid back by the vault in
the last proof stage. Rule: the user pays the fee, the submitter never does.

- `service.mjs`: the HTTP service (loopback, behind nginx). Config is in its header comment.
- `noid-base-submitter.service`: systemd unit. Own non-root user, read-only code, key via `LoadCredential`.
- `bundle.mjs`: builds the deploy folder: `node submitter/bundle.mjs . <outDir>`.
- Logic and rules: `../independent-exit/submitter-core.mjs`, `submitter-policy.mjs`.
- Each stage is signed when it is sent. One left unconfirmed for 45 seconds is re-sent with a higher fee cap, never above what the user's fee covers.
- Tests (local Anvil fork on 127.0.0.1:18589 at Base block 55600500):
  `node tests/submitter-service-fork.mjs`, `node tests/test-submitter-fork.mjs`,
  `node tests/legacy-reimbursed-fork.mjs`, `node tests/submitter-reprice-fork.mjs`, `node tests/submitter-policy.test.mjs`.

## API (all under `/api/base-submitter/`)

| Route | Body | Answer |
|---|---|---|
| `GET health` | | `{address, balanceWei, busy}` |
| `POST quote` | `{vault, mode: "current" or "legacy"}` | `{relayer, feeWei}`, or 503 when the submitter has no gas funds |
| `POST submit` | `{version: 1, chainId: 8453, reviewed, calls}` | `{txid}` |
| `POST legacy` | `{version, chainId, reviewed, payout, reimbursement}` | `{payout, fee}` |

The same request sent again returns the same result. 409 means another withdrawal is running,
503 means "send the same request again", 400 is a refusal with the reason.

A new request's slow checks (payout, fee, proof) run outside the one-job lock, two at a time with up to
eight waiting at most 20 seconds; beyond that the answer is 503 "busy, send the same request again".
A request whose proof did not verify is refused from memory for 10 minutes. A failed job counts toward
the 24-hour ban and the pause only when it sent at least one transaction. If someone else creates a
pending vault first, the job drops its create call and sends the seven proof stages.

## Previous vault switch (`SUBMITTER_V1_NEW_JOBS`)

- `1` (default, also when unset or empty): the previous vault (FeeReserve v1, mode `current`) gets quotes and new withdrawals as before.
- `0`: `quote` and `submit` for mode `current` answer 400 "The previous Base vault no longer accepts new withdrawals through this service."
  A v1 job that already started still finishes: the restart resume and the same request sent again are not refused.
- Any other value stops the service at start. Set it with `Environment=SUBMITTER_V1_NEW_JOBS=0` in the unit (or a drop-in), then restart.
- Order: the owner first moves his funds from the v1 vault to the V2 vault, then sets `0`.
- The legacy vault (`legacy` route, the original vault before the fee vaults) is not covered by this switch.

## On contabo2 (installed 14 November 2026, used by the live wallet when funded)

- Code: `/usr/local/lib/noid-base-submitter/` (root-owned, read-only)
- Key: `/etc/noid-base-submitter/key` (root only, created on the server; the owner keeps one copy in his password manager since 14 November)
- State: `/var/lib/private/noid-base-submitter/` (`current.json`, `history/`)
- Port: `127.0.0.1:8792`, reached through nginx at `/api/base-submitter/` on the vault site (behind the site password).
- Release record and rollback: kept in the private audit notes.
- Logs: `journalctl -u noid-base-submitter`
- Approval lifetimes (`independent-exit/submitter-policy.mjs`): Base makes a block every 0.2 seconds. Wallet and signer approve for 9000 blocks (30 minutes), the old-vault fee proof for 21000. The service refuses a request with fewer than 1500 blocks (5 minutes) left: "This approval expires too soon. Review the withdrawal again."
- The wallet has no other way to pay the fee. If this service is down or out of ETH, Base withdrawals through the site stop with a clear message until it is back.
- Telegram alert (live since 14 November 14:50): `noid-base-submitter-alert.timer` runs `submitter/balance-alert.mjs` every 5 minutes as its own sandboxed user. One message when the balance is low, when the service stops answering, and when it is fine again. "Low" follows the Base fee: the script asks the service for a quote and warns at twice what the service needs to keep quoting, never under 0.003 ETH (`ALERT_BELOW_WEI` in the unit); it also warns when the service refuses to quote for lack of funds; a new state must show on two checks in a row. Bot token and chat id: `/etc/noid-base-submitter-alert/` (root only). Logs: `journalctl -u noid-base-submitter-alert`. Test: `node tests/balance-alert.test.mjs`.
- Stop and remove: `systemctl disable --now noid-base-submitter`, then delete the unit file and the three folders above. Move any ETH out of the submitter address first.
