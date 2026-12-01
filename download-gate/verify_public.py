"""Bounded release checks against the owner's origin; never prints invitation codes.

RETIRED: the public download replaced the invite gate; kept only for rollback.
"""
import argparse
import hashlib
import json
import email.parser
import os
from pathlib import Path
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request

ORIGIN = 'https://parano1d.me'
EXE = 'NOID-Vault-0.1.5-Setup.exe'
EXPECTED = '09d53e888e382a68b5165c16e499527a363fdc39cdadcd797633a2ed5a307e17'


def request(path, body=None, headers=None):
    if os.name == 'nt':
        return WindowsResponse(path, body, headers or {})
    req = urllib.request.Request(ORIGIN + path, data=body, headers=headers or {})
    try:
        return urllib.request.urlopen(req, timeout=60)
    except urllib.error.HTTPError as error:
        return error


class WindowsResponse:
    """Use Windows' normal SChannel trust path; never disable TLS validation."""
    def __init__(self, path, body, headers):
        self.temp = tempfile.TemporaryDirectory(prefix='noid-download-check-')
        base = Path(self.temp.name)
        command = ['curl.exe', '--silent', '--show-error', '--max-time', '180', '--proto', '=https',
                   '--output', str(base / 'body'), '--dump-header', str(base / 'headers'), '--write-out', '%{http_code}']
        for name, value in headers.items():
            command.extend(['--header', name + ': ' + value])
        if body is not None:
            command.extend(['--data-binary', '@-'])
        result = subprocess.run(command + [ORIGIN + path], input=body, capture_output=True, check=True)
        self.status = int(result.stdout)
        raw = (base / 'headers').read_text().strip().split('\n\n')[-1]
        self.headers = email.parser.Parser().parsestr(raw.split('\n', 1)[1])
        self.stream = open(base / 'body', 'rb')

    def read(self, size=-1):
        return self.stream.read(size)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.stream.close()
        self.temp.cleanup()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--qa-code-file', required=True)
    parser.add_argument('--manifest')
    parser.add_argument('--revoked', action='store_true')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    rows = [line.split() for line in Path(args.qa_code_file).read_text(encoding='utf-8').splitlines() if '  NOID-' in line]
    if len(rows) != 1:
        raise SystemExit('Expected one private verification invitation')
    body = urllib.parse.urlencode({'invite_code': rows[0][1]}).encode()
    headers = {'Content-Type': 'application/x-www-form-urlencoded', 'Origin': ORIGIN}
    results = []
    if args.revoked:
        with request('/download', body, headers) as response:
            assert response.status == 403
            assert 'X-Accel-Redirect' not in response.headers
            results.append({'check': 'revoked invitation denied', 'status': response.status})
    else:
        assert args.manifest
        for row in json.loads(Path(args.manifest).read_text())['files']:
            url = {'index.html': '/', 'wiki.html': '/wiki', 'download.html': '/download'}.get(row['path'], '/' + row['path'])
            with request(url, headers={'Accept-Encoding': 'identity'}) as response:
                data = response.read(row['bytes'] + 1)
                assert response.status == 200 and len(data) == row['bytes']
                assert hashlib.sha256(data).hexdigest() == row['sha256'], url
                csp = response.headers.get('Content-Security-Policy', '')
                assert "script-src 'none'" in csp and "form-action 'self'" in csp
                results.append({'path': url, 'status': 200, 'sha256': row['sha256']})
        with request('/download', body, headers) as response:
            assert response.status == 200
            assert EXE in response.headers.get('Content-Disposition', '')
            assert 'no-store' in response.headers.get('Cache-Control', '')
            assert 'X-Accel-Redirect' not in response.headers
            digest, size = hashlib.sha256(), 0
            while chunk := response.read(1024 * 1024):
                digest.update(chunk)
                size += len(chunk)
            assert digest.hexdigest() == EXPECTED
            results.append({'check': 'authorized complete installer', 'bytes': size, 'sha256': digest.hexdigest()})
        with request('/download', body, {**headers, 'Range': 'bytes=0-15'}) as response:
            assert response.status == 206
            assert len(response.read(17)) == 16
            results.append({'check': 'same invitation reusable and range supported', 'status': 206})
        for path in ['/_noid_private_download/' + EXE, '/' + EXE, '/downloads/' + EXE, '/health']:
            with request(path) as response:
                assert response.status == 404, (path, response.status)
                results.append({'check': 'unauthorized direct path denied', 'path': path, 'status': 404})
        for content, expected in [(b'invite_code=invalid', 403), (b'', 400)]:
            with request('/download', content, headers) as response:
                assert response.status == expected
                assert 'X-Accel-Redirect' not in response.headers
                results.append({'check': 'invalid or missing invitation denied', 'status': response.status})
    Path(args.output).write_text(json.dumps({'origin': ORIGIN, 'checks': results, 'status': 'passed'}, indent=2) + '\n')
    print(json.dumps({'status': 'passed', 'checks': len(results)}))
