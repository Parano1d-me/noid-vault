from pathlib import Path
import json,os,signal
R=Path(__file__).resolve().parent
stopped=[]
for pid in json.loads((R/'api-test/pids.json').read_text())+[880192]:
    file=Path(f'/proc/{pid}/cmdline')
    if not file.exists():continue
    command=file.read_text()
    assert str(R) in command
    assert any(n in command for n in ('vm-rpc.py','relay-server.mjs','http.server'))
    os.kill(pid,signal.SIGTERM);stopped.append(pid)
(R/'debug-vm.py').unlink(missing_ok=True)
print(json.dumps({'stoppedOnlyPrivateTestProcesses':stopped,'productionChanged':False}))
