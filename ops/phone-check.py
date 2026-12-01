"""Mainnet recovery smoke using Chromium's virtual platform authenticator on Windows."""
import json,os,re,sys,subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
import win32crypt
private=Path(os.environ['LOCALAPPDATA'])/'NOID-Reserve'
login=(private/'phone-login.txt').read_text()
url=re.search(r'https://[^\s]+',login)[0]
password=re.search(r'Password: (.+)',login).group(1)
backup=private/'smoke-backup.dpapi'
sol='--sol' in sys.argv or '--sol-vm' in sys.argv
vm='--sol-vm' in sys.argv
public=private/('smoke-sol-public.json' if sol else 'smoke-public.json')
sol_payer='AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi'
def sim_info(route):
    data=route.request.post_data_json
    assert data['chain']=='sol' and re.fullmatch('[0-9a-f]{64}',data['commitment'])
    code="import {address} from './src/network.js';console.log(address('sol',process.argv[1]))"
    query="cd /root/NOID/reserve-mainnet && node --input-type=module -e \""+code+"\" "+data['commitment']
    addr=subprocess.check_output(['ssh','contabo2',query],text=True).strip()
    route.fulfill(json={'vault':addr,'initialized':True,'balance':'1000','nonce':'0','expiry':'100000'})
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome')
    for attempt in range(2):
        ctx=browser.new_context(**pw.devices['Pixel 7'],http_credentials={'username':'reserve','password':password})
        page=ctx.new_page();cdp=ctx.new_cdp_session(page);cdp.send('WebAuthn.enable')
        cdp.send('WebAuthn.addVirtualAuthenticator',{'options':{'protocol':'ctap2','ctap2Version':'ctap2_1','transport':'internal','hasResidentKey':True,'hasUserVerification':True,'isUserVerified':True,'automaticPresenceSimulation':True,'hasPrf':True}})
        page.on('pageerror',lambda e: print('Page error',str(e)[:200],flush=True))
        if vm:page.route('**/api/info',sim_info)
        page.goto(url)
        if backup.exists():
            page.click('#restore');page.fill('#code',win32crypt.CryptUnprotectData(backup.read_bytes(),None,None,None,0)[1].decode())
        else:
            page.click('#create');expect(page.locator("#code")).to_have_value(re.compile("^NR1-"))
            code=page.input_value('#code');backup.write_bytes(win32crypt.CryptProtectData(code.encode(),'NOID mainnet demo',None,None,None,0));del code
        page.click('#enroll')
        try:page.wait_for_selector('#open',timeout=25000)
        except Exception:raise RuntimeError(page.inner_text('#status') or 'Passkey enrollment did not finish')
        if sol:page.select_option('#chain','sol')
        page.click('#open')
        try:page.wait_for_selector('#details',timeout=35000)
        except Exception:raise RuntimeError(page.inner_text('#status') or 'Vault lookup did not finish')
        if page.locator('#activate').is_visible():
            if attempt:raise ValueError('Recovered a different vault')
            page.click('#activate')
            expect(page.locator("#address")).to_contain_text("Deposit address",timeout=120000)
        addr=page.inner_text('#address').split(' · ')[-1]
        if public.exists() and json.loads(public.read_text())['vault']!=addr:raise ValueError('Backup mismatch')
        obj={'chain':'Solana mainnet domain, local VM' if vm else ('Solana mainnet' if sol else 8453),'vault':addr,'balance':page.inner_text('#balance'),'cleanProfileRestored':bool(attempt),'platform':'Chrome virtual platform authenticator'}
        public.write_text(json.dumps(obj));print(json.dumps(obj),flush=True)
        if attempt and (vm or '--withdraw' in sys.argv) and obj['balance'].split()[0]!='0.0':
            if vm:
                def capture(route):
                    (private/'sol-vm-public-proof.json').write_text(json.dumps(route.request.post_data_json))
                    route.fulfill(status=409,json={'error':'Captured for local Solana VM replay'})
                page.route('**/api/withdraw',capture)
            page.fill('#to',sol_payer if sol else '0x0D84a9908E9a9f42801540b6bE00F37A27cbAb6e')
            page.fill('#amount','0.000000001' if sol else '0.000000000000000001')
            page.click('#review');page.wait_for_selector('#confirm')
            page.click('#confirm')
            expect(page.locator('#status')).to_have_text(re.compile('confirmed|margin|insufficient|failed|reconcile|Captured',re.I),timeout=1000000)
            print('Withdrawal:',page.inner_text('#status'),flush=True)
            if page.locator('#receipt').is_visible():print('Receipt:',page.locator('#receipt').get_attribute('href'),flush=True)
        ctx.close()
    browser.close()

