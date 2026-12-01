"""Explicit noid-production-only staging/activation for the invitation download.

RETIRED: the public download replaced the invite gate; kept only for rollback.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import urllib.request

ROOT = Path('/root/noid-invite-download-20261117')
CONF = Path('/etc/nginx/conf.d/noid-production.conf')
CURRENT = Path('/var/www/noid-landing/current')
EXE = 'NOID-Vault-0.1.5-Setup.exe'
EXPECTED_EXE = '09d53e888e382a68b5165c16e499527a363fdc39cdadcd797633a2ed5a307e17'


def sha(path):
    return hashlib.file_digest(open(path, 'rb'), 'sha256').hexdigest()


def run(*args):
    subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def atomic(path, data, mode=0o644):
    temporary = path.with_name(path.name + '.invite-pending')
    with open(temporary, 'xb') as handle:
        handle.write(data)
    temporary.chmod(mode)
    temporary.replace(path)


def swap(target):
    temporary = CURRENT.with_name('invite-pending')
    temporary.symlink_to(target)
    temporary.replace(CURRENT)


def candidate(original):
    anchor = ' root /var/www/noid-landing/current;\n'
    if original.count(anchor) != 1 or 'location = /download {' in original:
        raise ValueError('Unexpected production config; inspect before changing it')
    routes = ''' location = /download {
  client_max_body_size 512;
  client_body_timeout 5s;
  limit_req zone=noid_download_ip burst=10 nodelay;
  limit_req zone=noid_download_all burst=20 nodelay;
  limit_req_status 429;
  access_log off;
  proxy_read_timeout 10s;
  proxy_pass http://127.0.0.1:8796/download;
  proxy_set_header Host parano1d.me;
  proxy_set_header Authorization "";
  proxy_set_header Cookie "";
  proxy_hide_header Cache-Control;
  add_header Cache-Control no-store always;
  add_header Content-Security-Policy "default-src 'none'; script-src 'none'; connect-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;
 }
 location = /_noid_private_download/NOID-Vault-0.1.5-Setup.exe {
  internal;
  alias /var/lib/noid-download/releases/0.1.5-780a1f1/NOID-Vault-0.1.5-Setup.exe;
  default_type application/octet-stream;
  access_log off;
  add_header Cache-Control no-store always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;
 }
'''
    updated = original.replace(anchor, anchor + routes)
    old = "base-uri 'none'; form-action 'none'"
    if updated.count(old) != 1:
        raise ValueError('Unexpected website CSP')
    return updated.replace(old, "base-uri 'none'; form-action 'self'")


def stage(commit, bundle_hash):
    if sha(ROOT / 'bundle.tar') != bundle_hash or sha(ROOT / EXE) != EXPECTED_EXE:
        raise ValueError('Staged artifact hash mismatch')
    extracted = ROOT / ('bundle-' + commit)
    if not extracted.exists():
        extracted.mkdir()
        with tarfile.open(ROOT / 'bundle.tar') as archive:
            for member in archive.getmembers():
                if not member.isfile() or member.name.startswith('/') or '..' in Path(member.name).parts:
                    raise ValueError('Unexpected archive entry')
            archive.extractall(extracted, filter='data')
    manifest_file = extracted / 'artifact-manifest.json'
    manifest = json.loads(manifest_file.read_text())
    if len(manifest['files']) != 13:
        raise ValueError('Unexpected website file count')
    for row in manifest['files']:
        file = extracted / 'web' / row['path']
        if file.name != row['path'] or file.stat().st_size != row['bytes'] or sha(file) != row['sha256']:
            raise ValueError('Website manifest mismatch')
    web = Path('/var/www/noid-landing') / ('release-' + sha(manifest_file))
    if not web.exists():
        shutil.copytree(extracted / 'web', web)
    for row in manifest['files']:
        if sha(web / row['path']) != row['sha256']:
            raise ValueError('Existing website release differs')
        (web / row['path']).chmod(0o644)
    web.chmod(0o755)
    release = Path('/opt/noid-download/releases') / commit
    release.mkdir(parents=True, exist_ok=True)
    for source, name in [(extracted / 'service.py', 'service.py'), (web / 'download.html', 'download.html')]:
        target = release / name
        if target.exists() and sha(target) != sha(source):
            raise ValueError('Immutable download service release differs')
        shutil.copyfile(source, target)
        target.chmod(0o644)
    exe_dir = Path('/var/lib/noid-download/releases/0.1.5-780a1f1')
    exe_dir.mkdir(parents=True, exist_ok=True)
    destination = exe_dir / EXE
    if destination.exists() and sha(destination) != EXPECTED_EXE:
        raise ValueError('Existing installer differs')
    if not destination.exists():
        shutil.copyfile(ROOT / EXE, destination)
    destination.chmod(0o444)
    config_dir = Path('/etc/noid-download')
    config_dir.mkdir(mode=0o700, exist_ok=True)
    registry = config_dir / 'invites.json'
    if registry.exists():
        raise ValueError('Invitation registry already exists; preserve and review it')
    shutil.copyfile(ROOT / 'invites.json', registry)
    registry.chmod(0o600)
    link = Path('/opt/noid-download/current')
    if link.exists():
        raise ValueError('Download service already exists')
    link.symlink_to(release)
    shutil.copyfile(extracted / 'noid-download.service', '/etc/systemd/system/noid-download.service')
    run('systemctl', 'daemon-reload')
    run('systemctl', 'enable', '--now', 'noid-download.service')
    # This phase does not change public nginx or the website.
    record = {'sourceCommit': commit, 'web': str(web), 'installerSha256': EXPECTED_EXE,
              'previousWeb': str(CURRENT.resolve()), 'nginxBeforeSha256': sha(CONF)}
    (ROOT / 'staged.json').write_text(json.dumps(record, indent=2) + '\n')
    print(json.dumps(record))


def activate(expected_nginx):
    record = json.loads((ROOT / 'staged.json').read_text())
    if sha(CONF) != expected_nginx or str(CURRENT.resolve()) != record['previousWeb']:
        raise ValueError('Production changed since staging; inspect before activation')
    with urllib.request.urlopen('http://127.0.0.1:8796/health', timeout=5) as response:
        if response.status != 200:
            raise ValueError('Download gate is not healthy')
    old = CONF.read_bytes()
    (ROOT / 'nginx-before.conf').write_bytes(old)
    limits = Path('/etc/nginx/conf.d/noid-download-limits.conf')
    if limits.exists():
        raise ValueError('Download limits already exist; inspect first')
    new = candidate(old.decode()).encode()
    try:
        atomic(limits, b'limit_req_zone $binary_remote_addr zone=noid_download_ip:10m rate=6r/m;\nlimit_req_zone $server_name zone=noid_download_all:1m rate=60r/m;\n')
        atomic(CONF, new)
        run('nginx', '-t')
        swap(record['web'])
        run('systemctl', 'reload', 'nginx')
    except Exception:
        atomic(CONF, old)
        swap(record['previousWeb'])
        if limits.exists():
            limits.unlink()
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise
    record['nginxAfterSha256'] = sha(CONF)
    (ROOT / 'activated.json').write_text(json.dumps(record, indent=2) + '\n')
    print(json.dumps(record))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['stage', 'activate'])
    parser.add_argument('--commit')
    parser.add_argument('--bundle-sha256')
    parser.add_argument('--expected-nginx-sha256')
    args = parser.parse_args()
    # The only deployment target is the owner's new production IPv4.
    addresses = json.loads(subprocess.check_output(['ip', '-j', '-4', 'address']))
    if not any(a['local'] == '62.171.179.130' for interface in addresses for a in interface.get('addr_info', [])):
        raise SystemExit('This deployment is only for noid-production')
    if args.action == 'stage':
        if not re.fullmatch(r'[a-f0-9]{40}', args.commit or '') or not re.fullmatch(r'[a-f0-9]{64}', args.bundle_sha256 or ''):
            parser.error('stage requires commit and bundle hash')
        stage(args.commit, args.bundle_sha256)
    else:
        if not args.expected_nginx_sha256:
            parser.error('activate requires the reviewed nginx hash')
        activate(args.expected_nginx_sha256)
