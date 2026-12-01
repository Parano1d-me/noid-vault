// Headless layout checks with static synthetic data. No Electron or signer bridge.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '../independent-exit/node_modules/playwright/index.mjs';
const desktop = new URL('../independent-exit/desktop/', import.meta.url);
const allowed = new Map([['index.html', 'text/html'], ['style.css', 'text/css'],
  ['confirmation.html', 'text/html'], ['confirmation.css', 'text/css'], ['confirmation.js', 'text/javascript'],
  ['dm-sans.woff2', 'font/woff2'], ['noid-logo.png', 'image/png'], ['vault-logo.png', 'image/png'], ['proof-knot.webp', 'image/webp'], ...['base-mark.svg', 'solana-mark.svg', 'ethereum-mark.svg', 'usdc-mark.svg'].map(name => [name, 'image/svg+xml'])]);
let browser;
before(async () => { browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) }); });
after(async () => { await browser?.close(); });
async function fixture(t, viewport, approval = false) {
  const page = await browser.newPage({ viewport }); t.after(() => page.close());
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), name = url.pathname.slice(1) || 'index.html';
    if (url.origin !== 'https://visual.noid.invalid') return route.abort();
    if (name === 'ui.js') return route.fulfill({ contentType: 'text/javascript', body: '' });
    if (!allowed.has(name)) return route.abort();
    await route.fulfill({ contentType: allowed.get(name), body: await fs.readFile(new URL(name, desktop)) });
  });
  if (approval) await page.addInitScript(() => {
    window.approval = { decide: () => {}, model: async () => ({ title: 'Confirm this withdrawal', button: 'Approve and send',
      rows: [['From', '7ARk' + 'a'.repeat(40)], ['Recipient', '3qB7' + 'b'.repeat(40)], ['Amount', '0.1 USDC'],
        ['Withdrawal fee', '0.00154 SOL'], ['Total', '0.1 USDC + 0.00154 SOL']], technical: 'Synthetic technical details\n'.repeat(45) }) };
  });
  await page.goto(`https://visual.noid.invalid/${approval ? 'confirmation.html' : 'index.html'}`);
  await page.evaluate(() => document.fonts.ready);
  return page;
}
async function wallet(page) {
  await page.evaluate(() => {
    const byId = id => document.getElementById(id);
    document.querySelectorAll('[data-test]').forEach(item => item.remove());
    document.querySelector('h1').textContent = 'NOID Vault';
    byId('bar').hidden = byId('wallet').hidden = false;
    byId('coin-logo').src = 'solana-mark.svg'; byId('coin-logo').dataset.coin = 'SOL';
    byId('vault').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === 'solana'))); byId('eth').textContent = '0.142619'; byId('coin').textContent = 'SOL';
    byId('usdc').textContent = '42.10'; byId('address-label').textContent = 'Deposit address (Solana network)';
    byId('address').textContent = '7ARk' + 'a'.repeat(40);
    byId('address-note').textContent = 'Send only SOL or USDC on the Solana network to this address. Keep some SOL in the vault for withdrawal fees.';
    byId('unfinished').hidden = false;
    for (const network of ['Base vault', 'Solana vault', 'NOID wallet']) {
      const row = document.createElement('div'); row.className = 'notice';
      const text = document.createElement('span'); text.textContent = `Unfinished withdrawal (${network}): 0.1 to ${'a'.repeat(58)}`;
      const button = document.createElement('button'); button.textContent = 'Resume'; button.className = 'primary';
      row.append(text, button); byId('unfinished').append(row);
    }
  });
}
async function noHorizontalOverflow(page) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'page must fit viewport width');
}
async function capture(page, name) {
  if (!process.env.NOID_VISUAL_EVIDENCE) return;
  await fs.mkdir(process.env.NOID_VISUAL_EVIDENCE, { recursive: true });
  await page.screenshot({ path: path.join(process.env.NOID_VISUAL_EVIDENCE, name), fullPage: true, animations: 'disabled' });
}
test('wallet retains all pending actions and wraps long addresses at narrow and desktop widths', async t => {
  for (const width of [320, 400, 960]) {
    const page = await fixture(t, { width, height: 760 }); await wallet(page); await noHorizontalOverflow(page);
    assert.equal(await page.locator('#unfinished button').count(), 3);
    for (const button of await page.locator('#unfinished button').all()) assert.equal(await button.isVisible(), true);
    assert.equal(await page.evaluate(() => document.fonts.check('16px "DM Sans"')), true);
    if (width === 960) await capture(page, 'redesign-wallet.png');
    if (width === 400) await capture(page, 'redesign-narrow.png');
  }
});
test('proof motion honors reduced motion while readable steps remain', async t => {
  const page = await fixture(t, { width: 400, height: 760 }); await wallet(page);
  await page.evaluate(() => {
    document.getElementById('receive').hidden = document.getElementById('unfinished').hidden = true;
    document.getElementById('send').hidden = document.getElementById('send-progress').hidden = false;
    document.getElementById('send-form').hidden = true;
    const steps = document.getElementById('steps');
    for (const [index, text] of ['Make the NOID proof', 'Send the signed payment', 'Check six NOID confirmations and the explorer'].entries()) {
      const item = document.createElement('li'); item.textContent = text; item.className = index === 2 ? 'now' : 'done'; steps.append(item);
    }
    document.getElementById('status').textContent = 'Waiting for NOID confirmations (1 of 6).';
  });
  const motion = () => page.evaluate(() => getComputedStyle(document.querySelector('.noid-progress-mark'), '::after').animationName);
  await page.emulateMedia({ reducedMotion: 'no-preference' }); assert.equal(await motion(), 'proof-spin');
  await page.emulateMedia({ reducedMotion: 'reduce' }); assert.equal(await motion(), 'none');
  assert.equal(await page.locator('#steps').innerText(), 'Make the NOID proof\nSend the signed payment\nCheck six NOID confirmations and the explorer');
  await noHorizontalOverflow(page); await capture(page, 'redesign-progress.png');
});
test('approval actions remain reachable with narrow viewport, expanded technical details and large text', async t => {
  for (const width of [320, 700]) {
    const page = await fixture(t, { width, height: 520 }, true);
    await page.waitForFunction(() => !document.getElementById('approval-confirm').disabled);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'approval-cancel');
    await page.locator('#approval-technical').evaluate(item => { item.open = true; });
    await noHorizontalOverflow(page);
    for (const id of ['approval-cancel', 'approval-confirm']) {
      const box = await page.locator('#' + id).boundingBox();
      assert(box && box.y >= 0 && box.y + box.height <= 520, 'actions stay within the viewport');
    }
    assert(await page.locator('.approval-body').evaluate(item => item.scrollHeight > item.clientHeight), 'long details scroll inside the card');
    if (width === 700) { await page.locator('#approval-technical').evaluate(item => { item.open = false; }); await capture(page, 'redesign-approval.png'); }
    await page.addStyleTag({ content: 'body{font-size:32px}button{font-size:inherit}' });
    await noHorizontalOverflow(page);
  }
});

test('balance artwork moves, honors reduced motion, and packaged coin images load', async t => {
  const page = await fixture(t, { width: 880, height: 820 }); await wallet(page);
  const motion = () => page.evaluate(() => getComputedStyle(document.querySelector('.balance-art'), '::after').animationName);
  await page.emulateMedia({ reducedMotion: 'no-preference' }); assert.equal(await motion(), 'balance-knot-drift');
  const transform = () => page.evaluate(() => getComputedStyle(document.querySelector('.balance-art'), '::after').transform);
  const first = await transform(); await page.waitForTimeout(150); assert.notEqual(await transform(), first);
  await page.emulateMedia({ reducedMotion: 'reduce' }); assert.equal(await motion(), 'none');
  for (const name of ['noid-logo.png', 'solana-mark.svg', 'ethereum-mark.svg', 'usdc-mark.svg', 'proof-knot.webp']) {
    assert.equal(await page.evaluate(async name => { const image = new Image(); image.src = name; await image.decode(); return image.naturalWidth > 0; }, name), true);
  }
  await noHorizontalOverflow(page);
  await capture(page, 'balance-motion.png');
  await page.emulateMedia({ forcedColors: 'active' });
  assert.equal(await page.locator('.balance-art').evaluate(el => getComputedStyle(el).display), 'none');
});
