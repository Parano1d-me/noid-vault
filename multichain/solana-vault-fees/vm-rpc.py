"""Private test RPC: real compiled verifier and real proofs in LiteSVM, no public transactions."""
import base64,json,sys,time,threading,struct
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from solders.litesvm import LiteSVM
from solders.pubkey import Pubkey
from solders.account import Account
from solders.rent import Rent
from solders.message import Message
from solders.transaction import Transaction,VersionedTransaction
from solders.signature import Signature
from solders.instruction import Instruction,AccountMeta
from solders.compute_budget import request_heap_frame,set_compute_unit_limit
from solders.transaction_metadata import FailedTransactionMetadata
R=Path(__file__).resolve().parent;C=json.loads(Path(sys.argv[1]).read_text());P=C['profile'];elf=Path(C['elf']).read_bytes()
vm=LiteSVM().with_sigverify(False);vm.add_program_from_file(Pubkey.from_string(P['program']),Path(C['elf']))
if C.get('legacy'):vm.add_program_from_file(Pubkey.from_string(C['legacy']['profile']['program']),Path(C['legacy']['elf']))
clock=vm.get_clock();clock.slot=100;vm.set_clock(clock)
TOKEN=Pubkey.from_string('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');LOADER=Pubkey.from_string('BPFLoaderUpgradeab1e11111111111111111111111')
DATA=str(Pubkey.find_program_address([bytes(Pubkey.from_string(P['program']))],LOADER)[0]);receipts={};lock=threading.Lock()
vm.airdrop(Pubkey.from_string(C['relayer']),10_000_000_000)
mint=bytearray(82);mint[44:46]=bytes([6,1]);vm.set_account(Pubkey.from_string(P['mint']),Account(vm.minimum_balance_for_rent_exemption(82),bytes(mint),TOKEN))
for x in C.get('fixtures',[]):
    vm.airdrop(Pubkey.from_string(x['vault']),100_000_000)
    vm.airdrop(Pubkey.from_string(x['recipient']),1_000_000)
    data=bytearray(165);data[:32]=bytes(Pubkey.from_string(P['mint']));data[32:64]=bytes(Pubkey.from_string(x['vault']));data[64:72]=struct.pack('<Q',1000000);data[108]=1
    vm.set_account(Pubkey.from_string(x['tokenAccount']),Account(vm.minimum_balance_for_rent_exemption(165),bytes(data),TOKEN))
def b58(data):
    n=int.from_bytes(data,'big');s='';alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
    while n:n,d=divmod(n,58);s=alphabet[d]+s
    return '1'*(len(data)-len(data.lstrip(b'\0')))+s
def enc(a):return None if a is None else dict(lamports=a.lamports,owner=str(a.owner),executable=a.executable,rentEpoch=a.rent_epoch,space=len(a.data),data=[base64.b64encode(a.data).decode(),'base64'])
def account(address):
    if C.get('legacy'):
        lp=C['legacy']['profile']['program'];ld=str(Pubkey.find_program_address([bytes(Pubkey.from_string(lp))],LOADER)[0])
        if address==lp:return enc(Account(1000000,bytes([2,0,0,0])+bytes(Pubkey.from_string(ld)),LOADER,True))
        if address==ld:return enc(Account(1000000,bytes([3,0,0,0])+bytes(41)+Path(C['legacy']['elf']).read_bytes(),LOADER))
    if address==P['program']:return enc(Account(1000000,bytes([2,0,0,0])+bytes(Pubkey.from_string(DATA)),LOADER,True))
    if address==DATA:return enc(Account(1000000,bytes([3,0,0,0])+bytes(41)+elf,LOADER))
    if address=='SysvarRent111111111111111111111111111111111':return enc(Account(1000000,bytes(vm.get_rent()),Pubkey.from_string('Sysvar1111111111111111111111111111111111111')))
    return enc(vm.get_account(Pubkey.from_string(address)))
def balances(keys):return [(vm.get_balance(k) or 0) for k in keys]
def tokens(keys):
    out=[]
    for i,k in enumerate(keys):
        a=vm.get_account(k)
        if a and a.owner==TOKEN and len(a.data)==165:
            out.append(dict(accountIndex=i,mint=str(Pubkey.from_bytes(a.data[:32])),owner=str(Pubkey.from_bytes(a.data[32:64])),uiTokenAmount={'amount':str(int.from_bytes(a.data[64:72],'little')),'decimals':6}))
    return out
def emit(raw):
    tx=VersionedTransaction.from_bytes(base64.b64decode(raw));tx.sanitize();tx.verify_and_hash_message();sig=str(tx.signatures[0])
    if sig in receipts:return {'signature':sig}
    m=tx.message;keys=m.account_keys;h=m.header;required=h.num_required_signatures
    def flags(i):return i<required,(i<required-h.num_readonly_signed_accounts if i<required else i<len(keys)-h.num_readonly_unsigned_accounts)
    ixs=[]
    for ins in m.instructions:
        ixs.append(Instruction(keys[ins.program_id_index],ins.data,[AccountMeta(keys[i],flags(i)[0],flags(i)[1]) for i in ins.accounts]))
    before=balances(keys);tb=tokens(keys)
    # Verify the original v1 signatures above; LiteSVM runs the equivalent legacy
    # envelope because this packaged VM predates v1 execution support.
    vm.expire_blockhash();message=Message.new_with_blockhash([request_heap_frame(262144),set_compute_unit_limit(1400000),*ixs],keys[0],vm.latest_blockhash())
    legacy=Transaction.populate(message,[Signature.default() for _ in range(message.header.num_required_signatures)])
    result=vm.send_transaction(legacy);error={'vm':'rejected'} if isinstance(result,FailedTransactionMetadata) else None
    row={'slot':100,'blockTime':int(time.time()),'transaction':{'signatures':[str(s) for s in tx.signatures],
      'message':{'accountKeys':list(map(str,keys)),'instructions':[{'programIdIndex':i.program_id_index,'accounts':list(i.accounts),'data':b58(i.data)} for i in m.instructions]}},
      'meta':{'err':error,'fee':5000*required,'preBalances':before,'postBalances':balances(keys),'preTokenBalances':tb,'postTokenBalances':tokens(keys)}}
    receipts[sig]=row
    return {'signature':sig}
def rpc(method,p):
    if method=='getGenesisHash':return P['genesis']
    if method=='getMultipleAccounts':
        rows=[account(a) for a in p[0]];sl=p[1].get('dataSlice') if len(p)>1 else None
        if sl:
            for a in rows:
                if a:a['data'][0]=base64.b64encode(base64.b64decode(a['data'][0])[sl['offset']:sl['offset']+sl['length']]).decode()
        return {'context':{'slot':100},'value':rows}
    if method=='getAccountInfo':return {'context':{'slot':100},'value':account(p[0])}
    if method=='getBalance':return {'value':vm.get_balance(Pubkey.from_string(p[0])) or 0}
    if method=='getMinimumBalanceForRentExemption':return vm.minimum_balance_for_rent_exemption(p[0])
    if method=='getLatestBlockhash':return {'value':{'blockhash':str(vm.latest_blockhash()),'lastValidBlockHeight':10000000}}
    if method=='getFeeForMessage':return {'value':5000}
    if method in ('getSlot','getBlockHeight'):return 100
    if method=='getSignatureStatuses':return {'value':[None if s not in receipts else {'err':receipts[s]['meta']['err'],'confirmationStatus':'finalized','slot':100} for s in p[0]]}
    if method=='getTransaction':return receipts.get(p[0])
    raise ValueError('Unsupported VM RPC '+method)
class H(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_POST(self):
        try:
            data=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            with lock:
                if self.path=='/transport':out=emit(data['raw'])
                else:out={'jsonrpc':'2.0','id':1,'result':rpc(data['method'],data['params'])}
            code=200
        except Exception as e:out={'error':type(e).__name__+': '+str(e)[:200]};code=400
        raw=json.dumps(out).encode();self.send_response(code);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
ThreadingHTTPServer(('127.0.0.1',8877),H).serve_forever()
