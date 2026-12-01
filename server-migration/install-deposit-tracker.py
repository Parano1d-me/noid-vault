"""Install only the owner's approved read-only deposit tracker on the new host.

Usage: python3 install-deposit-tracker.py SOURCE_FILE SHA256
Preserves relay/runtime releases; validates nginx before reload and rolls back.
"""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess
import sys
import time
import urllib.request

def run(*args):
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout

def main():
    source, digest = Path(sys.argv[1]), sys.argv[2]
    if '62.171.179.130' not in run('hostname', '-I').split():
        raise RuntimeError('Not the approved dedicated server')
    if hashlib.sha256(source.read_bytes()).hexdigest() != digest:
        raise RuntimeError('Source checksum mismatch')
    unit = Path('/etc/systemd/system/noid-deposit-tracker.service')
    limits = Path('/etc/nginx/conf.d/noid-deposits-limits.conf')
    config = Path('/etc/nginx/conf.d/noid-production.conf')
    if unit.exists() or limits.exists():
        raise RuntimeError('Tracker already installed; explicit update required')
    original = config.read_bytes()
    marker = ' location ^~ /app/native-mainnet/ {'
    if original.decode().count(marker) != 1:
        raise RuntimeError('Unexpected production nginx layout')
    destination = Path('/opt/noid/deposit-tracker') / digest[:16]
    destination.mkdir(parents=True, mode=0o755, exist_ok=False)
    shutil.copyfile(source, destination / 'service.py')
    (destination / 'service.py').chmod(0o644)
    backup = Path('/opt/noid/backups') / ('deposit-tracker-' + time.strftime('%Y%m%d-%H%M%S'))
    backup.mkdir(parents=True, mode=0o700)
    (backup / 'noid-production.conf').write_bytes(original)
    service = f'''[Unit]
Description=NOID read-only deposit tracker
After=network-online.target noid-holder-node.service
Wants=network-online.target
[Service]
DynamicUser=yes
StateDirectory=noid-deposit-tracker
StateDirectoryMode=0700
UMask=0077
ExecStart=/usr/bin/python3 {destination}/service.py
Restart=on-failure
RestartSec=5
MemoryMax=256M
CPUQuota=50%
TasksMax=32
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictSUIDSGID=yes
RestrictRealtime=yes
RestrictNamespaces=yes
LockPersonality=yes
SystemCallArchitectures=native
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
InaccessiblePaths=-/etc/noid/credentials -/etc/ssh -/etc/letsencrypt -/etc/shadow -/etc/gshadow
[Install]
WantedBy=multi-user.target
'''
    location = ''' location = /app/deposits/history {
  if ($request_method != POST) { return 405; }
  auth_basic off;
  client_max_body_size 2k;
  client_body_timeout 5s;
  limit_req zone=noid_deposits burst=5 nodelay;
  limit_req zone=noid_deposits_all burst=10 nodelay;
  limit_req_status 429;
  proxy_read_timeout 10s;
  proxy_pass http://127.0.0.1:8795/history;
  proxy_set_header Authorization "";
  proxy_set_header Host vault.parano1d.me;
 }
'''
    try:
        unit.write_text(service)
        run('systemd-analyze', 'verify', str(unit))
        run('systemctl', 'daemon-reload')
        run('systemctl', 'enable', '--now', 'noid-deposit-tracker')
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
        limits.write_text('limit_req_zone $binary_remote_addr zone=noid_deposits:1m rate=30r/m;\n'
                          'limit_req_zone $server_name zone=noid_deposits_all:64k rate=120r/m;\n')
        config.write_text(original.decode().replace(marker, location + marker))
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        print(json.dumps(dict(installed=True, sourceSha256=digest, source=str(destination), backup=str(backup))))
    except Exception:
        config.write_bytes(original)
        limits.unlink(missing_ok=True)
        subprocess.run(['systemctl', 'disable', '--now', 'noid-deposit-tracker'], capture_output=True)
        unit.unlink(missing_ok=True)
        run('systemctl', 'daemon-reload')
        run('nginx', '-t')
        run('systemctl', 'reload', 'nginx')
        raise

if __name__ == '__main__':
    main()
