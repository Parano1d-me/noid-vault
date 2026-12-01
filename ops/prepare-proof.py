"""Expand a public proof in its job directory and compare its parameters to the deployment.

Exit 1: the proof itself does not expand or does not match the verifier.
Exit 75: local trouble (prover code missing, disk, memory); the same proof may succeed later.
"""
import importlib.util
import os
import sys
from pathlib import Path

job = Path(sys.argv[1]).resolve()
source = Path(os.environ.get('NOID_PROOF_SOURCE', '/root/NOID/source-mainnet/experiments/native-vault/evm'))
try:
    spec = importlib.util.spec_from_file_location('reserve_prepare', source / 'prepare.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
except Exception as error:
    print(f'prover code unavailable: {error}', file=sys.stderr)
    sys.exit(75)
module.HERE = job
module.RESULTS = job
try:
    module.generate()
    same = (job / 'VParameters.sol').read_bytes() == (source / 'VParameters.sol').read_bytes()
except (OSError, MemoryError) as error:
    print(f'local failure: {error}', file=sys.stderr)
    sys.exit(75)
if not same:
    raise ValueError('Proof parameters differ from the deployed verifier')
