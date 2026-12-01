# Dedicated server migration candidate

Owner-approved migration: dedicated Contabo server `62.171.179.130`, fresh network
sync and fresh operating keys. The owner changed the production DNS records and
removed the temporary `new.parano1d.me` hostname on 17 November 2026.

This branch's Windows candidate pins the three app services to `vault.parano1d.me`.
The network remains mainnet. It approves fees only to the new Base and Solana
addresses, not the old operator addresses. Finish old pending withdrawals with
the existing app before installing this candidate. The existing desktop shortcut
is not changed by the build.

Server runtime source is now the immutable archive of merge commit
`5495a3e3e563f050fec33329d848a1f9fc1769b4`, installed under
`/opt/noid/releases/5495a3e`. It includes the security release (`f7794944`),
the aa83081 Solana recovery, and the holder loopback fix. The five application
services reference this release directly; both temporary release drop-ins
were removed. Later app-only commits do not replace the pinned server archive.
The trusted service unit supplies relocated Python/tool paths.

Owner decision, 17 November: all NOID work moves to this dedicated server. The
legacy browser relays and `/api` routes are retired at cutover; the three desktop
`/app` routes remain. DNS and funds changes still require explicit owner approval.
Do not develop or deploy new NOID releases on contabo2.

## Installation records

- `install-node.py`: official pinned NOID 2.1.0, fresh state, loopback RPC.
- `prepare-service-inputs.mjs`: verify immutable Solana ELF using both providers,
  generate keys locally once, write public configuration; never print secrets.
- `install-services.py`: distinct non-root service identities, read-only source,
  operating keys through systemd credentials.
- `nginx-staging.conf`: existing app route limits at the staging hostname;
  no unrestricted RPC or old website signing routes.
- `install-monitoring.py`: existing alert policy and cleanup schedule. Cleanup
  shares the relay's journal identity but gets no credential, network or `/proc`.
  Alert timers are installed inactive until funding/cutover to avoid confusing
  unfunded staging with production failure.
- `test-alert-delivery.mjs`: approved, isolated, clearly labelled test/recovery
  Telegram pair, with no real withdrawal or funds moved.
- `fix-paused-monitor-access.py`: read-only bind of the cleanup summary into the
  alert service's mount namespace. DynamicUser keeps its original runtime under
  `/run/private`; the alert must not traverse that private parent. The repair
  verifies readable summary access and continued isolation before activation.

These are deployment records, not a general unattended installer. Run only on
the intended host; installers refuse to overwrite existing service units. The
monitor scripts are the reviewed copies recorded in the private audit repository.
Never archive `/etc/noid/credentials` into source or diagnostic bundles.

## Cutover status, 17 November 2026

Both operating accounts are funded. The merged release passed 287 pure tests;
both hosts had no unfinished Base/Solana jobs before the service update. The new
host retains its own active relay state and keys. Old history and landing backups
are archived privately on the new host, separately from active state. Seven
holder links and seven used-payment records were imported from a consistent
SQLite snapshot. Final reconciliation after old-service shutdown confirmed no changes.

Production-name TLS and nginx routing are prepared on the new IP and have passed
external checks using the production names with the connection pinned to that IP.
Production DNS now points to the dedicated host. The website release is independently pinned
by its approved artifact manifest; do not publish the older website directory in
the runtime source archive. The external witness baseline belongs to the private
audit repository.

The final state snapshot and holder reconciliation are complete. Fresh production
TLS issuance and renewal rehearsal passed, and the three alert timers run on the
new host. Old NOID services/timers are stopped and disabled. The one-hour DNS
grace period ended and temporary forwarding was removed; all old NOID origins
return 410. Public website/service checks and old-origin retirement checks pass.
Rollback data and unrelated projects remain. Old operating funds and
keys are retained; funds movement/key deletion need separate authorization.
Detailed evidence and cutover instructions are in the private audit repository,
`server-migration-20261117/README.md`. Public launch/signing/specialist review remain
separate work.
