"""Retire the vault.parano1d.me web pages: send visitors to parano1d.me, keep every app and API route.

Owner's decision (16 November 2026): parano1d.me is the website; vault.parano1d.me is retired as a
website but still carries the desktop app's routes (/app/...) and the password-protected /api/ routes.
Also tells browsers to revalidate parano1d.me pages, so a new release shows at once.
Run on contabo2. Backs up the nginx file, checks, and restores it by itself if a check fails.
"""
import argparse
import hashlib
import json
import os
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

CONFIG = Path('/etc/nginx/conf.d/noid-vault-acme.conf')
BACKUPS = Path('/root/NOID/landing-backups')
PAGES = ['base-mark.svg', 'dm-sans.woff2', 'ethereum-mark.svg', 'font-license.txt', 'guide.html', 'index.html',
         'noid-logo.png', 'proof-knot.webp', 'solana-mark.svg', 'style.css', 'usdc-mark.svg']
OLD_VAULT_PAGES = (' location = / { try_files /index.html =404; }\n'
                   + ''.join(' location = /' + name + ' { try_files $uri =404; }\n' for name in PAGES)
                   + ' location = /wiki.html { return 302 /guide.html; }\n'
                   + ' location / { return 404; }\n}')
NEW_VAULT_PAGES = (' # Retired as a website (16 November 2026): visitors go to parano1d.me. App and API routes above stay.\n'
                   ' location = /wiki.html { auth_basic off; return 301 https://parano1d.me/guide.html; }\n'
                   ' location / { auth_basic off; return 301 https://parano1d.me$request_uri; }\n}')
LANDING_HEADER = ' add_header Referrer-Policy no-referrer always;\n location = / { try_files /index.html =404; }\n location = /base-mark.svg'
LANDING_HEADER_NEW = (' add_header Referrer-Policy no-referrer always;\n add_header Cache-Control no-cache always;\n'
                      ' location = / { try_files /index.html =404; }\n location = /base-mark.svg')
VAULT_START = 'server {\n listen 443 ssl; server_name vault.parano1d.me;\n'
LANDING_START = 'server {\n listen 443 ssl;\n server_name parano1d.me;\n'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def section(source, start):
    if source.count(start) != 1:
        raise ValueError('Unexpected server configuration')
    before, rest = source.split(start)
    body, sep, after = rest.partition('\n}')
    return before + start, body + sep, after


def candidate(source):
    head, vault, tail = section(source, VAULT_START)
    for route in [' location ^~ /app/native-mainnet/ {', ' location ^~ /app/base-submitter/ {', ' location ^~ /app/solana-mainnet/ {',
                  ' location ~ ^/api(/|$) { return 410; }']:
        if vault.count(route) != 1:
            raise ValueError('An app or API route is missing; review again')
    if vault.count(OLD_VAULT_PAGES) != 1:
        raise ValueError('The vault pages are not the reviewed ones; review again')
    source = head + vault.replace(OLD_VAULT_PAGES, NEW_VAULT_PAGES) + tail
    head, landing, tail = section(source, LANDING_START)
    if landing.count(LANDING_HEADER) != 1 or 'Cache-Control' in landing:
        raise ValueError('The landing server is not the reviewed one; review again')
    return head + landing.replace(LANDING_HEADER, LANDING_HEADER_NEW) + tail


def run(*args):
    subprocess.run(args, check=True, capture_output=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def get(url, data=None):
    opener = urllib.request.build_opener(NoRedirect)
    request = urllib.request.Request(url, data=data, headers={'Content-Type': 'application/json'} if data else {})
    try:
        response = opener.open(request, timeout=20)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, response.headers, response.read(4096)


def check():
    for path, target in [('/', 'https://parano1d.me/'), ('/guide.html', 'https://parano1d.me/guide.html'),
                         ('/wiki.html', 'https://parano1d.me/guide.html'), ('/index.html', 'https://parano1d.me/index.html')]:
        status, headers, _ = get('https://vault.parano1d.me' + path)
        if status != 301 or headers.get('Location') != target:
            raise RuntimeError('Vault page does not redirect to parano1d.me: ' + path)
    status, _, body = get('https://vault.parano1d.me/app/solana-mainnet/availability', b'{"chain":"solana-mainnet"}')
    if status != 200 or b'"programReady"' not in body:
        raise RuntimeError('Solana app route changed')
    status, _, body = get('https://vault.parano1d.me/app/base-submitter/health')
    if status != 200 or b'"address"' not in body:
        raise RuntimeError('Base app route changed')
    if get('https://vault.parano1d.me/api/solana-mainnet/availability', b'{}')[0] != 401:
        raise RuntimeError('Password-protected API route changed')
    status, headers, _ = get('https://parano1d.me/')
    if status != 200 or headers.get('Cache-Control') != 'no-cache' or "script-src 'none'" not in (headers.get('Content-Security-Policy') or ''):
        raise RuntimeError('Landing page headers are not the approved ones')


def write(data):
    fd, temporary = tempfile.mkstemp(prefix='.' + CONFIG.name + '-', dir=CONFIG.parent)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.chmod(temporary, 0o644)
    os.replace(temporary, CONFIG)


def apply(expected_hash, owner_words):
    old = CONFIG.read_bytes()
    if sha(old) != expected_hash:
        raise ValueError('Nginx changed since review')
    new = candidate(old.decode()).encode()
    backup = BACKUPS / (time.strftime('%Y%m%d-%H%M%S', time.gmtime()) + '-retire-vault-pages')
    backup.mkdir(parents=True, exist_ok=False)
    backup.chmod(0o700)
    (backup / 'nginx.conf').write_bytes(old)
    (backup / 'state.json').write_text(json.dumps({'beforeConfigSha256': sha(old), 'afterConfigSha256': sha(new),
                                                   'ownerWords': owner_words}, indent=2))
    try:
        write(new)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        failure = None
        for _ in range(4):
            try:
                check()
                failure = None
                break
            except Exception as error:
                failure = error
                time.sleep(1)
        if failure:
            raise failure
    except Exception as error:
        write(old)
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise RuntimeError(f'Change failed ({error}); previous nginx restored. Backup: {backup}') from None
    print(json.dumps({'applied': True, 'backup': str(backup), 'beforeConfigSha256': sha(old), 'afterConfigSha256': sha(new)}))


def rollback(backup):
    state = json.loads((backup / 'state.json').read_text())
    old = (backup / 'nginx.conf').read_bytes()
    if sha(CONFIG.read_bytes()) != state['afterConfigSha256'] or sha(old) != state['beforeConfigSha256']:
        raise ValueError('Nginx changed after this change; review the rollback without overwriting other work')
    write(old)
    run('nginx', '-t')
    run('systemctl', 'reload', 'nginx')
    print(json.dumps({'rolledBack': True, 'backup': str(backup)}))


def main():
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--apply', action='store_true')
    action.add_argument('--rollback', type=Path)
    parser.add_argument('--expected-nginx-sha256')
    parser.add_argument('--owner-words')
    args = parser.parse_args()
    if args.rollback:
        rollback(args.rollback)
    else:
        if not args.expected_nginx_sha256 or not args.owner_words:
            parser.error('Needs the reviewed nginx hash and the owner approval words')
        apply(args.expected_nginx_sha256, args.owner_words)


if __name__ == '__main__':
    main()
