import json
from pathlib import Path
R=Path(__file__).resolve().parent
for f in sorted((R/'public-devnet/state').glob('*/journal.json'),key=lambda f:f.stat().st_mtime)[-4:]:
    j=json.loads(f.read_text())
    print(json.dumps({'id':j['id'],'asset':j['reviewed']['asset'],'stage':j['stage'],'done':len(j['done']),'feeReceipts':len(j.get('feeReceipts',{})),'progress':j.get('progress'),'error':j.get('error'),'signature':j.get('signature')}))
