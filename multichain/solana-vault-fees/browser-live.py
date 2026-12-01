"""Public devnet withdrawals through desktop Chrome with a virtual PRF passkey."""
import json,os,subprocess,time
from pathlib import Path
import win32crypt
from playwright.sync_api import sync_playwright,expect
R=Path(__file__).resolve().parent;out=R/'results';out.mkdir(exist_ok=True)
remote='/root/NOID/reserve-multichain/solana-vault-fees'
private=Path(os.environ['LOCALAPPDATA'])/'NOID-Reserve';private.mkdir(exist_ok=True)
secret=private/'sol-vault-fees-devnet-browser.dpapi'
results=[]
def profile(browser):
    ctx=browser.new_context(viewport={'width':1440,'height':1000});p=ctx.new_page()
    cdp=ctx.new_cdp_session(p);cdp.send('WebAuthn.enable');cdp.send('WebAuthn.addVirtualAuthenticator',{'options':{
      'protocol':'ctap2','ctap2Version':'ctap2_1','transport':'internal','hasResidentKey':True,'hasUserVerification':True,
      'hasPrf':True,'isUserVerified':True,'automaticPresenceSimulation':True}})
    p.goto('http://localhost:18808/devnet-browser.html');p.wait_for_function('!!window.qa')
    return ctx,p
def recover(p):
    code=win32crypt.CryptUnprotectData(secret.read_bytes(),None,None,None,0)[1].decode()
    p.locator('#recovery').fill(code);p.get_by_role('button',name='Restore test vault',exact=True).click();del code
    p.wait_for_function('qa.public()!==null || document.querySelector("#error").textContent',timeout=180000)
    expect(p.locator('#error')).to_have_text('');p.wait_for_function('!!qa.balances()',timeout=180000)
def pay(p,asset,value,recipient):
    p.evaluate('asset=>qa.open(asset)',asset)
    p.get_by_label('Recipient Solana address').fill(recipient)
    p.get_by_label('Amount in '+asset).fill(value)
    p.get_by_role('button',name='Review withdrawal',exact=True).click()
    expect(p.get_by_role('button',name='Approve with passkey',exact=True)).to_be_visible(timeout=90000)
    p.screenshot(path=str(out/f'devnet-review-{asset}.png'))
    p.get_by_role('button',name='Approve with passkey',exact=True).click()
    p.wait_for_function('qa.record()!==null || document.querySelector("#error").textContent',timeout=1200000)
    error=p.locator('#error').inner_text()
    if error:raise RuntimeError(error)
    record=p.evaluate('qa.record()');results.append(record)
    p.screenshot(path=str(out/f'devnet-receipt-{asset}.png'))
    (out/'browser-live-devnet.json').write_text(json.dumps({'environment':'Desktop Chrome on Windows; virtual PRF passkey; actual devnet; no physical phone measured','withdrawals':results},indent=2))
    print(json.dumps({'asset':asset,'passed':True,'payout':record['signature'],'proofMs':record['proofMs'],'totalMs':record['elapsedMs'],'vaultFeeLamports':record['feeLamports'],'actualNetworkFeesLamports':record['networkFeeLamports']}),flush=True)
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome',args=['--disable-background-timer-throttling'])
    ctx,p=profile(browser)
    if secret.exists():recover(p)
    else:
        p.get_by_role('button',name='Create test vault',exact=True).click()
        p.wait_for_function('!!qa.balances() || document.querySelector("#error").textContent',timeout=180000)
        expect(p.locator('#error')).to_have_text('')
        code=p.evaluate('qa.exportRecovery()');secret.write_bytes(win32crypt.CryptProtectData(code.encode(),'isolated devnet vault',None,None,None,0));del code
    public=p.evaluate('qa.public()');(out/'browser-public.json').write_text(json.dumps(public))
    subprocess.run(['ssh','contabo2','mkdir -p '+remote+'/browser-devnet'],check=True,capture_output=True)
    subprocess.run(['scp',str(out/'browser-public.json'),'contabo2:'+remote+'/browser-devnet/public.json'],check=True,capture_output=True)
    funded=subprocess.run(['ssh','contabo2','/root/NOID/source/experiments/native-vault/.build/python/bin/python '+remote+'/fund-devnet.py --browser'],check=True,capture_output=True,text=True)
    print(funded.stdout,flush=True)
    for _ in range(90):
        ready=subprocess.run(['ssh','contabo2','test -f '+remote+'/results/api-devnet-SOL.json'],capture_output=True)
        if ready.returncode==0:break
        time.sleep(10)
    else:raise RuntimeError('Previous relay test still reconciling')
    pay(p,'SOL','0.001',public['recipient']);ctx.close()
    # A completely new browser/passkey recovers the same on-chain vault.
    ctx,p=profile(browser);recover(p);assert p.evaluate('qa.public().vault')==public['vault']
    pay(p,'USDC','0.001',public['recipient']);ctx.close();browser.close()
