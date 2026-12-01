"""Install the approved v2.1.0 node on the new host with an empty database.

Run as root only on the new NOID host. No existing data or private keys are copied.
The RPC listener stays on loopback; the P2P listener uses the approved port 9600.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import urllib.request

VERSION = "2.1.0"
ARCHIVE = "parano1d-core-v2.1.0-linux-x86_64.tar.gz"
URL = "https://git.parano1d.org/ignotusnemo/parano1d/releases/download/v2.1.0/" + ARCHIVE
ARCHIVE_SHA256 = "f7c0ca22899e6a157fd61d0e140ba67b8c69c5a60d5bad19c6d2269adc6973fa"
BINARY_SHA256 = "c34333ccca45dc2e347b2976e659146b07765b2be0b7e6bd9125f1c6b3366472"
DEST = Path("/opt/noid/node/2.1.0")
UNIT = Path("/etc/systemd/system/noid-holder-node.service")

SERVICE = """[Unit]
Description=NOID mainnet node (fresh network sync)
After=network-online.target
Wants=network-online.target
[Service]
DynamicUser=yes
StateDirectory=noid-holder-node
StateDirectoryMode=0700
UMask=0077
WorkingDirectory=/var/lib/noid-holder-node
ExecStart=/opt/noid/node/2.1.0/parano1d --mode node --config /var/lib/noid-holder-node/node.toml --data-dir /var/lib/noid-holder-node/data --p2p-listen 0.0.0.0:9600 --rpc-listen 127.0.0.1:19601
Restart=on-failure
RestartSec=5
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictRealtime=yes
LockPersonality=yes
CapabilityBoundingSet=
AmbientCapabilities=
# libp2p uses netlink to discover local network interfaces.
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
[Install]
WantedBy=multi-user.target
"""


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def main():
    if os.geteuid() != 0:
        raise SystemExit("Root required for installation")
    if UNIT.exists() or Path("/var/lib/noid-holder-node").exists():
        raise SystemExit("Existing node installation found; refusing to overwrite or reset it")
    DEST.mkdir(parents=True, exist_ok=True)
    archive = DEST / ARCHIVE
    if not archive.exists():
        with urllib.request.urlopen(URL, timeout=60) as response, archive.open("xb") as out:
            while chunk := response.read(1024 * 1024):
                out.write(chunk)
    if digest(archive) != ARCHIVE_SHA256:
        raise SystemExit("Official archive checksum mismatch")
    binary = DEST / "parano1d"
    with tarfile.open(archive) as tar:
        matches = [m for m in tar.getmembers() if m.isfile() and Path(m.name).name == "parano1d"]
        if len(matches) != 1:
            raise SystemExit("Unexpected archive layout")
        # Extract only this regular file, without accepting archive paths or links.
        with tar.extractfile(matches[0]) as src, binary.open("wb") as out:
            while chunk := src.read(1024 * 1024):
                out.write(chunk)
    if digest(binary) != BINARY_SHA256:
        raise SystemExit("Node binary differs from the independently recorded deployed release")
    binary.chmod(0o755)
    subprocess.run([str(binary), "--version"], check=True)
    UNIT.write_text(SERVICE)
    subprocess.run(["systemd-analyze", "verify", str(UNIT)], check=True)
    subprocess.run(["systemctl", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "enable", "--now", "noid-holder-node"], check=True)
    evidence = {"version": VERSION, "source": URL, "archiveSha256": ARCHIVE_SHA256,
                "binarySha256": BINARY_SHA256, "initialisation": "empty state; fresh network sync",
                "rpc": "127.0.0.1:19601", "p2p": "0.0.0.0:9600", "dynamicUser": True}
    (DEST / "installation.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print(json.dumps(evidence))


if __name__ == "__main__":
    main()
