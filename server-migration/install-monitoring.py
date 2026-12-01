"""Stage existing monitors. Only cleanup starts; alert timers await funding/cutover."""
from pathlib import Path
import runpy
import subprocess

COMMON = runpy.run_path('/root/install-noid-services.py')['COMMON']
SOURCE = '/opt/noid/releases/e90bb51'
NODE = '/opt/noid/toolchains/node-v22.18.0-linux-x64/bin/node'
MONITOR = '/opt/noid/monitoring'


def main():
    units = {}
    for name, script, setting in (
        ('noid-base-submitter-alert', f'{SOURCE}/submitter/balance-alert.mjs', 'ALERT_BELOW_WEI=3000000000000000'),
        ('noid-solana-fee-alert', f'{SOURCE}/submitter/solana-fee-alert.mjs', 'ALERT_HEADROOM_LAMPORTS=5000000'),
        ('noid-solana-paused-alert', f'{MONITOR}/paused-alert.mjs', 'SUMMARY_MAX_AGE_SECONDS=1800'),
    ):
        # DynamicUser puts the cleanup runtime under /run/private. Expose only
        # its non-secret summary directory in the alert's mount namespace.
        summary_access = '''BindReadOnlyPaths=-/run/private/noid-solana-quote-cleanup:/run/noid-solana-paused-summary
Environment=SUMMARY_FILE=/run/noid-solana-paused-summary/summary.json
''' if name == 'noid-solana-paused-alert' else ''
        units[name + '.service'] = f'''[Unit]
Description={name} (dedicated server)
After=network-online.target
[Service]
Type=oneshot
DynamicUser=yes
StateDirectory={name}
StateDirectoryMode=0700
UMask=0077
LoadCredential=telegram-token:/etc/noid/credentials/telegram/telegram-token
LoadCredential=telegram-chat:/etc/noid/credentials/telegram/telegram-chat
Environment={setting}
{summary_access}
ExecStart={NODE} {script}
{COMMON}
InaccessiblePaths=-/var/lib/noid-solana-existing-fees -/var/lib/noid-base-submitter
'''
        units[name + '.timer'] = f'''[Unit]
Description={name} every five minutes
[Timer]
OnBootSec=8min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
'''
    # Cleanup is trusted maintenance of the relay journal, using its identity but
    # no operating credential, no networking and no access through /proc.
    units['noid-solana-quote-cleanup.service'] = f'''[Unit]
Description=Clean expired unused Solana quotes and write monitoring summary
[Service]
Type=oneshot
DynamicUser=yes
User=noid-solana-existing-fees
StateDirectory=noid-solana-existing-fees
StateDirectoryMode=0700
RuntimeDirectory=noid-solana-quote-cleanup
RuntimeDirectoryMode=0755
RuntimeDirectoryPreserve=yes
UMask=0077
ExecStart=/usr/bin/python3 {MONITOR}/cleanup.py --state /var/lib/private/noid-solana-existing-fees
{COMMON}
PrivateNetwork=yes
InaccessiblePaths=-/run/credentials -/proc
SystemCallFilter=~@debug
'''
    units['noid-solana-quote-cleanup.timer'] = '''[Unit]
Description=Clean expired unused Solana quotes every ten minutes
[Timer]
OnBootSec=5min
OnUnitActiveSec=10min
[Install]
WantedBy=timers.target
'''
    for name, content in units.items():
        target = Path('/etc/systemd/system') / name
        if target.exists():
            raise SystemExit('Refusing to overwrite ' + str(target))
        target.write_text(content)
    subprocess.run(['systemd-analyze', 'verify', *[str(Path('/etc/systemd/system') / name) for name in units]], check=True)
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', 'start', 'noid-solana-quote-cleanup.service'], check=True)
    subprocess.run(['systemctl', 'enable', '--now', 'noid-solana-quote-cleanup.timer'], check=True)
    hook = Path('/etc/letsencrypt/renewal-hooks/deploy/noid-nginx')
    hook.write_text('#!/bin/sh\n/usr/sbin/nginx -t && /usr/bin/systemctl reload nginx\n')
    hook.chmod(0o755)
    print('Cleanup active; alert timers installed but inactive until funded/cutover.')


if __name__ == '__main__':
    main()
