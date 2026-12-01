import json,sys
from pathlib import Path
R=Path(__file__).resolve().parent
for name in (('mainnet-smoke',) if '--mainnet' in sys.argv else ('public-devnet','api-test')):
    config=json.loads((R/name/'config.json').read_text());state=Path(config['state'])
    rows=[]
    for f in state.glob('*/bundle.json'):
        b=json.loads(f.read_text())
        if b['stage']=='review':continue
        row={k:b.get(k) for k in ('id','asset','stage','error')};row['progress']=[]
        for child in b['children']:
            p=state/child/'journal.json'
            if p.exists():
                j=json.loads(p.read_text());row['progress'].append({'stage':j['stage'],'progress':j.get('progress'),'signature':j.get('signature'),'feeLamports':j.get('feeLamports')})
        rows.append(row)
    print(json.dumps({'test':name,'jobs':rows}))
