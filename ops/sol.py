"""Operate the pinned Solana mainnet reserve. stdin contains public inputs."""
import base64, hashlib, json, os, struct, sys, time, urllib.error, urllib.request
from pathlib import Path
from Crypto.Hash import keccak
from solders.hash import Hash
from solders.instruction import Instruction, AccountMeta
from solders.keypair import Keypair
from solders.message import MessageV1, TransactionConfig
from solders.pubkey import Pubkey
from solders.transaction import VersionedTransaction
from solders.system_program import ID, TransferParams, CreateAccountParams, transfer, create_account
from sol_frames import withdrawal_frames

root=Path('/root/NOID')
up=root/'source-mainnet/experiments/native-vault'
sys.path.insert(0,str(up))
from tpu_bridge import DirectTpu
devnet=os.environ.get('RESERVE_SOLANA_DEVNET')=='1'
if devnet:
    elf=up/'results/solana-devnet/optimized-native-vault-v1.so'
    pid=Pubkey.from_string('FB9ytgt5LKnfPFDUHjy2Ebyup4pHvnqiWjoeJPz9iPeG')
    genesis='EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
    endpoint='https://api.devnet.solana.com'
    payer_file=root/'test-keys/funder.json'
    binary=root/'source/experiments/native-vault/.build/cargo/release/parano1dx-devnet-tpu-relay'
    profile=root/'reserve-devnet/ops/sol-rpc.json'
else:
    elf=up/'.build/mainnet-sbf/parano1dx_vault_solana.so'
    pid=Pubkey.from_string('AAShbSii66RcXpMAHMXLmBHuEBdeRkKSfEDFp8ihrHsf')
    genesis='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
    endpoint='https://api.mainnet-beta.solana.com'
    payer_file=root/'reserve-wallet/keys/sol-main-fee'
    binary=up/'.build/relay/release/parano1dx-devnet-tpu-relay'
    profile=root/'reserve-mainnet/ops/sol-rpc.json'
payer=Keypair.from_bytes(bytes(json.loads(payer_file.read_text())))
owner=payer.pubkey()
data=json.load(sys.stdin)
if data.get('chain')!=('sol-devnet' if devnet else 'sol'):raise ValueError('Intent and configured cluster differ')
commit=bytes.fromhex(data['commitment'])
vault=Pubkey.find_program_address([b'Parano1dX-vault',commit],pid)[0]
def rpc(method,args):
    body=json.dumps(dict(jsonrpc='2.0',id=1,method=method,params=args)).encode()
    req=urllib.request.Request(endpoint,data=body,headers={'Content-Type':'application/json'})
    for retry in range(8):
        try:
            with urllib.request.urlopen(req,timeout=20) as res: obj=json.load(res)
            if 'error' in obj: raise ValueError(str(obj['error']))
            return obj['result']
        except urllib.error.HTTPError as exc:
            if exc.code not in (429,500,502,503,504) or retry==7:raise
            delay=int(exc.headers.get('Retry-After','0'))
            time.sleep(max(delay,min(2**retry,16),10 if exc.code==429 else 1))
        except OSError:
            if retry==7: raise
            time.sleep(min(2**retry,16))
confirmed={'commitment':'confirmed'}
def account(addr):
    return rpc('getAccountInfo',[str(addr),dict(confirmed,encoding='base64')])['value']
def decode(a):return base64.b64decode(a['data'][0])
def funds(pub):return rpc('getBalance',[str(pub),confirmed])['value']
def meta(pub,w=False,s=False):return AccountMeta(pub,s,w)
def ix(payload,accounts):return Instruction(pid,payload,accounts)
def info():
    account_data=account(vault)
    init=account_data and account_data['owner']==str(pid)
    if init and decode(account_data)[8:40]!=commit:raise ValueError('Unexpected vault')
    rent=rpc('getMinimumBalanceForRentExemption',[80])
    raw=account_data['lamports'] if account_data else 0
    return dict(vault=str(vault),initialized=bool(init),balance=str(max(0,raw-rent)),nonce=str(int.from_bytes(decode(account_data)[40:48],'little') if init else 0),expiry=str(rpc('getSlot',[confirmed])+5000))
rpc_wire_limit=4096 if devnet else 0
def relay_wire(raw,sig,first):
    global tpu,rpc_wire_limit
    if len(raw)<=rpc_wire_limit:
        try:
            encoded=base64.b64encode(raw).decode()
            accepted=rpc('sendTransaction',[encoded,{'encoding':'base64','skipPreflight':False,'preflightCommitment':'confirmed','maxRetries':2}])
            if accepted!=sig:raise RuntimeError('RPC returned an unexpected signature')
            if first:return
        except ValueError as exc:
            reason=str(exc).lower()
            if 'too large' in reason or 'too long' in reason:
                rpc_wire_limit=min(1232,len(raw)-1)
            elif 'unsupported' in reason or 'not supported' in reason:
                rpc_wire_limit=0
            elif 'already processed' in reason:return
            elif 'blockhash not found' not in reason:raise
    try:
        if tpu is None:tpu=DirectTpu(str(binary),profile)
        tpu.send(raw)
    except (TimeoutError,RuntimeError,BrokenPipeError):
        if tpu is not None:tpu.close()
        tpu=None

def send(instructions,signers=None,level='confirmed'):
    for attempt in range(3):
        recent=rpc('getLatestBlockhash',[confirmed])['value'];h=recent['blockhash']
        msg=MessageV1.try_compile(owner,instructions,Hash.from_string(h),TransactionConfig(compute_unit_limit=1400000,loaded_accounts_data_size_limit=2097152,heap_size=262144))
        tx=VersionedTransaction(msg,signers or [payer]);raw=bytes(tx);sig=str(tx.signatures[0])
        if len(raw)>4096:raise ValueError('Transaction exceeds supported packet size')
        if len(sys.argv)>2:
            with (Path(sys.argv[2])/'sol-transactions.jsonl').open('a') as journal:
                print(json.dumps({'signature':sig,'blockhash':h}),file=journal)
        observed=False;started=time.monotonic()
        for poll in range(120):
            if not observed and poll%5==0:relay_wire(raw,sig,poll==0)
            time.sleep(2 if observed else 1.2)
            status=rpc('getSignatureStatuses',[[sig]])['value'][0]
            if status:
                observed=True
                if status['err']:raise RuntimeError(str(status['err'])+' '+sig)
                if status['confirmationStatus'] in (level,'finalized'):return sig
            if not observed and poll%5==0 and time.monotonic()-started>45:
                # Replace the blockhash only after finalized chain height proves expiry
                # and history confirms the previous signature never landed.
                height=rpc('getBlockHeight',[{'commitment':'finalized'}])
                if height>recent['lastValidBlockHeight']:
                    historic=rpc('getSignatureStatuses',[[sig],{'searchTransactionHistory':True}])['value'][0]
                    if historic is None:break
                    observed=True
                    if historic['err']:raise RuntimeError(str(historic['err'])+' '+sig)
                    if historic['confirmationStatus'] in (level,'finalized'):return sig
        else:raise TimeoutError('Confirmation is uncertain. Check the vault before retrying: '+sig)
    raise TimeoutError('The network did not accept the transaction before expiry.')
if rpc('getGenesisHash',[])!=genesis:raise ValueError('Wrong chain')
mode=sys.argv[1]

program=account(pid)
if not program or not program['executable']:raise ValueError('Solana program awaiting deployment. No deposit address is active.')
assert program['owner']=='BPFLoaderUpgradeab1e11111111111111111111111'
deployed=decode(account(Pubkey.from_bytes(decode(program)[4:36])))
assert program['executable'] and deployed[12]==0 and deployed[45:]==elf.read_bytes()
if mode=='info':
    print(json.dumps(info()));sys.exit()
tpu=None
try:
    state=info()
    if mode=='initialize':
        instructions=[]
        if not state['initialized']:
            instructions.append(ix(b'\0'+commit,[meta(owner,True,True),meta(vault,True),meta(ID)]))
        if not instructions:raise ValueError('Already initialized')
        sig=send(instructions,level='finalized')
    elif mode=='deposit-smoke' and devnet:
        if not state['initialized'] or str(vault)!=data['expectedVault']:raise ValueError('Unexpected smoke vault')
        sig=send([transfer(TransferParams(from_pubkey=owner,to_pubkey=vault,lamports=10000000))],level='finalized')
    elif mode=='withdraw':
        directory=Path(sys.argv[2])
        nonce,amount,expiry=map(int,[data['nonce'],data['amount'],data['expiry']])
        assert nonce==int(state['nonce']) and 0<amount<=int(state['balance'])
        recipient=Pubkey.from_string(data['to'])
        job=Keypair();j=job.pubkey()
        size,initialize,chunks=withdrawal_frames(pid,owner,vault,recipient,j,data,directory)
        rent=rpc('getMinimumBalanceForRentExemption',[size])
        if funds(owner)<rent+(len(chunks)+4)*5000:raise ValueError('Insufficient relay SOL for refundable proof storage and transaction fees')
        (directory/'sol-job.json').write_text(json.dumps({'account':str(j),'rent':rent,'owner':str(owner)}))
        params=CreateAccountParams(from_pubkey=owner,to_pubkey=j,space=size,lamports=rent,owner=pid)
        send([create_account(params),initialize],[payer,job])
        payout_confirmed=False
        cleanup_pending=False
        try:
            for i,chunk in enumerate(chunks):
                sig=send(chunk,level='finalized' if i==len(chunks)-1 else 'confirmed')
                tmp=directory/'progress.tmp'
                tmp.write_text(json.dumps({'confirmed':i+1,'total':len(chunks)}))
                tmp.replace(directory/'progress.json')
            final=info()
            assert int(final['nonce'])==nonce+1
            receipt=rpc('getTransaction',[sig,dict(encoding='json',commitment='finalized',maxSupportedTransactionVersion=1)])
            index=receipt['transaction']['message']['accountKeys'].index(str(recipient))
            change=receipt['meta']['postBalances'][index]-receipt['meta']['preBalances'][index]
            assert change+(receipt['meta']['fee'] if recipient==owner else 0)==amount
            payout_confirmed=True
        finally:
            try:send([ix(b'\5',[meta(j,True),meta(owner,True,True)])])
            except Exception:
                cleanup_pending=True
                if not payout_confirmed:raise
    else:raise ValueError('Invalid action')
    result=dict(signature=sig,**info())
    if mode=='withdraw' and cleanup_pending:result['relayCleanupPending']=str(j)
    print(json.dumps(result))
finally:
    if tpu is not None:tpu.close()

