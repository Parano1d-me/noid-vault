import json,urllib.request
u='https://mainnet.base.org'
for method,params in [('trace_filter',[{'fromBlock':'0x37d5000','toBlock':'0x37d5000','toAddress':['0x1000000000000000000000000000000000000001']}]),('debug_traceBlockByNumber',['0x37d5000',{'tracer':'callTracer'}])]:
 try:
  req=urllib.request.Request(u,data=json.dumps(dict(jsonrpc='2.0',id=1,method=method,params=params)).encode(),headers={'Content-Type':'application/json'})
  with urllib.request.urlopen(req,timeout=12) as r: result=json.load(r)
  print(method,str(result)[:450],flush=True)
 except Exception as e: print(method,str(e),flush=True)
