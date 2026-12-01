# Website and download

The public website is static. It explains NOID Vault and offers the Windows installer behind an invite code. It never touches a wallet.

## The static site

**Code:** `website-info/` (pages, style, images), built by `website-info/build.mjs`.

**Build:**

```powershell
node website-info/build.mjs
python -I -m unittest discover -s website-info -p test_deploy.py -v
```

The build copies a fixed list of 13 files into `website-info/dist/` and writes `website-info/artifact-manifest.json` (path, size and SHA-256 of each file).

| File | Role |
|---|---|
| `index.html` | Home page, with the invite form |
| `download.html` | Download page, with the invite form |
| `wiki.html` | User wiki, served at `/wiki` |
| `style.css`, `dm-sans.woff2`, `font-license.txt` | Style and font (SIL Open Font License) |
| `noid-logo.png`, `vault-logo.png`, `proof-knot.webp`, `base-mark.svg`, `ethereum-mark.svg`, `solana-mark.svg`, `usdc-mark.svg` | Images |

The build **refuses** to produce a site that:

- has any `<script>`, inline event handler or `javascript:` link;
- has any form other than the one invite form (`action="/download" method="post"`, one text input);
- loads anything from another host (HTML, CSS or SVG);
- has an unexpected file in the output folder.

So the site:

- does not show balances, collect deposits, unlock wallets, connect to RPCs or submit payments;
- never asks for a recovery code;
- runs no script. All motion is CSS.

## Hosts

From `landing/retire-vault-pages.py` and `landing/deploy-landing.py`:

| Host | Role |
|---|---|
| `parano1d.me` | The public website and the invite download |
| `vault.parano1d.me` | No longer a website. Still carries the desktop app routes (`/app/...`) |

## Release witness

The deploy docs describe an **external release witness**. It is a scheduled GitHub Actions job outside this repository.

The concept:

- The maintainer approves a **baseline**: the expected bytes of each public file, taken from the local `artifact-manifest.json` of the reviewed build. The baseline includes `GET /download`. It never includes invite codes and never downloads the installer.
- The witness fetches the live site from outside and compares the served bytes with the baseline.
- Any change raises an alert. A baseline change is always a separate, explicit review.
- The baseline is **never** made from live hashes. That would trust what it should check.

Deploy order (`download-gate/README.md`): pause the witness timer and service, publish the approved baseline, activate the release, check the public site and installer hash, resume the witness and check it reports success.

The witness code and baseline live in a private repository. They are not part of this source tree.

## Invite-only download

**Code:** `download-gate/` (`service.py`, `codes.py`, `deploy.py`, `noid-download.service`, `verify_public.py`).

**Why:** the installer is shared with testers only. Each tester gets an individual, reusable invite code. A code works until the operator revokes it.

The gate controls distribution only. It does not control wallet creation, balances or payments. Anyone who gets the installer can copy it.

**How it works:**

1. The site's only form posts the invite code to `/download` over TLS.
2. nginx passes it to the loopback-only Python service.
3. The service checks the code against a **hash-only** registry. Code format: `NOID-` plus four groups of eight characters (A–Z, 2–7), 160 bits of randomness.
4. Only a valid, active code gets a fixed `X-Accel-Redirect` reply.
5. nginx then serves the exact reviewed installer from an `internal` location outside the website root. Knowing the file name or internal URL does not grant access.

**Privacy:**

- No plain code, request body or download query is logged.
- Codes never appear in URLs, cookies, HTML, repository files or audit logs.

**Sandboxing:**

- `DynamicUser` service, no wallet access, no writable state, no outbound network (`IPAddressAllow=localhost`).
- The registry arrives through systemd `LoadCredential`. Changes take effect after a restart.
- Missing or broken configuration denies access.

**Limits (nginx, from `download-gate/deploy.py`):** body 512 bytes; 6 requests/minute per visitor (burst 10); 60 requests/minute overall (burst 20). Registry: at most 10,000 entries, 1 MiB.

**Current release in code:** `NOID-Vault-0.1.5-Setup.exe`, SHA-256 `09d53e888e382a68b5165c16e499527a363fdc39cdadcd797633a2ed5a307e17` (`download-gate/service.py`). Keep the version, file name, SHA-256 and service constants in sync for each release.

**Unsigned:** the download page says Windows will show an unknown-publisher warning. Users should check the SHA-256 shown beside the download.

**Managing codes:** see [Operations](Operations.md#invite-codes).

**Tests:** `python -I -m unittest discover -s download-gate -p test_service.py -v`.

## Landing copy

`landing/` holds the landing page and its text-only follow-up changes. `landing/copy-manifest.json` pins the exact old and new page bytes and unchanged assets. Deploys are described in `landing/COPY-DEPLOYMENT.md`.

## Retired

- `website-info/deploy.py` and its old password policy are for the old infrastructure. Do not use them.
- `site/` holds browser wallet files (scripts and a prover). They are not part of the `website-info` build, and the current website runs no scripts. Whether they are served anywhere: not verified.
