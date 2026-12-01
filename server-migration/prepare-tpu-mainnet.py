"""Build-tree adaptation of the pinned upstream's devnet-only transport.

Keep the exact genesis check, but pin it to the already approved mainnet. No
runtime override and no fallback to another network. The upstream tree stays
unchanged; compilation runs as noid-build against its committed lockfile.
"""
from pathlib import Path
import hashlib
import json
import shutil
import subprocess

REVISION = '11b17282d2d7acd84ad5e5538a1c9a41c7d8d95c'
source = Path('/opt/noid/upstream') / REVISION / 'experiments/native-vault/tpu-relay'
target = Path('/var/lib/noid-build/tpu-mainnet')
if target.exists():
    raise SystemExit('Refusing to overwrite an existing build tree')
shutil.copytree(source, target)
main = target / 'src/main.rs'
before = main.read_bytes()
text = before.decode()
devnet = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
mainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
assert text.count(devnet) == 1 and text.count('Devnet genesis required') == 1
main.write_text(text.replace(devnet, mainnet).replace('Devnet genesis required', 'Mainnet genesis required'))
record = {
    'upstreamRevision': REVISION,
    'sourceSha256': hashlib.sha256(before).hexdigest(),
    'adaptedSha256': hashlib.sha256(main.read_bytes()).hexdigest(),
    'cargoLockSha256': hashlib.sha256((target / 'Cargo.lock').read_bytes()).hexdigest(),
    'change': 'Only fixed genesis and its error label: devnet to mainnet',
    'rust': '1.96.0',
}
(target / 'mainnet-adaptation.json').write_text(json.dumps(record, indent=2) + '\n')
subprocess.run(['chown', '-R', 'noid-build:noid-build', str(target)], check=True)
print(json.dumps(record))
