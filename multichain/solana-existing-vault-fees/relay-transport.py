"""Loopback-only forwarding of already signed v1 wires; no spending key."""
import base64,json,sys,threading,os
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from solders.transaction import VersionedTransaction
config=json.loads(Path(sys.argv[1]).read_text())
sys.path.insert(0,os.environ.get('NOID_UPSTREAM_PATH','/root/NOID/source-mainnet/experiments/native-vault'))
from tpu_bridge import DirectTpu
main=config['network']=='mainnet'
bridge=DirectTpu(os.environ.get('NOID_TPU_RELAY_BINARY','/root/NOID/source-mainnet/experiments/native-vault/.build/relay/release/parano1dx-devnet-tpu-relay' if main else '/root/NOID/source/experiments/native-vault/.build/cargo/release/parano1dx-devnet-tpu-relay'),Path(os.environ.get('NOID_SOL_RPC_CONFIG','/root/NOID/reserve-mainnet/ops/sol-rpc.json' if main else '/root/NOID/reserve-devnet/ops/sol-rpc.json')))
lock=threading.Lock()
class H(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_POST(self):
        stage='validation'
        try:
            n=int(self.headers.get('Content-Length','0'))
            if not 0<n<10000:raise ValueError('Invalid size')
            raw=base64.b64decode(json.loads(self.rfile.read(n))['raw'],validate=True)
            if len(raw)>4096 or raw[0]!=0x81 or raw[4:8]!=bytes([28,0,0,0]):raise ValueError('Invalid transaction')
            tx=VersionedTransaction.from_bytes(raw);tx.sanitize();tx.verify_and_hash_message()
            if str(tx.message.account_keys[0])!=config['relayer']:raise ValueError('Unexpected fee payer')
            for i in tx.message.instructions:
                p=str(tx.message.account_keys[i.program_id_index])
                allowed=(config['profile']['program'],config.get('legacy',{}).get('profile',{}).get('program'),'11111111111111111111111111111111','ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
                if p not in allowed:raise ValueError('Unsupported program')
            stage='broadcast'
            with lock:bridge.send(raw)
            result={'signature':str(tx.signatures[0])};code=200
        except Exception as e:
            print(json.dumps({'stage':stage,'type':type(e).__name__,'error':bridge.clean(str(e))[:200]}),flush=True)
            result={'error':'Transport rejected or temporarily unavailable'};code=400
        out=json.dumps(result).encode();self.send_response(code);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(out)));self.end_headers();self.wfile.write(out)
ThreadingHTTPServer(('127.0.0.1',config.get('transportPort',8799)),H).serve_forever()
