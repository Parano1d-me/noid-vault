import json,urllib.request,time
url='https://api.mainnet-beta.solana.com'
def call(m,p):
    start=time.time()
    try:
        req=urllib.request.Request(url,data=json.dumps({'jsonrpc':'2.0','id':1,'method':m,'params':p}).encode(),headers={'Content-Type':'application/json'})
        with urllib.request.urlopen(req,timeout=20) as r:v=json.load(r)
        print(json.dumps({'method':m,'seconds':round(time.time()-start,2),'error':v.get('error'),'ok':'result' in v}),flush=True)
        return v.get('result')
    except Exception as e:print(json.dumps({'method':m,'type':type(e).__name__,'status':getattr(e,'code',None)}),flush=True)
s=call('getSlot',[{'commitment':'processed'}])
if s:call('getSlotLeaders',[s,16])
call('getClusterNodes',[])
