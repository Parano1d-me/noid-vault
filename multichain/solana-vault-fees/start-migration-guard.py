from pathlib import Path
import json,subprocess,os,signal,time,shutil
R=Path(__file__).resolve().parent;old=R/'migration-vm';work=R/'migration-vm-guard'
assert not work.exists()
for proc in Path('/proc').iterdir():
    if not proc.name.isdigit():continue
    try:args=(proc/'cmdline').read_bytes().split(b'\0')
    except (FileNotFoundError,PermissionError):continue
    if not any(str(R/f).encode() in args for f in ('relay-server.mjs','vm-rpc.py')):continue
    configs=[Path(a.decode()) for a in args if a.endswith(b'/config.json')]
    if not configs or configs[0].parent.parent!=R or not configs[0].parent.name.startswith('migration-vm'):continue
    for f in (configs[0].parent/'state').glob('*/migration.json'):assert json.loads(f.read_text())['stage'] in ('complete','rejected','paused')
    os.kill(int(proc.name),signal.SIGTERM)
time.sleep(1);work.mkdir(mode=0o700);c=json.loads((old/'config.json').read_text());c['state']=str(work/'state');(work/'config.json').write_text(json.dumps(c))
for name in ('recovery','public.json'):shutil.copyfile(old/name,work/name)
pids=[]
for name,args in [('vm',['/root/NOID/source/experiments/native-vault/.build/python/bin/python',str(R/'vm-rpc.py'),str(work/'config.json')]),('server',['node',str(R/'relay-server.mjs'),str(work/'config.json')])]:
    with (work/(name+'.log')).open('a') as log:pids.append(subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True).pid)
    time.sleep(1)
(work/'pids.json').write_text(json.dumps(pids))
subprocess.run(['node',str(R/'migration-guard-test.mjs'),str(work)],check=True)
