"""Install isolated staging services; never copy state or start real withdrawals."""
from pathlib import Path
import subprocess

SOURCE = Path('/opt/noid/releases/e90bb51')
UPSTREAM = '/opt/noid/upstream/11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c/experiments/native-vault'
NODE = '/opt/noid/toolchains/node-v22.18.0-linux-x64/bin/node'
PYTHON = '/opt/noid/toolchains/python-3.12/bin/python'
COMMON = '''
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
'''


def unit(name, command, extra):
    return f'''[Unit]
Description={name} (dedicated NOID server)
After=network-online.target
Wants=network-online.target
[Service]
DynamicUser=yes
UMask=0077
WorkingDirectory={SOURCE}
ExecStart={command}
Restart=on-failure
RestartSec=5
{extra}
{COMMON}
[Install]
WantedBy=multi-user.target
'''


def main():
    for directory in ('/opt/noid/config', '/opt/noid/assets'):
        Path(directory).chmod(0o755)
    specs = {
        'noid-base-submitter': (f'{NODE} {SOURCE}/submitter/service.mjs', '''StateDirectory=noid-base-submitter
StateDirectoryMode=0700
LoadCredential=key:/etc/noid/credentials/base/key
Environment=SUBMITTER_PORT=8792
Environment=SUBMITTER_ORIGINS=https://vault.parano1d.me
Environment=BASE_RPC=https://mainnet.base.org'''),
        'noid-native-app': (f'{NODE} {SOURCE}/native-gateway/service.mjs', '''IPAddressDeny=any
IPAddressAllow=localhost
MemoryMax=192M
TasksMax=32'''),
        'noid-holder': (f'/usr/bin/python3 {SOURCE}/multichain/phone/holder.py', '''StateDirectory=noid-holder
StateDirectoryMode=0700
Environment=NOID_RESERVE_VERIFY=/opt/noid/bin/reserve_verify'''),
        'noid-solana-existing-fees': (f'{NODE} {SOURCE}/multichain/solana-existing-vault-fees/relay-server.mjs /opt/noid/config/solana.json', f'''StateDirectory=noid-solana-existing-fees
StateDirectoryMode=0700
LoadCredential=key:/etc/noid/credentials/solana/key
Environment=NOID_PYTHON={PYTHON}
Environment=NOID_PREPARE_PROOF={SOURCE}/ops/prepare-proof.py
Environment=NOID_PROOF_SOURCE={UPSTREAM}/evm'''),
        'noid-solana-existing-transport': (f'{PYTHON} {SOURCE}/multichain/solana-existing-vault-fees/relay-transport.py /opt/noid/config/solana.json', f'''Environment=NOID_UPSTREAM_PATH={UPSTREAM}
Environment=NOID_TPU_RELAY_BINARY=/opt/noid/bin/parano1dx-devnet-tpu-relay
Environment=NOID_SOL_RPC_CONFIG=/opt/noid/config/sol-rpc.json'''),
    }
    for name, (command, extra) in specs.items():
        target = Path('/etc/systemd/system') / (name + '.service')
        if target.exists():
            raise SystemExit('Refusing to overwrite existing service: ' + name)
        target.write_text(unit(name, command, extra))
        subprocess.run(['systemd-analyze', 'verify', str(target)], check=True)
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    # Transport waits for its independently compiled binary; holder can answer status
    # before its helper is installed, but proof-login readiness is tested separately.
    for name in specs:
        if name != 'noid-solana-existing-transport':
            subprocess.run(['systemctl', 'enable', '--now', name], check=True)
    print('Four staging services started with empty state; transport awaits its build.')


if __name__ == '__main__':
    main()
