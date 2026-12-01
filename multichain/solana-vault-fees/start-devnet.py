from pathlib import Path
import subprocess,json,time
R=Path(__file__).resolve().parent;C=str(R/'public-devnet/config.json')
pids=[]
for name,args in [('transport',['/root/NOID/source/experiments/native-vault/.build/python/bin/python',str(R/'relay-transport.py'),C]),('server',['node',str(R/'relay-server.mjs'),C])]:
    with (R/'public-devnet'/f'{name}.log').open('a') as log:
        p=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
        pids.append(p.pid)
    time.sleep(1)
(R/'public-devnet/pids.json').write_text(json.dumps(pids));print(json.dumps({'devnetProcessIds':pids}))
