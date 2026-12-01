import json
from pathlib import Path
from playwright.sync_api import sync_playwright,expect
rows=[]
with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome')
    for width in (390,1440):
        page=browser.new_page(viewport={'width':width,'height':1000});errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        def api(route):
            url=route.request.url;d=route.request.post_data_json or {}
            if url.endswith('/rpc'):
                result=page.evaluate('(d)=>setupQA.rpc(d.method,d.params)',d)
            elif '/holder/' in url: result={'allowed':True}
            elif url.endswith('/availability'): result={'ready':True,'chain':'solana-mainnet','status':'Ready'}
            elif url.endswith('/pending'): result=[]
            else: raise AssertionError('Unexpected API '+url)
            route.fulfill(status=200,json=result)
        page.route('**/api/**',api)
        page.goto('http://127.0.0.1:18808/integration-only.html?network=solana-mainnet')
        page.evaluate("setupQA.open('USDC')")
        expect(page.get_by_role('button',name='Set up USDC receiving',exact=True)).to_be_visible()
        expect(page.get_by_role('button',name='Copy vault address',exact=True)).to_have_count(0)
        expect(page.get_by_text('0.00148844 SOL',exact=True)).to_be_visible()
        page.evaluate('setupQA.existing(true)')
        page.get_by_role('button',name='Recheck account status').click()
        expect(page.get_by_role('button',name='Copy vault address',exact=True)).to_be_enabled()
        expect(page.get_by_text('USDC receiving is ready.',exact=False)).to_be_visible()
        expect(page.get_by_role('button',name='Set up USDC receiving',exact=True)).to_have_count(0)
        page.get_by_label('Asset',exact=True).select_option('SOL')
        expect(page.get_by_role('button',name='Copy vault address',exact=True)).to_be_enabled()
        expect(page.get_by_text('Send SOL on Solana mainnet to this vault address.',exact=True)).to_be_visible()
        assert page.locator('#sheet-body').evaluate('(e)=>e.scrollWidth<=e.clientWidth')
        assert not errors,errors
        rows.append({'width':width,'fullWalletDepositFlow':True,'missingAccountBlocksCopyUntilReady':True,'setupCostShown':True,'readyCallbackReturnsToDeposit':True,'SOLDepositUnaffected':True,'browserErrors':errors})
        page.close()
    browser.close()
out=Path(__file__).resolve().parent/'results/usdc-setup-integration.json'
out.write_text(json.dumps(rows,indent=2));print(json.dumps(rows))
