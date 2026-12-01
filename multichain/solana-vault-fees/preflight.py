"""Verify the complete real proof and exact payment in a private VM before spending relay SOL."""
import base64,json,sys,urllib.request
from pathlib import Path
from solders.account import Account
from solders.rent import Rent
from solders.pubkey import Pubkey
from solders.keypair import Keypair
from solders.instruction import Instruction,AccountMeta
from solders.compute_budget import request_heap_frame,set_compute_unit_limit
from solders.transaction import Transaction
from solders.transaction_metadata import FailedTransactionMetadata
from solders.litesvm import LiteSVM
config=json.loads(Path(sys.argv[1]).read_text());directory=Path(sys.argv[2]);j=json.loads((directory/'journal.json').read_text())
groups=json.loads((directory/'instructions.json').read_text())
payer=Keypair.from_json(Path(config['payerKey']).read_text()) if config.get('payerKeyJSON') else Keypair.from_bytes(Path(config['payerKey']).read_bytes())
job=Keypair.from_bytes((directory/'job-key').read_bytes())
assert str(payer.pubkey())==config['relayer']==j['reviewed']['account']
def rpc(method,params):
    body=json.dumps({'chain':config['profile']['chain'],'method':method,'params':params}).encode()
    request=urllib.request.Request('http://127.0.0.1:'+str(config.get('port',8798))+'/api/'+config['profile']['chain']+'/rpc',data=body,headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(request,timeout=45) as response:return json.load(response)
vm=LiteSVM()
vm.add_program_from_file(Pubkey.from_string(config['profile']['program']),Path(config['elf']))
keys=list(dict.fromkeys([k['key'] for group in groups for ins in group for k in ins['keys']]+['SysvarRent111111111111111111111111111111111']))
snapshot=rpc('getMultipleAccounts',[keys,{'encoding':'base64','commitment':'confirmed'}])
for address,a in zip(keys,snapshot['value'],strict=True):
    if not a:continue
    data=base64.b64decode(a['data'][0])
    if address=='SysvarRent111111111111111111111111111111111':vm.set_rent(Rent.from_bytes(data));continue
    # Built-in/SPL programs are supplied by LiteSVM; load only relevant user and mint accounts.
    if a['executable']:continue
    # Solana's u64::MAX rent-exempt sentinel rounds to 2**64 through JSON/JS.
    # Restore that sentinel for the VM; it is not a payment or proof field.
    rent_epoch=min(int(a.get('rentEpoch',0)),2**64-1)
    vm.set_account(Pubkey.from_string(address),Account(a['lamports'],data,Pubkey.from_string(a['owner']),False,rent_epoch))
clock=vm.get_clock();clock.slot=snapshot['context']['slot'];vm.set_clock(clock)
for group in groups:
    instructions=[Instruction(Pubkey.from_string(i['program']),base64.b64decode(i['data']),[AccountMeta(Pubkey.from_string(k['key']),k['sign'],k['write']) for k in i['keys']]) for i in group]
    needs_job=any(k['sign'] and k['key']==str(job.pubkey()) for i in group for k in i['keys'])
    vm.expire_blockhash()
    tx=Transaction.new_signed_with_payer([request_heap_frame(262144),set_compute_unit_limit(1400000),*instructions],payer.pubkey(),[payer,job] if needs_job else [payer],vm.latest_blockhash())
    result=vm.send_transaction(tx)
    if isinstance(result,FailedTransactionMetadata):raise ValueError('Complete proof/payment preflight rejected')
vault=vm.get_account(Pubkey.from_string(j['reviewed']['vault']))
assert int.from_bytes(vault.data[40:48],'little')==int(j['reviewed']['nonce'])+1
assert (vm.get_balance(job.pubkey()) or 0)==0
print(json.dumps({'passed':True,'transactions':len(groups),'queries':64,'bufferClosed':True}))
