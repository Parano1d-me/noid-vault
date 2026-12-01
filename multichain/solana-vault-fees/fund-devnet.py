"""Deposit only test SOL and issuer devnet USDC into the one-wallet test vault."""
import importlib,json,sys,struct
from pathlib import Path
from solders.pubkey import Pubkey
from solders.instruction import Instruction
from solders.system_program import transfer,TransferParams
R=Path(__file__).resolve().parent;sys.path[:0]=[str(R.parent/'tests'),str(R.parent/'buffer-study')]
l=importlib.import_module('sol-devnet-live')
from buffer_rpc import install
install(l)
assert l.rpc('getGenesisHash',[])==l.GENESIS
browser='--browser' in sys.argv
migration='--migration' in sys.argv
l.WORK=R/('migration-devnet' if migration else 'browser-devnet' if browser else 'public-devnet');l.OUT=l.WORK/'funding.json'
l.doc=json.loads(l.OUT.read_text()) if l.OUT.exists() else {'network':'devnet','transactions':{}}
d=json.loads((l.WORK/'public.json').read_text());v=Pubkey.from_string(d['oldVault'] if migration else d['vault'])
units=l.token_quantity(l.ata(l.OWNER,l.USDC))
print(json.dumps({'payerTestUSDCUnits':units,'vaultTestSOLBefore':l.account(v)[0]}),flush=True)
needed=1000 if browser or migration else 3000
if units<needed and 'deposit-USDC' not in l.doc['transactions']:raise RuntimeError('More issuer devnet USDC needed for tests')
l.send('deposit-SOL',[transfer(TransferParams(from_pubkey=l.OWNER,to_pubkey=v,lamports=20000000))])
l.send('deposit-USDC',[l.associated_ix(v,l.USDC),Instruction(l.TOKEN,b'\x0c'+struct.pack('<QB',needed,6),[l.meta(l.ata(l.OWNER,l.USDC),True),l.meta(l.USDC),l.meta(l.ata(v,l.USDC),True),l.meta(l.OWNER,False,True)])])
print(json.dumps({'network':'devnet','vault':str(v),'vaultSOL':l.account(v)[0],'vaultUSDCUnits':l.token_quantity(l.ata(v,l.USDC)),'deposits':l.doc['transactions']}),flush=True)
