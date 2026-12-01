"""Read-only check that the public Base indexer returns actual account activity."""
import collections
import sys
from pathlib import Path
import requests

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'multichain'/'phone'))
import activity_history as history

head=requests.get(history.PORTAL+'/head',timeout=10).json()['number']
block=requests.post('https://mainnet.base.org',json={'jsonrpc':'2.0','id':1,
    'method':'eth_getBlockByNumber','params':[hex(head-20),True]},timeout=20).json()['result']
tx=next(t for t in block['transactions'] if t['from'] and t['type'] != '0x7e')
result=history.base_history('0x'+'a'*40,head-20,tx['from'])
assert any(r['signature'].lower()==tx['hash'].lower() and r['mode'] in ('gas_sent','gas_transaction') for r in result['rows'])
print('PASS: live Base indexer reconstructs a public account transaction',dict(collections.Counter(r['mode'] for r in result['rows'])))
