import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('website_deploy', Path(__file__).with_name('deploy.py'))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

API = ''' location ^~ /app/native-mainnet/ {
  auth_basic off;
  proxy_pass http://127.0.0.1:8794/;
 }
 location ^~ /api/holder/ { proxy_pass http://127.0.0.1:8785; }
 location ^~ /app/base-submitter/ { auth_basic off; proxy_pass http://127.0.0.1:8792; }
 location ^~ /app/solana-mainnet/ { auth_basic off; proxy_pass http://127.0.0.1:8790; }
'''
SOURCE = '''# Existing unrelated server and shared rate-limit declarations stay unchanged.
server {
 listen 443 ssl; server_name vault.parano1d.me;
 auth_basic "Private reserve prototype"; auth_basic_user_file /etc/nginx/noid-reserve.htpasswd;
 root /var/www/noid-reserve-mainnets/current;
 add_header Content-Security-Policy "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'" always;
 location ~ ^/wallet/?$ { return 302 /?network=base-mainnet; }
''' + API + ''' location ~ ^/(classic|next|preview-base|preview-main)(/index\\.html|/)?$ {
  if ($request_method !~ ^(GET|HEAD)$) { return 410; }
  return 302 /wallet-moved.html;
 }
 location ~ ^/(classic|next|preview[^/]*|api)(/|$) { return 410; }
 location = / { try_files /index.html =404; }
 location / { try_files $uri =404; }
}

server {
 listen 443 ssl; server_name parano1d.me;
 root /var/www/noid-vault-landing;
 location / { try_files $uri $uri/ =404; }
}
'''


class DeploymentTests(unittest.TestCase):
    def test_transform_preserves_auth_api_and_other_hosts(self):
        changed = deploy.candidate(SOURCE)
        self.assertIn(API, changed)
        self.assertIn(' auth_basic "Private reserve prototype"; auth_basic_user_file /etc/nginx/noid-reserve.htpasswd;', changed)
        self.assertEqual(changed.split('server_name parano1d.me;')[1], SOURCE.split('server_name parano1d.me;')[1])
        self.assertIn(deploy.CSP, changed)
        self.assertNotIn('wasm-unsafe-eval', changed)
        self.assertNotIn('wallet-moved.html', changed)
        self.assertIn(' location / { return 404; }', changed)
        self.assertIn('location = /wiki.html { return 302 /guide.html; }', changed)
        self.assertIn('location ~ ^/api(/|$) { return 410; }', changed)
        for name in deploy.FILES:
            self.assertIn('location = /' + name + ' { try_files $uri =404; }', changed)

    def test_unknown_config_and_repeated_activation_fail_closed(self):
        for source in [SOURCE.replace(' auth_basic "Private reserve prototype";', ' auth_basic off;'),
                       SOURCE.replace('root /var/www/noid-reserve-mainnets/current;', 'root /elsewhere;'),
                       SOURCE.replace('location / { try_files $uri =404; }', 'location / { proxy_pass http://other; }'),
                       deploy.candidate(SOURCE)]:
            with self.assertRaises(ValueError):
                deploy.candidate(source)

    def evidence(self):
        return {'version': 1, 'ownerConfirmed': True, 'prerequisitesReviewed': True,
                'appCommit': 'a' * 40, 'websiteManifestSha256': 'b' * 64,
                'nativePayment': {'txid': 'c' * 64, 'confirmations': 2,
                                  'verifiedExact': True, 'network': 'NOID mainnet'}}

    def test_acceptance_matches_exact_release_and_owner_payment(self):
        deploy.acceptance_guard(self.evidence(), 'a' * 40, 'b' * 64)
        for field, value in [('ownerConfirmed', False), ('ownerConfirmed', 'true'),
                             ('prerequisitesReviewed', False), ('appCommit', 'd' * 40),
                             ('websiteManifestSha256', 'd' * 64)]:
            evidence = self.evidence()
            evidence[field] = value
            with self.assertRaises(ValueError):
                deploy.acceptance_guard(evidence, 'a' * 40, 'b' * 64)
        for field, value in [('txid', 'pending'), ('confirmations', 1), ('confirmations', True),
                             ('verifiedExact', False), ('network', 'testnet')]:
            evidence = self.evidence()
            evidence['nativePayment'][field] = value
            with self.assertRaises(ValueError):
                deploy.acceptance_guard(evidence, 'a' * 40, 'b' * 64)
        with self.assertRaises(ValueError):
            deploy.acceptance_guard({}, 'a' * 40, 'b' * 64)
        with self.assertRaises(ValueError):
            deploy.acceptance_guard(self.evidence(), 'short', 'b' * 64)

    def bundle(self, base):
        bundle = base / 'bundle'
        (bundle / 'dist').mkdir(parents=True)
        rows = []
        for name in sorted(deploy.FILES):
            data = ('synthetic ' + name).encode()
            (bundle / 'dist' / name).write_bytes(data)
            rows.append({'path': name, 'bytes': len(data), 'sha256': deploy.sha(data)})
        (bundle / 'artifact-manifest.json').write_text(json.dumps({'version': 1, 'files': rows}))
        return bundle

    def test_staging_is_idempotent_and_never_changes_current_or_nginx(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            bundle = self.bundle(base)
            public = base / 'public'
            public.mkdir()
            (public / 'current').write_text('existing pointer untouched')
            config = base / 'nginx.conf'
            config.write_bytes(SOURCE.encode())
            with patch.multiple(deploy, ROOT=public, CURRENT=public / 'current', CONFIG=config):
                target, manifest, _ = deploy.stage(bundle)
                self.assertEqual(target, deploy.stage(bundle)[0])
                self.assertEqual(target.name, 'release.info-' + deploy.sha(manifest))
                self.assertEqual({p.name for p in target.iterdir()}, deploy.FILES)
                self.assertEqual(config.read_text(), SOURCE)
                self.assertEqual((public / 'current').read_text(), 'existing pointer untouched')

    def test_artifact_change_extra_file_and_bad_manifest_are_rejected(self):
        for mode in ['changed', 'extra', 'manifest']:
            with tempfile.TemporaryDirectory() as temporary:
                bundle = self.bundle(Path(temporary))
                if mode == 'changed':
                    (bundle / 'dist' / 'index.html').write_text('changed')
                elif mode == 'extra':
                    (bundle / 'dist' / 'wallet.js').write_text('unexpected')
                else:
                    data = json.loads((bundle / 'artifact-manifest.json').read_text())
                    data['files'][0]['path'] = '../outside'
                    (bundle / 'artifact-manifest.json').write_text(json.dumps(data))
                with self.assertRaises(ValueError):
                    deploy.load_artifact(bundle)

    def test_missing_owner_acceptance_cannot_reach_staging(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            bundle = self.bundle(base)
            evidence = base / 'acceptance.json'
            evidence.write_text('{}')
            with patch.object(deploy, 'stage') as stage:
                with self.assertRaises(ValueError):
                    deploy.activate(bundle, evidence, 'a' * 40, 'b' * 64)
                stage.assert_not_called()

    def test_failed_live_check_restores_config_and_symlink_and_keeps_evidence(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            bundle = self.bundle(base)
            config = base / 'nginx.conf'
            config.write_bytes(SOURCE.encode())
            manifest, rows = deploy.load_artifact(bundle)
            evidence = self.evidence()
            evidence['websiteManifestSha256'] = deploy.sha(manifest)
            acceptance = base / 'acceptance.json'
            acceptance.write_text(json.dumps(evidence))
            old_target, target = base / 'old', base / 'new'
            old_target.mkdir()
            target.mkdir()
            current = Mock()
            current.is_symlink.return_value = True
            with patch.multiple(deploy, CONFIG=config, CURRENT=current, BACKUPS=base / 'backups'), \
                 patch.object(deploy, 'contained', return_value=old_target), \
                 patch.object(deploy, 'stage', return_value=(target, manifest, rows)), \
                 patch.object(deploy, 'atomic_link') as link, \
                 patch.object(deploy, 'run') as run, \
                 patch.object(deploy, 'check_live', side_effect=RuntimeError('synthetic mismatch')), \
                 patch.object(deploy.time, 'sleep'), \
                 patch.dict(deploy.os.environ, {'WEBSITE_READ_USER': 'synthetic', 'WEBSITE_READ_PASSWORD': 'synthetic'}):
                with self.assertRaisesRegex(RuntimeError, 'previous website and nginx restored'):
                    deploy.activate(bundle, acceptance, 'a' * 40, deploy.sha(config.read_bytes()))
                self.assertEqual(config.read_text(), SOURCE)
                self.assertEqual([call.args[0] for call in link.call_args_list], [target, old_target])
                self.assertEqual(run.call_args_list[-1].args, ('systemctl', 'reload', 'nginx'))
                saved = list((base / 'backups').glob('*/acceptance.json'))
                self.assertEqual(len(saved), 1)
                self.assertEqual(saved[0].read_bytes(), acceptance.read_bytes())


    # ----- update of an already information-only site (design release, 16 November 2026) -----
    def live(self):
        """The vault server as the first information site left it."""
        with patch.multiple(deploy, FILES=deploy.PREVIOUS_FILES, CSP=deploy.PREVIOUS_CSP):
            return deploy.candidate(SOURCE)

    def approval(self, manifest_hash='b' * 64):
        return {'version': 1, 'ownerConfirmed': True, 'change': 'website design update',
                'websiteManifestSha256': manifest_hash, 'ownerWords': 'Yes, go live',
                'approvedAt': '2026-11-16T03:40:59Z'}

    def test_update_changes_only_file_list_and_font_rule(self):
        live = self.live()
        changed = deploy.update_candidate(live)
        self.assertIn(API, changed)
        self.assertIn(' auth_basic "Private reserve prototype"; auth_basic_user_file /etc/nginx/noid-reserve.htpasswd;', changed)
        self.assertEqual(changed.split('server_name parano1d.me;')[1], SOURCE.split('server_name parano1d.me;')[1])
        self.assertIn(deploy.CSP, changed)
        self.assertNotIn(deploy.PREVIOUS_CSP, changed)
        self.assertIn("font-src 'self'", changed)
        for name in deploy.FILES:
            self.assertIn('location = /' + name + ' { try_files $uri =404; }', changed)
        self.assertEqual(changed.count(' location / { return 404; }'), 1)
        self.assertIn('location = /wiki.html { return 302 /guide.html; }', changed)
        # Nothing else moved: removing the new lines and the CSP difference gives back the live file.
        back = changed.replace(deploy.static_block(deploy.FILES), deploy.static_block(deploy.PREVIOUS_FILES)).replace(deploy.CSP, deploy.PREVIOUS_CSP)
        self.assertEqual(back, live)

    def test_update_refuses_anything_but_the_reviewed_live_site(self):
        live = self.live()
        for source in [SOURCE, deploy.update_candidate(live),
                       live.replace(' auth_basic "Private reserve prototype";', ' auth_basic off;'),
                       live.replace('location = /style.css { try_files $uri =404; }', 'location = /style.css { proxy_pass http://other; }'),
                       live.replace(deploy.PREVIOUS_CSP, deploy.PREVIOUS_CSP.replace("script-src 'none'", "script-src 'self'"))]:
            with self.assertRaises(ValueError):
                deploy.update_candidate(source)

    def test_update_needs_the_owners_approval_of_this_exact_release(self):
        deploy.update_guard(self.approval(), 'b' * 64)
        for field, value in [('ownerConfirmed', False), ('ownerConfirmed', 'true'), ('change', 'anything'),
                             ('websiteManifestSha256', 'd' * 64), ('ownerWords', ' '), ('ownerWords', None), ('approvedAt', '')]:
            approval = self.approval()
            approval[field] = value
            with self.assertRaises(ValueError):
                deploy.update_guard(approval, 'b' * 64)
        with self.assertRaises(ValueError):
            deploy.update_guard({}, 'b' * 64)

    def test_failed_update_check_restores_config_and_symlink(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            bundle = self.bundle(base)
            config = base / 'nginx.conf'
            config.write_bytes(self.live().encode())
            manifest, rows = deploy.load_artifact(bundle)
            approval = base / 'approval.json'
            approval.write_text(json.dumps(self.approval(deploy.sha(manifest))))
            old_target, target = base / 'old', base / 'new'
            old_target.mkdir()
            target.mkdir()
            current = Mock()
            current.is_symlink.return_value = True
            before = config.read_bytes()
            with patch.multiple(deploy, CONFIG=config, CURRENT=current, BACKUPS=base / 'backups'), \
                 patch.object(deploy, 'contained', return_value=old_target), \
                 patch.object(deploy, 'stage', return_value=(target, manifest, rows)), \
                 patch.object(deploy, 'atomic_link') as link, \
                 patch.object(deploy, 'run') as run, \
                 patch.object(deploy, 'check_update_local', side_effect=RuntimeError('synthetic mismatch')), \
                 patch.object(deploy.time, 'sleep'), \
                 patch.dict(deploy.os.environ, {}, clear=True):
                with self.assertRaisesRegex(RuntimeError, 'previous website and nginx restored'):
                    deploy.update(bundle, approval, deploy.sha(before))
                self.assertEqual(config.read_bytes(), before)
                self.assertEqual([call.args[0] for call in link.call_args_list], [target, old_target])
                self.assertEqual(run.call_args_list[-1].args, ('systemctl', 'reload', 'nginx'))
                self.assertEqual(len(list((base / 'backups').glob('*/approval.json'))), 1)

    def test_update_refuses_changed_nginx_before_touching_anything(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            bundle = self.bundle(base)
            config = base / 'nginx.conf'
            config.write_bytes(self.live().encode())
            manifest, _ = deploy.load_artifact(bundle)
            approval = base / 'approval.json'
            approval.write_text(json.dumps(self.approval(deploy.sha(manifest))))
            with patch.multiple(deploy, CONFIG=config), patch.object(deploy, 'stage') as stage:
                with self.assertRaisesRegex(ValueError, 'Nginx changed'):
                    deploy.update(bundle, approval, 'e' * 64)
                stage.assert_not_called()


if __name__ == '__main__':
    unittest.main()
