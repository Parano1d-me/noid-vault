"""Collect public acceptance evidence only; never export credentials or recovery data."""
from pathlib import Path
import hashlib,json,subprocess,time,urllib.request,urllib.error

R=Path(__file__).resolve().parent
rows=json.loads((R/'results/withdrawals-mainnet-public.json').read_text())
assert len(rows)==2 and {r['asset'] for r in rows}=={'SOL','USDC'}
c=json.loads((R/'mainnet-smoke/config.json').read_text())
state=Path(c['state'])
for row in rows:
    checkpoint=json.loads((R/'mainnet-smoke'/('test-'+row['asset']+'.json')).read_text())
    bundle=json.loads((state/checkpoint['b']['id']/'bundle.json').read_text())
    assert bundle['stage']=='complete' and row['passed']
    children=[json.loads((state/i/'journal.json').read_text()) for i in bundle['children']]
    row['networkFeeLamports']=sum(j['feeLamports'] for j in children) if all(j.get('feeLamports') is not None for j in children) else None
    row['newRecipientTokenAccountRentLamports']=bundle['quote']['tokenSetup']
    row['timingMethod']='Server WASM prover plus public mainnet relay; not a physical phone measurement'
    row['timingIncludesTroubleshooting']=row['asset']=='SOL'
    row['paymentExplorer']='https://solscan.io/tx/'+row['payouts'][0]
    row['feeExplorer']='https://solscan.io/tx/'+row['payouts'][1]

browser=json.loads((R/'results/browser-live-devnet.json').read_text())
browser_rows=[]
for row in browser['withdrawals']:
    t=row['timing']
    browser_rows.append({'asset':row['asset'],'proofMs':row['proofMs'],'totalMs':row['elapsedMs'],
        'paymentMs':t['paymentAt']-t['approvedAt'],'quotedFeeLamports':row['feeLamports']})

checks={}
for name in ('withdrawal-guard','withdrawal-restart','package-test','ui','live-release-check'):
    p=R/'results'/(name+'.json')
    checks[name]=json.loads(p.read_text())

manifest=json.loads((R/'production-prepared/manifest.json').read_text())
sha=lambda f:hashlib.sha256(f.read_bytes()).hexdigest()
out={'recordedAtUTC':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),
     'site':'https://vault.parano1d.me/?network=solana-mainnet',
     'sameVaultAddress':True,'newProgramDeployment':False,'newProgramDeploymentCostSOL':0,
     'program':manifest['program'],'programSHA256':manifest['elfSHA256'],
     'paymentAndFeeAtomic':False,'twoFullProofs':True,'proofQueriesUnchanged':64,
     'userFundsSeparateGasWallet':False,'feesDeductedFromVaultSOL':True,
     'relayReusableBufferRentLamports':56032400,
     'fixedFeeIncludesAllowanceNotAutomaticRefund':True,
     'mainnet':rows,'browserDevnet':{'environment':browser['environment'],'withdrawals':browser_rows},
     'checks':checks,'release':manifest,
     'sourceSHA256':{s:sha(R/s) for s in ('relay-server.mjs','split-service.mjs','web/sol-fee-core.mjs','web/sol-split-ui.js','web/wallet.js')},
     'limits':['Functional testing, not an independent cryptographic audit.',
               'No physical phone timing measured.',
               'SOL mainnet timing includes pauses for transport troubleshooting.',
               'Relay temporarily fronts reusable storage and fees; the user reimburses the approved fixed fee from the vault.',
               'Payment precedes fee reimbursement; the two payments are not atomic.']}
(R/'results/release-evidence.json').write_text(json.dumps(out,indent=2))
print(json.dumps({'written':'results/release-evidence.json','mainnet':rows,'publicSiteChanged':manifest['publicSiteChanged']}))
