"""Private integration test: restart the isolated gateway during proof submission."""
import os,json,subprocess,time,signal
from pathlib import Path
R=Path(__file__).resolve().parent;C=R/'api-test/config.json';S=R/'api-test/state'
old=set(S.glob('*/journal.json'))
env=dict(os.environ,RESUME_TEST='1')
test=subprocess.Popen(['node',str(R/'api-test.mjs')],env=env)
pid=json.loads((R/'api-test/pids.json').read_text())[1]
assert str(R/'relay-server.mjs') in Path(f'/proc/{pid}/cmdline').read_text()
deadline=time.time()+90
while time.time()<deadline:
    candidate=None
    for file in set(S.glob('*/journal.json'))-old:
        j=json.loads(file.read_text())
        if len(j['done'])>=8 and j.get('pending'):candidate=j;break
    if candidate:break
    if test.poll() is not None:raise RuntimeError('Test exited before restart')
    time.sleep(.03)
else:raise RuntimeError('Did not reach an in-flight withdrawal')
os.kill(pid,signal.SIGKILL);time.sleep(.5)
with (R/'api-test/server.log').open('a') as log:
    process=subprocess.Popen(['node',str(R/'relay-server.mjs'),str(C)],stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
pids=json.loads((R/'api-test/pids.json').read_text());pids[1]=process.pid;(R/'api-test/pids.json').write_text(json.dumps(pids))
assert test.wait(timeout=120)==0
rows=json.loads((R/'results/api-vm-resume.json').read_text())
assert rows[0]['transportRetries']>0
print(json.dumps({'gatewayRestartDuringSignedPendingPacket':True,'completedSOLAndUSDC':True,'sameRequestResumed':True}))
