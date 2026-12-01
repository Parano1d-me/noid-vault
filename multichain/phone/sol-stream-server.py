"""Public-proof packing and signed-transaction transport. This service has NO spending keys."""
import base64, hashlib, json, os, re, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
from solders.transaction import VersionedTransaction
from solders.pubkey import Pubkey

os.environ['NOID_SOLANA_PROFILE']='mainnet'
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'tests'))
from transport import rpc
sys.path.insert(0,'/root/NOID/source-mainnet/experiments/native-vault')
from tpu_bridge import DirectTpu
PROGRAM='EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP'
GENESIS='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
LOADER=Pubkey.from_string('BPFLoaderUpgradeab1e11111111111111111111111')
DATA=str(Pubkey.find_program_address([bytes(Pubkey.from_string(PROGRAM))],LOADER)[0])
TOKEN='TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
ALLOWED_PROGRAMS={PROGRAM,'11111111111111111111111111111111','ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'}
READS={'getGenesisHash','getMultipleAccounts','getAccountInfo','getBalance','getMinimumBalanceForRentExemption',
 'getLatestBlockhash','getFeeForMessage','getSlot','getBlockHeight','getSignatureStatuses','getTransaction'}
HOSTS={'vault.parano1d.me','noid-devnet.157-173-103-136.sslip.io','localhost:8784','127.0.0.1:8784'}
gate=threading.BoundedSemaphore(6)
packing=threading.BoundedSemaphore(1)
bridge=None
bridge_lock=threading.Lock()
bridge_ready=False
cached=None
cached_at=0

def availability():
    global cached,cached_at
    if cached and time.monotonic()-cached_at<30:return cached
    if rpc('getGenesisHash',[])!=GENESIS:raise ValueError('Unexpected Solana network')
    program,data,mint,feature=rpc('getMultipleAccounts',[[PROGRAM,DATA,'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        'txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL'],{'encoding':'base64','commitment':'finalized'}])['value']
    raw=lambda v:base64.b64decode(v['data'][0]) if v else b''
    reason='Deployment pending'
    if program:
        expected=(ROOT/'streaming-mainnet/results/elf.sha256').read_text().split()[0]
        valid=(program['owner']==str(LOADER) and program['executable'] and raw(program)==b'\x02\0\0\0'+bytes(Pubkey.from_string(DATA)) and
            data and data['owner']==str(LOADER) and raw(data)[:4]==b'\x03\0\0\0' and raw(data)[12]==0 and
            hashlib.sha256(raw(data)[45:]).hexdigest()==expected)
        reason='Ready' if valid else 'Program verification pending'
    if reason=='Ready' and not(mint and mint['owner']==TOKEN and raw(mint)[44:46]==bytes([6,1]) and
        feature and feature['owner']=='Feature111111111111111111111111111111111111' and raw(feature)[:1]==b'\x01'):
        reason='Network verification pending'
    cached=dict(chain='solana-mainnet',program=PROGRAM,ready=reason=='Ready',programReady=reason=='Ready',status=reason,
        userPaysGas=True,serverHoldsGasKey=False,verifier='streaming-v1',bufferBytes=10902)
    cached_at=time.monotonic()
    return cached

def relay(raw):
    global bridge
    if not availability()['ready']:raise ValueError('Solana deployment is not ready')
    wire=base64.b64decode(raw,validate=True)
    if not 100<=len(wire)<=4096:raise ValueError('Invalid signed transaction size')
    tx=VersionedTransaction.from_bytes(wire)
    tx.sanitize()
    tx.verify_and_hash_message()
    if bytes(tx)!=wire:raise ValueError('Noncanonical transaction')
    m=tx.message
    if not 1<=len(tx.signatures)<=2 or not 1<=len(m.instructions)<=3:raise ValueError('Invalid transaction envelope')
    for ins in m.instructions:
        program=str(m.account_keys[ins.program_id_index])
        if program not in ALLOWED_PROGRAMS:raise ValueError('Unsupported transaction program')
        if program==PROGRAM and (not ins.data or ins.data[0] not in (0,1,2,5)):raise ValueError('Unsupported vault instruction')
    # Exact v1 config prevents an altered journal from requesting a priority-fee windfall.
    if wire[0]!=0x81 or wire[4:8]!=bytes([28,0,0,0]):raise ValueError('Expected the reviewed transaction configuration')
    with bridge_lock:
        if bridge is None:
            bridge=DirectTpu('/root/NOID/source-mainnet/experiments/native-vault/.build/relay/release/parano1dx-devnet-tpu-relay',
                Path('/root/NOID/reserve-mainnet/ops/sol-rpc.json'))
        bridge.send(wire)
    return {'signature':str(tx.signatures[0]),'submitted':True}

def warm_transport():
    global bridge,bridge_ready
    for attempt in range(3):
        try:
            if not availability()['ready']:return
            with bridge_lock:
                if bridge is None:
                    bridge=DirectTpu('/root/NOID/source-mainnet/experiments/native-vault/.build/relay/release/parano1dx-devnet-tpu-relay',Path('/root/NOID/reserve-mainnet/ops/sol-rpc.json'))
                bridge_ready=True
            return
        except Exception:
            time.sleep(3+attempt*3)

def pack(data):
    if not availability()['ready']:raise ValueError('Solana deployment is not ready')
    request=data.get('request','')
    if not re.fullmatch('[0-9a-f]{64}',request):raise ValueError('Invalid request digest')
    proof=json.loads(data['proof'])
    if not isinstance(proof,dict):raise ValueError('Unexpected proof format')
    if not packing.acquire(blocking=False):raise ValueError('Proof preparation busy. Please retry shortly.')
    try:
        with tempfile.TemporaryDirectory(prefix='noid-public-proof-') as tmp:
            d=Path(tmp)
            (d/'native-proof.json').write_text(json.dumps({'request_id':list(bytes.fromhex(request))}))
            (d/'evm-export.json').write_text(json.dumps(proof))
            subprocess.run([sys.executable,'/root/NOID/reserve-mainnet/ops/prepare-proof.py',tmp],
                timeout=45,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            encode=lambda p:base64.b64encode(p.read_bytes()).decode()
            return dict(base=encode(d/'stream-base.bin'),deltas=[encode(d/f'stream-delta-{i:02}.bin') for i in range(64)])
    finally:packing.release()

def dispatch(mode,d):
    if d.get('chain')!='solana-mainnet':raise ValueError('Wrong network')
    if mode=='availability':return {**availability(),'transportReady':bridge_ready}
    if mode=='rpc':
        method,params=d.get('method'),d.get('params',[])
        if method not in READS or not isinstance(params,list) or len(json.dumps(params))>16000:raise ValueError('Unsupported read request')
        if method in ('getMultipleAccounts','getSignatureStatuses') and (not params or not isinstance(params[0],list) or len(params[0])>160):raise ValueError('Too many account reads')
        if method=='getTransaction' and params[1].get('encoding')!='json':raise ValueError('Expected JSON receipt')
        return rpc(method,params)
    if mode=='pack':return pack(d)
    if mode=='submit':return relay(d['raw'])
    if mode=='info':
        # Read-only compatibility for the existing wallet overview.
        from chain import info
        if not re.fullmatch('[0-9a-f]{64}',d.get('commitment','')):raise ValueError('Invalid commitment')
        return info(d['commitment'])
    raise ValueError('Unsupported action')

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass # Do not log proofs, transaction bodies, or recovery material.
    def do_POST(self):
        acquired=False
        try:
            host=self.headers.get('Host','');origin=self.headers.get('Origin')
            if host not in HOSTS or (origin and origin not in ('https://'+host,'http://'+host)):raise ValueError('Wrong request origin')
            if self.headers.get('Sec-Fetch-Site') not in (None,'same-origin','none'):raise ValueError('Cross-site request refused')
            if not self.path.startswith('/api/solana-mainnet/'):raise ValueError('Unknown path')
            mode=self.path.rsplit('/',1)[1]
            size=int(self.headers.get('Content-Length','0'))
            if not 0<size<=(3_000_000 if mode=='pack' else 20000):raise ValueError('Request size exceeds limit')
            if self.headers.get('Content-Type')!='application/json':raise ValueError('Expected JSON')
            acquired=gate.acquire(blocking=False)
            if not acquired:raise ValueError('Service temporarily busy')
            result=dispatch(mode,json.loads(self.rfile.read(size)))
            status=200
        except (ValueError,KeyError,TypeError,IndexError) as exc:result={'error':str(exc)[:180]};status=400
        except Exception:result={'error':'Solana service temporarily unavailable. Retry without creating another withdrawal.'};status=503
        finally:
            if acquired:gate.release()
        out=json.dumps(result).encode()
        self.send_response(status);self.send_header('Content-Type','application/json; charset=utf-8');self.send_header('Cache-Control','no-store');self.send_header('Content-Length',str(len(out)));self.end_headers();self.wfile.write(out)

if __name__=='__main__':
    threading.Thread(target=warm_transport,daemon=True).start()
    ThreadingHTTPServer(('127.0.0.1',8784),Handler).serve_forever()
