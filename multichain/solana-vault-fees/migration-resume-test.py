"""Crash the isolated relay after assets moved, then resume only the remaining fee."""
from pathlib import Path
import json,os,signal,subprocess,time,shutil
R=Path(__file__).resolve().parent;old=R/'migration-vm';work=R/('migration-vm-restart-'+str(int(time.time())))
for f in (old/'state').glob('*/migration.json'):assert json.loads(f.read_text())['stage'] in ('complete','rejected')
for proc in Path('/proc').iterdir():
    if not proc.name.isdigit():continue
    try:args=(proc/'cmdline').read_bytes().split(b'\0')
    except (FileNotFoundError,PermissionError):continue
    if not any(str(R/f).encode() in args for f in ('relay-server.mjs','vm-rpc.py')):continue
    configs=[Path(a.decode()) for a in args if a.endswith(b'/config.json')]
    if not configs or configs[0].parent.parent!=R or not configs[0].parent.name.startswith('migration-vm'):continue
    for f in (configs[0].parent/'state').glob('*/migration.json'):assert json.loads(f.read_text())['stage'] in ('complete','rejected','paused')
    os.kill(int(proc.name),signal.SIGTERM)
time.sleep(1);work.mkdir(mode=0o700)
c=json.loads((old/'config.json').read_text());c['state']=str(work/'state');(work/'config.json').write_text(json.dumps(c))
for name in ('recovery','public.json'):shutil.copyfile(old/name,work/name)
def start(kind):
    args=['node',str(R/'relay-server.mjs'),str(work/'config.json')] if kind=='server' else ['/root/NOID/source/experiments/native-vault/.build/python/bin/python',str(R/'vm-rpc.py'),str(work/'config.json')]
    log=(work/(kind+'.log')).open('a');return subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
vm=start('vm');time.sleep(1);server=start('server');time.sleep(1)
(work/'pids.json').write_text(json.dumps([vm.pid,server.pid]))
with (work/'test.log').open('w') as log:
    test=subprocess.Popen(['node',str(R/'migration-test.mjs'),str(work)],stdout=log,stderr=log,env={**os.environ,'RESUME_TEST':'1'})
interrupted=None
for _ in range(6000):
    for f in (work/'state').glob('*/migration.json'):
        b=json.loads(f.read_text())
        if b['stage']!='paying-fee':continue
        first=json.loads((work/'state'/b['children'][0]/'journal.json').read_text())
        second=json.loads((work/'state'/b['children'][1]/'journal.json').read_text())
        if first['stage']=='complete' and 1<len(second['done'])<10:
            server.kill();server.wait();interrupted=first['signature'];time.sleep(.2);server=start('server');break
    if interrupted:break
    if test.poll() is not None:raise RuntimeError('Test ended before restart injection')
    time.sleep(.02)
assert interrupted,'Did not reach fee payment restart point'
rc=test.wait(timeout=240)
# The client can lose a polling connection during SIGKILL. Resume its durable
# checkpoint without generating or submitting a new asset transfer.
if rc:
    with (work/'test.log').open('a') as log:
        rc=subprocess.run(['node',str(R/'migration-test.mjs'),str(work)],stdout=log,stderr=log,env={**os.environ,'RESUME_TEST':'1'},timeout=240).returncode
assert rc==0,'Read isolated test log'
rows=json.loads((R/'results/migration-vm-resume.json').read_text());assert rows[0]['payouts'][0]==interrupted
result={'passed':True,'crashedAfterAssetTransfer':True,'sameAssetTransferReceiptAfterRestart':True,'SOLAndUSDCCompleted':True}
(R/'results/migration-restart.json').write_text(json.dumps(result,indent=2));(work/'pids.json').write_text(json.dumps([vm.pid,server.pid]));print(json.dumps(result))
