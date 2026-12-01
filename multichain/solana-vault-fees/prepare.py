"""Prepare isolated sources and public metadata. Does not alter production."""
from pathlib import Path
import hashlib,json,os,shutil
from solders.keypair import Keypair
R=Path(__file__).resolve().parent
old=R.parent/'streaming-mainnet'
os.umask(0o077)
if not (R/'source').exists():shutil.copytree(old/'source',R/'source')
shutil.copyfile(R/'lib.rs',R/'source/solana/src/lib.rs')
key=R/'program-key'
if not key.exists():key.write_bytes(bytes(Keypair()))
key.chmod(0o600)
program=str(Keypair.from_bytes(key.read_bytes()).pubkey())
(R/'program.json').write_text(json.dumps({'program':program}))
for profile in ('mainnet','devnet'):(R/'results'/profile).mkdir(parents=True,exist_ok=True)
for part in ('auth/src/stream.rs','solana/src/payment.rs'):
    assert (R/'source'/part).read_bytes()==(old/'source'/part).read_bytes()
print(json.dumps({'program':program,'cryptographicVerifierUnchanged':True,'productionChanged':False}))
