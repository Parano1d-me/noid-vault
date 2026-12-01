"""Expose only the non-secret cleanup summary to the isolated alert service."""
import json
from pathlib import Path
import subprocess

UNIT = 'noid-solana-paused-alert.service'
ACCESS = '''BindReadOnlyPaths=-/run/private/noid-solana-quote-cleanup:/run/noid-solana-paused-summary
Environment=SUMMARY_FILE=/run/noid-solana-paused-summary/summary.json
'''
DROPIN = '[Service]\n' + ACCESS
ROOT = Path('/root/noid-migration-20261117/paused-monitor-access-fix')
PROBE = '''import errno, json, os, time
path = '/run/noid-solana-paused-summary/summary.json'
with open(path) as f: summary = json.load(f)
assert isinstance(summary['open'], list)
age = int(time.time()) - summary['at']
assert 0 <= age <= 1800
try:
    fd = os.open(path, os.O_WRONLY)
except OSError as e:
    assert e.errno in (errno.EROFS, errno.EACCES)
else:
    os.close(fd)
    raise AssertionError('Summary must be read-only')
blocked = ['/run/private', '/etc/noid/credentials', '/var/lib/noid-solana-existing-fees', '/var/lib/noid-base-submitter']
for directory in blocked:
    assert not os.access(directory, os.R_OK | os.X_OK), directory
print(json.dumps({'summaryReadable': True, 'summaryReadOnly': True, 'summaryAgeSeconds': age, 'pausedCount': sum(w.get('stage') == 'paused' for w in summary['open']), 'openCount': len(summary['open']), 'privateDirectoriesInaccessible': True, 'fundsMoved': False}))
'''

def run(*args):
    return subprocess.run(args, check=True, text=True, capture_output=True).stdout

def main():
    assert Path('/run/noid-solana-quote-cleanup').resolve() == Path('/run/private/noid-solana-quote-cleanup')
    assert Path('/run/private/noid-solana-quote-cleanup/summary.json').is_file()
    target = Path('/etc/systemd/system') / (UNIT + '.d/40-summary-readonly.conf')
    predecessor = DROPIN.replace('BindReadOnlyPaths=-', 'BindReadOnlyPaths=')
    assert not target.exists() or target.read_text() in (DROPIN, predecessor), 'Unexpected existing drop-in'
    base = Path('/etc/systemd/system') / UNIT
    content = base.read_text()
    ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    (ROOT / 'unit-before.conf').write_text(content)
    if target.exists() and not (ROOT / 'dropin-before.conf').exists():
        (ROOT / 'dropin-before.conf').write_text(target.read_text())
    probe_script = Path('/run/noid-summary-access-check.py')
    probe_unit = Path('/run/systemd/system/noid-summary-access-check.service')
    assert not probe_script.exists() and not probe_unit.exists()
    # Same service sandbox, no credentials, alert state, network, or alert code.
    lines = [line for line in content.splitlines() if not line.startswith(('LoadCredential=', 'StateDirectory=', 'StateDirectoryMode='))]
    lines = ['ExecStart=/usr/bin/python3 /run/noid-summary-access-check.py' if line.startswith('ExecStart=') else line for line in lines]
    probe_script.write_text(PROBE)
    probe_script.chmod(0o644)
    probe_unit.write_text('\n'.join(lines) + '\n[Service]\n' + ACCESS + 'PrivateNetwork=yes\n')
    try:
        run('systemd-analyze', 'verify', str(probe_unit))
        run('systemctl', 'daemon-reload')
        run('systemctl', 'start', probe_unit.name)
        logs = run('journalctl', '-u', probe_unit.name, '-o', 'cat', '--no-pager', '-n', '12')
        result = next(json.loads(line) for line in reversed(logs.splitlines()) if line.startswith('{'))
        assert result['summaryReadable'] and result['summaryReadOnly'] and result['privateDirectoriesInaccessible']
        # Missing runtime data must reach the alert's existing blind-state check,
        # not prevent systemd from starting the monitor at all.
        missing = '/run/private/noid-summary-access-check-missing'
        assert not Path(missing).exists()
        probe_script.write_text("import json, os\nassert not os.path.exists('/run/noid-solana-paused-summary/summary.json')\nprint(json.dumps({'missingSummaryDetectable': True}))\n")
        probe_unit.write_text('\n'.join(lines) + '\n[Service]\n' + ACCESS.replace('/run/private/noid-solana-quote-cleanup', missing) + 'PrivateNetwork=yes\n')
        run('systemctl', 'daemon-reload')
        run('systemctl', 'start', probe_unit.name)
        logs = run('journalctl', '-u', probe_unit.name, '-o', 'cat', '--no-pager', '-n', '12')
        missing_result = next(json.loads(line) for line in reversed(logs.splitlines()) if line.startswith('{'))
        assert missing_result['missingSummaryDetectable']
        result.update(missing_result)
        (ROOT / 'sandbox-verification.json').write_text(json.dumps(result, indent=2) + '\n')
    finally:
        probe_unit.unlink()
        probe_script.unlink()
        run('systemctl', 'daemon-reload')
    target.parent.mkdir(mode=0o755, exist_ok=True)
    target.write_text(DROPIN)
    run('systemd-analyze', 'verify', str(base))
    run('systemctl', 'daemon-reload')
    # Leave existing alert timers and notification history alone. Normal runs
    # will observe recovery using the existing two-observation policy.
    print(json.dumps({'installed': str(target), 'verification': result, 'automaticAlertScheduleUnchanged': True}))

if __name__ == '__main__':
    main()
