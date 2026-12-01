"""Stage the information website; activation requires recorded owner acceptance.

Run on contabo2 from an uploaded, independently hash-checked website-info bundle.
No wallet operation, acceptance fabrication, credential printing, or baseline learning.
"""
import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path('/var/www/noid-reserve-mainnets')
CURRENT = ROOT / 'current'
CONFIG = Path('/etc/nginx/conf.d/noid-vault-acme.conf')
BACKUPS = Path('/root/NOID/website-info-backups')
FILES = {'index.html', 'guide.html', 'style.css', 'noid-logo.png', 'proof-knot.webp', 'dm-sans.woff2', 'font-license.txt',
         'base-mark.svg', 'ethereum-mark.svg', 'solana-mark.svg', 'usdc-mark.svg', 'vault-logo.png'}
# What the first information site (15 November 2026) served. An update starts from exactly this.
PREVIOUS_FILES = {'index.html', 'guide.html', 'style.css', 'noid-logo.png'}
HASH = re.compile(r'[0-9a-f]{64}')
CSP = "default-src 'none'; script-src 'none'; connect-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"


def sha(data):
    return hashlib.sha256(data).hexdigest()


# The first information site allowed no fonts; this release serves its own font.
PREVIOUS_CSP = CSP.replace("font-src 'self'", "font-src 'none'")


def candidate(source):
    """Change only the existing vault server's static-site directives."""
    start = 'server {\n listen 443 ssl; server_name vault.parano1d.me;\n'
    if source.count(start) != 1:
        raise ValueError('Unexpected vault server configuration')
    before, rest = source.split(start)
    section, after = rest.split('\nserver {', 1)
    required = [' root /var/www/noid-reserve-mainnets/current;',
                ' auth_basic "Private reserve prototype"; auth_basic_user_file /etc/nginx/noid-reserve.htpasswd;',
                ' location = / { try_files /index.html =404; }',
                ' location / { try_files $uri =404; }']
    if any(section.count(item) != 1 for item in required):
        raise ValueError('Static root or authentication changed; review again')
    policy = re.findall(r'^ add_header Content-Security-Policy .* always;$', section, re.M)
    if len(policy) != 1:
        raise ValueError('Unexpected existing CSP')
    section = section.replace(policy[0], ' add_header Content-Security-Policy "' + CSP + '" always;')
    old_wallet = ' location ~ ^/wallet/?$ { return 302 /?network=base-mainnet; }\n'
    old_classic = (' location ~ ^/(classic|next|preview-base|preview-main)(/index\\.html|/)?$ {\n'
                   '  if ($request_method !~ ^(GET|HEAD)$) { return 410; }\n'
                   '  return 302 /wallet-moved.html;\n }\n')
    old_fallback = ' location ~ ^/(classic|next|preview[^/]*|api)(/|$) { return 410; }'
    for old in [old_wallet, old_classic, old_fallback]:
        if section.count(old) != 1:
            raise ValueError('Unexpected old wallet routes')
    section = section.replace(old_wallet, '').replace(old_classic, '')
    section = section.replace(old_fallback, ' location ~ ^/api(/|$) { return 410; }')
    section = section.replace(required[-1], static_block(FILES))
    return before + start + section + '\nserver {' + after


def static_block(names):
    lines = [' location = /' + name + ' { try_files $uri =404; }' for name in sorted(names)]
    return '\n'.join(lines) + '\n location = /wiki.html { return 302 /guide.html; }\n location / { return 404; }'


def update_candidate(source):
    """Change an already information-only vault server: its file list and CSP, nothing else."""
    start = 'server {\n listen 443 ssl; server_name vault.parano1d.me;\n'
    if source.count(start) != 1:
        raise ValueError('Unexpected vault server configuration')
    before, rest = source.split(start)
    section, after = rest.split('\nserver {', 1)
    required = [' root /var/www/noid-reserve-mainnets/current;',
                ' auth_basic "Private reserve prototype"; auth_basic_user_file /etc/nginx/noid-reserve.htpasswd;',
                ' location = / { try_files /index.html =404; }',
                ' add_header Content-Security-Policy "' + PREVIOUS_CSP + '" always;',
                static_block(PREVIOUS_FILES)]
    if any(section.count(item) != 1 for item in required):
        raise ValueError('The live site is not the reviewed information site; review again')
    section = section.replace(required[3], ' add_header Content-Security-Policy "' + CSP + '" always;')
    section = section.replace(required[4], static_block(FILES))
    return before + start + section + '\nserver {' + after


def update_guard(evidence, manifest_hash):
    """The owner approved this exact website release. Only the owner's own recorded words count."""
    if (evidence.get('version') != 1 or evidence.get('ownerConfirmed') is not True or
        evidence.get('change') != 'website design update' or evidence.get('websiteManifestSha256') != manifest_hash or
        not isinstance(evidence.get('ownerWords'), str) or not evidence['ownerWords'].strip() or
        not isinstance(evidence.get('approvedAt'), str) or not evidence['approvedAt'].strip()):
        raise ValueError('Owner approval of this exact website release is missing')


def load_artifact(bundle):
    manifest_bytes = (bundle / 'artifact-manifest.json').read_bytes()
    manifest = json.loads(manifest_bytes)
    rows = manifest.get('files')
    if manifest.get('version') != 1 or not isinstance(rows, list) or len(rows) != len(FILES):
        raise ValueError('Invalid website manifest')
    if any(not isinstance(row, dict) for row in rows) or {row.get('path') for row in rows} != FILES:
        raise ValueError('Unexpected website files')
    for row in rows:
        if type(row.get('bytes')) is not int or row['bytes'] < 1 or not HASH.fullmatch(str(row.get('sha256', ''))):
            raise ValueError('Invalid website manifest entry')
    verify_tree(bundle / 'dist', rows)
    return manifest_bytes, rows


def verify_tree(directory, rows):
    if directory.is_symlink() or {path.name for path in directory.iterdir()} != FILES:
        raise ValueError('Website directory must contain exactly the reviewed ordinary files')
    for row in rows:
        path = directory / row['path']
        if path.is_symlink() or not path.is_file():
            raise ValueError('Website artifact contains a non-file')
        data = path.read_bytes()
        if len(data) != row['bytes'] or sha(data) != row['sha256']:
            raise ValueError('Website artifact differs from its reviewed manifest')


def acceptance_guard(evidence, app_commit, manifest_hash):
    if not re.fullmatch(r'[0-9a-f]{40}', app_commit):
        raise ValueError('A full independently verified app commit is required')
    payment = evidence.get('nativePayment', {})
    if (evidence.get('version') != 1 or evidence.get('ownerConfirmed') is not True or
        evidence.get('prerequisitesReviewed') is not True or evidence.get('appCommit') != app_commit or
        evidence.get('websiteManifestSha256') != manifest_hash or
        not isinstance(payment, dict) or not HASH.fullmatch(str(payment.get('txid', ''))) or
        type(payment.get('confirmations')) is not int or payment['confirmations'] < 2 or
        payment.get('verifiedExact') is not True or payment.get('network') != 'NOID mainnet'):
        raise ValueError('Owner acceptance, exact native payment, app commit, or manifest gate is missing')


def contained(path, base):
    resolved = path.resolve(strict=True)
    if not resolved.is_relative_to(base.resolve(strict=True)) or resolved == base.resolve():
        raise ValueError('Path escapes the approved deployment directory')
    return resolved


def stage(bundle):
    manifest_bytes, rows = load_artifact(bundle)
    target = ROOT / ('release.info-' + sha(manifest_bytes))
    if target.exists():
        contained(target, ROOT)
        verify_tree(target, rows)
    else:
        pending = Path(tempfile.mkdtemp(prefix='.info-stage-', dir=ROOT))
        pending.chmod(0o755)
        for row in rows:
            shutil.copyfile(bundle / 'dist' / row['path'], pending / row['path'])
            (pending / row['path']).chmod(0o644)
        verify_tree(pending, rows)
        os.replace(pending, target)
    return target, manifest_bytes, rows


def atomic_file(path, data, mode=0o644):
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, mode)
    os.replace(temporary, path)


def atomic_link(target):
    contained(target, ROOT)
    temporary = ROOT / ('.current-info-' + str(os.getpid()))
    os.symlink(str(target), temporary)
    os.replace(temporary, CURRENT)


def run(*args):
    subprocess.run(args, check=True, capture_output=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def check_live(rows, authorization):
    opener = urllib.request.build_opener(NoRedirect)
    def get(path, authenticated=True):
        request = urllib.request.Request('https://vault.parano1d.me' + path,
            headers={'Authorization': authorization} if authenticated else {})
        try:
            response = opener.open(request, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read(1024 * 1024)
    if get('/', False)[0] != 401:
        raise RuntimeError('Website authentication changed')
    for row in rows + [next(row for row in rows if row['path'] == 'index.html') | {'path': ''}]:
        status, headers, data = get('/' + row['path'])
        if status != 200 or sha(data) != row['sha256'] or headers.get('Content-Security-Policy') != CSP:
            raise RuntimeError('Served website or CSP does not match the approved release')
    for path in ['/reserve.js', '/worker.js', '/native-worker-v2.js', '/reserve-native-simd.wasm', '/wallet', '/unknown-static-check']:
        if get(path)[0] != 404:
            raise RuntimeError('Old wallet or unknown static path remains accessible')
    status, headers, _ = get('/wiki.html')
    if status != 302 or headers.get('Location') not in ['/guide.html', 'https://vault.parano1d.me/guide.html']:
        raise RuntimeError('Old wiki link does not lead to the guide')


def activate(bundle, evidence_file, expected_app_commit, expected_nginx_hash):
    manifest_bytes, rows = load_artifact(bundle)
    evidence_bytes = evidence_file.read_bytes()
    acceptance_guard(json.loads(evidence_bytes), expected_app_commit, sha(manifest_bytes))
    user, password = os.environ.get('WEBSITE_READ_USER'), os.environ.get('WEBSITE_READ_PASSWORD')
    if not user or not password:
        raise ValueError('Existing website read credentials are required for post-cutover checks')
    authorization = 'Basic ' + base64.b64encode((user + ':' + password).encode()).decode()
    old_config = CONFIG.read_bytes()
    if sha(old_config) != expected_nginx_hash:
        raise ValueError('Nginx changed since review; regenerate the candidate')
    new_config = candidate(old_config.decode()).encode()
    if not CURRENT.is_symlink():
        raise ValueError('Current website must be the existing release symlink')
    old_target = contained(CURRENT, ROOT)
    target, _, _ = stage(bundle)
    backup = BACKUPS / (time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-' + sha(manifest_bytes)[:12])
    backup.mkdir(parents=True, exist_ok=False)
    backup.chmod(0o700)
    state = {'oldTarget': str(old_target), 'newTarget': str(target), 'beforeConfigSha256': sha(old_config),
             'afterConfigSha256': sha(new_config), 'websiteManifestSha256': sha(manifest_bytes)}
    (backup / 'nginx.conf').write_bytes(old_config)
    (backup / 'acceptance.json').write_bytes(evidence_bytes)
    (backup / 'artifact-manifest.json').write_bytes(manifest_bytes)
    (backup / 'state.json').write_text(json.dumps(state, indent=2))
    if CONFIG.read_bytes() != old_config or contained(CURRENT, ROOT) != old_target:
        raise ValueError('Deployment state changed during preparation; no configuration changed')
    try:
        atomic_file(CONFIG, new_config)
        run('nginx', '-t')
        atomic_link(target)
        run('systemctl', 'reload', 'nginx')
        failure = None
        for _ in range(4):
            try:
                check_live(rows, authorization)
                failure = None
                break
            except Exception as error:
                failure = error
                time.sleep(1)
        if failure:
            raise RuntimeError('Post-cutover checks failed')
    except Exception:
        atomic_file(CONFIG, old_config)
        atomic_link(old_target)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise RuntimeError('Cutover failed; previous website and nginx restored. Backup: ' + str(backup)) from None
    print(json.dumps({'activated': True, 'backup': str(backup), **state}))


def check_update_local(rows, target):
    """Without the site password: the new release is current, and nginx answers with the new rules."""
    if contained(CURRENT, ROOT) != target.resolve():
        raise RuntimeError('The new release is not current')
    verify_tree(target, rows)
    opener = urllib.request.build_opener(NoRedirect)
    for path in ['/'] + ['/' + row['path'] for row in rows]:
        try:
            response = opener.open(urllib.request.Request('https://vault.parano1d.me' + path), timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            if response.status != 401 or response.headers.get('Content-Security-Policy') != CSP:
                raise RuntimeError('Website authentication or CSP is not the approved one')


def update(bundle, evidence_file, expected_nginx_hash):
    manifest_bytes, rows = load_artifact(bundle)
    evidence_bytes = evidence_file.read_bytes()
    update_guard(json.loads(evidence_bytes), sha(manifest_bytes))
    user, password = os.environ.get('WEBSITE_READ_USER'), os.environ.get('WEBSITE_READ_PASSWORD')
    authorization = ('Basic ' + base64.b64encode((user + ':' + password).encode()).decode()) if user and password else None
    old_config = CONFIG.read_bytes()
    if sha(old_config) != expected_nginx_hash:
        raise ValueError('Nginx changed since review; regenerate the candidate')
    new_config = update_candidate(old_config.decode()).encode()
    if not CURRENT.is_symlink():
        raise ValueError('Current website must be the existing release symlink')
    old_target = contained(CURRENT, ROOT)
    target, _, _ = stage(bundle)
    backup = BACKUPS / (time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-' + sha(manifest_bytes)[:12])
    backup.mkdir(parents=True, exist_ok=False)
    backup.chmod(0o700)
    state = {'oldTarget': str(old_target), 'newTarget': str(target), 'beforeConfigSha256': sha(old_config),
             'afterConfigSha256': sha(new_config), 'websiteManifestSha256': sha(manifest_bytes)}
    (backup / 'nginx.conf').write_bytes(old_config)
    (backup / 'approval.json').write_bytes(evidence_bytes)
    (backup / 'artifact-manifest.json').write_bytes(manifest_bytes)
    (backup / 'state.json').write_text(json.dumps(state, indent=2))
    if CONFIG.read_bytes() != old_config or contained(CURRENT, ROOT) != old_target:
        raise ValueError('Deployment state changed during preparation; no configuration changed')
    try:
        atomic_file(CONFIG, new_config)
        run('nginx', '-t')
        atomic_link(target)
        run('systemctl', 'reload', 'nginx')
        failure = None
        for _ in range(4):
            try:
                if authorization:
                    check_live(rows, authorization)
                else:
                    check_update_local(rows, target)
                failure = None
                break
            except Exception as error:
                failure = error
                time.sleep(1)
        if failure:
            raise RuntimeError('Post-update checks failed')
    except Exception:
        atomic_file(CONFIG, old_config)
        atomic_link(old_target)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise RuntimeError('Update failed; previous website and nginx restored. Backup: ' + str(backup)) from None
    print(json.dumps({'updated': True, 'servedBytesChecked': bool(authorization), 'backup': str(backup), **state}))


def rollback(backup):
    backup = contained(backup, BACKUPS)
    state = json.loads((backup / 'state.json').read_text())
    old_config = (backup / 'nginx.conf').read_bytes()
    old_target = contained(Path(state['oldTarget']), ROOT)
    current_config = CONFIG.read_bytes()
    new_target = contained(Path(state['newTarget']), ROOT)
    if (not CURRENT.is_symlink() or str(contained(CURRENT, ROOT)) != state['newTarget'] or
        sha(current_config) != state['afterConfigSha256'] or sha(old_config) != state['beforeConfigSha256']):
        raise ValueError('Deployment changed after cutover; review rollback without overwriting other work')
    try:
        atomic_file(CONFIG, old_config)
        run('nginx', '-t')
        atomic_link(old_target)
        run('systemctl', 'reload', 'nginx')
    except Exception:
        atomic_file(CONFIG, current_config)
        atomic_link(new_target)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise RuntimeError('Rollback failed; the information-site deployment was restored') from None
    print(json.dumps({'rolledBack': True, 'target': str(old_target), 'backup': str(backup)}))


def main():
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--stage', action='store_true')
    action.add_argument('--activate', action='store_true')
    action.add_argument('--update', action='store_true')
    action.add_argument('--rollback', type=Path)
    parser.add_argument('--bundle', type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument('--acceptance', type=Path)
    parser.add_argument('--expected-app-commit')
    parser.add_argument('--expected-nginx-sha256')
    args = parser.parse_args()
    import fcntl  # Server-only lock; pure guards and transforms remain testable on Windows.
    with open('/run/lock/noid-website-info.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.stage:
            target, manifest, _ = stage(args.bundle)
            print(json.dumps({'staged': True, 'activated': False, 'target': str(target), 'manifestSha256': sha(manifest)}))
        elif args.rollback:
            rollback(args.rollback)
        elif args.update:
            if not all([args.acceptance, args.expected_nginx_sha256]):
                parser.error('An update needs the owner approval file and the reviewed nginx hash')
            update(args.bundle, args.acceptance, args.expected_nginx_sha256)
        else:
            if not all([args.acceptance, args.expected_app_commit, args.expected_nginx_sha256]):
                parser.error('Activation needs acceptance evidence, app commit and reviewed nginx hash')
            activate(args.bundle, args.acceptance, args.expected_app_commit, args.expected_nginx_sha256)


if __name__ == '__main__':
    main()
