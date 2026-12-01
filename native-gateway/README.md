# Native NOID app gateway

Fixed production route: `https://vault.parano1d.me/app/native-mainnet/`. Node RPC remains
on loopback `127.0.0.1:19601`; isolated dynamic-user service listens on loopback8794.
No wallet root or signing key is accepted/stored here. Only explicit wallet queries and
locally signed intent submission are accepted. A lost submit reply remains uncertain.

The existing holder service is reached only through the named `/holder/` operations for
new-vault eligibility. Its original10NOID policy and ownership checks remain authoritative.
The app retains the holder cookie in its main process using OS-protected storage.

Limits:608000-byte request,16MiB node reply,4 active upstream calls,360 reads/minute,
6 submissions/minute,30 holder requests/minute,6 ownership-proof checks/minute;
nginx additionally permits120 requests/minute per visitor with burst40. Genesis is pinned.
Node/Electron22+ JSON source context preserves uint64 creation IDs without rounding.

Run `node --test native-gateway/test.mjs` for local synthetic transport tests.
Deploy only the reviewed, hash-verified bundle using `deploy.py --expected-nginx-sha256 HASH`
as root on contabo2. It backs up nginx/service/runtime, installs, checks loopback and public
genesis, and restores previous files and service state on failure. It refuses an existing
gateway route; upgrades require a separately reviewed update rather than duplicating it.

Installation evidence and backup path are recorded in the private audit repository's
`wave3-evidence/native-gateway-install.json`. Health checks never submit transactions.
