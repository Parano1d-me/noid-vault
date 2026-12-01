from pathlib import Path
import json,sys
R=Path(__file__).resolve().parent
for folder in (sys.argv[1:] or ['migration-vm','migration-devnet']):
    for path in (R/folder/'state').glob('*/migration.json'):
        b=json.loads(path.read_text());children=[]
        for child in b['children']:
            f=path.parent.parent/child/'journal.json'
            if f.exists():
                j=json.loads(f.read_text());children.append({'stage':j['stage'],'done':len(j['done']),'error':j.get('error'),'signature':j.get('signature')})
        print(json.dumps({'environment':folder,'id':b['id'],'asset':b['asset'],'stage':b['stage'],'error':b.get('error'),'children':children}))
