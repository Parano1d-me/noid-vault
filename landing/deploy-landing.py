"""Put the reviewed information-site build on the public landing host parano1d.me.

Run on contabo2 from an uploaded, hash-checked website-info bundle (the same 11 files and manifest
that website-info/deploy.py checks). The landing host stays public (no password). The old landing
folder /var/www/noid-vault-landing is left untouched, so a rollback only restores the nginx file.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

CONFIG = Path('/etc/nginx/conf.d/noid-vault-acme.conf')
ROOT = Path('/var/www/noid-landing')
CURRENT = ROOT / 'current'
BACKUPS = Path('/root/NOID/landing-backups')
ORIGIN = 'https://parano1d.me'
OLD_BLOCK = ' root /var/www/noid-vault-landing;\n location / { try_files $uri $uri/ =404; }\n}'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def website_tool(bundle):
    """The reviewed website-info deploy tool in the same bundle: its file list, CSP and checks."""
    spec = importlib.util.spec_from_file_location('website_deploy', bundle / 'deploy.py')
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    return tool


def static_lines(names):
    return ([' location = / { try_files /index.html =404; }']
            + [' location = /' + name + ' { try_files $uri =404; }' for name in sorted(names)]
            + [' location / { return 404; }', '}'])


def new_block(tool):
    lines = [' root /var/www/noid-landing/current;',
             ' add_header Content-Security-Policy "' + tool.CSP + '" always;',
             ' add_header X-Content-Type-Options nosniff always;',
             ' add_header Referrer-Policy no-referrer always;']
    return '\n'.join(lines + static_lines(tool.FILES))


def landing_section(source):
    start = 'server {\n listen 443 ssl;\n server_name parano1d.me;\n'
    if source.count(start) != 1:
        raise ValueError('Unexpected landing server configuration')
    before, rest = source.split(start)
    section, sep, after = rest.partition('\n}')
    section += sep
    if 'auth_basic' in section or 'proxy_pass' in section:
        raise ValueError('The landing server is not the reviewed one; review again')
    return before + start, section, after


def candidate(source, tool):
    """First switch: change only the parano1d.me server block: its root, headers and file list."""
    before, section, after = landing_section(source)
    if section.count(OLD_BLOCK) != 1:
        raise ValueError('The landing server is not the reviewed one; review again')
    return before + section.replace(OLD_BLOCK, new_block(tool)) + after


def update_candidate(source, tool, old_names):
    """Later releases: the served file list changes from the live release's files to the new ones."""
    before, section, after = landing_section(source)
    old = '\n'.join(static_lines(old_names))
    required = [' root /var/www/noid-landing/current;', ' add_header Content-Security-Policy "' + tool.CSP + '" always;',
                ' add_header Cache-Control no-cache always;', old]
    if any(section.count(line) != 1 for line in required):
        raise ValueError('The landing server is not the reviewed one; review again')
    return before + section.replace(old, '\n'.join(static_lines(tool.FILES))) + after


def approval_guard(evidence, manifest_hash, change='landing page design'):
    if (evidence.get('version') != 1 or evidence.get('ownerConfirmed') is not True or
        evidence.get('change') != change or evidence.get('websiteManifestSha256') != manifest_hash or
        not isinstance(evidence.get('ownerWords'), str) or not evidence['ownerWords'].strip() or
        not isinstance(evidence.get('approvedAt'), str) or not evidence['approvedAt'].strip()):
        raise ValueError('Owner approval of this exact landing release is missing')


def stage(bundle, tool):
    manifest_bytes, rows = tool.load_artifact(bundle)
    ROOT.mkdir(mode=0o755, exist_ok=True)
    target = ROOT / ('release-' + sha(manifest_bytes))
    if target.exists():
        tool.verify_tree(target, rows)
    else:
        pending = Path(tempfile.mkdtemp(prefix='.landing-stage-', dir=ROOT))
        pending.chmod(0o755)
        for row in rows:
            shutil.copyfile(bundle / 'dist' / row['path'], pending / row['path'])
            (pending / row['path']).chmod(0o644)
        tool.verify_tree(pending, rows)
        os.replace(pending, target)
    return target, manifest_bytes, rows


def link(target):
    temporary = ROOT / ('.current-' + str(os.getpid()))
    os.symlink(str(target), temporary)
    os.replace(temporary, CURRENT)


def check_public(rows, tool):
    opener = urllib.request.build_opener(tool.NoRedirect)
    def get(path):
        try:
            response = opener.open(urllib.request.Request(ORIGIN + path), timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, response.headers, response.read(1024 * 1024)
    for row in rows + [next(row for row in rows if row['path'] == 'index.html') | {'path': ''}]:
        status, headers, data = get('/' + row['path'])
        if status != 200 or sha(data) != row['sha256'] or headers.get('Content-Security-Policy') != tool.CSP:
            raise RuntimeError('Served landing page or CSP does not match the approved release')
    for path in ['/walkthrough.js', '/logo.png', '/unknown-static-check']:
        if get(path)[0] != 404:
            raise RuntimeError('An old or unknown landing file is still served')


def run(*args):
    subprocess.run(args, check=True, capture_output=True)


def activate(bundle, evidence_file, expected_nginx_hash):
    tool = website_tool(bundle)
    manifest_bytes, rows = tool.load_artifact(bundle)
    evidence_bytes = evidence_file.read_bytes()
    approval_guard(json.loads(evidence_bytes), sha(manifest_bytes))
    old_config = CONFIG.read_bytes()
    if sha(old_config) != expected_nginx_hash:
        raise ValueError('Nginx changed since review; regenerate the candidate')
    new_config = candidate(old_config.decode(), tool).encode()
    target, _, _ = stage(bundle, tool)
    backup = BACKUPS / (time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-' + sha(manifest_bytes)[:12])
    backup.mkdir(parents=True, exist_ok=False)
    backup.chmod(0o700)
    state = {'target': str(target), 'beforeConfigSha256': sha(old_config), 'afterConfigSha256': sha(new_config),
             'websiteManifestSha256': sha(manifest_bytes), 'oldLandingFolder': '/var/www/noid-vault-landing (untouched)'}
    (backup / 'nginx.conf').write_bytes(old_config)
    (backup / 'approval.json').write_bytes(evidence_bytes)
    (backup / 'state.json').write_text(json.dumps(state, indent=2))
    if CONFIG.read_bytes() != old_config:
        raise ValueError('Nginx changed during preparation; nothing changed')
    try:
        link(target)
        tool.atomic_file(CONFIG, new_config)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        failure = None
        for _ in range(4):
            try:
                check_public(rows, tool)
                failure = None
                break
            except Exception as error:
                failure = error
                time.sleep(1)
        if failure:
            raise RuntimeError('Post-switch checks failed')
    except Exception:
        tool.atomic_file(CONFIG, old_config)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise RuntimeError('Landing switch failed; previous landing page and nginx restored. Backup: ' + str(backup)) from None
    print(json.dumps({'activated': True, 'backup': str(backup), **state}))


def update(bundle, evidence_file, expected_nginx_hash):
    """Switch parano1d.me from the live release to a new reviewed release; restores both on any failed check."""
    tool = website_tool(bundle)
    manifest_bytes, rows = tool.load_artifact(bundle)
    evidence_bytes = evidence_file.read_bytes()
    approval_guard(json.loads(evidence_bytes), sha(manifest_bytes), 'landing page update')
    old_config = CONFIG.read_bytes()
    if sha(old_config) != expected_nginx_hash:
        raise ValueError('Nginx changed since review; regenerate the candidate')
    previous = CURRENT.resolve(strict=True)
    if previous.parent != ROOT.resolve():
        raise ValueError('Live landing release is outside the landing folder')
    new_config = update_candidate(old_config.decode(), tool, [path.name for path in previous.iterdir()]).encode()
    target, _, _ = stage(bundle, tool)
    if target == previous:
        raise ValueError('This release is already live')
    backup = BACKUPS / (time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-' + sha(manifest_bytes)[:12])
    backup.mkdir(parents=True, exist_ok=False)
    backup.chmod(0o700)
    state = {'target': str(target), 'previousTarget': str(previous), 'beforeConfigSha256': sha(old_config),
             'afterConfigSha256': sha(new_config), 'websiteManifestSha256': sha(manifest_bytes)}
    (backup / 'nginx.conf').write_bytes(old_config)
    (backup / 'approval.json').write_bytes(evidence_bytes)
    (backup / 'state.json').write_text(json.dumps(state, indent=2))
    try:
        link(target)
        tool.atomic_file(CONFIG, new_config)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        failure = None
        for _ in range(4):
            try:
                check_public(rows, tool)
                failure = None
                break
            except Exception as error:
                failure = error
                time.sleep(1)
        if failure:
            raise RuntimeError('Post-switch checks failed')
    except Exception:
        link(previous)
        tool.atomic_file(CONFIG, old_config)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise RuntimeError('Landing update failed; previous release and nginx restored. Backup: ' + str(backup)) from None
    print(json.dumps({'updated': True, 'backup': str(backup), **state}))


def rollback(backup):
    backup = backup.resolve(strict=True)
    if not backup.is_relative_to(BACKUPS.resolve(strict=True)):
        raise ValueError('Backup outside the landing backup folder')
    state = json.loads((backup / 'state.json').read_text())
    old_config = (backup / 'nginx.conf').read_bytes()
    current = CONFIG.read_bytes()
    if sha(current) != state['afterConfigSha256'] or sha(old_config) != state['beforeConfigSha256']:
        raise ValueError('Nginx changed after the switch; review the rollback without overwriting other work')
    if 'previousTarget' in state:  # an update: put the previous release back too
        link(Path(state['previousTarget']))
    fd, temporary = tempfile.mkstemp(prefix='.' + CONFIG.name + '-', dir=CONFIG.parent)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(old_config)
    os.chmod(temporary, 0o644)
    os.replace(temporary, CONFIG)
    try:
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
    except Exception:
        os.replace(CONFIG, CONFIG)  # keep the restored file for manual review
        raise
    print(json.dumps({'rolledBack': True, 'backup': str(backup)}))


def main():
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--stage', action='store_true')
    action.add_argument('--activate', action='store_true')
    action.add_argument('--update', action='store_true')
    action.add_argument('--rollback', type=Path)
    parser.add_argument('--bundle', type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument('--approval', type=Path)
    parser.add_argument('--expected-nginx-sha256')
    args = parser.parse_args()
    import fcntl  # server-only
    with open('/run/lock/noid-website-info.lock', 'w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.stage:
            target, manifest, _ = stage(args.bundle, website_tool(args.bundle))
            print(json.dumps({'staged': True, 'activated': False, 'target': str(target), 'manifestSha256': sha(manifest)}))
        elif args.rollback:
            rollback(args.rollback)
        else:
            if not all([args.approval, args.expected_nginx_sha256]):
                parser.error('Activation and update need the owner approval file and the reviewed nginx hash')
            (update if args.update else activate)(args.bundle, args.approval, args.expected_nginx_sha256)


if __name__ == '__main__':
    main()
