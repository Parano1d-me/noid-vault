import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('retire', Path(__file__).resolve().parent / 'retire-vault-pages.py')
retire = importlib.util.module_from_spec(spec)
spec.loader.exec_module(retire)

APP = (' auth_basic "Private reserve prototype"; auth_basic_user_file /etc/nginx/noid-reserve.htpasswd;\n'
       ' location ^~ /app/native-mainnet/ { auth_basic off; proxy_pass http://127.0.0.1:8794; }\n'
       ' location ^~ /app/base-submitter/ { auth_basic off; proxy_pass http://127.0.0.1:8792; }\n'
       ' location ^~ /app/solana-mainnet/ { auth_basic off; proxy_pass http://127.0.0.1:8790; }\n'
       ' location ~ ^/api(/|$) { return 410; }\n')
VAULT = retire.VAULT_START + APP + retire.OLD_VAULT_PAGES + '\n'
LANDING = retire.LANDING_START + retire.LANDING_HEADER + ' { try_files $uri =404; }\n location / { return 404; }\n}\n'
SOURCE = VAULT + '\n' + LANDING


class RetireTests(unittest.TestCase):
    def test_pages_redirect_app_routes_stay_and_landing_revalidates(self):
        changed = retire.candidate(SOURCE)
        vault, landing = changed.split(retire.LANDING_START)
        self.assertIn(APP, vault)
        self.assertNotIn('try_files', vault)
        self.assertIn('return 301 https://parano1d.me$request_uri;', vault)
        self.assertIn(' add_header Cache-Control no-cache always;', landing)

    def test_unknown_or_repeated_change_is_refused(self):
        for source in [retire.candidate(SOURCE), SOURCE.replace(' location ^~ /app/base-submitter/ {', ' location /x {'),
                       SOURCE.replace(retire.LANDING_HEADER, ' add_header Cache-Control x always;\n' + retire.LANDING_HEADER)]:
            with self.assertRaises(ValueError):
                retire.candidate(source)


if __name__ == '__main__':
    unittest.main()
