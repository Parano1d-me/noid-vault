"""Read only the deployment operator's public mainnet balances."""
import json,time,urllib.request,urllib.error
owner='AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';mint='EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
def rpc(method,params):
    for attempt in range(5):
        try:
            req=urllib.request.Request('https://api.mainnet-beta.solana.com',data=json.dumps({'jsonrpc':'2.0','id':1,'method':method,'params':params}).encode(),headers={'Content-Type':'application/json'})
            with urllib.request.urlopen(req,timeout=20) as response:return json.load(response)['result']
        except urllib.error.HTTPError as e:
            if e.code!=429 or attempt==4:raise
            time.sleep(min(30,float(e.headers.get('Retry-After','5'))))
assert rpc('getGenesisHash',[])=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
sol=rpc('getBalance',[owner,{'commitment':'confirmed'}])['value'];tokens=rpc('getTokenAccountsByOwner',[owner,{'mint':mint},{'encoding':'jsonParsed','commitment':'confirmed'}])['value']
usdc=sum(int(t['account']['data']['parsed']['info']['tokenAmount']['amount']) for t in tokens)
print(json.dumps({'operator':owner,'SOL_lamports':sol,'USDC_base_units':usdc,'mainnetProgramDeploymentStillRequiresApprovalAndFunding':True}))
