"""Read-only post-release checks, without unlocking a user wallet."""
from pathlib import Path
import hashlib,json,subprocess,urllib.request,urllib.error

R=Path(__file__).resolve().parent
m=json.loads((R/'production-prepared/manifest.json').read_text())
assert m['publicSiteChanged'] and m['noBlockchainDeployment']
live=Path('/var/www/noid-reserve-mainnets/current')
assert str(live.resolve())==m['release']
expected=R/'production-prepared/site'
sha=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
files=[p for p in expected.rglob('*') if p.is_file()]
for f in files:
    assert sha(f)==sha(live/f.relative_to(expected)),str(f.relative_to(expected))
req=urllib.request.Request('http://127.0.0.1:8790/api/solana-mainnet/availability',
    data=b'{"chain":"solana-mainnet"}',headers={'Content-Type':'application/json'})
with urllib.request.urlopen(req,timeout=30) as r:availability=json.load(r)
assert availability['ready'] and availability['program']==m['program']
units=['nginx','noid-reserve-solana-mainnet','noid-solana-existing-fees','noid-solana-existing-transport']
services={u:subprocess.check_output(['systemctl','is-active',u],text=True).strip() for u in units}
assert all(v=='active' for v in services.values())
for p in ('/etc/nginx/conf.d/noid-vault-acme.conf','/etc/nginx/sites-available/noid-devnet'):
    s=Path(p).read_text()
    assert 'proxy_pass http://127.0.0.1:8790;' in s
    assert 'client_max_body_size 6m;' in s
public={}
for url in ('https://vault.parano1d.me/','https://vault.parano1d.me/api/solana-mainnet/availability'):
    request=urllib.request.Request(url)
    if '/api/' in url:
        request=urllib.request.Request(url,data=b'{"chain":"solana-mainnet"}',headers={'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(request,timeout=30) as response:
            status=response.status
    except urllib.error.HTTPError as error:
        status=error.code
    assert status==401,'Expected existing password protection to remain enabled'
    public[url]=status
out={'passed':True,'release':m['release'],'fileHashesMatch':len(files),'services':services,
     'relayReady':True,'program':availability['program'],'publicHTTPSAuthenticationRetained':public,
     'noPersonalWalletUnlocked':True,'noTransactionsSubmitted':True}
(R/'results/live-release-check.json').write_text(json.dumps(out,indent=2))
print(json.dumps(out))
