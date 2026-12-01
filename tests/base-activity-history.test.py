import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'multichain' / 'phone'))
import activity_history as history

VAULT = '0x' + '11' * 20
GAS = '0x' + '22' * 20
OTHER = '0x' + '33' * 20
TOPIC = lambda address: '0x' + address[2:].zfill(64)

class ActivityHistoryTest(unittest.TestCase):
    def test_zero_value_incoming_gas_account_interaction(self):
        block={'header':{'number':1,'timestamp':1},'traces':[],'logs':[],
               'transactions':[{'transactionIndex':1,'hash':'0x'+'01'*32,'status':1,
                                'from':OTHER,'to':GAS,'value':'0x0'}]}
        self.assertEqual([r['mode'] for r in history.base_rows(block,VAULT,GAS)],['gas_transaction'])

    def test_selfdestruct_eth_transfers(self):
        block={'header':{'number':1,'timestamp':1},
               'transactions':[{'transactionIndex':1,'hash':'0x'+'01'*32,'status':1}],
               'logs':[],'traces':[{'transactionIndex':1,'traceAddress':[1],'type':'suicide',
                         'action':{'refundAddress':GAS,'balance':'0x40'}}]}
        self.assertEqual([(r['mode'],r['amount']) for r in history.base_rows(block,VAULT,GAS)], [('gas_received','64')])

    def test_legacy_outgoing_payment_and_v3_event_do_not_duplicate(self):
        trace = lambda idx: {'transactionIndex':idx,'type':'call','traceAddress':[0],
                             'action':{'callType':'call','from':VAULT,'to':OTHER,'value':'0x10'}}
        block = {'header':{'number':1,'timestamp':1},
                 'transactions':[{'transactionIndex':i,'hash':'0x'+f'{i:064x}','status':1} for i in (1,2)],
                 'traces':[trace(1),trace(2)],
                 'logs':[{'transactionIndex':2,'logIndex':1,'address':VAULT,
                          'topics':[history.WITHDRAWN,TOPIC(OTHER),TOPIC(history.ZERO),TOPIC(OTHER)],'data':'0x10'}]}
        rows = history.base_rows(block,VAULT)
        self.assertEqual(len(rows),2)
        self.assertTrue(all(r['mode']=='withdraw' and r['amount']=='16' for r in rows))

    def test_reconstructs_vault_and_gas_events_and_excludes_reverted_calls(self):
        block = {
            'header': {'number': 8, 'timestamp': 100},
            'transactions': [
                {'transactionIndex': i, 'hash': '0x' + f'{i:064x}', 'status': 0 if i == 5 else 1,
                 'from': GAS if i in (3, 5) else OTHER, 'to': OTHER, 'value': '0x64' if i == 3 else '0x0'}
                for i in range(6)],
            'traces': [
                {'transactionIndex': 0, 'type': 'call', 'traceAddress': [], 'action': {'callType':'call','to':VAULT,'from':OTHER,'value':'0x10'}},
                {'transactionIndex': 1, 'type': 'call', 'traceAddress': [], 'action': {'callType':'call','to':GAS,'from':OTHER,'value':'0x20'}},
                {'transactionIndex': 5, 'type': 'call', 'traceAddress': [], 'action': {'callType':'call','to':VAULT,'from':OTHER,'value':'0x30'}},
            ],
            'logs': [
                {'transactionIndex': 0,'logIndex':0,'address':history.USDC,'topics':[history.TRANSFER, TOPIC(OTHER), TOPIC(VAULT)],'data':'0x04'},
                {'transactionIndex': 2,'logIndex':1,'address':VAULT,'topics':[history.WITHDRAWN, TOPIC(OTHER), TOPIC(history.USDC), TOPIC(OTHER)],'data':'0x05'},
                {'transactionIndex': 4,'logIndex':2,'address':history.USDC,'topics':[history.TRANSFER, TOPIC(OTHER), TOPIC(GAS)],'data':'0x06'},
            ]}
        rows = history.base_rows(block,VAULT,GAS)
        self.assertEqual([(r['mode'],r['asset'],r['amount']) for r in rows], [
            ('deposit','ETH','16'),('gas_received','ETH','32'),('deposit','USDC','4'),
            ('withdraw','USDC','5'),('gas_received','USDC','6'),('gas_sent','ETH','100'),
            ('gas_transaction','ETH',None)])
        self.assertTrue(rows[-1]['failed'])
        self.assertTrue(rows[3]['indexed'])

    def test_query_filters_and_pagination(self):
        class Response:
            status_code = 200
            def raise_for_status(self): pass
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def iter_lines(self):
                yield b'{"header":{"number":120000,"timestamp":1},"transactions":[],"traces":[],"logs":[]}'
        with patch.object(history.requests,'post',return_value=Response()) as post:
            result = history.base_history(VAULT,120000,GAS)
        self.assertEqual((result['fromBlock'],result['toBlock'],result['next']),(90001,120000,90000))
        query = post.call_args.kwargs['json']
        self.assertEqual(query['transactions'],[{'from':[GAS]},{'to':[GAS]}])
        self.assertTrue(any(item.get('topic0') == [history.WITHDRAWN] for item in query['logs']))
        self.assertTrue(any(item.get('callTo') == [GAS] for item in query['traces']))
        with self.assertRaises(ValueError): history.base_history(VAULT,1,'invalid')

if __name__ == '__main__': unittest.main()
