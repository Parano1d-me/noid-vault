"""Expand public proof data locally; never accepts recovery material."""
import sys
from pathlib import Path
import prepare

if len(sys.argv) != 2:
    raise SystemExit('Expected one private temporary working directory')
job = Path(sys.argv[1]).resolve(strict=True)
prepare.HERE = prepare.RESULTS = job
prepare.generate()
if (job / 'VParameters.sol').read_text() != Path(__file__).with_name('VParameters.sol').read_text():
    raise ValueError('Unexpected proof parameters')
