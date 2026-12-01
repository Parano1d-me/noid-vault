"""Public devnet-only deposit and two recovered payouts per asset; resumable fee-payer journal."""
import base64,hashlib,json,os,struct,subprocess,sys,time,urllib.error,urllib.request
from pathlib import Path
from Crypto.Hash import keccak
from solders.hash import Hash
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.instruction import AccountMeta,Instruction
from solders.message import MessageV1,TransactionConfig
from solders.transaction import VersionedTransaction
from solders.system_program import ID,transfer,TransferParams,create_account,CreateAccountParams

ROOT=Path(__file__).resolve().parents[1]
OPS=Path('/root/NOID/reserve-mainnet/ops')
sys.path[:0]=[str(OPS),'/root/NOID/source-mainnet/experiments/native-vault']
from sol_frames import withdrawal_frames
from tpu_bridge import DirectTpu

os.umask(0o077)
PRIVATE=Path('/root/NOID/multichain-test-keys')
WORK=ROOT/'evidence/temp/solana-public'
WORK.mkdir(parents=True,exist_ok=True)
OUT=ROOT/'evidence/solana-devnet-live.json'
GENESIS='EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
DOMAIN=hashlib.sha256(('NOID-Reserve/v2/network/SOL/'+GENESIS).encode()).digest()
RPC='https://api.devnet.solana.com'
PROGRAM=Pubkey.from_string('9tb8xXgDBDEVvFpwUM32iSZ7PUgtFM1SXw8JC4sJ2hPZ')
TOKEN=Pubkey.from_string('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
ATA=Pubkey.from_string('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
USDC=Pubkey.from_string('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU')
PAYER=Keypair.from_bytes((PRIVATE/'devnet-sol-relay').read_bytes())
OWNER=PAYER.pubkey()
assert str(OWNER)=='3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v'
def key(path):
    if not path.exists():
        with path.open('xb') as f: f.write(bytes(Keypair()))
    return Keypair.from_bytes(path.read_bytes())
RECIPIENT=key(PRIVATE/'sol-staging-recipient').pubkey()
doc=json.loads(OUT.read_text()) if OUT.exists() else dict(network='Solana devnet',genesis=GENESIS,program=str(PROGRAM),payer=str(OWNER),recipient=str(RECIPIENT),transactions={},assets={})
assert doc['recipient']==str(RECIPIENT)
def atomic(path,obj):
    tmp=path.with_suffix('.new')
    tmp.write_text(json.dumps(obj,indent=2)+'\n')
    tmp.replace(path)
def save(): atomic(OUT,doc)
def rpc(method,params):
    req=urllib.request.Request(RPC,data=json.dumps(dict(jsonrpc='2.0',id=1,method=method,params=params)).encode(),headers={'Content-Type':'application/json','User-Agent':'NOID-Testnet'})
    for attempt in range(7):
        try:
            with urllib.request.urlopen(req,timeout=15) as res:b=json.load(res)
            if 'error' in b:raise ValueError(str(b['error']))
            return b['result']
        except urllib.error.HTTPError as exc:
            if exc.code not in (429,500,502,503,504) or attempt==6:raise
            time.sleep(float(exc.headers.get('retry-after','2'))+attempt)
        except (TimeoutError,urllib.error.URLError):
            if attempt==6:raise
            time.sleep(1+attempt)
def account(pub):
    value=rpc('getAccountInfo',[str(pub),{'encoding':'base64','commitment':'confirmed'}])['value']
    return (value['lamports'],base64.b64decode(value['data'][0]),value['owner'],value['executable']) if value else (0,b'',None,False)
def meta(pub,w=False,s=False):return AccountMeta(pub,s,w)
def ata(owner,mint):return Pubkey.find_program_address([bytes(owner),bytes(TOKEN),bytes(mint)],ATA)[0]
def rent(space):return rpc('getMinimumBalanceForRentExemption',[space])
def status(sig):
    return rpc('getSignatureStatuses',[[sig],{'searchTransactionHistory':True}])['value'][0]
direct=None
rpc_limit=4096
def emit(raw,sig):
    global direct,rpc_limit
    if len(raw)<=rpc_limit:
        try:
            sent=rpc('sendTransaction',[base64.b64encode(raw).decode(),{'encoding':'base64','skipPreflight':False,'preflightCommitment':'confirmed','maxRetries':3}])
            assert sent==sig
            return
        except ValueError as error:
            reason=str(error).lower()
            if 'alreadyprocessed' in reason or 'already processed' in reason or 'already been processed' in reason:return
            if 'too large' in reason or 'too long' in reason:rpc_limit=min(1232,len(raw)-1)
            elif 'version' in reason and 'support' in reason:rpc_limit=0
            else:raise
    if direct is None:
        direct=DirectTpu('/root/NOID/source/experiments/native-vault/.build/cargo/release/parano1dx-devnet-tpu-relay',
                         Path('/root/NOID/reserve-devnet/ops/sol-rpc.json'))
    direct.send(raw)

def send(label,instructions,signers=None):
    if label in doc['transactions']:return doc['transactions'][label]['signature']
    state=WORK/(label+'.wire.json')
    if state.exists():record=json.loads(state.read_text())
    else:record=None
    for attempt in range(4):
        if not record:
            recent=rpc('getLatestBlockhash',[{'commitment':'confirmed'}])['value']
            msg=MessageV1.try_compile(OWNER,instructions,Hash.from_string(recent['blockhash']),
               TransactionConfig(compute_unit_limit=1400000,loaded_accounts_data_size_limit=2097152,heap_size=262144))
            tx=VersionedTransaction(msg,signers or [PAYER])
            raw=bytes(tx);assert len(raw)<=4096
            record={'signature':str(tx.signatures[0]),'raw':base64.b64encode(raw).decode(),'lastHeight':recent['lastValidBlockHeight']}
            atomic(state,record)
        raw=base64.b64decode(record['raw']);sig=record['signature']
        for poll in range(175):
            row=status(sig) if poll or attempt or state.stat().st_mtime<time.time()-4 else None
            if row and row['err']:raise RuntimeError(label+' '+sig+' '+str(row['err']))
            if row and row['confirmationStatus'] in ('confirmed','finalized'):
                doc['transactions'][label]=dict(signature=sig,slot=row['slot'],wireBytes=len(raw))
                save();return sig
            if not row and poll%4==0:
                if rpc('getBlockHeight',[{'commitment':'finalized'}])>record['lastHeight']:
                    if status(sig) is None:record=None;break
                try: emit(raw,sig)
                except ValueError as exc:
                    if 'blockhash not found' not in str(exc).lower():raise
            time.sleep(.40)
        else:raise TimeoutError('Confirmation uncertain: '+sig)
    raise TimeoutError(label+' expired repeatedly')

def receipt(sig):
    for _ in range(100):
        tx=rpc('getTransaction',[sig,{'commitment':'confirmed','encoding':'json','maxSupportedTransactionVersion':1}])
        if tx:
            assert not tx['meta']['err']
            return tx
        time.sleep(1)
    raise TimeoutError('Missing transaction '+sig)
def delta(tx,pub,token):
    idx=tx['transaction']['message']['accountKeys'].index(str(pub))
    m=tx['meta']
    if not token:return m['postBalances'][idx]-m['preBalances'][idx]
    def qty(key):return next((int(x['uiTokenAmount']['amount']) for x in m[key] if x['accountIndex']==idx),0)
    return qty('postTokenBalances')-qty('preTokenBalances')
def prove(directory,request=bytes(32),context=bytes(32)):
    with (PRIVATE/'sol-staging-NR1').open('rb') as stream:
        subprocess.run(['node',str(ROOT/'tests/recovered-proof.mjs'),str(directory),DOMAIN.hex(),request.hex(),context.hex()],
                       stdin=stream,stdout=subprocess.DEVNULL,check=True)
    return json.loads((directory/'native-proof.json').read_text())
def token_quantity(pub):
    value=account(pub)
    return int.from_bytes(value[1][64:72],'little') if value[2]==str(TOKEN) else 0
def associated_ix(owner,mint):
    return Instruction(ATA,b'\1',[meta(OWNER,True,True),meta(ata(owner,mint),True),meta(owner),meta(mint),meta(ID),meta(TOKEN)])
def main():
    assert rpc('getGenesisHash',[])==GENESIS
    released=json.loads((ROOT/'evidence/solana-devnet-deployment.json').read_text())
    data=account(Pubkey.from_string(released['program_data']))
    assert data[1][12]==0 and hashlib.sha256(data[1][45:]).hexdigest()==released['elf_sha256']
    assert account(PROGRAM)[3]
    if not (PRIVATE/'sol-staging-NR1').exists():
        with (PRIVATE/'sol-staging-NR1').open('xb') as f:
            subprocess.run(['node',str(ROOT/'tests/recovered-proof.mjs'),'--create'],stdout=f,check=True)
    metadata=prove(WORK)
    commitment=bytes(metadata['authority_commitment']);parameters=bytes(metadata['parameter_id'])
    vault=Pubkey.find_program_address([b'Parano1dX-vault',commitment],PROGRAM)[0]
    send('initialize',[Instruction(PROGRAM,b'\0'+commitment,[meta(OWNER,True,True),meta(vault,True),meta(ID)])])
    def nonce():
        _,buf,owner,_=account(vault)
        assert owner==str(PROGRAM) and buf[8:40]==commitment and buf[48:80]==parameters
        return int.from_bytes(buf[40:48],'little')
    nonce()
    doc['vault']=str(vault);save()
    for sym,mint,total,amounts in [('SOL',None,3000000,[1000000,2000000]),('USDC',USDC,1000000,[370000,630000])]:
        a=doc['assets'].setdefault(sym,dict(payments=[]))
        if a.get('complete'):continue
        label='deposit-'+sym
        source,destination=(ata(vault,mint),ata(RECIPIENT,mint)) if mint else (vault,RECIPIENT)
        extras=[]
        if mint:
            donor=ata(OWNER,mint)
            if 'totalUnits' not in a and 'deposit' not in a and token_quantity(donor)>=10000:
                a['totalUnits']=total if token_quantity(donor)>=total else 10000
                save()
            if 'totalUnits' in a:
                total=a['totalUnits']; first=total*37//100; amounts=[first,total-first]
            if label not in doc['transactions'] and token_quantity(donor)<total:
                a['state']='awaiting issuer test USDC';save();continue
            send('create-atas-'+sym,[associated_ix(vault,mint),associated_ix(RECIPIENT,mint)])
            ixs=[Instruction(TOKEN,b'\x0c'+struct.pack('<QB',total,6),[meta(donor,True),meta(mint),meta(source,True),meta(OWNER,False,True)])]
            extras=[meta(mint),meta(source,True),meta(destination,True),meta(TOKEN)]
        else:ixs=[transfer(TransferParams(from_pubkey=OWNER,to_pubkey=vault,lamports=total))]
        sig=send(label,ixs);assert delta(receipt(sig),source,mint)==total
        a['deposit']={'units':total,'signature':sig};save()
        for i,amount in enumerate(amounts,1):
            if len(a['payments'])>=i:continue
            label=sym+'-'+str(i);directory=WORK/label;directory.mkdir(exist_ok=True)
            path=directory/'intent.json'
            if not path.exists():
                atomic(path,{'nonce':nonce(),'expiry':rpc('getSlot',[{'commitment':'confirmed'}])+60000})
            intent=json.loads(path.read_text());n=intent['nonce'];expiry=intent['expiry']
            message=(b'NOID-Reserve/v2/withdraw/SOL'+DOMAIN+bytes(PROGRAM)+bytes(vault)+parameters+
                     struct.pack('<QB',n,int(mint is not None))+(bytes(mint) if mint else bytes(32))+bytes(RECIPIENT)+struct.pack('<QQ',amount,expiry))
            request=hashlib.sha256(message).digest();context=keccak.new(digest_bits=256,data=message).digest()
            if not (directory/'prepared').exists():
                assert bytes(prove(directory,request,context)['authority_commitment'])==commitment
                subprocess.run([sys.executable,str(OPS/'prepare-proof.py'),str(directory)],stdout=subprocess.DEVNULL,check=True)
                (directory/'prepared').touch()
            intent.update(request=request.hex(),context=context.hex(),amount=amount)
            job=key(directory/'job');j=job.pubkey()
            space,init,frames=withdrawal_frames(PROGRAM,OWNER,vault,RECIPIENT,j,intent,directory)
            buffer_rent=rent(space)
            send(label+'-open',[create_account(CreateAccountParams(from_pubkey=OWNER,to_pubkey=j,space=space,lamports=buffer_rent,owner=PROGRAM)),init],[PAYER,job])
            for k,(put,verify) in enumerate(frames):
                final=send(label+'-frame-'+str(k),[put,Instruction(PROGRAM,verify.data,[*verify.accounts,*extras])])
                if k%20==0: print(label,k+1,'/',len(frames),flush=True)
            tx=receipt(final)
            assert nonce()==n+1 and delta(tx,source,mint)==-amount and delta(tx,destination,mint)==amount
            close=send(label+'-close',[Instruction(PROGRAM,b'\5',[meta(j,True),meta(OWNER,True,True)])])
            assert account(j)[0]==0
            a['payments'].append(dict(units=amount,signature=final,slot=tx['slot'],recipientCredit=amount,vaultDebit=amount,
                nonceAfter=n+1,restoredNR1=True,frames=len(frames),bufferRentLamports=buffer_rent,closeSignature=close))
            save();print(label,'verified',final,flush=True)
        a.update(complete=True,state='verified');save()
if __name__=='__main__':
    try:main()
    finally:
        if direct is not None:direct.close()
