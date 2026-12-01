"""Two reviewed landing-page text changes; stage until native owner acceptance."""
import argparse
import hashlib
import importlib.util
import json
import os
import tempfile
import time
import urllib.request
from pathlib import Path

LIVE = Path('/var/www/noid-vault-landing')
BACKUPS = Path('/root/NOID/landing-copy-backups')
CHANGES = [
    (b'<a href="https://vault.parano1d.me/">Open the private beta</a>',
     b'<a href="https://vault.parano1d.me/guide.html">Read the app guide</a>'),
    (b'The current app uses a separate user-controlled network-fee account for Base and Solana withdrawals.',
     b'The app handles Base and Solana vault withdrawal fees without a separate gas account.'),
]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def correction(data):
    for old, new in CHANGES:
        if data.count(old) != 1:
            raise ValueError('Landing source text changed; review again')
        data = data.replace(old, new)
    return data


def unchanged_assets(manifest):
    for name, expected in manifest['unchangedFiles'].items():
        if name not in {'walkthrough.js', 'logo.png'} or sha((LIVE / name).read_bytes()) != expected:
            raise ValueError('Landing animation or image changed; review again')
    if set(manifest['unchangedFiles']) != {'walkthrough.js', 'logo.png'}:
        raise ValueError('Both unchanged assets must be pinned')


def bundle_check(bundle, website_bundle):
    manifest = json.loads((bundle / 'copy-manifest.json').read_bytes())
    new = (bundle / 'index.html').read_bytes()
    if manifest.get('version') != 1 or sha(new) != manifest['afterIndexSha256']:
        raise ValueError('Landing bundle differs from its reviewed hash')
    if sha((website_bundle / 'deploy.py').read_bytes()) != manifest['websiteGateSha256']:
        raise ValueError('Website acceptance gate changed')
    if sha((website_bundle / 'artifact-manifest.json').read_bytes()) != manifest['websiteManifestSha256']:
        raise ValueError('Website manifest changed')
    unchanged_assets(manifest)
    return manifest, new


def source_check(manifest, new):
    old = (LIVE / 'index.html').read_bytes()
    if sha(old) != manifest['beforeIndexSha256'] or correction(old) != new:
        raise ValueError('Live landing differs from the exact reviewed source/copy correction')
    return old


def gate(website_bundle, evidence, app_commit, manifest):
    if app_commit != manifest['appReleaseCommit']:
        raise ValueError('Acceptance must identify the frozen tested app release')
    spec = importlib.util.spec_from_file_location('approved_website_deploy', website_bundle / 'deploy.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.acceptance_guard(evidence, app_commit, manifest['websiteManifestSha256'])
    expected = module.ROOT / ('release.info-' + manifest['websiteManifestSha256'])
    if not module.CURRENT.is_symlink() or module.CURRENT.resolve(strict=True) != expected.resolve(strict=True):
        raise ValueError('Activate the matching information website first')


def atomic_index(data):
    fd, temporary = tempfile.mkstemp(prefix='.index-copy-', dir=LIVE)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, 0o644)
    os.replace(temporary, LIVE / 'index.html')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def public_check(expected):
    opener = urllib.request.build_opener(NoRedirect)
    with opener.open('https://parano1d.me/', timeout=15) as response:
        if response.status != 200 or sha(response.read(len(expected) + 1)) != sha(expected):
            raise RuntimeError('Public landing bytes do not match the approved copy')


def activate(bundle, website_bundle, acceptance, app_commit):
    manifest, new = bundle_check(bundle, website_bundle)
    evidence = acceptance.read_bytes()
    gate(website_bundle, json.loads(evidence), app_commit, manifest)
    old = source_check(manifest, new)
    backup = BACKUPS / (time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-' + sha(new)[:12])
    backup.mkdir(parents=True, exist_ok=False)
    backup.chmod(0o700)
    (backup / 'index.html').write_bytes(old)
    (backup / 'copy-manifest.json').write_bytes((bundle / 'copy-manifest.json').read_bytes())
    (backup / 'acceptance.json').write_bytes(evidence)
    source_check(manifest, new)
    unchanged_assets(manifest)
    try:
        atomic_index(new)
        public_check(new)
        unchanged_assets(manifest)
    except Exception:
        atomic_index(old)
        raise RuntimeError('Landing update failed; previous copy restored. Backup: ' + str(backup)) from None
    print(json.dumps({'activated': True, 'backup': str(backup), 'indexSha256': sha(new)}))


def rollback(backup):
    backup = backup.resolve(strict=True)
    if not backup.is_relative_to(BACKUPS.resolve(strict=True)) or backup == BACKUPS.resolve():
        raise ValueError('Backup must be inside the landing backup directory')
    manifest = json.loads((backup / 'copy-manifest.json').read_bytes())
    old, current = (backup / 'index.html').read_bytes(), (LIVE / 'index.html').read_bytes()
    if sha(old) != manifest['beforeIndexSha256'] or sha(current) != manifest['afterIndexSha256']:
        raise ValueError('Landing changed after deployment; review rollback')
    unchanged_assets(manifest)
    atomic_index(old)
    print(json.dumps({'rolledBack': True, 'indexSha256': sha(old), 'backup': str(backup)}))


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--stage', action='store_true')
    mode.add_argument('--activate', action='store_true')
    mode.add_argument('--rollback', type=Path)
    parser.add_argument('--bundle', type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument('--website-bundle', type=Path, default=Path(__file__).resolve().parent.parent / 'website-info')
    parser.add_argument('--acceptance', type=Path)
    parser.add_argument('--expected-app-commit')
    args = parser.parse_args()
    import fcntl
    with open('/run/lock/noid-landing-copy.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.stage:
            manifest, new = bundle_check(args.bundle, args.website_bundle)
            source_check(manifest, new)
            print(json.dumps({'staged': True, 'activated': False, 'indexSha256': sha(new),
                              'websiteManifestSha256': manifest['websiteManifestSha256']}))
        elif args.rollback:
            rollback(args.rollback)
        else:
            if not args.acceptance or not args.expected_app_commit:
                parser.error('Owner acceptance evidence and the verified app commit are required')
            activate(args.bundle, args.website_bundle, args.acceptance, args.expected_app_commit)


if __name__ == '__main__':
    main()
