"""Read public balances and rents only. No key or transaction submission."""
import json,time,urllib.request,urllib.error
owner='AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';mint='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
def rpc(method,params):
    for i in range(5):
        try:
            req=urllib.request.Request('https://api.mainnet-beta.solana.com',data=json.dumps({'jsonrpc':'2.0','id':1,'method':method,'params':params}).encode(),headers={'Content-Type':'application/json'})
            with urllib.request.urlopen(req,timeout=20) as r:return json.load(r)['result']
        except urllib.error.HTTPError as e:
            if e.code!=429 or i==4:raise
            time.sleep(min(30,float(e.headers.get('Retry-After','5'))))
assert rpc('getGenesisHash',[])=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
sol=rpc('getBalance',[owner,{'commitment':'confirmed'}])['value']
tokens=rpc('getTokenAccountsByOwner',[owner,{'mint':mint},{'encoding':'jsonParsed','commitment':'confirmed'}])['value']
rents={str(n):rpc('getMinimumBalanceForRentExemption',[n]) for n in (10902,80,165,0)}
print(json.dumps({'operator':owner,'balanceLamports':sol,'USDCUnits':sum(int(t['account']['data']['parsed']['info']['tokenAmount']['amount']) for t in tokens),
    'rentLamports':rents,'readyThreshold':rents['10902']+4000000,'newDeploymentCost':0,'twoProofFeeAllowance':1540000,'noTransactionsSubmitted':True}))
