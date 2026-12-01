"""Update only the isolated tracker, preserving its state and rollback source."""
from pathlib import Path
import hashlib
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.request
import urllib.error

source, digest = Path(sys.argv[1]), sys.argv[2]
if not re.fullmatch('[0-9a-f]{64}', digest) or hashlib.sha256(source.read_bytes()).hexdigest() != digest:
    raise RuntimeError('Source checksum mismatch')
unit = Path('/etc/systemd/system/noid-deposit-tracker.service')
original = unit.read_text()
pattern = r'ExecStart=/usr/bin/python3 /opt/noid/deposit-tracker/[0-9a-f]{16}/service.py'
if len(re.findall(pattern, original)) != 1:
    raise RuntimeError('Unexpected tracker unit')
destination = Path('/opt/noid/deposit-tracker') / digest[:16]
destination.mkdir(mode=0o755, exist_ok=False)
shutil.copyfile(source, destination / 'service.py')
(destination / 'service.py').chmod(0o644)
backup = Path('/opt/noid/backups') / ('deposit-tracker-update-' + time.strftime('%Y%m%d-%H%M%S'))
backup.mkdir(mode=0o700)
(backup / 'service.unit').write_text(original)
database = '/var/lib/noid-deposit-tracker/deposits.sqlite'
with sqlite3.connect(database) as db, sqlite3.connect(backup / 'deposits.sqlite') as saved:
    db.backup(saved)
try:
    unit.write_text(re.sub(pattern, f'ExecStart=/usr/bin/python3 {destination}/service.py', original))
    subprocess.run(['systemd-analyze', 'verify', str(unit)], check=True)
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', 'restart', 'noid-deposit-tracker'], check=True)
    for attempt in range(20):
        try:
            req = urllib.request.Request('http://127.0.0.1:8795/history', data=b'{}', headers={'Content-Type': 'application/json'})
            urllib.request.urlopen(req, timeout=2)
        except urllib.error.HTTPError as error:
            if error.code == 400:
                break
            raise
        except OSError:
            if attempt == 19:
                raise
            time.sleep(.25)
    print('Updated tracker; source SHA-256 ' + digest + '; state preserved; backup ' + str(backup))
except Exception:
    unit.write_text(original)
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', 'restart', 'noid-deposit-tracker'], check=True)
    raise
