// Actual renderer in headless Chromium with a synthetic signer bridge only.
// No Electron, recovery material, owner profile, network request or payment.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { chromium } from '../independent-exit/node_modules/playwright/index.mjs';
const html = (await fs.readFile(new URL('../independent-exit/desktop/index.html', import.meta.url), 'utf8'))
  .replace('<script src="ui.js"></script>', '').replace('<link rel="stylesheet" href="style.css">', '');
const script = await fs.readFile(new URL('../independent-exit/desktop/ui.js', import.meta.url), 'utf8');
let browser;
before(async () => {
  browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
  console.log(`Headless supplementary renderer: ${process.platform === 'win32' ? 'Edge' : 'Chromium'} ${browser.version()}`);
});
after(async () => { await browser?.close(); });
const state = { mode: 'native', nativeBalance: '1000000', vault: 'o1' + '0'.repeat(58),
  pending: false, unfinished: [], withdrawals: true, depositBlocked: false };
async function fixture(t, initial = state) {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.route('**/*', route => route.abort());
  await page.setContent(html);
  await page.evaluate(() => {
    window.calls = { lock: 0, execute: 0, pending: 0, vault: 0 };
    window.signer = {
      mode: async () => ({ test: true, stored: false, versionInfo: { version: '0.1.0', build: 'abcdef0' } }),
      onBaseConfirmations: callback => { window.emitBaseConfirmations = callback; },
      walletStatus: async () => window.currentState,
      history: async () => window.historyRows || [],
      syncDeposits: async () => ({ message: 'Synthetic incoming tracking coverage.' }),
      copyHistoryTx: async id => { window.copiedHistoryId = id; },
      historyStages: async id => { window.loadedStageId = id; return window.stageRows || []; },
      openHistoryStage: async (id, index) => { window.openedStage = { id, index }; },
      openAddressExplorer: async (...args) => { window.explorerCalls = [...(window.explorerCalls || []), args]; },
      onProgress: callback => { window.emitProgress = callback; },
      lock: async () => { window.calls.lock++; },
      execute: async () => { window.calls.execute++; return { done: true, message: 'Withdrawal confirmed on NOID', txid: 'ab'.repeat(32) }; },
      pending: async () => { window.calls.pending++; return false; },
      vault: async () => { window.calls.vault++; return window.currentState; },
    };
  });
  await page.addScriptTag({ content: script });
  await page.evaluate(initial => { window.currentState = initial; render(initial); }, initial);
  return page;
}
test('version and source build are visible in the app', async t => {
  const page = await fixture(t);
  assert.equal(await page.locator('#app-version').innerText(), 'Version 0.1.0 · Build abcdef0');
  assert.equal(await page.locator('#app-version').isVisible(), true);
});

test('busy controls prevent concurrent operations while live progress remains accessible', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    document.getElementById('holder-refresh').disabled = true;
    window.running = action(async () => {
      tab('send'); step('send-progress');
      await new Promise(resolve => { window.releaseAction = resolve; });
    });
  });
  for (const id of ['lock', 'send-confirm']) assert.equal(await page.locator('#' + id).isDisabled(), true);
  // The vault selector is a row of buttons; every one of them is locked while busy.
  const vaultButtons = await page.locator('#vault button').all();
  assert(vaultButtons.length >= 3);
  for (const button of vaultButtons) assert.equal(await button.isDisabled(), true);
  assert.equal(await page.evaluate(() => document.querySelector('main').inert), false);
  await page.evaluate(() => {
    document.getElementById('lock').dispatchEvent(new Event('click', { bubbles: true }));
    document.getElementById('send-confirm').dispatchEvent(new Event('click', { bubbles: true }));
    window.emitProgress({ message: 'Waiting for NOID confirmations (1 of 6).', step: 3 });
  });
  assert.deepEqual(await page.evaluate(() => [window.calls.lock, window.calls.execute]), [0, 0]);
  assert.equal(await page.locator('#status').innerText(), 'Waiting for NOID confirmations (1 of 6).');
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  assert(nodes.some(node => !node.ignored && node.role?.value === 'status'));
  assert(nodes.some(node => !node.ignored && node.name?.value === 'Waiting for NOID confirmations (1 of 6).'));
  assert(nodes.some(node => !node.ignored && node.name?.value === 'Sending your withdrawal'));
  assert.equal(await page.locator('#status').evaluate(element => element.closest('[inert], [aria-busy="true"]') !== null), false);
  await page.evaluate(() => { render({ ...window.currentState, pending: true, unfinished: [{ mode: 'native', text: 'Synthetic unfinished payment' }] }); });
  assert.equal(await page.locator('#resume-wallet').isDisabled(), true, 'new controls are locked too');
  await page.evaluate(async () => { window.releaseAction(); await window.running; });
  assert.equal(await page.locator('#lock').isDisabled(), false);
  assert.equal(await page.locator('#holder-refresh').isDisabled(), true, 'preexisting disabled state survives');
  assert.equal(await page.locator('#execute').isDisabled(), true);
  assert.equal(await page.locator('#resume-wallet').isDisabled(), false);
  assert.equal(await page.locator('#send-review').isDisabled(), true, 'new pending state is preserved');
  assert.equal(await page.evaluate(() => document.querySelector('main').dataset.busy), undefined);
});
test('newly enabled state is restored without unlocking controls during the operation', async t => {
  const page = await fixture(t, { ...state, withdrawals: false });
  assert.equal(await page.locator('#send-review').isDisabled(), true);
  await page.evaluate(() => {
    window.running = action(async () => {
      render({ ...window.currentState, withdrawals: true });
      await new Promise(resolve => { window.releaseAction = resolve; });
    });
  });
  assert.equal(await page.locator('#send-review').isDisabled(), true);
  await page.evaluate(async () => { window.releaseAction(); await window.running; });
  assert.equal(await page.locator('#send-review').isDisabled(), false);
});
test('operation rejection restores controls and preserves their prior disabled states', async t => {
  const page = await fixture(t);
  await page.evaluate(async () => { await action(async () => { throw Error('Synthetic operation failure'); }); });
  assert.equal(await page.locator('#lock').isDisabled(), false);
  assert.equal(await page.locator('#execute').isDisabled(), true);
  assert.equal(await page.locator('#status').innerText(), 'Synthetic operation failure');
  assert.equal(await page.locator('#status').getAttribute('class'), 'bad');
  assert.equal(await page.evaluate(() => document.querySelector('main').dataset.busy), undefined);
});
test('verified receipt appears before refresh and survives a rejected balance read', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.signer.vault = () => { window.calls.vault++; return new Promise((_, reject) => { window.rejectRefresh = reject; }); };
    tab('send'); step('send-review-step');
  });
  await page.locator('#send-confirm').click();
  await page.waitForFunction(() => Boolean(window.rejectRefresh));
  assert.equal(await page.locator('#send-result').isVisible(), true, 'receipt does not wait for refresh');
  assert.equal(await page.locator('#result-title').innerText(), 'Withdrawal confirmed on NOID');
  assert.equal(await page.locator('#txid').innerText(), 'ab'.repeat(32));
  assert.equal(await page.locator('#send-done').isDisabled(), true);
  await page.evaluate(() => { window.rejectRefresh(Error('Synthetic refresh error with private diagnostic details')); });
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#result-title').innerText(), 'Withdrawal confirmed on NOID');
  assert.equal(await page.locator('#txid').innerText(), 'ab'.repeat(32));
  assert.equal(await page.locator('#status').innerText(), 'Payment confirmed; balance could not refresh.');
  assert.equal(await page.locator('#status').evaluate(element => element.classList.contains('bad')), false);
  assert.equal(await page.locator('#send-done').isDisabled(), false);
  assert.deepEqual(await page.evaluate(() => [window.calls.execute, window.calls.vault, window.calls.pending]), [1, 1, 0]);
});
test('an unconfirmed send failure retains its failure message and never displays success', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.signer.execute = async () => { throw Error('Synthetic send connection failed'); };
    window.signer.vault = async () => { throw Error('Synthetic refresh also failed'); };
    tab('send'); step('send-review-step');
  });
  await page.locator('#send-confirm').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#send-result').isVisible(), false);
  assert.equal(await page.locator('#status').innerText(), 'Synthetic send connection failed');
  assert.equal(await page.locator('#lock').isDisabled(), false);
});
test('verified success survives a refresh that resolves with unavailable network state', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.signer.vault = async () => ({ ...window.currentState, loaded: false, nativeBalance: null,
      withdrawals: false, notice: 'Synthetic network unavailable' });
    tab('send'); step('send-review-step');
  });
  await page.locator('#send-confirm').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#send-result').isVisible(), true);
  assert.equal(await page.locator('#result-title').innerText(), 'Withdrawal confirmed on NOID');
  assert.equal(await page.locator('#txid').innerText(), 'ab'.repeat(32));
  assert.equal(await page.locator('#status').innerText(), 'Payment confirmed; balance could not refresh.');
  assert.equal(await page.locator('#status').evaluate(element => element.classList.contains('bad')), false);
});
test('history displays every supported coin, filters assets, copies IDs and clears when wallets change', async t => {
  for (const [mode, assets] of [['v2', ['ETH', 'USDC']], ['solana', ['SOL', 'USDC']], ['native', ['NOID']]]) {
    const page = await fixture(t, { ...state, mode, vault: `${mode}-vault`, eth: '1', sol: '1' });
    await page.evaluate(({ mode, assets }) => {
      window.historyRows = assets.map((asset, i) => ({ id: `row-${i}`, mode, vault: `${mode}-vault`, asset,
        amount: '1000000', recipient: 'synthetic-recipient', startedAt: '2026-11-17T02:00:00.000Z',
        status: 'confirmed', txid: `synthetic-tx-${i}`, fee: { amount: '1000', asset: assets[0], status: 'paid' } }));
    }, { mode, assets });
    await page.locator('#tab-history').click();
    await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
    assert.equal(await page.locator('#history-list > li').count(), assets.length);
    for (const asset of assets) assert.match(await page.locator('#history-list').innerText(), new RegExp(asset));
    if (assets.length > 1) {
      await page.locator('#history-asset').selectOption('USDC');
      assert.equal(await page.locator('#history-list > li').count(), 1);
    }
    await page.locator('#history-list summary').first().click();
    assert.match(await page.locator('#history-list').innerText(), /synthetic-recipient/);
    await page.locator('[data-history-copy]').first().click();
    await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
    assert.equal(await page.evaluate(() => window.copiedHistoryId), assets.length > 1 ? 'row-1' : 'row-0');
    await page.evaluate(() => render({ ...window.currentState, vault: 'a-different-wallet' }));
    assert.equal(await page.locator('#history-list > li').count(), 0);
    assert.equal(await page.locator('#history-empty').innerText(), 'No payments recorded yet.');
    await page.close();
  }
});

test('Base history expands seven or eight transactions and opens the exact stored stage', async t => {
  for (const count of [7, 8]) {
    const page = await fixture(t, { ...state, mode: 'v2', vault: '0x' + 'ab'.repeat(20), eth: '1' });
    await page.evaluate(count => {
      const transactions = Array.from({ length: count }, (_, i) => '0x' + String(i + 1).padStart(64, '0'));
      window.historyRows = [{ id: 'stages', mode: 'v2', vault: window.currentState.vault, asset: 'ETH',
        amount: '1000000', recipient: 'recipient', startedAt: '2026-11-18T02:00:00Z', status: 'confirmed',
        txid: transactions.at(-1), transactions }];
    }, count);
    await page.locator('#tab-history').click();
    await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
    const section = page.locator('.history-stages');
    assert.equal(await section.locator('summary').innerText(), `Withdrawal transactions (${count})`);
    assert.equal(await section.locator('a').first().isVisible(), false);
    await section.locator('summary').click();
    assert.equal(await section.locator('a').count(), count);
    assert.equal(await section.locator('strong').first().innerText(), count === 8 ? 'Create vault' : 'Initialize proof verification');
    assert.match(await section.locator('strong').last().innerText(), /batch 6.*Send payment and fee/);
    for (let i = 0; i < count; i++) {
      assert.equal(await section.locator('a').nth(i).getAttribute('href'), 'https://basescan.org/tx/0x' + String(i + 1).padStart(64, '0'));
      await section.locator('a').nth(i).click();
      await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
      assert.deepEqual(await page.evaluate(() => window.openedStage), { id: 'stages', index: i });
    }
    assert.equal(await page.evaluate(() => window.loadedStageId), undefined);
  }
});

test('older Base history loads stage hashes on expansion and retains the final link when unavailable', async t => {
  const page = await fixture(t, { ...state, mode: 'v2', vault: '0x' + 'ab'.repeat(20), eth: '1' });
  await page.evaluate(() => {
    window.historyRows = [{ id: 'older', mode: 'v2', vault: window.currentState.vault, asset: 'ETH',
      amount: '1000000', recipient: 'recipient', startedAt: '2026-11-18T02:00:00Z', status: 'confirmed',
      txid: '0x' + '7'.padStart(64, '0') }];
  });
  await page.locator('#tab-history').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  const section = page.locator('.history-stages');
  await section.locator('summary').click();
  await page.waitForFunction(() => window.loadedStageId === 'older' && !document.querySelector('main').dataset.busy);
  assert.match(await section.innerText(), /Earlier stage IDs are unavailable/);
  await section.locator('a').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.deepEqual(await page.evaluate(() => window.openedStage), { id: 'older', index: -1 });
  await page.evaluate(() => { window.stageRows = Array.from({ length: 7 }, (_, i) => '0x' + String(i + 1).padStart(64, '0')); });
  await section.getByRole('button', { name: 'Retry loading transactions' }).click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await section.locator('a').count(), 7);
  assert.equal(await section.getAttribute('open'), '');
});

test('history distinguishes unfinished and unknown outcomes, paginates and renders addresses as text', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.historyRows = Array.from({ length: 21 }, (_, i) => ({ id: `row-${i}`, mode: 'native', vault: window.currentState.vault,
      asset: 'NOID', amount: '10000', recipient: '<img src=x onerror=alert(1)>', startedAt: '2026-11-17T02:00:00.000Z',
      status: ['pending', 'expired', 'unknown'][i % 3], txid: null, fee: { amount: '9000', asset: 'NOID', status: 'approved' } }));
  });
  await page.locator('#tab-history').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#history-list > li').count(), 20);
  const labels = await page.locator('.history-state').allTextContents();
  for (const label of ['Unfinished', 'Expired — not sent', 'Outcome unknown']) assert(labels.includes(label));
  assert(!labels.includes('Confirmed'));
  await page.locator('#history-more').click(); assert.equal(await page.locator('#history-list > li').count(), 21);
  await page.locator('#history-list summary').first().click();
  assert.equal(await page.locator('#history-list img[onerror]').count(), 0);
  assert.match(await page.locator('#history-list').innerText(), /<img src=x/);
  assert.equal(await page.locator('[data-history-copy]').count(), 0);
});

test('history read failure is not shown as an empty history, and lock clears rendered records', async t => {
  const page = await fixture(t);
  await page.evaluate(() => { window.signer.history = async () => { throw Error('Synthetic history read failure'); }; });
  await page.locator('#tab-history').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.match(await page.locator('#history-empty').innerText(), /could not be loaded/);
  await page.evaluate(() => { window.signer.history = async () => [{ id: 'one', mode: 'native', vault: window.currentState.vault,
    asset: 'NOID', amount: '1', recipient: 'local-recipient', startedAt: '2026-11-17T02:00:00Z', status: 'confirmed', txid: 'public-id', fee: { amount: '1', asset: 'NOID', status: 'paid' } }]; });
  await page.locator('#history-refresh').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#history-list > li').count(), 1);
  await page.locator('#lock').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#history-list > li').count(), 0);
});

test('Receive, Send and History tabs use one tab stop and arrow/Home/End navigation', async t => {
  const page = await fixture(t);
  assert.equal(await page.locator('#tab-receive').getAttribute('tabindex'), '0');
  assert.equal(await page.locator('#tab-send').getAttribute('tabindex'), '-1');
  await page.locator('#tab-receive').focus(); await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'tab-send');
  assert.equal(await page.locator('#tab-send').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#receive').isVisible(), false);
  assert.equal(await page.locator('#send').isVisible(), true);
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'tab-history');
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'tab-history');
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'tab-receive');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'tab-history');
});
test('view and step changes focus headings and defer disabled field focus until idle', async t => {
  const page = await fixture(t);
  await page.evaluate(() => { show('login'); });
  assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('#login h2')), true);
  await page.evaluate(() => { render(window.currentState); tab('send'); step('send-review-step'); });
  assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('#send-review-step h2')), true);
  await page.evaluate(() => {
    window.running = action(async () => {
      step('send-form'); await new Promise(resolve => { window.releaseAction = resolve; });
    });
  });
  assert.notEqual(await page.evaluate(() => document.activeElement.id), 'send-asset');
  await page.evaluate(async () => { window.releaseAction(); await window.running; });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'send-asset');
});
test('rounded balances expose their exact amount and asset to assistive technology', async t => {
  const page = await fixture(t, { ...state, mode: 'v2', eth: '123456789123456789', usdc: '1234567' });
  assert.equal(await page.locator('#eth').getAttribute('title'), '0.123456789123456789');
  assert.equal(await page.locator('#eth').getAttribute('aria-label'), 'ETH balance: 0.123456789123456789');
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  assert(nodes.some(node => !node.ignored && node.role?.value === 'group' && node.name?.value === 'ETH balance: 0.123456789123456789'));
  await page.evaluate(() => { render({ ...window.currentState, eth: null }); });
  assert.equal(await page.locator('#eth').getAttribute('aria-label'), 'ETH balance not loaded');
});

test('balance logo follows selected vault and native wallet hides USDC', async t => {
  const page = await fixture(t);
  for (const [mode, coin, logo] of [['native', 'NOID', 'noid-logo.png'], ['solana', 'SOL', 'solana-mark.svg'], ['reimbursed', 'ETH', 'ethereum-mark.svg']]) {
    await page.evaluate(mode => render({ ...window.currentState, mode, eth: '1000000000000000000', sol: '1000000000', usdc: '1000000' }), mode);
    assert.equal(await page.locator('#coin').innerText(), coin);
    assert.equal(await page.locator('#coin-logo').getAttribute('src'), logo);
    assert.equal(await page.locator('#coin-logo').getAttribute('alt'), '');
    assert.equal(await page.locator('#usdc-box').isHidden(), mode === 'native');
  }
});


test('Base confirmation checking stays on progress while controls for other vaults become available', async t => {
  const page = await fixture(t, { ...state, mode: 'v2', eth: '1000000' });
  await page.evaluate(async () => {
    window.signer.execute = async () => ({ awaitingConfirmations: true, message: 'Waiting for 600 Base confirmations' });
    window.currentState = { ...window.currentState, pending: true, unfinished: [{ mode: 'v2', text: 'Saved Base payment', checking: true }] };
    await action(() => send(() => window.signer.execute()));
  });
  assert.equal(await page.locator('#send-progress').isVisible(), true);
  assert.equal(await page.locator('#lock').isDisabled(), false);
  for (const button of await page.locator('#vault button').all()) assert.equal(await button.isDisabled(), false);
  assert.equal(await page.locator('#unfinished button').count(), 0);
  assert.match(await page.locator('#unfinished').innerText(), /Waiting for 600 Base confirmations — checking automatically/);
  assert.equal(await page.locator('#send-review').isDisabled(), true);
  assert.equal(await page.locator('#steps li.now').innerText(), 'Both providers verify 600 Base confirmations');
  await page.evaluate(() => {
    window.currentState = { ...window.currentState, pending: false, unfinished: [] };
    window.emitBaseConfirmations({ mode: 'v2', done: true, txid: 'synthetic-base-tx', message: 'Withdrawal confirmed on Base' });
  });
  await page.waitForFunction(() => !document.getElementById('send-result').hidden);
  assert.equal(await page.locator('#txid').innerText(), 'synthetic-base-tx');
  assert.equal(await page.locator('#unfinished').isHidden(), true);
});

test('only active Base checking hides Resume; stopped and reopened checks restore it without disturbing another vault', async t => {
  const page = await fixture(t, { ...state, mode: 'solana', sol: '1000000000', unfinished: [
    { mode: 'v2', text: 'Saved Base payment', checking: true },
    { mode: 'native', text: 'Saved NOID payment' },
  ] });
  await page.evaluate(() => { tab('send'); step('send-review-step'); document.getElementById('rows').textContent = 'Solana review stays'; });
  assert.equal(await page.locator('[data-resume-mode="v2"]').count(), 0);
  assert.equal(await page.locator('[data-resume-mode="native"]').count(), 1);
  await page.evaluate(() => window.emitBaseConfirmations({ mode: 'v2', checking: true, message: 'Retrying provider' }));
  assert.equal(await page.locator('[data-resume-mode="v2"]').count(), 0);
  await page.evaluate(() => window.emitBaseConfirmations({ mode: 'v2', checking: false, message: 'Checks stopped; Resume' }));
  assert.equal(await page.locator('[data-resume-mode="v2"]').count(), 1);
  assert.equal(await page.locator('[data-resume-mode="native"]').count(), 1);
  assert.equal(await page.locator('#send-review-step').isVisible(), true);
  assert.equal(await page.locator('#rows').innerText(), 'Solana review stays');
  await page.evaluate(() => render({ ...window.currentState, mode: 'v2', pending: true,
    unfinished: [{ mode: 'v2', text: 'Reopened saved payment', checking: false }] }));
  assert.equal(await page.locator('[data-resume-mode="v2"]').isVisible(), true);
  assert.doesNotMatch(await page.locator('#unfinished').innerText(), /checking automatically/);
});

test('Base completion preserves another vault review and never invokes vault switching', async t => {
  const page = await fixture(t, { ...state, mode: 'solana', sol: '1000000000', unfinished: [{ mode: 'v2', text: 'Saved Base payment' }] });
  await page.evaluate(() => {
    tab('send'); step('send-review-step'); status('Check Solana payment');
    document.getElementById('rows').textContent = 'Synthetic reviewed Solana payment';
    window.currentState = { ...window.currentState, unfinished: [] };
    window.emitBaseConfirmations({ mode: 'v2', done: true, txid: 'synthetic-base-tx', message: 'Withdrawal confirmed on Base' });
  });
  await page.waitForFunction(() => document.getElementById('unfinished').hidden);
  assert.equal(await page.locator('#send-review-step').isVisible(), true);
  assert.equal(await page.locator('#rows').innerText(), 'Synthetic reviewed Solana payment');
  assert.equal(await page.locator('#status').innerText(), 'Check Solana payment');
  assert.equal(await page.evaluate(() => window.calls.vault), 0);
});

test('Base updates wait for a busy operation and are discarded by locking', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.running = action(async () => {
      tab('send'); step('send-progress'); status('Checking NOID');
      await new Promise(resolve => { window.releaseAction = resolve; });
      await start();
    });
    window.emitBaseConfirmations({ mode: 'v2', done: true, txid: 'stale-base-tx', message: 'Withdrawal confirmed on Base' });
  });
  assert.equal(await page.locator('#status').innerText(), 'Checking NOID');
  await page.evaluate(async () => { window.releaseAction(); await window.running; });
  assert.equal(await page.locator('#setup-code').isVisible(), true);
  assert.equal(await page.locator('#txid').innerText(), '');
});

test('address explorer link opens only on a click and follows wallet changes without in-app navigation', async t => {
  const page = await fixture(t, { ...state, explorerUrl: 'https://noidexplorer.org/address/' + state.vault });
  await page.locator('#tab-history').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.evaluate(() => window.explorerCalls), undefined);
  const link = page.locator('#history-explorer');
  assert.equal(await link.getAttribute('href'), 'https://noidexplorer.org/address/' + state.vault);
  const before = page.url(); await link.click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.deepEqual(await page.evaluate(() => window.explorerCalls), [[]]);
  assert.equal(page.url(), before);
  await page.evaluate(() => render({ ...window.currentState, mode: 'v2', vault: '0x' + 'ab'.repeat(20),
    explorerUrl: 'https://basescan.org/address/0x' + 'ab'.repeat(20) }));
  assert.equal(await link.getAttribute('href'), 'https://basescan.org/address/0x' + 'ab'.repeat(20));
  await page.evaluate(() => render({ ...window.currentState, depositBlocked: true, vault: null, explorerUrl: null }));
  assert.equal(await link.isVisible(), false); assert.equal(await link.getAttribute('href'), null);
  await page.evaluate(() => start());
  assert.equal(await link.getAttribute('href'), null);
});

test('incoming payments display credit, sender and source without a fabricated fee; sync failure retains local rows', async t => {
  const page = await fixture(t);
  await page.evaluate(() => {
    window.historyRows = [{ id: 'incoming-test', direction: 'incoming', mode: 'native', vault: window.currentState.vault,
      recipient: window.currentState.vault, sender: 'public-sender', asset: 'NOID', amount: '10000', fee: null,
      status: 'received', startedAt: '2026-11-17T01:00:00Z', txid: 'ab'.repeat(32) }];
  });
  await page.locator('#tab-history').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.match(await page.locator('#history-list').innerText(), /\+ 0\.01 NOID/);
  assert.match(await page.locator('.history-state').innerText(), /Incoming/);
  await page.locator('#history-list summary').click();
  const text = await page.locator('#history-list').innerText();
  assert.match(text, /public-sender/); assert.match(text, /Deposit tracker/); assert.doesNotMatch(text, /Fee paid|Approved fee/);
  await page.evaluate(() => { window.signer.syncDeposits = async () => { throw Error('offline'); }; });
  await page.locator('#history-refresh').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#history-list > li').count(), 1);
  assert.match(await page.locator('#history-coverage').innerText(), /could not be refreshed.*retained/);
});

// FeeReserveV2: the Base vault ('v2') takes deposits; the previous Base vault ('current', FeeReserve v1)
// is withdraw-only: its address is shown for reference, never offered for copying, with a plain note.
test('the Base vault offers its deposit address; the previous Base vault is withdraw-only', async t => {
  const base = { ...state, mode: 'v2', vault: '0x' + 'ab'.repeat(20), eth: '1000000000000000000', usdc: '5000000' };
  const page = await fixture(t, base);
  assert.equal(await page.locator('#address-label').innerText(), 'Deposit address (Base network)');
  assert.equal(await page.locator('#address').innerText(), base.vault);
  assert.equal(await page.locator('#copy').isDisabled(), false);
  assert.equal(await page.locator('#address-note').innerText(), 'Send only ETH or USDC on the Base network to this address.');
  assert.equal(await page.locator('#vault [aria-pressed="true"]').getAttribute('data-mode'), 'v2');
  await page.evaluate(() => render({ ...window.currentState, mode: 'current', vault: '0x' + 'cd'.repeat(20) }));
  assert.equal(await page.locator('#address-label').innerText(), 'Previous vault address (Base network)');
  assert.equal(await page.locator('#copy').isDisabled(), true);
  assert.equal(await page.locator('#address-note').innerText(), 'This is your previous Base vault. It is only for taking funds out. Do not send new funds to it: new deposits go to your Base vault.');
  assert.equal(await page.locator('#vault [aria-pressed="true"]').getAttribute('data-mode'), 'current');
  assert.equal(await page.locator('#usdc-box').isVisible(), true);
  assert.equal(await page.locator('#send-review').isDisabled(), false, 'Send stays available for the previous vault');
  await page.evaluate(() => render({ ...window.currentState, mode: 'v2', vault: '0x' + 'ab'.repeat(20) }));
  assert.equal(await page.locator('#copy').isDisabled(), false);
});

test('a refused V2 payout is shown in history as not accepted, with the fee paid', async t => {
  const page = await fixture(t, { ...state, mode: 'v2', vault: '0x' + 'ab'.repeat(20), eth: '1' });
  await page.evaluate(() => {
    window.historyRows = [{ id: 'refused', mode: 'v2', vault: window.currentState.vault, asset: 'ETH', amount: '1000000',
      recipient: 'recipient', startedAt: '2026-11-30T02:00:00Z', status: 'payoutFailed', txid: '0x' + '7'.padStart(64, '0'),
      fee: { amount: '1000', asset: 'ETH', status: 'paid' } }];
  });
  await page.locator('#tab-history').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('.history-state').innerText(), 'Not accepted by the recipient');
  await page.locator('#history-list summary').first().click();
  assert.match(await page.locator('#history-list').innerText(), /Fee paid/);
});

test('Max is a labelled button that fills the amount from the main process, by keyboard too', async t => {
  const page = await fixture(t, { ...state, mode: 'v2', vault: '0x' + 'ab'.repeat(20), eth: '2000000000000000', usdc: '61829' });
  await page.evaluate(() => {
    window.maxCalls = [];
    window.signer.max = async (...args) => { window.maxCalls.push(args); return args[0] === 'ETH' ? '0.001166' : '0.061829'; };
    tab('send');
  });
  const max = page.getByRole('button', { name: 'Max amount' });
  assert.equal(await max.innerText(), 'Max');
  assert.equal(await max.getAttribute('type'), 'button');
  assert.equal(await max.isDisabled(), false);
  await page.locator('#send-asset').selectOption('USDC');
  await max.focus(); await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#send-amount').inputValue(), '0.061829');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'send-amount', 'focus moves to the filled amount');
  assert.equal(await page.locator('#status').innerText(), 'Filled in the maximum: 0.061829 USDC. Review shows the exact fee.');
  await page.locator('#send-asset').selectOption('ETH');
  await max.click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#send-amount').inputValue(), '0.001166');
  // Only the asset (and the development build's test service) go to the main process; it works out the rest.
  assert.deepEqual(await page.evaluate(() => window.maxCalls.map(([asset]) => asset)), ['USDC', 'ETH']);
});

test('Max is disabled while balances are unknown, a withdrawal is unfinished or the vault is busy', async t => {
  const page = await fixture(t);
  assert.equal(await page.locator('#send-max').isDisabled(), false);
  for (const change of [{ nativeBalance: null }, { loaded: false }, { pending: true }, { withdrawals: false }]) {
    await page.evaluate(change => render({ ...window.currentState, ...change }), change);
    assert.equal(await page.locator('#send-max').isDisabled(), true, JSON.stringify(change));
  }
  await page.evaluate(() => render({ ...window.currentState, mode: 'solana', sol: null, usdc: null }));
  assert.equal(await page.locator('#send-max').isDisabled(), true);
  await page.evaluate(() => render(window.currentState));
  await page.evaluate(() => { window.running = action(() => new Promise(resolve => { window.releaseAction = resolve; })); });
  assert.equal(await page.locator('#send-max').isDisabled(), true, 'busy');
  await page.evaluate(async () => { window.releaseAction(); await window.running; });
  assert.equal(await page.locator('#send-max').isDisabled(), false);
});

test('a vault that cannot pay the fee shows the exact reason, and Max fills nothing', async t => {
  const page = await fixture(t, { ...state, mode: 'v2', vault: '0x' + 'ab'.repeat(20), eth: '387000000000000', usdc: '61829' });
  const reason = 'Not enough ETH in the vault for the withdrawal fee. Fee: 0.000834 ETH. In vault: 0.000387 ETH. Deposit at least 0.000447 ETH to this vault.';
  await page.evaluate(reason => {
    window.signer.max = async () => { throw Error(`Error invoking remote method 'max': Error: ${reason}`); };
    window.signer.review = async () => { throw Error(`Error invoking remote method 'review': Error: ${reason}`); };
    tab('send');
  }, reason);
  await page.locator('#send-amount').fill('0.061829');
  await page.locator('#send-asset').selectOption('USDC');
  await page.locator('#send-review').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#status').innerText(), reason);
  assert.equal(await page.locator('#status').getAttribute('class'), 'bad');
  assert.equal(await page.locator('#send-review-step').isVisible(), false);
  await page.locator('#send-asset').selectOption('ETH');
  await page.locator('#send-amount').fill('');
  await page.locator('#send-max').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#status').innerText(), reason);
  assert.equal(await page.locator('#send-amount').inputValue(), '', 'no wrong number is filled in');
});
