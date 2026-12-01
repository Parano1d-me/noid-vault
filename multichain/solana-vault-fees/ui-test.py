import json
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
R=Path(__file__).resolve().parent;out=R/'results';out.mkdir(exist_ok=True)
rows=[]
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome')
    for width in (390,1440):
        page=browser.new_page(viewport={'width':width,'height':960});errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.goto('http://127.0.0.1:18808/ui-harness.html')
        page.get_by_label('Recipient Solana address').fill('3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v')
        page.get_by_role('button',name='Max',exact=True).click()
        expect(page.get_by_label('Amount in SOL')).to_have_value('0.09817336')
        page.get_by_role('button',name='Review withdrawal',exact=True).click()
        expect(page.get_by_text('0.09894336 SOL',exact=True)).to_be_visible()
        expect(page.get_by_text('0.00077 SOL',exact=True)).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        assert page.locator('#sheet-body').evaluate('(e)=>e.scrollWidth<=e.clientWidth')
        page.screenshot(path=str(out/f'sol-review-{width}.png'))
        page.evaluate("qa.open('USDC')")
        page.get_by_label('Recipient Solana address').fill('3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v')
        page.get_by_role('button',name='Max',exact=True).click()
        expect(page.get_by_label('Amount in USDC')).to_have_value('1.0')
        page.get_by_role('button',name='Review withdrawal',exact=True).click()
        expect(page.get_by_text('1.0 USDC + 0.00077 SOL',exact=True)).to_be_visible()
        page.screenshot(path=str(out/f'usdc-review-{width}.png'))
        page.evaluate("qa.setSOL('0'); qa.open('USDC')")
        page.get_by_label('Recipient Solana address').fill('3sfM22g8Q2BXMvddP5YMiByWUtm7NVVHSyJ9mjJ1XV3v')
        page.get_by_role('button',name='Max',exact=True).click()
        expect(page.locator('#error')).to_contain_text('Not enough SOL in the vault')
        assert page.evaluate('qa.stats().proofCount')==0
        assert not errors,errors
        rows.append({'width':width,'maxExcludesFee':True,'USDCUsesVaultSOL':True,'insufficientVaultSOLRejectedBeforeProof':True,'browserErrors':errors})
        page.close()
        page=browser.new_page(viewport={'width':width,'height':960})
        page.on('pageerror',lambda e:errors.append(str(e)))
        page.route('**/api/**',lambda route:route.fulfill(status=200,json={'allowed':False,'programReady':False,'ready':False,'status':'Deployment pending','program':'DrLK9cVnzRnPLSZDS3ecRkzdiTJ5o9Wh6Lrw2fMqTHXg','feesFromVault':True}))
        page.goto('http://127.0.0.1:18808/?network=solana-mainnet')
        expect(page.locator('#gas-card-title')).to_have_text('Withdrawals')
        expect(page.locator('#gas-card-funding')).to_be_hidden()
        expect(page.locator('#gas-card-actions')).to_be_hidden()
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        assert not errors,errors
        rows[-1]['wholeWalletBootWithoutGasFundingCard']=True
        page.close()
    browser.close()
(out/'ui.json').write_text(json.dumps(rows,indent=2));print(json.dumps(rows))
