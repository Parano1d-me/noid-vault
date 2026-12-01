from pathlib import Path
import subprocess,json,time,os,signal
R=Path(__file__).resolve().parent
for f in (R/'public-devnet/state').glob('*/journal.json'):
    assert json.loads(f.read_text())['stage'] in ('complete','rejected'),'Finish live withdrawals before switching staging service'
for proc in Path('/proc').iterdir():
    if not proc.name.isdigit():continue
    try:args=(proc/'cmdline').read_bytes().split(b'\0')
    except (FileNotFoundError,PermissionError):continue
    if str(R/'public-devnet/config.json').encode() not in args:continue
    if not any(str(R/f).encode() in args for f in ('relay-server.mjs','relay-transport.py')):continue
    os.kill(int(proc.name),signal.SIGTERM)
time.sleep(2)
C=str(R/'migration-devnet/config.json');pids=[]
for name,args in [('transport',['/root/NOID/source/experiments/native-vault/.build/python/bin/python',str(R/'relay-transport.py'),C]),('server',['node',str(R/'relay-server.mjs'),C])]:
    with (R/'migration-devnet'/f'{name}.log').open('a') as log:
        p=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True);pids.append(p.pid)
    time.sleep(1)
(R/'migration-devnet/pids.json').write_text(json.dumps(pids));print(json.dumps({'devnetMigrationProcessIds':pids}))
