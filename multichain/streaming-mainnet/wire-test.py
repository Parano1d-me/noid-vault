from pathlib import Path
import base64,json
from solders.transaction import VersionedTransaction
from solders.pubkey import Pubkey
from solders.keypair import Keypair
from solders.hash import Hash
from solders.message import MessageV1,TransactionConfig
from solders.system_program import transfer,TransferParams
p=Path('/root/NOID/reserve-multichain/streaming-mainnet/results/js-wire.json')
d=json.loads(p.read_text());raw=base64.b64decode(d['raw'])
t=VersionedTransaction.from_bytes(raw);t.sanitize();t.verify_and_hash_message()
k=Keypair.from_seed(bytes(32));to=Keypair.from_seed(bytes([1])*32).pubkey()
m=MessageV1.try_compile(k.pubkey(),[transfer(TransferParams(from_pubkey=k.pubkey(),to_pubkey=to,lamports=1000))],Hash.default(),
    TransactionConfig(compute_unit_limit=1400000,loaded_accounts_data_size_limit=2097152,heap_size=262144))
expected=VersionedTransaction(m,[k])
assert raw==bytes(expected), 'Browser v1 bytes differ from official Solders encoder'
assert str(t.signatures[0])==d['signature']
print(json.dumps({'passed':True,'browserWireEqualsSolders':True,'signaturesVerified':True,'bytes':len(raw)}))
