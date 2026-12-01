"""Exercise the packaged/hardened service with the private VM, never mainnet."""
from pathlib import Path
import json,subprocess,shutil,time,urllib.request
R=Path(__file__).resolve().parent;P=R/'production-prepared';work=R/('package-test-'+str(int(time.time())));work.mkdir(mode=0o700)
c=json.loads((R/'api-test/config.json').read_text());assert c['rpc']=='http://127.0.0.1:8877'
unit='noid-existing-package-check-'+str(int(time.time()))
c.update(port=8795,state='/var/lib/'+unit,elf=str(P/'runtime/elf/existing.so'))
(work/'config.json').write_text(json.dumps(c));(work/'config.json').chmod(0o600)
for name in ('recovery','public.json'):shutil.copyfile(R/'api-test'/name,work/name)
python='/root/NOID/source/experiments/native-vault/.build/python'
binds=[str(P/'runtime'),str(work/'config.json'),python,c['payerKey'],'/root/NOID/reserve-mainnet/ops/prepare-proof.py','/root/NOID/source-mainnet/experiments/native-vault/evm']
args=['systemd-run','--unit='+unit,'--property=WorkingDirectory='+str(P/'runtime/app'),'--property=StateDirectory='+unit,
      '--property=StateDirectoryMode=0700','--property=UMask=0077','--property=NoNewPrivileges=true','--property=PrivateTmp=true',
      '--property=ProtectSystem=strict','--property=TemporaryFileSystem=/root','--property=BindReadOnlyPaths='+' '.join(binds),
      '/usr/bin/node',str(P/'runtime/app/relay-server.mjs'),str(work/'config.json')]
subprocess.run(args,check=True)
try:
    time.sleep(2)
    req=urllib.request.Request('http://127.0.0.1:8795/api/solana-mainnet/availability',data=b'{"chain":"solana-mainnet"}',headers={'Content-Type':'application/json'})
    with urllib.request.urlopen(req,timeout=20) as r:assert json.load(r)['ready']
    with (work/'test.log').open('w') as log:
        test=subprocess.run(['node',str(R/'withdrawal-test.mjs'),str(work)],stdout=log,stderr=log,timeout=240)
    assert test.returncode==0,'Inspect isolated packaged-service test log'
    result={'passed':True,'packagedRuntime':True,'hardenedFilesystem':True,'SOLAndUSDC':True,'environment':'private VM'}
    (R/'results/package-test.json').write_text(json.dumps(result,indent=2));print(json.dumps(result))
finally:subprocess.run(['systemctl','stop',unit],check=True)
