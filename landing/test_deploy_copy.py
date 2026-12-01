import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('landing_copy', Path(__file__).with_name('deploy-copy.py'))
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class CopyTests(unittest.TestCase):
    def test_exact_two_replacements_preserve_all_other_bytes(self):
        new = Path(__file__).with_name('index.html').read_bytes()
        old = new
        for before, after in deploy.CHANGES:
            self.assertEqual(old.count(after), 1)
            old = old.replace(after, before)
        self.assertEqual(deploy.correction(old), new)
        manifest = json.loads(Path(__file__).with_name('copy-manifest.json').read_bytes())
        self.assertEqual(deploy.sha(old), manifest['beforeIndexSha256'])
        self.assertEqual(deploy.sha(new), manifest['afterIndexSha256'])
        with self.assertRaises(ValueError):
            deploy.correction(new)

    def test_unknown_source_is_rejected(self):
        with self.assertRaises(ValueError):
            deploy.correction(b'another landing page')

    def test_real_shared_guard_rejects_missing_owner_and_different_app(self):
        bundle = Path(__file__).resolve().parent
        website = bundle.parent / 'website-info'
        manifest = json.loads((bundle / 'copy-manifest.json').read_bytes())
        with self.assertRaisesRegex(ValueError, 'frozen tested app'):
            deploy.gate(website, {}, 'a' * 40, manifest)
        with self.assertRaisesRegex(ValueError, 'Owner acceptance'):
            deploy.gate(website, {}, manifest['appReleaseCommit'], manifest)

    def test_failed_owner_gate_cannot_touch_landing(self):
        with tempfile.TemporaryDirectory() as temporary:
            acceptance = Path(temporary) / 'acceptance.json'
            acceptance.write_text('{}')
            with patch.object(deploy, 'bundle_check', return_value=({}, b'new')), \
                 patch.object(deploy, 'gate', side_effect=ValueError('owner acceptance missing')), \
                 patch.object(deploy, 'source_check') as source, patch.object(deploy, 'atomic_index') as atomic:
                with self.assertRaisesRegex(ValueError, 'owner acceptance'):
                    deploy.activate(Path(temporary), Path(temporary), acceptance, 'a' * 40)
                source.assert_not_called()
                atomic.assert_not_called()

    def test_failed_public_check_restores_previous_index(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            (base / 'acceptance.json').write_text('{}')
            (base / 'copy-manifest.json').write_text('{}')
            with patch.multiple(deploy, BACKUPS=base / 'backups'), \
                 patch.object(deploy, 'bundle_check', return_value=({}, b'new')), \
                 patch.object(deploy, 'gate'), patch.object(deploy, 'source_check', return_value=b'old'), \
                 patch.object(deploy, 'unchanged_assets'), patch.object(deploy, 'atomic_index') as atomic, \
                 patch.object(deploy, 'public_check', side_effect=RuntimeError('synthetic mismatch')):
                with self.assertRaisesRegex(RuntimeError, 'previous copy restored'):
                    deploy.activate(base, base, base / 'acceptance.json', 'a' * 40)
                self.assertEqual([call.args[0] for call in atomic.call_args_list], [b'new', b'old'])
                self.assertEqual(next((base / 'backups').glob('*/index.html')).read_bytes(), b'old')


if __name__ == '__main__':
    unittest.main()
