import copy
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('tracker', Path(__file__).parents[1] / 'deposit-tracker/service.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
OWNER = 'o1' + 'q' * 58
SOL = '7cYYWYgR4afQU433zm6kMFnw8RXxSCG9xLyrFUc3jDzs'
OTHER = 'HRfxHjAZZhpj4e4sfEPWivVxEbmfrjFmqvzqkAXo5Cak'


def sol_tx():
    return {'slot': 100, 'blockTime': 110, 'transaction': {'message': {
        'accountKeys': [OTHER, SOL], 'instructions': [{'program': 'system', 'parsed': {
            'type': 'transfer', 'info': {'source': OTHER, 'destination': SOL, 'lamports': 1234}}}]}},
        'meta': {'err': None, 'innerInstructions': [], 'preBalances': [5000, 100], 'postBalances': [3000, 1334],
                 'preTokenBalances': [], 'postTokenBalances': []}}


class Tests(unittest.TestCase):
    def test_base_tracks_only_matching_canonical_usdc_logs_at_600_blocks(self):
        owner, sender = '0x' + 'ab' * 20, '0x' + 'cd' * 20
        canonical = [True]
        calls = []
        def call(url, method, params=()):
            self.assertEqual(url, module.BASE)
            calls.append((method, params))
            if method == 'eth_chainId':
                return '0x2105'
            if method == 'eth_blockNumber':
                return hex(2000)
            if method == 'eth_getLogs':
                self.assertEqual(params[0]['toBlock'], hex(1401))
                self.assertEqual(params[0]['address'], module.USDC_BASE)
                return [dict(address=module.USDC_BASE, removed=False, topics=[module.TRANSFER,
                    '0x' + sender[2:].zfill(64), '0x' + owner[2:].zfill(64)], data=hex(100000),
                    blockNumber=hex(1400), blockHash='0x' + 'aa' * 32, transactionHash='0x' + 'bb' * 32, logIndex='0x1')]
            if method == 'eth_getBlockByNumber':
                return dict(hash='0x' + ('aa' if canonical[0] else 'ff') * 32, timestamp=hex(110))
            self.fail(method)
        with tempfile.TemporaryDirectory() as directory:
            tracker = module.Tracker(str(Path(directory) / 'db.sqlite'), call=call, now=lambda: 100)
            request = dict(mode='current', address=owner)
            tracker.query(request)
            with tracker.db() as db:
                db.execute('UPDATE watches SET cursor=?', (json.dumps(1300),))
            canonical[0] = False
            tracker.tick()
            self.assertEqual(tracker.query(request)['rows'], [])
            self.assertTrue(tracker.query(request)['unavailable'])
            canonical[0] = True
            tracker.tick()
            rows = tracker.query(request)['rows']
            self.assertEqual((rows[0]['asset'], rows[0]['amount']), ('USDC', '100000'))
            self.assertFalse(any('trace' in method or 'send' in method for method, _ in calls))

    def test_native_incoming_excludes_change_and_preserves_each_output(self):
        block = {'header': {'height': 10, 'hash': 'a' * 64, 'timestamp': 110}, 'retained': {'transactions': [
            {'txid': 'b' * 64, 'input_owner': OWNER, 'contract': None,
             'outputs': [{'owner': OWNER, 'native': False, 'amount_micronoid': 900}]},
            {'txid': 'c' * 64, 'input_owner': 'o1' + 'p' * 58, 'contract': None,
             'outputs': [{'owner': OWNER, 'native': False, 'amount_micronoid': 100},
                         {'owner': OWNER, 'native': False, 'amount_micronoid': 200}]}]}}
        rows = module.native_rows(block, OWNER)
        self.assertEqual([r['amount'] for r in rows], ['100', '200'])
        self.assertNotEqual(rows[0]['event'], rows[1]['event'])
        with self.assertRaises(ValueError):
            module.native_rows({'retained': None}, OWNER)

    def test_sol_transfers_require_success_and_actual_credit(self):
        tx = sol_tx()
        rows = module.solana_rows(tx, SOL, 's' * 88)
        self.assertEqual(rows[0]['amount'], '1234')
        tx['meta']['err'] = {'InstructionError': [1, 'Failed']}
        self.assertEqual(module.solana_rows(tx, SOL, 's' * 88), [])
        tx['meta']['err'] = None
        tx['meta']['postBalances'][1] = 100
        with self.assertRaisesRegex(ValueError, 'gap'):
            module.solana_rows(tx, SOL, 's' * 88)

    def test_usdc_new_token_account_deposit_without_counting_rent(self):
        tx = sol_tx()
        tx['transaction']['message'] = {'accountKeys': [OTHER, SOL, 'sender-token', 'receiver-token'], 'instructions': []}
        tx['meta']['innerInstructions'] = [{'index': 0, 'instructions': [{'program': 'spl-token', 'parsed': {
            'type': 'transferChecked', 'info': {'source': 'sender-token', 'destination': 'receiver-token',
            'mint': module.USDC_SOL, 'tokenAmount': {'amount': '500000', 'decimals': 6}}}}]}]
        tx['meta']['postBalances'][1] = tx['meta']['preBalances'][1]
        tx['meta']['preTokenBalances'] = [{'accountIndex': 2, 'owner': OTHER, 'mint': module.USDC_SOL,
                                         'uiTokenAmount': {'decimals': 6, 'amount': '1000000'}}]
        tx['meta']['postTokenBalances'] = [{'accountIndex': 3, 'owner': SOL, 'mint': module.USDC_SOL,
                                          'uiTokenAmount': {'decimals': 6, 'amount': '500000'}}]
        rows = module.solana_rows(tx, SOL, 's' * 88)
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['asset'], rows[0]['amount']), ('USDC', '500000'))

    def test_missing_timestamp_retries_and_unclassified_credits_report_a_gap(self):
        tx = sol_tx()
        tx['blockTime'] = None
        with self.assertRaisesRegex(ValueError, 'time unavailable'):
            module.solana_rows(tx, SOL, 's' * 88)
        tx['blockTime'] = 110
        tx['transaction']['message']['instructions'] = []
        with self.assertRaisesRegex(ValueError, 'tracking gap'):
            module.solana_rows(tx, SOL, 's' * 88)

    def test_store_restart_replay_pagination_and_address_isolation(self):
        with tempfile.TemporaryDirectory() as directory:
            name = str(Path(directory) / 'db.sqlite')
            tracker = module.Tracker(name, now=lambda: 100)
            request = {'mode': 'native', 'address': OWNER}
            self.assertFalse(tracker.query(request)['ready'])
            with tracker.db() as db:
                watch = db.execute('SELECT * FROM watches').fetchone()
            rows = [dict(event=str(i), txid='a' * 64, asset='NOID', amount='1', sender=None, timestamp=110, height=4) for i in range(102)]
            tracker.save(watch, 4, rows)
            tracker.save(watch, 4, rows)
            tracker = module.Tracker(name)
            first = tracker.query(request)
            self.assertEqual(len(first['rows']), 100)
            self.assertTrue(first['more'])
            second = tracker.query(dict(request, after=first['next']))
            self.assertEqual(len(second['rows']), 2)
            self.assertFalse(second['more'])
            self.assertEqual(tracker.query({'mode': 'native', 'address': 'o1' + 'p' * 58})['rows'], [])
            for invalid in [dict(request, endpoint='http://localhost/'), dict(request, after=-1),
                            {'mode': 'native', 'address': 'file:///private'}, {'mode': 'unknown', 'address': OWNER}]:
                with self.assertRaises(ValueError):
                    tracker.query(invalid)

    def test_sol_queue_survives_rpc_failure_without_skipping_or_duplicating(self):
        failed = [True]
        def call(url, method, params=()):
            self.assertEqual(url, module.SOL)
            if method == 'getGenesisHash':
                return '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
            if method == 'getSignaturesForAddress':
                return [] if params[1].get('until') else [{'signature': 's' * 88, 'slot': 100, 'blockTime': 110, 'err': None}]
            if method == 'getTransaction':
                if failed[0]:
                    raise OSError('offline')
                return sol_tx()
            self.fail(method)
        with tempfile.TemporaryDirectory() as directory:
            name = str(Path(directory) / 'db.sqlite')
            tracker = module.Tracker(name, call=call, now=lambda: 100)
            request = dict(mode='solana', address=SOL)
            tracker.query(request)
            tracker.tick()
            self.assertTrue(tracker.query(request)['unavailable'])
            tracker = module.Tracker(name, call=call)
            failed[0] = False
            tracker.tick()
            self.assertEqual(len(tracker.query(request)['rows']), 1)
            tracker.tick()
            self.assertEqual(len(tracker.query(request)['rows']), 1)
            self.assertFalse(tracker.query(request)['unavailable'])


if __name__ == '__main__':
    unittest.main()
