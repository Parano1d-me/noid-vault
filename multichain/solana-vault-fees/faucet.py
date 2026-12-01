import json,urllib.request
url='https://api.devnet.solana.com'
def rpc(method,params):
    r=urllib.request.Request(url,data=json.dumps(dict(jsonrpc='2.0',id=1,method=method,params=params)).encode(),headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(r,timeout=20) as response:return json.load(response)
assert rpc('getGenesisHash',[])['result']=='EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
try: print(json.dumps(rpc('requestAirdrop',['3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v',2000000000])))
except Exception as e: print(type(e).__name__+': '+str(e)[:200])
