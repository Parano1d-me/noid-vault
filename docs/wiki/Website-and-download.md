# Website and download

The public website is static. It explains NOID Vault and offers the Windows installer as a public download. It never touches a wallet.

## The static site

![Top of the website: the headline "The quantum-resistant vault for ETH, USDC and SOL", the Get the Windows app button, and the NOID proof knot artwork marked NOID proof verified](../images/website-hero.webp)

**Code:** `website-info/` (pages, style, images), built by `website-info/build.mjs`.

**Build:**

```powershell
node website-info/build.mjs
python -I -m unittest discover -s website-info -p test_deploy.py -v
```

The build copies a fixed list of 13 files into `website-info/dist/` and writes `website-info/artifact-manifest.json` (path, size and SHA-256 of each file).

| File | Role |
|---|---|
| `index.html` | Home page, with the download card |
| `download.html` | Download page: installer link, size, SHA-256 and warnings |
| `wiki.html` | User wiki, served at `/wiki` |
| `style.css`, `dm-sans.woff2`, `font-license.txt` | Style and font (SIL Open Font License) |
| `noid-logo.png`, `vault-logo.png`, `proof-knot.webp`, `base-mark.svg`, `ethereum-mark.svg`, `solana-mark.svg`, `usdc-mark.svg` | Images |

The build **refuses** to produce a site that:

- has any `<script>`, inline event handler or `javascript:` link;
- has any form or input at all;
- loads anything from another host (HTML, CSS or SVG), apart from plain links to the source code repository;
- has an unexpected file in the output folder.

So the site:

- does not show balances, collect deposits, unlock wallets, connect to RPCs or submit payments;
- never asks for a recovery code;
- runs no script. All motion is CSS.

## Hosts

From `landing/retire-vault-pages.py` and `landing/deploy-landing.py`:

| Host | Role |
|---|---|
| `parano1d.me` | The public website and the installer download |
| `vault.parano1d.me` | No longer a website. Still carries the desktop app routes (`/app/...`) |

## Release witness

The deploy docs describe an **external release witness**. It is a scheduled GitHub Actions job outside this repository.

The concept:

- The maintainer approves a **baseline**: the expected bytes of each public file, taken from the local `artifact-manifest.json` of the reviewed build. The baseline includes `GET /download`, the page that shows the installer hash. It does not download the installer itself.
- The witness fetches the live site from outside and compares the served bytes with the baseline.
- Any change raises an alert. A baseline change is always a separate, explicit review.
- The baseline is **never** made from live hashes. That would trust what it should check.

Deploy order (`download-gate/README.md`): pause the witness timer and service, publish the approved baseline, activate the release, check the public site and installer hash, resume the witness and check it reports success.

The witness code and baseline live in a private repository. They are not part of this source tree.

## Public download

The installer is a public download since December 2026. There are no invite codes any more.

**Where:** `https://parano1d.me/download/NOID-Vault-0.1.5-Setup.exe`, linked from `/download` and the home page.

**How it is served:** nginx serves the exact reviewed installer as a static file (GET and HEAD only, range requests allowed, `Content-Disposition: attachment`, no directory listing).

**Limits (nginx):** 6 requests per minute per visitor (burst 3), 60 per minute overall (burst 20), at most 2 open downloads per visitor and 50 overall. A limit answers HTTP 429.

**Check the installer before you run it:**

```powershell
Get-FileHash .\NOID-Vault-0.1.5-Setup.exe -Algorithm SHA256
```

It must print `09d53e888e382a68b5165c16e499527a363fdc39cdadcd797633a2ed5a307e17`. The installer is unsigned, so Windows shows an unknown-publisher warning. You can also build the same installer yourself and compare the hash (see [Building from source](Building-from-source.md)).

**Retired invite gate:** `download-gate/` holds the earlier invite-code service. It is no longer used and is kept only for rollback and reference.

## Landing copy

`landing/` holds the landing page and its text-only follow-up changes. `landing/copy-manifest.json` pins the exact old and new page bytes and unchanged assets. Deploys are described in `landing/COPY-DEPLOYMENT.md`.

## Retired

- `website-info/deploy.py` and its old password policy are for the old infrastructure. Do not use them.
- `site/` holds browser wallet files (scripts and a prover). They are not part of the `website-info` build, and the current website runs no scripts. Whether they are served anywhere: not verified.
