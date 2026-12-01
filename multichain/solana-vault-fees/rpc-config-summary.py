import json
from pathlib import Path
from urllib.parse import urlparse
p=Path('/root/NOID/reserve-devnet/ops/sol-rpc.json')
d=json.loads(p.read_text())
print(json.dumps({k:(urlparse(v).hostname if isinstance(v,str) and '://' in v else type(v).__name__) for k,v in d.items()}))
