# Expands a native proof into EVM query paths for the fork tests, using the
# reference expander and proof parameters in independent-exit/.
import sys
from pathlib import Path
signer = Path(__file__).resolve().parents[3] / 'independent-exit'
sys.path.insert(0, str(signer))
import prepare
job = Path(sys.argv[1]).resolve()
prepare.HERE = prepare.RESULTS = job
prepare.generate()
if (job / 'VParameters.sol').read_text() != (signer / 'VParameters.sol').read_text():
    raise ValueError('Unexpected proof parameters')
