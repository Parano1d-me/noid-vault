"""Loopback-only static acceptance harness and public-devnet API proxy."""
import json,urllib.request,urllib.error
from pathlib import Path
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
R=Path(__file__).resolve().parent
class H(SimpleHTTPRequestHandler):
    def __init__(self,*a,**kw):super().__init__(*a,directory=str(R/'results/site'),**kw)
    def log_message(self,*a):pass
    def do_POST(self):
        if not self.path.startswith('/api/solana-devnet/'):
            self.send_error(404);return
        n=int(self.headers.get('Content-Length','0'))
        if not 0<n<=3000000:self.send_error(400);return
        request=urllib.request.Request('http://127.0.0.1:8798'+self.path,data=self.rfile.read(n),headers={'Content-Type':'application/json'})
        try:
            with urllib.request.urlopen(request,timeout=120) as r:data=r.read();status=r.status
        except urllib.error.HTTPError as e:data=e.read();status=e.code
        self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
ThreadingHTTPServer(('127.0.0.1',8808),H).serve_forever()
