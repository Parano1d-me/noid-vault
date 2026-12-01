# Invite-only Windows download (retired)

> **Retired.** The owner asked to remove the whole invite-code system from the website. The installer
> is now a plain public download at `/download/NOID-Vault-<version>-Setup.exe`, served as a static file
> by nginx with per-IP and global rate limits. `noid-download.service` is stopped and disabled on
> noid-production; its files, the hash-only invite registry and old releases stay on the server for
> rollback only. The code below is kept for that rollback and is not deployed. The public release
> script and runbook live in the private audit repository (`invite-download-20261117/public-download/`).

Owner approved publishing NOID Vault 0.1.0 behind **individual reusable invite
codes** on 2026-11-17. A code grants downloads until the operator revokes it.
This gate controls distribution, not wallet creation, balances or payments.
Anyone who receives a downloaded installer can copy it; the website cannot
prevent that without a separate app-access policy, which is not part of this work.

The site remains script-free. Its single same-origin form posts an invite code
to `/download` over TLS. The loopback-only Python service validates a 160-bit
random code against a hash-only registry. Only successful validation emits a
fixed `X-Accel-Redirect`. Nginx serves the exact reviewed installer from outside
the website root, via an `internal` location. Knowing the filename or internal
URL does not grant access. No plaintext code, request body or download query is
logged. Codes never appear in URLs, cookies, HTML, repository files or audit logs.

Nginx bounds request bodies and request rates. A sandboxed DynamicUser service
has no wallet access, no writable application state and no outbound network
access. Missing/broken configuration denies access. The service receives the
registry through systemd LoadCredential; changes take effect after a restart.

## Invitations

Run `codes.py` privately outside Git, with a registry file and an output file:

```text
python -I download-gate/codes.py --registry PRIVATE/invites.json --output PRIVATE/new-invites.txt --count 10
python -I download-gate/codes.py --registry PRIVATE/invites.json --revoke INVITATION_ID
```

Keep the output private and share one code with each tester. Retain the latest
registry, including revoked entries, when generating additional codes. Upload
only the hash registry to `/etc/noid-download/invites.json` on noid-production,
preserve root ownership/mode0600, then restart **only** `noid-download.service`.
Do not replace it with an old registry or commit either private file. This needs
no wallet credentials and never moves funds. Do not run this service on contabo2.

## Release and verification

`deploy.py stage` checks the pinned installer hash and all website hashes,
creates immutable release directories and starts the isolated download gate.
It refuses to replace an existing invitation registry. `activate` checks the
reviewed nginx hash and old website symlink, backs up nginx, adds only apex
download routes/limits and form-action self, verifies nginx, switches the site,
then reloads. Exceptions restore nginx and the prior site.

Before activation, pause both contabo2 witness timer and service, publish the
approved baseline from the local artifact manifest, then activate and check the
public website, actual installer hash, direct-link denial, invalid and revoked
code denial. Resume witness service and timer and verify semantic success. The
baseline includes GET `/download`; it never includes codes or downloads the EXE.

Keep the downloaded app's version, filename, SHA-256 and service constants in
sync for future releases. Reusable invitation hashes can be retained across
versions. This release is unsigned; the page explicitly discloses Windows'
unknown-publisher warning. No signing credentials were introduced.

Local tests: `python -I -m unittest discover -s download-gate -p test_service.py -v`.
The retired `website-info/deploy.py` is for the old infrastructure and must not
be used for this deployment.
