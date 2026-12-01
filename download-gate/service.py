"""Invite-only installer delivery. Loopback only; no wallet access or outbound calls.

RETIRED: the public download replaced the invite gate; kept only for rollback.
"""
import argparse
import hashlib
import hmac
import json
from pathlib import Path
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

FILENAME = 'NOID-Vault-0.1.5-Setup.exe'
SHA256 = '09d53e888e382a68b5165c16e499527a363fdc39cdadcd797633a2ed5a307e17'
INTERNAL_URI = '/_noid_private_download/' + FILENAME
MESSAGE = 'Enter your invite code to download the app.'
ORIGIN = 'https://parano1d.me'


def code_hash(code):
    normalized = code.strip().upper()
    if not re.fullmatch(r'NOID-(?:[A-Z2-7]{8}-){3}[A-Z2-7]{8}', normalized):
        return None
    return hashlib.sha256(b'noid-download-invite-v1\0' + normalized.encode('ascii')).hexdigest()


def load_invites(file):
    data = Path(file).read_bytes()
    if len(data) > 1024 * 1024:
        raise ValueError('Invitation configuration too large')
    data = json.loads(data)
    if data.get('version') != 1 or data.get('policy') != 'individual-reusable':
        raise ValueError('Unexpected invitation policy')
    entries = data.get('invites')
    if not isinstance(entries, list) or len(entries) > 10000:
        raise ValueError('Invalid invitation list')
    seen = set()
    for entry in entries:
        if (not isinstance(entry, dict) or not re.fullmatch(r'[a-f0-9]{64}', entry.get('sha256', ''))
                or type(entry.get('active')) is not bool or entry['sha256'] in seen):
            raise ValueError('Invalid invitation entry')
        seen.add(entry['sha256'])
    return entries


def allowed(code, entries):
    digest = code_hash(code)
    if digest is None:
        return False
    matched = False
    for entry in entries:
        equal = hmac.compare_digest(digest, entry['sha256'])
        matched |= equal and entry['active']
    return matched


class Gate(BaseHTTPRequestHandler):
    server_version = 'NOID-download'
    sys_version = ''

    def log_message(self, *_):
        pass  # No request bodies, codes, client identities or arbitrary paths in logs.

    def page(self, status, message=MESSAGE):
        body = self.server.page.replace(MESSAGE.encode(), message.encode())
        self.send_response(status)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def do_GET(self):
        if self.path == '/download':
            self.page(200)
        elif self.path == '/health':
            try:
                load_invites(self.server.invites_file)
                self.page(200, 'Download service is available.')
            except Exception:
                self.page(503, 'Download service is temporarily unavailable.')
        else:
            self.page(404, 'Page not found.')

    do_HEAD = do_GET

    def do_POST(self):
        if self.path != '/download':
            return self.page(404, 'Page not found.')
        if self.headers.get('Origin') not in (None, ORIGIN):
            return self.page(403, 'Please use the download form on NOID Vault.')
        if self.headers.get('Sec-Fetch-Site') not in (None, 'same-origin', 'none'):
            return self.page(403, 'Please use the download form on NOID Vault.')
        if self.headers.get('Transfer-Encoding') or len(self.headers.get_all('Content-Length', [])) != 1:
            return self.page(400, 'Please enter your invite code again.')
        if self.headers.get('Content-Type', '').split(';')[0].lower() != 'application/x-www-form-urlencoded':
            return self.page(415, 'Please use the invite-code form.')
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 1 <= length <= 512:
                raise ValueError()
            self.connection.settimeout(5)
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError()
            fields = parse_qs(body.decode('ascii'), strict_parsing=True, max_num_fields=2)
            if set(fields) != {'invite_code'} or len(fields['invite_code']) != 1:
                raise ValueError()
            code = fields['invite_code'][0]
        except (ValueError, UnicodeError, TimeoutError):
            return self.page(400, 'Please enter your invite code again.')
        try:
            entries = load_invites(self.server.invites_file)
        except Exception:
            return self.page(503, 'Download service is temporarily unavailable. Please try again later.')
        if not allowed(code, entries):
            return self.page(403, 'That invite code is not valid. Check the code or ask the person who invited you.')
        self.send_response(200)
        self.send_header('X-Accel-Redirect', INTERNAL_URI)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Disposition', 'attachment; filename="' + FILENAME + '"')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', '0')
        self.end_headers()


def make_server(address, invites_file, page_file):
    load_invites(invites_file)  # Configuration failures never silently allow downloads.
    page = Path(page_file).read_bytes()
    if page.count(MESSAGE.encode()) != 1 or SHA256.encode() not in page:
        raise ValueError('Unexpected download page')
    server = ThreadingHTTPServer(address, Gate)
    server.daemon_threads = True
    server.invites_file, server.page = invites_file, page
    return server


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--invites', required=True)
    parser.add_argument('--page', required=True)
    parser.add_argument('--port', type=int, default=8796)
    args = parser.parse_args()
    make_server(('127.0.0.1', args.port), args.invites, args.page).serve_forever()
