from pathlib import Path
import subprocess,json,time,sys
R=Path(__file__).resolve().parent
live='--devnet' in sys.argv;name='public-devnet' if live else 'api-test';C=str(R/name/'config.json')
python='/root/NOID/source/experiments/native-vault/.build/python/bin/python'
tasks=[('transport',[python,str(R/'relay-transport.py'),C])] if live else [('vm',[python,str(R/'vm-rpc.py'),C])]
tasks.append(('server',['node',str(R/'relay-server.mjs'),C]));pids=[]
for label,args in tasks:
    with (R/name/(label+'.log')).open('a') as log:
        p=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True);pids.append(p.pid)
    time.sleep(1)
(R/name/'pids.json').write_text(json.dumps(pids));print(json.dumps({'processes':pids,'test':name}))
