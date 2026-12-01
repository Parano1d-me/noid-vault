"""The private gateway's real Host is accepted only with its pinned Origin."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from urllib.request import Request, urlopen
from urllib.error import HTTPError
from http.server import ThreadingHTTPServer


class HolderProxyTest(unittest.TestCase):
    def test_pinned_loopback_proxy_and_original_website(self):
        source = Path(__file__).resolve().parents[1] / 'multichain/phone'
        sys.path.insert(0, str(source))
        with tempfile.TemporaryDirectory() as state:
            spec = importlib.util.spec_from_file_location('migration_holder', source / 'holder.py')
            holder = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(holder)
            holder.DATABASE = Path(state) / 'links.sqlite3'
            holder.init()
            server = ThreadingHTTPServer(('127.0.0.1', 0), holder.Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for host, origin, expected in [
                    ('127.0.0.1:8785', 'https://vault.parano1d.me', 200),
                    ('vault.parano1d.me', 'https://vault.parano1d.me', 200),
                    ('127.0.0.1:8785', 'https://example.invalid', 403),
                    ('example.invalid', 'https://vault.parano1d.me', 403),
                    ('127.0.0.1:8785', '', 403),
                ]:
                    request = Request(f'http://127.0.0.1:{server.server_port}/api/holder/pending',
                                      data=b'{}', headers={'Content-Type': 'application/json',
                                                          'Host': host, 'Origin': origin})
                    try:
                        with urlopen(request, timeout=5) as response:
                            code = response.status
                            self.assertEqual(json.load(response), {'challenge': None})
                    except HTTPError as error:
                        code = error.code
                    self.assertEqual(code, expected, (host, origin))
            finally:
                server.shutdown()
                server.server_close()
                thread.join()


if __name__ == '__main__':
    unittest.main()
