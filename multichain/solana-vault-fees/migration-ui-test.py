import json
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
R=Path(__file__).resolve().parent;rows=[]
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome')
    for width in (390,1440):
        page=browser.new_page(viewport={'width':width,'height':1100});errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.goto('http://127.0.0.1:18808/ui-harness.html');page.evaluate('qa.migrate()')
        expect(page.get_by_role('heading',name='Upgrade your Solana vault')).to_be_visible()
        expect(page.get_by_role('button',name='Manage original gas account')).to_be_visible()
        page.get_by_role('button',name='Review migration',exact=True).click()
        expect(page.get_by_role('button',name='Approve migration with passkey',exact=True)).to_be_visible()
        expect(page.get_by_text('0.00154 SOL',exact=True)).to_be_visible()
        assert page.locator('#sheet-body .code').count()==2
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        assert page.locator('#sheet-body').evaluate('(e)=>e.scrollWidth<=e.clientWidth')
        assert page.evaluate('qa.stats().proofCount')==0
        page.screenshot(path=str(R/'results'/f'migration-review-{width}.png'))
        page.get_by_role('button',name='Back',exact=True).click()
        page.get_by_label('Asset to move').select_option('USDC')
        page.get_by_role('button',name='Review migration',exact=True).click()
        expect(page.get_by_text('1.0 USDC',exact=True)).to_be_visible()
        assert not errors,errors
        rows.append({'width':width,'bothAddressesVisible':True,'feeAndAccountMinimumsVisible':True,'noProofBeforeApproval':True,'SOLAndUSDCReview':True,'originalGasAccessPreserved':True,'browserErrors':errors})
        page.close()
    browser.close()
(R/'results/migration-ui.json').write_text(json.dumps(rows,indent=2));print(json.dumps(rows))
