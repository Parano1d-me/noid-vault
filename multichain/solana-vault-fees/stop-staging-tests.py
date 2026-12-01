"""Stop only this task's isolated test services, never the live wallet services."""
from pathlib import Path
import json,os,signal
R=Path(__file__).resolve().parent
for folder in ('public-devnet','migration-devnet'):
    for f in (R/folder/'state').glob('*/journal.json'):assert json.loads(f.read_text())['stage'] in ('complete','rejected'),'Public test still active'
targets={str(R/f).encode() for f in ('relay-server.mjs','relay-transport.py','vm-rpc.py','devnet-preview.py')}
stopped=[]
for proc in Path('/proc').iterdir():
    if not proc.name.isdigit():continue
    try:args=(proc/'cmdline').read_bytes().split(b'\0')
    except (FileNotFoundError,PermissionError):continue
    if not targets.intersection(args):continue
    configs=[Path(a.decode()) for a in args if a.endswith(b'/config.json')]
    if configs and (configs[0].parent.parent!=R or configs[0].parent.name in ('mainnet','production-prepared')):continue
    os.kill(int(proc.name),signal.SIGTERM);stopped.append(int(proc.name))
print(json.dumps({'stoppedIsolatedTestPids':stopped,'productionServicesTouched':False}))
