import http.client
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.parse import urlencode

ROOT = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('gate', ROOT / 'service.py')
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)
CODE = 'NOID-AAAAAAAA-BBBBBBBB-CCCCCCCC-DDDDDDDD'


class DownloadGateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.registry = Path(self.temp.name) / 'invites.json'
        self.write_registry(True)
        page = Path(self.temp.name) / 'download.html'
        page.write_text('<p>' + gate.MESSAGE + '</p><code>' + gate.SHA256 + '</code>', encoding='utf-8')
        self.server = gate.make_server(('127.0.0.1', 0), self.registry, page)
        thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def write_registry(self, active):
        self.registry.write_text(json.dumps({'version': 1, 'policy': 'individual-reusable', 'invites': [{'id': 'synthetic', 'sha256': gate.code_hash(CODE), 'active': active}]}))

    def request(self, method='POST', path='/download', data=None, headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address, timeout=3)
        body = urlencode({'invite_code': CODE}) if data is None and method == 'POST' else data
        request_headers = {'Content-Type': 'application/x-www-form-urlencoded'}
        request_headers.update(headers or {})
        connection.request(method, path, body, request_headers)
        response = connection.getresponse()
        result = response.status, dict(response.getheaders()), response.read()
        connection.close()
        return result

    def test_reusable_code_only_returns_fixed_internal_file(self):
        for _ in range(2):
            status, headers, body = self.request()
            self.assertEqual(status, 200)
            self.assertEqual(headers['X-Accel-Redirect'], gate.INTERNAL_URI)
            self.assertEqual(headers['Cache-Control'], 'no-store')
            self.assertEqual(body, b'')

    def test_no_code_wrong_code_and_extra_fields_are_denied(self):
        for body in ['invite_code=wrong', '', urlencode({'invite_code': CODE, 'file': 'other'}), urlencode({'invite_code': [CODE, CODE]}, doseq=True)]:
            status, headers, response = self.request(data=body)
            self.assertIn(status, (400, 403))
            self.assertNotIn('X-Accel-Redirect', headers)
            self.assertNotIn(CODE.encode(), response)

    def test_get_head_and_direct_internal_paths_never_authorize(self):
        for method, path, expected in [('GET', '/download', 200), ('HEAD', '/download', 200), ('GET', gate.INTERNAL_URI, 404), ('POST', '/download?invite_code=anything', 404)]:
            status, headers, _ = self.request(method, path)
            self.assertEqual(status, expected)
            self.assertNotIn('X-Accel-Redirect', headers)

    def test_revocation_and_bad_configuration_fail_closed(self):
        self.write_registry(False)
        self.assertEqual(self.request()[0], 403)
        self.registry.write_text('broken')
        self.assertEqual(self.request()[0], 503)
        self.registry.unlink()
        self.assertEqual(self.request()[0], 503)

    def test_cross_origin_and_wrong_content_type_are_denied(self):
        for headers in [{'Origin': 'https://example.invalid'}, {'Sec-Fetch-Site': 'cross-site'}, {'Content-Type': 'application/json'}]:
            status, result, _ = self.request(headers=headers)
            self.assertIn(status, (403, 415))
            self.assertNotIn('X-Accel-Redirect', result)

    def test_whitespace_and_case_are_usable_without_accepting_changed_codes(self):
        self.assertTrue(gate.allowed(' ' + CODE.lower() + ' ', gate.load_invites(self.registry)))
        self.assertFalse(gate.allowed(CODE + 'A', gate.load_invites(self.registry)))
        self.assertFalse(gate.allowed('malformed', [{'sha256': '0' * 64, 'active': True}]))

    def test_page_has_published_hash_without_code_reflection(self):
        status, _, body = self.request('GET')
        self.assertEqual(status, 200)
        self.assertIn(gate.SHA256.encode(), body)
        self.assertNotIn(CODE.encode(), body)


if __name__ == '__main__':
    unittest.main()
