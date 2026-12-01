// Makes the app screenshots in this folder. Headless only, synthetic data only:
// the real renderer (independent-exit/desktop) runs against a fake signer bridge.
// No Electron, no network, no recovery code. Run from the repo root:
//   node docs/images/make-screenshots.mjs
// Needs Playwright in independent-exit/node_modules (see tests/desktop-visual.test.mjs).
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../independent-exit/node_modules/playwright/index.mjs';

const desktop = new URL('../../independent-exit/desktop/', import.meta.url);
const out = new URL('./', import.meta.url);
const types = { html: 'text/html', css: 'text/css', js: 'text/javascript', woff2: 'font/woff2', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml' };
const allowed = new Set(['index.html', 'style.css', 'ui.js', 'dm-sans.woff2', 'noid-logo.png', 'vault-logo.png', 'proof-knot.webp',
  'base-mark.svg', 'solana-mark.svg', 'ethereum-mark.svg', 'usdc-mark.svg']);

// Obviously fake values. Never put a real address, balance or code here.
const VAULT = '0x' + '1234abcd'.repeat(5);
const RECIPIENT = '0x' + 'abcd0000'.repeat(5);
const tx = byte => '0x' + byte.repeat(32);
const state = {
  mode: 'v2', vault: VAULT, eth: '142619000000000000', usdc: '42100000', unfinished: [], pending: false, loaded: true,
  explorerUrl: `https://basescan.org/address/${VAULT}`,
};
const reviewRows = [
  ['From', `Vault ${VAULT}`], ['To', RECIPIENT], ['Amount', '0.142 ETH'],
  ['Withdrawal fee, paid from the vault', '0.000619 ETH'], ['Total leaving the vault', '0.142619 ETH'],
  ['Valid for', 'about 25 minutes'],
  ['Note', 'If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault.'],
];
const day = ms => new Date(Date.UTC(2026, 10, 28, 10) - ms).toISOString();
const history = [
  { id: 'a', mode: 'v2', direction: 'outgoing', status: 'confirmed', asset: 'ETH', amount: '50000000000000000', startedAt: day(0),
    recipient: RECIPIENT, vault: VAULT, fee: { status: 'paid', amount: '610000000000000', asset: 'ETH' }, txid: tx('a1') },
  { id: 'b', mode: 'v2', direction: 'incoming', status: 'received', asset: 'USDC', amount: '25000000', startedAt: day(864e5),
    recipient: VAULT, sender: '0x' + '9876fedc'.repeat(5), txid: tx('b2') },
  { id: 'c', mode: 'v2', direction: 'outgoing', status: 'payoutFailed', asset: 'USDC', amount: '10000000', startedAt: day(2 * 864e5),
    recipient: '0x' + '5555aaaa'.repeat(5), vault: VAULT, fee: { status: 'paid', amount: '598000000000000', asset: 'ETH' }, txid: tx('c3') },
];

const browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
// Fixed locale and time zone so dates in the pictures do not depend on this computer.
const newPage = (width, height) => browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, locale: 'en-US', timezoneId: 'UTC' });
async function open(width, height = 600) {
  const page = await newPage(width, height);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url()), name = url.pathname.slice(1) || 'index.html';
    if (url.origin !== 'https://screens.noid.invalid' || !allowed.has(name)) return route.abort();
    await route.fulfill({ contentType: types[name.split('.').pop()], body: await fs.readFile(new URL(name, desktop)) });
  });
  // The fake bridge: the same calls preload.cjs exposes, answered with the synthetic data above.
  await page.addInitScript(({ state, reviewRows, history }) => {
    const ok = async value => value;
    window.signer = {
      mode: () => ok({ test: false, stored: true, kind: 'passkey' }), vault: () => ok(state), walletStatus: () => ok(state),
      max: () => ok('0.142'), review: () => ok({ rows: reviewRows, text: '' }), pending: () => ok(false),
      history: () => ok(history), syncDeposits: () => ok({ message: 'Base ETH deposits are available through the explorer link.' }),
      onProgress: () => {}, onBaseConfirmations: () => {},
    };
  }, { state, reviewRows, history });
  await page.goto('https://screens.noid.invalid/index.html');
  await page.evaluate(() => document.fonts.ready);
  await page.waitForSelector('#login-passkey:not([hidden])');
  // Skip the passkey unlock: show the wallet screen as after an unlock.
  await page.evaluate(async () => { tab('receive'); step('send-form'); render(await window.signer.vault('v2')); status(''); });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  return page;
}
const shot = (page, name) => page.screenshot({ path: fileURLToPath(new URL(name, out)), fullPage: true, animations: 'disabled' });

let page = await open(1000);
await shot(page, 'app-wallet.png');
await page.click('#tab-send'); await page.click('#send-max'); await page.fill('#send-to', RECIPIENT);
await page.waitForFunction(() => document.getElementById('send-amount').value === '0.142');
await shot(page, 'app-send.png');
await page.click('#send-review'); await page.waitForSelector('#send-review-step:not([hidden])');
await page.evaluate(() => status('')); await shot(page, 'app-review.png');
await page.evaluate(() => {
  step('send-progress');
  [...document.getElementById('steps').children].forEach((item, index) => { item.className = index === 0 ? 'done' : index === 1 ? 'now' : ''; });
  status('Sending the NOID proof to the withdrawal service.');
});
await shot(page, 'app-progress.png');
await page.click('#tab-history'); await page.waitForSelector('#history-list li');
await page.evaluate(() => { document.querySelector('#history-list details').open = true; status(''); });
await shot(page, 'app-history.png');
await page.close();

page = await open(400, 700);
await shot(page, 'app-narrow.png');
await page.close();

// The website hero, from the static site source in website-info (no scripts there).
const site = new URL('../../website-info/', import.meta.url);
page = await newPage(1200, 720);
await page.route('**/*', async route => {
  const url = new URL(route.request().url()), name = url.pathname.slice(1) || 'index.html';
  if (url.origin !== 'https://site.noid.invalid' || name.includes('/') || !types[name.split('.').pop()]) return route.abort();
  // noid-logo.png is copied in at build time (website-info/build.mjs); the desktop folder has the same logo.
  const file = await fs.readFile(new URL(name, site)).catch(() => fs.readFile(new URL(name, desktop)));
  await route.fulfill({ contentType: types[name.split('.').pop()], body: file });
});
await page.goto('https://site.noid.invalid/index.html');
await page.evaluate(() => document.fonts.ready);
await page.emulateMedia({ reducedMotion: 'reduce' });
// The dark gradient makes a large PNG: the browser re-encodes it as WebP.
const png = (await page.screenshot({ animations: 'disabled' })).toString('base64');
const webp = await page.evaluate(async png => {
  const image = new Image(); image.src = 'data:image/png;base64,' + png; await image.decode();
  const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
  canvas.getContext('2d').drawImage(image, 0, 0);
  return canvas.toDataURL('image/webp', 0.85).split(',')[1];
}, png);
await fs.writeFile(new URL('website-hero.webp', out), Buffer.from(webp, 'base64'));
await browser.close();
console.log('Screenshots written to docs/images.');
