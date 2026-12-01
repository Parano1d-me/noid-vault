// Actual lifecycle code with synthetic Electron hosts; no GUI or owner profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from '../independent-exit/node_modules/playwright/index.mjs';
const folder = new URL('../independent-exit/desktop/', import.meta.url);
const original = await fs.readFile(new URL('confirmation-view.mjs', folder), 'utf8');
const source = original.replace(/^import .*;\r?$/gm, '')
  .replace('const here = path.dirname(fileURLToPath(import.meta.url));', "const here = '/synthetic/desktop';")
  .replace(/^export /gm, '') + '\nglobalThis.fixtureApi = { createConfirmations, APPROVAL_PAGE };';
const model = () => ({ title: 'Confirm synthetic payment', rows: [['Amount', '0.01 NOID']], technical: 'Public synthetic details', button: 'Approve' });
function host() {
  const handlers = new Map(), ipcMain = new EventEmitter(), views = [];
  ipcMain.handle = (name, callback) => { assert(!handlers.has(name)); handlers.set(name, callback); };
  const owner = new EventEmitter();
  owner.destroyed = false; owner.size = [880, 820]; owner.focusCount = 0;
  owner.isDestroyed = () => owner.destroyed; owner.getContentSize = () => owner.size;
  owner.webContents = { focus: () => { owner.focusCount++; } };
  const children = new Set();
  owner.contentView = { addChildView: child => children.add(child), removeChildView: child => children.delete(child) };
  class Web extends EventEmitter {
    constructor() {
      super(); this.mainFrame = { url: 'https://approve.noid-vault.invalid/' }; this.destroyed = false; this.focusCount = 0; this.closeCount = 0;
      this.loaded = new Promise((resolve, reject) => { this.loadResolve = resolve; this.loadReject = reject; });
    }
    setWindowOpenHandler(callback) { this.openHandler = callback; }
    isDestroyed() { return this.destroyed; }
    focus() { this.focusCount++; }
    loadURL(url) { this.url = url; return this.loaded; }
    close() { this.closeCount++; this.destroyed = true; this.emit('destroyed'); }
  }
  class WebContentsView {
    constructor(options) { this.options = options; this.webContents = new Web(); this.bounds = []; views.push(this); }
    setBackgroundColor(color) { this.background = color; }
    setBounds(bounds) { this.bounds.push({ ...bounds }); }
  }
  const context = vm.createContext({ WebContentsView, ipcMain, path, structuredClone });
  vm.runInContext(source, context, { filename: 'confirmation-view.mjs' });
  const ask = context.fixtureApi.createConfirmations(() => owner);
  const event = (web = views.at(-1).webContents) => ({ sender: web, senderFrame: web.mainFrame });
  // Electron serializes invoke replies, giving the renderer its own copy.
  const read = input => structuredClone(handlers.get('approval-model')(input ?? event()));
  const answer = (accepted, input) => ipcMain.emit('approval-decision', input ?? event(), accepted);
  return { ask, owner, views, children, event, read, answer };
}
async function pending(promise) {
  let settled = false; promise.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve(); await Promise.resolve(); assert.equal(settled, false);
}
test('model is captured immutably and only its exact current sender/frame/origin is trusted', async () => {
  const f = host(), input = model(), expected = structuredClone(input), result = f.ask(input);
  const view = f.views[0], web = view.webContents;
  input.title = 'Changed later'; input.rows[0][1] = 'Changed later';
  assert.deepEqual(f.read(), expected);
  const copy = f.read(); copy.rows[0][1] = 'Changed by renderer'; assert.deepEqual(f.read(), expected);
  for (const event of [{ sender: f.owner.webContents, senderFrame: web.mainFrame }, { sender: {}, senderFrame: web.mainFrame },
    { sender: web, senderFrame: { url: web.mainFrame.url } }, { sender: web, senderFrame: null }]) {
    assert.throws(() => f.read(event), /Untrusted approval request/); f.answer(true, event); await pending(result);
  }
  for (const url of ['https://signer.noid-vault.invalid/', 'https://approve.noid-vault.invalid/other', 'https://approve.noid-vault.invalid/?x=1']) {
    web.mainFrame.url = url; assert.throws(() => f.read(), /Untrusted approval request/); f.answer(true); await pending(result);
  }
  web.mainFrame.url = 'https://approve.noid-vault.invalid/';
  for (const value of [1, 'true', {}, null, undefined]) { f.answer(value); await pending(result); }
  assert.equal(view.options.webPreferences.sandbox, true); assert.equal(view.options.webPreferences.contextIsolation, true);
  assert.equal(view.options.webPreferences.nodeIntegration, false); assert.equal(view.options.webPreferences.webSecurity, true);
  assert.equal(view.options.webPreferences.devTools, false); assert.equal(web.openHandler().action, 'deny');
  let blocked = false; web.emit('will-attach-webview', { preventDefault: () => { blocked = true; } }); assert.equal(blocked, true);
  f.answer(true); assert.equal(await result, true);
});
test('separate approvals need separate answers; concurrent and stale requests are refused', async () => {
  const f = host(), first = f.ask(model()), oldEvent = f.event();
  await assert.rejects(f.ask(model()), /already open/); f.answer(true); assert.equal(await first, true);
  const second = f.ask({ ...model(), title: 'Send synthetic payment now?' });
  assert.equal(f.views.length, 2); assert.equal(f.read().title, 'Send synthetic payment now?');
  assert.throws(() => f.read(oldEvent), /Untrusted approval request/); f.answer(true, oldEvent); await pending(second);
  f.answer(false); assert.equal(await second, false);
});
test('Cancel and Escape settle once and clean up resize/close listeners', async () => {
  for (const method of ['cancel', 'escape']) {
    const f = host(), result = f.ask(model()), view = f.views[0], web = view.webContents;
    web.loadResolve(); await Promise.resolve(); assert.equal(web.focusCount, 1);
    assert.deepEqual(view.bounds[0], { x: 0, y: 0, width: 880, height: 820 });
    f.owner.size = [400, 600]; f.owner.emit('resize'); assert.deepEqual(view.bounds.at(-1), { x: 0, y: 0, width: 400, height: 600 });
    let prevented = false;
    if (method === 'cancel') f.answer(false);
    else web.emit('before-input-event', { preventDefault: () => { prevented = true; } }, { type: 'keyDown', key: 'Escape' });
    assert.equal(await result, false); if (method === 'escape') assert.equal(prevented, true);
    assert.equal(f.owner.listenerCount('resize'), 0); assert.equal(f.owner.listenerCount('close'), 0);
    assert.equal(web.listenerCount('destroyed'), 0); assert.equal(f.children.size, 0);
    assert.equal(web.closeCount, 1); assert.equal(f.owner.focusCount, 1);
    const count = view.bounds.length; f.owner.emit('resize'); assert.equal(view.bounds.length, count);
    f.answer(true); web.emit('render-process-gone'); assert.equal(web.closeCount, 1);
  }
});
test('parent close, load rejection, crash, destruction and navigation cancel safely', async () => {
  for (const cause of ['parent-close', 'load-failure', 'crash', 'destroyed', 'navigation']) {
    const f = host(), result = f.ask(model()), web = f.views[0].webContents;
    if (cause === 'parent-close') f.owner.emit('close');
    if (cause === 'load-failure') web.loadReject(Error('Synthetic load failure'));
    if (cause === 'crash') web.emit('render-process-gone');
    if (cause === 'destroyed') { web.destroyed = true; web.emit('destroyed'); }
    if (cause === 'navigation') {
      let prevented = false; web.emit('will-navigate', { preventDefault: () => { prevented = true; } }); assert.equal(prevented, true);
    }
    assert.equal(await result, false); assert.equal(f.children.size, 0);
    assert.equal(f.owner.listenerCount('resize'), 0); assert.equal(f.owner.listenerCount('close'), 0);
    web.loadResolve(); await Promise.resolve(); assert.equal(web.focusCount, 0);
    const next = f.ask(model()); f.answer(false); assert.equal(await next, false);
  }
  const f = host(); f.owner.destroyed = true; assert.equal(await f.ask(model()), false); assert.equal(f.views.length, 0);
});
test('preload exposes only a frozen model/boolean-decision bridge', async () => {
  const preload = await fs.readFile(new URL('confirmation-preload.cjs', folder), 'utf8');
  const calls = []; let exposed;
  const context = vm.createContext({ require: name => {
    assert.equal(name, 'electron');
    return { contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, 'approval'); exposed = value; } },
      ipcRenderer: { invoke: async channel => { calls.push(['invoke', channel]); return model(); }, send: (...args) => calls.push(['send', ...args]) } };
  } });
  vm.runInContext(preload, context);
  assert(Object.isFrozen(exposed)); assert.deepEqual(Object.keys(exposed), ['model', 'decide']);
  await exposed.model();
  for (const value of ['true', 1, {}, null, undefined]) exposed.decide(value);
  assert.deepEqual(calls, [['invoke', 'approval-model']]);
  exposed.decide(false); exposed.decide(true);
  assert.deepEqual(calls.slice(1), [['send', 'approval-decision', false], ['send', 'approval-decision', true]]);
});

test('actual confirmation renderer preserves Cancel defaults, focus loop, literal details and narrow actions', async t => {
  const browser = await chromium.launch({ headless: true, ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
  t.after(() => browser.close());
  console.log(`Headless approval renderer: ${process.platform === 'win32' ? 'Edge' : 'Chromium'} ${browser.version()}`);
  const html = (await fs.readFile(new URL('confirmation.html', folder), 'utf8')).replace(/<link[^>]+>/g, '').replace('<script type="module" src="confirmation.js"></script>', '');
  const css = await fs.readFile(new URL('style.css', folder), 'utf8') + '\n' + await fs.readFile(new URL('confirmation.css', folder), 'utf8');
  const renderer = await fs.readFile(new URL('confirmation.js', folder), 'utf8');
  async function pageFor(value = model(), failure = false) {
    const page = await browser.newPage({ viewport: { width: 360, height: 520 } });
    await page.route('**/*', route => route.abort()); await page.setContent(html); await page.addStyleTag({ content: css });
    await page.evaluate(({ value, failure }) => {
      window.decisions = [];
      window.approval = { model: async () => { if (failure) throw Error('Synthetic model failure'); return value; }, decide: accepted => window.decisions.push(accepted) };
    }, { value, failure });
    await page.addScriptTag({ type: 'module', content: renderer });
    await page.waitForFunction(() => document.getElementById('approval-title').textContent !== 'Review payment');
    return page;
  }
  await t.test('Enter defaults to Cancel, explicit approval answers only once', async () => {
    const page = await pageFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'approval-cancel');
    await page.keyboard.press('Enter'); assert.deepEqual(await page.evaluate(() => window.decisions), [false]);
    await page.evaluate(() => { document.getElementById('approval-confirm').dispatchEvent(new Event('click')); });
    assert.deepEqual(await page.evaluate(() => window.decisions), [false]); await page.close();
    const approved = await pageFor(); await approved.locator('#approval-confirm').click();
    await approved.keyboard.press('Escape'); assert.deepEqual(await approved.evaluate(() => window.decisions), [true]);
    assert.equal(await approved.locator('#approval-cancel').isDisabled(), true); await approved.close();
  });
  await t.test('Tab wraps inside approval and Escape cancels', async () => {
    const page = await pageFor();
    await page.keyboard.press('Shift+Tab'); assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');
    await page.keyboard.press('Shift+Tab'); assert.equal(await page.evaluate(() => document.activeElement.id), 'approval-confirm');
    await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SUMMARY');
    await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => document.activeElement.id), 'approval-cancel');
    await page.keyboard.press('Escape'); assert.deepEqual(await page.evaluate(() => window.decisions), [false]); await page.close();
  });
  await t.test('details remain literal and expanded long content keeps actions in view', async () => {
    const literal = '<b>synthetic literal text</b>';
    const page = await pageFor({ ...model(), rows: [[literal, literal]], technical: (literal + '\n').repeat(80) });
    assert.equal(await page.locator('#approval-summary').textContent(), literal + literal);
    assert.equal(await page.locator('#approval-summary b').count(), 0);
    assert.equal(await page.locator('#approval-technical').getAttribute('open'), null);
    await page.locator('summary').click();
    assert.equal(await page.locator('#approval-detail').textContent(), (literal + '\n').repeat(80));
    for (const id of ['approval-cancel', 'approval-confirm']) {
      const box = await page.locator('#' + id).boundingBox(); assert(box && box.y >= 0 && box.y + box.height <= 520);
    }
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)); await page.close();
  });
  await t.test('model load failure leaves only cancellation available', async () => {
    const page = await pageFor(model(), true);
    assert.equal(await page.locator('#approval-title').innerText(), 'Could not load approval');
    assert.equal(await page.locator('#approval-confirm').isDisabled(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'approval-cancel');
    await page.keyboard.press('Enter'); assert.deepEqual(await page.evaluate(() => window.decisions), [false]); await page.close();
  });
});
