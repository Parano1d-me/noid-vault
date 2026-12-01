"""Acquire a few units of the issuer's devnet USDC with test SOL for staging."""
import base64,hashlib,json,os,struct,time
from pathlib import Path
from urllib.request import Request,urlopen
from solders.hash import Hash
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.instruction import AccountMeta,Instruction
from solders.transaction import Transaction
from solders.system_program import create_account,CreateAccountParams,ID
from solders.compute_budget import set_compute_unit_limit
os.umask(0o077)
def pub(s):return Pubkey.from_string(s)
def meta(key,w=False,s=False):return AccountMeta(key,s,w)
def rpc(method,params):
    q=Request('https://api.devnet.solana.com',data=json.dumps(dict(method=method,params=params,id=1,jsonrpc='2.0')).encode(),headers={'Content-Type':'application/json','User-Agent':'NOID-devnet'})
    with urlopen(q,timeout=12) as r:body=json.load(r)
    if 'error' in body:raise RuntimeError(str(body['error']))
    return body['result']
root=Path(__file__).resolve().parents[1]
file=root/'evidence/sol-devnet-usdc-acquisition.json'
payer=Keypair.from_bytes(Path('/root/NOID/multichain-test-keys/devnet-sol-relay').read_bytes())
owner=payer.pubkey()
assert str(owner)=='3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v'
assert rpc('getGenesisHash',[])=='EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
token=pub('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
associated=pub('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
mint=pub('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU')
wrapped=pub('So11111111111111111111111111111111111111112')
dst=Pubkey.find_program_address([bytes(owner),bytes(token),bytes(mint)],associated)[0]
def quantity():
    v=rpc('getAccountInfo',[str(dst),{'encoding':'base64','commitment':'confirmed'}])['value']
    if not v:return 0
    assert v['owner']==str(token)
    data=base64.b64decode(v['data'][0])
    assert data[:64]==bytes(mint)+bytes(owner)
    return int.from_bytes(data[64:72],'little')
before=quantity()
if file.exists():
    previous=json.loads(file.read_text())
    row=rpc('getSignatureStatuses',[[previous['signature']],{'searchTransactionHistory':True}])['value'][0]
    if not row or row['err'] or row['confirmationStatus'] not in ('confirmed','finalized'):
        raise RuntimeError('Previous acquisition requires reconciliation: '+previous['signature'])
    print('Existing confirmed acquisition:',previous['signature'])
    raise SystemExit(0)
if before>=10000:print('Test USDC already funded:',before);raise SystemExit(0)
program=pub('DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb')
pool=pub('FeRts7d5DfXKXq1hGMkeiGEHayDdjsmSyJ41rHVcKo8t')
authority=pub('CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq')
config=pub('5Gt9qrPJ6FVe9VHtwF2W2JrFR6p9jmx4DxBkgfPdaApk')
srcpool=pub('4qkXenqkyjWo5MozQvQSBWMa7xoSQtojcy5Z7FkJfKzm')
dstpool=pub('yuy43wAJF4LKQqS5G28ckHAXbeNYBgaaBqDdhrZgd3i')
observation=pub('349AquiFdZDhnMNUNHepximG5JDsyskb5TKkifmMajYe')
pooldata=rpc('getMultipleAccounts',[[str(x) for x in [pool,srcpool,dstpool]],{'encoding':'base64'}])['value']
assert pooldata[0]['owner']==str(program)
for v,m in zip(pooldata[1:],[wrapped,mint]):
    assert v['owner']==str(token) and base64.b64decode(v['data'][0])[:64]==bytes(m)+bytes(authority)
temp=Keypair()
w=temp.pubkey()
amount=12000000
minimum=10000
rent=rpc('getMinimumBalanceForRentExemption',[165])
ix=[set_compute_unit_limit(300000),Instruction(associated,b'\1',[meta(owner,True,True),meta(dst,True),meta(owner),meta(mint),meta(ID),meta(token)]),
    create_account(CreateAccountParams(from_pubkey=owner,to_pubkey=w,space=165,lamports=rent+amount,owner=token)),
    Instruction(token,b'\x12'+bytes(owner),[meta(w,True),meta(wrapped)]),
    Instruction(program,hashlib.sha256(b'global:swap_base_input').digest()[:8]+struct.pack('<QQ',amount,minimum),
      [meta(owner,False,True),meta(authority),meta(config),meta(pool,True),meta(w,True),meta(dst,True),
       meta(srcpool,True),meta(dstpool,True),meta(token),meta(token),meta(wrapped),meta(mint),meta(observation,True)]),
    Instruction(token,b'\x09',[meta(w,True),meta(owner,True),meta(owner,False,True)])]
h=rpc('getLatestBlockhash',[{'commitment':'confirmed'}])['value']['blockhash']
tx=Transaction.new_signed_with_payer(ix,owner,[payer,temp],Hash.from_string(h))
encoded=base64.b64encode(bytes(tx)).decode()
res=rpc('simulateTransaction',[encoded,{'sigVerify':True,'encoding':'base64','commitment':'confirmed','accounts':{'addresses':[str(dst)],'encoding':'base64'}}])['value']
assert res['err'] is None,str(res['err'])+str(res['logs'][-5:])
sim=base64.b64decode(res['accounts'][0]['data'][0])
assert sim[:64]==bytes(mint)+bytes(owner) and int.from_bytes(sim[64:72],'little')>=before+minimum
sig=str(tx.signatures[0])
record=dict(network='Solana devnet',payer=str(owner),pool=str(pool),mint=str(mint),testLamportsIn=amount,minTokenUnitsOut=minimum,signature=sig)
file.write_text(json.dumps(record,indent=2)+'\n')
assert rpc('sendTransaction',[encoded,{'encoding':'base64','skipPreflight':False,'preflightCommitment':'confirmed'}])==sig
for _ in range(100):
    row=rpc('getSignatureStatuses',[[sig]])['value'][0]
    if row and row['err']:raise RuntimeError(str(row['err']))
    if row and row['confirmationStatus'] in ('confirmed','finalized'):break
    time.sleep(.6)
else:raise TimeoutError(sig)
record.update(confirmed=True,receivedUnits=quantity()-before)
assert record['receivedUnits']>=minimum
file.write_text(json.dumps(record,indent=2)+'\n')
print(json.dumps(record))
