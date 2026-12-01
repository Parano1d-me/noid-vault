# Landing copy follow-up

Two text-only changes preserve the existing audience, layout, SVGs, animation, assets and all other bytes:

- Replace the obsolete separate network-fee-account sentence with: “The app handles Base and Solana
  vault withdrawal fees without a separate gas account.”
- Change the existing CTA to “Read the app guide”, linking to `https://vault.parano1d.me/guide.html`.

`copy-manifest.json` pins the exact old/new index bytes, unchanged animation/logo, the existing website
acceptance-gate implementation and information-site manifest. These are website-only source changes.
The owner tests the frozen app release commit recorded as `appReleaseCommit` in that manifest; a later
website-only commit does not require rebuilding or relabeling the app package. The coordinator owns
the final website commit and must report it separately from the app release commit.

Local check:

```powershell
python -I -m unittest discover -s landing -p test_deploy_copy.py -v
```

Upload `index.html`, `copy-manifest.json`, and `deploy-copy.py` to a private landing bundle directory.
Use the already verified private website-info bundle for `--website-bundle`. Compare upload hashes
before running the helper. `--stage` only checks the private candidate against the exact live old index
and unchanged assets. It never writes `/var/www/noid-vault-landing/` or nginx.

```sh
python3 deploy-copy.py --stage --website-bundle /root/NOID/website-info-stage-a8718e847caa820d
```

After real owner native acceptance, first activate the matching information website using its README.
Then run the landing update with the **same recorded acceptance** and full frozen app release commit:

```sh
python3 deploy-copy.py --activate \
  --website-bundle /root/NOID/website-info-stage-a8718e847caa820d \
  --acceptance /root/NOID/owner-acceptance.json \
  --expected-app-commit FULL_FROZEN_APP_RELEASE_COMMIT
```

The helper calls the pinned information-site acceptance guard, including owner confirmation, exact
native payment with at least two confirmations, app commit, website manifest and reviewed prerequisites.
It also requires that the matching information website is already active. No successful acceptance is
created automatically. No credentials or funds are needed by this helper.

The old index, manifest and acceptance are backed up under `/root/NOID/landing-copy-backups/`. The index
is replaced atomically, its public bytes are verified without following redirects, and unchanged assets
are checked again. Failure restores the previous index. nginx and the other landing files are untouched.

```sh
python3 deploy-copy.py --rollback /root/NOID/landing-copy-backups/EXACT_BACKUP_DIRECTORY
```

Rollback refuses if the current index or assets changed after deployment. If rolling back the whole
website migration, roll back this landing CTA before the information site so the guide link remains
consistent. Staging is authorized now; activation waits for the owner's real payment acceptance.


Historical acceptance note: the two-confirmation minimum above describes the already completed initial website cutover and its owner payment. The consolidated native-hardening app requires six confirmations plus independent explorer verification. This documentation change does not deploy or change the live website.
