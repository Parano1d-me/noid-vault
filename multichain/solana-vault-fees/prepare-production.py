"""Prepare an isolated, reviewable release. Does not deploy a program or change the live site."""
from pathlib import Path
import hashlib,json,shutil,subprocess
R=Path(__file__).resolve().parent;out=R/'production-prepared';runtime=out/'runtime';app=runtime/'app';web=app/'web';web.mkdir(parents=True,exist_ok=True)
for name in ('relay-server.mjs','migration-service.mjs','preflight.py','migration-preflight.py','relay-transport.py'):
    shutil.copyfile(R/name,app/name)
shutil.copyfile(R/'web/sol-fee-core.mjs',web/'sol-fee-core.mjs')
(runtime/'src').mkdir(exist_ok=True);shutil.copyfile(R.parent/'src/solana-intent.mjs',runtime/'src/solana-intent.mjs')
if not (runtime/'node_modules').exists():shutil.copytree((R/'node_modules').resolve(),runtime/'node_modules',symlinks=False)
(runtime/'elf').mkdir(exist_ok=True)
shutil.copyfile(R/'results/mainnet/parano1dx_vault_solana.so',runtime/'elf/new.so')
shutil.copyfile(R.parent/'streaming-mainnet/results/parano1dx_vault_solana.so',runtime/'elf/original.so')
sha=lambda f:hashlib.sha256(f.read_bytes()).hexdigest()
assert sha(runtime/'elf/new.so')=='9833bc29c499218df5ac086ad510a5812b2f47804a00553cad38c800fe4b96ae'
profile={'genesis':'5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d','program':'DrLK9cVnzRnPLSZDS3ecRkzdiTJ5o9Wh6Lrw2fMqTHXg','mint':'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v','chain':'solana-mainnet'}
# Use the exact native mainnet USDC mint; no test fixture assets enter this release.
c={'network':'mainnet','profile':profile,'port':8790,'transportPort':8791,'state':'/var/lib/noid-solana-vault-fees',
   'rpc':'https://api.mainnet-beta.solana.com','rpcSpacingMs':300,'transport':'http://127.0.0.1:8791',
   'relayer':'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi','payerKey':'/root/NOID/reserve-wallet/keys/sol-main-fee','payerKeyJSON':True,
   'elf':str(runtime/'elf/new.so'),'elfSHA256':sha(runtime/'elf/new.so'),'legacyService':'http://127.0.0.1:8784',
   'legacy':{'profile':{**profile,'program':'EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP'},'elf':str(runtime/'elf/original.so'),'elfSHA256':sha(runtime/'elf/original.so')}}
assert c['legacy']['elfSHA256']=='ed6714a71eb83971afcc2ae5a99821b70e47f0189840ea6e1b39511566d66516'
(out/'config.json').write_text(json.dumps(c,indent=2));(out/'config.json').chmod(0o600)
python='/root/NOID/source/experiments/native-vault/.build/python'
public=['/root/NOID/reserve-mainnet/ops/prepare-proof.py','/root/NOID/source-mainnet/experiments/native-vault/evm']
for name,exe,extra in [
 ('noid-solana-vault-fees','/usr/bin/node '+str(app/'relay-server.mjs'),public+[c['payerKey']]),
 ('noid-solana-vault-transport',python+'/bin/python '+str(app/'relay-transport.py'),['/root/NOID/source-mainnet/experiments/native-vault/tpu_bridge.py','/root/NOID/source-mainnet/experiments/native-vault/.build/relay/release/parano1dx-devnet-tpu-relay','/root/NOID/reserve-mainnet/ops/sol-rpc.json'])]:
    binds=[str(runtime),str(out/'config.json'),python,*extra]
    unit='\n'.join(['[Unit]','Description=NOID Solana vault fee service','After=network-online.target','[Service]',
      'WorkingDirectory='+str(app),'ExecStart='+exe+' '+str(out/'config.json'),'Restart=on-failure','StateDirectory=noid-solana-vault-fees','StateDirectoryMode=0700',
      'UMask=0077','NoNewPrivileges=true','PrivateTmp=true','ProtectSystem=strict','ProtectKernelTunables=true','ProtectControlGroups=true','CapabilityBoundingSet=',
      'TemporaryFileSystem=/root','BindReadOnlyPaths='+' '.join(binds),'[Install]','WantedBy=multi-user.target',''])
    (out/(name+'.service')).write_text(unit)
    subprocess.run(['systemd-analyze','verify',str(out/(name+'.service'))],check=True)
subprocess.run(['node',str(R/'web/build.mjs'),str(out/'site')],check=True)
for f in (out/'site').iterdir():assert not any(s in f.name for s in ('harness','devnet-browser','recovery','private','config.json'))
(out/'manifest.json').write_text(json.dumps({'program':profile['program'],'elfSHA256':c['elfSHA256'],'originalProgram':c['legacy']['profile']['program'],
    'apiPort':8790,'transportPort':8791,'previousSite':str(Path('/var/www/noid-reserve-mainnets/current').resolve()),'servicesInstalled':False,'publicSiteChanged':False},indent=2))
print(json.dumps({'prepared':str(out),'unitsValidated':True,'productionChanged':False,'newProgramDeployed':False}))
