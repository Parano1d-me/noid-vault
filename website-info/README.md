# Information website deployment

**Historical deployment instructions below are retired.** Production now runs
on noid-production (62.171.179.130), not contabo2. The invite-code download
(2026-11-17) is retired: the installer is a plain public download at
`/download/NOID-Vault-<version>-Setup.exe`, served by nginx with rate limits (see
[download-gate/README.md](../download-gate/README.md)). Releases follow the runbook in the
private audit repository, including pausing/resuming the external witness. Do not use this old
deployment script, old BasicAuth policy, old paths, or the historical activation gate below.

The current site has 13 files, no scripts, no forms and no wallet access. `build.mjs` refuses any
form or input, and any outside address except plain links to the public source repository.

The replacement website contains only `index.html`, `wiki.html` (served at `/wiki`), `style.css`, and `noid-logo.png`.
It does not display balances, collect deposits, unlock wallets, execute scripts, connect to RPCs, or
submit payments. BasicAuth stays enabled. Existing API routes and the separate landing host stay intact.
`/guide.html` and `/wiki.html` redirect to `/wiki`; unknown static paths, including old wallet scripts/WASM, return 404.
CSP forbids scripts, connections and forms, permits only local styles/images, and forbids framing.

## Build and review

```powershell
node website-info/build.mjs
python -I -m unittest discover -s website-info -p test_deploy.py -v
```

Review the four files and `artifact-manifest.json`, then independently compare local and uploaded bundle
SHA-256 values. The manifest hash means SHA-256 of its exact bytes, not a reserialized JSON object.
The coordinator owns source review, commit IDs, final packaging and the release-witness baseline.

## Stage without activation

Upload `deploy.py`, `artifact-manifest.json`, and the complete `dist/` directory to a private directory
under `/root/NOID/` on contabo2. Execute from that verified bundle:

```sh
python3 deploy.py --stage
```

This verifies the manifest and creates `/var/www/noid-reserve-mainnets/release.info-<manifest-sha256>`.
Staging never changes `current`, nginx, credentials, API services, or the live website. Repeating the
same stage is safe; mismatched existing content is rejected. Partial stages remain outside the live
root and can be inspected separately. The owner is currently away: staging is permitted; activation
must wait for the real native-payment acceptance below.

## Required acceptance

The owner must test a real native payment using the exact reviewed app commit, confirm its outcome,
and have the app verify its exact saved inputs, fee, recipient amount/change, canonical receipt and at
least two confirmations. Synthetic tests and an arbitrary transaction hash do not satisfy this gate.
Record that observed result in a private acceptance JSON file; this script does not create it.

Before setting `prerequisitesReviewed`, the coordinator checks the app build and package hashes, native
gateway readiness, holder/new-root/passkey test evidence, the specialist handoff, and the prepared
release-witness baseline/credentials. External specialist review and OS signing remain disclosed
limitations; this flag must not falsely assert that either has completed.

Required schema (deliberately invalid until real evidence is recorded):

```json
{
  "version": 1,
  "ownerConfirmed": false,
  "prerequisitesReviewed": false,
  "appCommit": "FULL_VERIFIED_40_HEX_COMMIT",
  "websiteManifestSha256": "SHA256_OF_EXACT_REVIEWED_MANIFEST_BYTES",
  "nativePayment": {
    "network": "NOID mainnet",
    "txid": "OWNER_TEST_TRANSACTION_64_HEX",
    "confirmations": 0,
    "verifiedExact": false
  }
}
```

The gate is an explicit operator acceptance record, not a cryptographic attestation or an independent
chain verifier. Preserve the app's actual receipt/test evidence with the acceptance record. Do not
manufacture success fields while the owner is absent or reuse a result from a different app release.

## Activate after acceptance

Read the then-current nginx configuration, review the candidate transformation, and pin its SHA-256.
Do this after gateway changes have settled; an earlier configuration hash is deliberately rejected.
Provide the existing website-read credentials through process environment `WEBSITE_READ_USER` and
`WEBSITE_READ_PASSWORD`, never command-line literals, committed files, or printed logs.

```sh
python3 deploy.py --activate --acceptance /root/NOID/owner-acceptance.json \
  --expected-app-commit VERIFIED_APP_COMMIT \
  --expected-nginx-sha256 REVIEWED_CURRENT_CONFIG_SHA256
```

The script checks acceptance before staging or config writes, saves nginx/current target/manifest/
acceptance under `/root/NOID/website-info-backups/`, tests nginx, swaps `current` atomically, and reloads.
It checks authenticated served hashes and CSP, unauthenticated 401, wiki redirect, and old/unknown static
404s. A failure restores the old config and old target. It retains both releases and all backup evidence.
The static allowlist prevents later accidental extra files in the release directory from being served.

Do not run concurrent nginx deployments during activation. A local lock serializes this deployment
script, and precondition hashes catch changes made before activation; unrelated scripts do not share
that lock. After successful cutover, compare the approved release-witness baseline from GitHub Actions,
then enable its schedule and run the approved labeled notification test. Never trust live hashes to
create the baseline.

## Rollback

```sh
python3 deploy.py --rollback /root/NOID/website-info-backups/EXACT_BACKUP_DIRECTORY
```

Rollback requires the deployed config hash and current target still to match that backup. It refuses
to overwrite later work. It restores the previous website and nginx configuration with atomic updates
and nginx validation/reload. A rollback failure attempts to restore the information-site deployment.
Keep the witness's change alert as evidence; a baseline change is always a separate explicit review.

## Updating the live information site (added 16 November 2026)

`--activate` is the one-time switch from the old wallet site. Later releases of the information site use
`--update`: it accepts only the reviewed live configuration of the first information site, changes only
the static file list and the font rule of the CSP, keeps BasicAuth, the API routes and every other host,
and restores the previous release and nginx by itself if a check fails.

```sh
python3 deploy.py --update --acceptance approval.json --expected-nginx-sha256 <sha256 of the live nginx file>
```

`approval.json` records the owner's own approval of this exact release: `version` 1, `ownerConfirmed` true,
`change` "website design update", `websiteManifestSha256`, `ownerWords` and `approvedAt`. Nobody may write
it without the owner's approval. Without `WEBSITE_READ_USER`/`WEBSITE_READ_PASSWORD` the script checks that
the new release is current and that every path answers with the site password prompt and the new CSP; the
served bytes are then checked from outside by the release witness (`compare_only` run) against the newly
approved baseline. Rollback: `python3 deploy.py --rollback <backup folder>`.

The 16 November design release serves 11 files: the two pages, `style.css`, `noid-logo.png`,
`proof-knot.webp`, `dm-sans.woff2` with `font-license.txt` (SIL Open Font License), and four network marks.
All motion is CSS; the site still runs no script.

Historical acceptance note: the two-confirmation minimum above describes the already completed initial website cutover and its owner payment. The consolidated native-hardening app requires six confirmations plus independent explorer verification. This documentation change does not deploy or change the live website.
