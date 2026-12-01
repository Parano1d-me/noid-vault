import importlib.util
import unittest
from pathlib import Path

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('landing_deploy', here / 'deploy-landing.py')
landing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(landing)
tool = landing.website_tool(here.parent / 'website-info')

VAULT = '''server {
 listen 443 ssl; server_name vault.parano1d.me;
 auth_basic "Private reserve prototype"; auth_basic_user_file /etc/nginx/noid-reserve.htpasswd;
 location ^~ /app/base-submitter/ { auth_basic off; proxy_pass http://127.0.0.1:8792; }
}
'''
LANDING = '''server {
 listen 443 ssl;
 server_name parano1d.me;
 ssl_certificate /etc/letsencrypt/live/parano1d.me/fullchain.pem;
 ssl_certificate_key /etc/letsencrypt/live/parano1d.me/privkey.pem;
 root /var/www/noid-vault-landing;
 location / { try_files $uri $uri/ =404; }
}
'''
WWW = '''
server {
 listen 443 ssl;
 server_name www.parano1d.me;
 return 308 https://parano1d.me$request_uri;
}
'''
SOURCE = VAULT + '\n' + LANDING + WWW


class LandingTests(unittest.TestCase):
    def test_only_the_landing_block_changes_and_it_runs_no_script(self):
        changed = landing.candidate(SOURCE, tool)
        self.assertTrue(changed.startswith(VAULT))
        self.assertTrue(changed.endswith(WWW))
        self.assertIn(' root /var/www/noid-landing/current;', changed)
        self.assertIn("script-src 'none'", changed)
        self.assertIn(tool.CSP, changed)
        for name in tool.FILES:
            self.assertIn(' location = /' + name + ' { try_files $uri =404; }', changed)
        landing_part = changed.split('server_name parano1d.me;')[1].split('server_name www.parano1d.me;')[0]
        self.assertNotIn('auth_basic', landing_part)
        self.assertIn(' location / { return 404; }', landing_part)

    def test_unknown_or_repeated_change_is_refused(self):
        for source in [SOURCE.replace('root /var/www/noid-vault-landing;', 'root /elsewhere;'),
                       SOURCE.replace(' location / { try_files $uri $uri/ =404; }', ' location / { proxy_pass http://x; }'),
                       landing.candidate(SOURCE, tool), VAULT]:
            with self.assertRaises(ValueError):
                landing.candidate(source, tool)

    def test_update_changes_only_the_served_file_list(self):
        old_names = sorted(tool.FILES - {'vault-logo.png'})
        live = landing.candidate(SOURCE, tool).replace(
            '\n'.join(landing.static_lines(tool.FILES)), '\n'.join(landing.static_lines(old_names))).replace(
            ' add_header Referrer-Policy no-referrer always;\n', ' add_header Referrer-Policy no-referrer always;\n add_header Cache-Control no-cache always;\n')
        self.assertNotIn('/vault-logo.png', live)
        changed = landing.update_candidate(live, tool, old_names)
        self.assertIn(' location = /vault-logo.png { try_files $uri =404; }', changed)
        self.assertEqual(changed.replace(' location = /vault-logo.png { try_files $uri =404; }\n', ''), live)
        for source, names in [(live, sorted(tool.FILES)), (SOURCE, old_names),
                              (live.replace(' add_header Cache-Control no-cache always;\n', ''), old_names)]:
            with self.assertRaises(ValueError):
                landing.update_candidate(source, tool, names)

    def test_needs_the_owners_approval_of_this_exact_release(self):
        good = {'version': 1, 'ownerConfirmed': True, 'change': 'landing page design', 'websiteManifestSha256': 'b' * 64,
                'ownerWords': 'Yes, landing too', 'approvedAt': '2026-11-16T04:03:35Z'}
        landing.approval_guard(good, 'b' * 64)
        for field, value in [('ownerConfirmed', False), ('change', 'website design update'), ('websiteManifestSha256', 'c' * 64),
                             ('ownerWords', ''), ('approvedAt', None)]:
            with self.assertRaises(ValueError):
                landing.approval_guard({**good, field: value}, 'b' * 64)


if __name__ == '__main__':
    unittest.main()
