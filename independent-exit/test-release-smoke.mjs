// Release-mode check. Starts the signer WITHOUT test mode and a random throwaway recovery
// code. Reads Base mainnet (two public providers) and the Solana mainnet vault of the same
// code; sends no transaction and no proof.
// Shows that a release build has no development controls, ignores the endpoints its
// window sends, stores the recovery code locked, opens a mainnet vault with a passkey,
// and asks only whether the Solana withdrawal service is ready.
// Set NOID_SCREENSHOTS to a folder to keep pictures of the screens.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { nextApproval, answerApproval } from './test-approval.mjs';

const raw = randomBytes(32), code = 'NR1-' + Buffer.concat([raw, createHash('sha256').update(raw).digest().subarray(0, 4)]).toString('hex').match(/.{8}/g).join('-');
const exeIndex = process.argv.indexOf('--exe');
const executablePath = exeIndex < 0 ? undefined : process.argv[exeIndex + 1];
if (exeIndex >= 0 && !executablePath) throw Error('--exe requires an executable path');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-release-smoke-'));
const { NOID_TEST_MODE, NOID_TEST_SUBMITTERS, ...env } = process.env;
const elsewhere = { rpc: 'http://127.0.0.1:9', witness: 'http://127.0.0.1:9', nativeRpc: 'http://127.0.0.1:9', holder: 'http://127.0.0.1:9/holder/', solanaRpc: 'http://127.0.0.1:9', solanaWitness: 'http://127.0.0.1:9', solanaService: 'http://127.0.0.1:9/' };
const refusal = promise => promise.then(() => 'accepted', error => error.message);
let app, clipboardBefore, storeDir;
try {
  app = await electron.launch({ ...(executablePath ? { executablePath, args: [`--user-data-dir=${dir}`] } : { args: ['.'] }),
    cwd: path.dirname(fileURLToPath(import.meta.url)), env: { ...env, NOID_TEST_USER_DATA: dir } });
  storeDir = await app.evaluate(({ app }) => app.getPath('userData'));
  const relativeStore = path.relative(dir, storeDir);
  assert(!path.isAbsolute(relativeStore) && !relativeStore.startsWith('..'), 'all recovery data must be inside the throwaway folder');
  const page = await app.firstWindow();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal',
    hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } });
  const shot = async name => { if (process.env.NOID_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.NOID_SCREENSHOTS, name + '.png') }); };
  const said = text => page.locator('#status').filter({ hasText: text }).waitFor({ timeout: 120000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForURL('https://signer.noid-vault.invalid/');
  await page.getByRole('heading', { name: 'NOID Vault', exact: true }).waitFor({ timeout: 15000 });

  // Development controls are gone from the page, and the typed-code unlock is closed.
  for (const id of ['dev', 'code', 'unlock', 'rpc', 'witness-rpc', 'native-rpc', 'submitter', 'solana-rpc', 'solana-witness-rpc', 'solana-service', 'existing-gas', 'request', 'review-request', 'operation', 'wallet-screen'])
    assert.equal(await page.locator('#' + id).count(), 0, id + ' must not exist in a release build');
  assert.equal(await page.locator('.warning').count(), 0);
  assert.match(await refusal(page.evaluate(([code, rpc]) => window.signer.unlock(code, rpc, 'native', rpc, ''), [code, elsewhere.rpc])), /Not available/);
  // No developer tools and no menu in a release build.
  assert.deepEqual(await app.evaluate(({ BrowserWindow, Menu }) => { const contents = BrowserWindow.getAllWindows()[0].webContents; contents.openDevTools(); return [contents.isDevToolsOpened(), Menu.getApplicationMenu()]; }), [false, null]);

  // First start, step 1: the recovery code. It leaves the page at once.
  await page.locator('#new-code').waitFor();
  assert.equal(await page.locator('#login').isVisible(), false);
  await shot('1-first-start-code');
  await page.locator('#new-code').fill(code.slice(0, -1) + (code.endsWith('0') ? '1' : '0'));
  await page.locator('#code-next').click();
  await said(/checksum/);
  // A pasted code is taken off the clipboard once the app has it.
  clipboardBefore = await app.evaluate(({ clipboard }) => clipboard.readText());
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), code);
  await page.locator('#new-code').fill(code);
  await page.locator('#code-next').click();
  await page.locator('#passkey-make').waitFor();
  assert.equal(await page.locator('#new-code').inputValue(), '');
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), '');
  assert.equal(await page.locator('#setup-password').isVisible(), false);
  await shot('2-first-start-passkey');
  assert.match(await refusal(page.evaluate(() => window.signer.setup('irrelevant password', 'current'))), /Not available/);
  assert.match(await refusal(page.evaluate(() => window.signer.open('irrelevant password', 'current'))), /Not available/);
  assert.match(await refusal(page.evaluate(() => window.signer.setupPasskey({}, 'native'))), /Base vaults only/);
  assert.deepEqual(await fs.readdir(storeDir).then(names => names.filter(name => name.startsWith('recovery'))), []);

  // The actual screen runs the real passkey modules with a virtual PRF-capable authenticator.
  await page.locator('#passkey-make').click();
  await said('Stored on this computer. Vault unlocked.');
  const opened = await page.evaluate(() => window.signer.vault('v2'));
  assert.match(opened.vault, /^0x[0-9a-fA-F]{40}$/);
  assert.deepEqual([opened.eth, opened.usdc, opened.pending], ['0', '0', false]);
  assert.equal((await page.evaluate(() => window.signer.mode())).kind, 'passkey');
  const stored = await fs.readFile(path.join(storeDir, 'recovery.bin'));
  assert.equal(stored.includes(raw), false);
  assert.equal(stored.includes(raw.toString('hex')), false);
  assert.equal(stored.includes('ciphertext'), false, 'the passkey layer must be wrapped by Windows');
  raw.fill(0);

  await page.locator('#lock').click();
  await page.locator('#open-passkey').waitFor();
  await shot('3-unlock-passkey');
  assert.match(await refusal(page.evaluate(() => window.signer.openPasskey(new Uint8Array(32).fill(1), 'current'))), /does not open/i);
  assert.match(await refusal(page.evaluate(() => window.signer.vault('current'))), /Unlock a vault first/);
  assert.deepEqual(await fs.readFile(path.join(storeDir, 'recovery.bin')), stored);
  // A release build ignores endpoint arguments even when the key is valid.
  const reopened = await page.evaluate(async elsewhere => {
    const { usePasskey } = await import('./passkey.mjs');
    const prf = await usePasskey(await window.signer.passkey());
    try { return await window.signer.openPasskey(prf, 'v2', elsewhere); }
    finally { prf.fill(0); }
  }, elsewhere);
  assert.equal(reopened.vault, opened.vault);
  await page.evaluate(() => window.signer.lock());
  await page.locator('#open-passkey').click();
  await said('Vault unlocked.');
  assert.equal(await page.locator('#eth').innerText(), '—', 'unlock is local');
  await page.locator('#refresh').click(); await said('Balances updated.');

  // The wallet screen: balances, deposit address and the three supported selector entries.
  assert.equal(await page.locator('#address').innerText(), opened.vault);
  assert.equal(await page.locator('#eth').innerText(), '0');
  assert.equal(await page.locator('#usdc').innerText(), '0');
  assert.equal(await page.locator('#unfinished').isVisible(), false);
  assert.deepEqual(await page.locator('#vault button').allInnerTexts(), ['Base', 'Previous Base', 'Solana', 'NOID']);
  await shot('4-receive');
  await page.locator('#copy').click();
  await said('Address copied.');
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), opened.vault);
  await page.locator('#refresh').click();
  await said('Balances updated.');

  // Narrower than the usual 880: nothing runs off the side. The page width is set through the
  // test tool, not the window: a minimized window ignores a resize and keeps its old page width.
  const usual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  async function fitsNarrow(label) {
    await page.setViewportSize({ width: 400, height: 760 });
    assert.equal(await page.evaluate(() => window.innerWidth), 400);
    for (const name of ['receive', 'send']) {
      await page.locator('#tab-' + name).click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, label + name + ' must fit a narrow window');
      await shot('narrow-' + label + name);
    }
    await page.setViewportSize(usual);
    assert.equal(await page.evaluate(() => window.innerWidth), usual.width);
    await page.locator('#tab-receive').click();
  }

  // The Solana vault of the same recovery code, read from Solana mainnet. The window sent other
  // Solana addresses at setup; a release build uses its built-in providers, so a vault that opens
  // here was read from mainnet. Read-only: no transaction, no proof.
  await page.locator('#vault [data-mode="solana"]').click();
  await page.getByText('Deposit address (Solana network)').waitFor({ timeout: 120000 });
  const solanaVault = await page.locator('#address').innerText();
  assert.match(solanaVault, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.deepEqual([await page.locator('#eth').innerText(), await page.locator('#coin').innerText(), await page.locator('#usdc').innerText()], ['0', 'SOL', '0']);
  assert.match(await page.locator('#address-note').innerText(), /^Send only SOL or USDC on the Solana network to this address\..*sending wallet confirms this support\.$/);
  await page.locator('#usdc-details summary').click();
  assert.match(await page.locator('#usdc-account').innerText(), /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.equal(await page.locator('#usdc-mint').innerText(), 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  await shot('11-solana-receive');
  await page.locator('#copy').click();
  await said('Address copied.');
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), solanaVault);
  // Withdrawals go through the built-in service address only. When the app cannot reach it (or the
  // service is not ready) the app says so and Review is off; balances and address stay.
  await page.locator('#tab-send').click();
  const solanaNotice = await page.locator('#send-notice').isVisible() ? await page.locator('#send-notice').innerText() : '';
  assert.equal(await page.locator('#send-review').isDisabled(), solanaNotice !== '');
  if (solanaNotice) assert.match(solanaNotice, /^(Solana withdrawals are not available right now: the app cannot reach the withdrawal service\.|The Solana withdrawal service is busy or not ready right now\.)/);
  assert.equal(await page.locator('#send-coin').innerText(), 'SOL');
  await shot('12-solana-send');
  // This check asks the live Solana service one thing only: whether it is ready (the app does that
  // when the vault opens). It sends no quote: a quote writes on the server and the limits are tight.
  // What the window sends is checked before any request leaves the app.
  assert.match(await refusal(page.evaluate(() => window.signer.review({ kind: 'vault', asset: 'ETH', recipient: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '0.001' }))), /Unsupported asset/);
  assert.match(await refusal(page.evaluate(() => window.signer.review({ kind: 'vault', asset: 'SOL', recipient: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '0.0000000001' }))), /Enter an amount in SOL/);
  assert.match(await refusal(page.evaluate(to => window.signer.review({ kind: 'vault', asset: 'SOL', recipient: to, amount: '0.001' }), opened.vault)), /Invalid Solana address/);
  assert.match(await refusal(page.evaluate(() => window.signer.execute())), /Review the withdrawal first/);
  await fitsNarrow('solana-');

  // Native reads use the pinned production gateway, never the supplied loopback endpoint.
  await page.locator('#vault [data-mode="native"]').click();
  await page.getByText('Deposit address (NOID network)', { exact: true }).waitFor({ timeout: 120000 });
  assert.match(await page.locator('#address').innerText(), /^o1[023456789acdefghjklmnpqrstuvwxyz]{58}$/);
  assert.equal(await page.locator('#eth').innerText(), '0');
  assert.equal(await page.locator('#coin').innerText(), 'NOID');
  assert.equal(await page.locator('#usdc-box').isVisible(), false);
  await shot('15-native-receive'); await fitsNarrow('native-');

  await page.locator('#vault [data-mode="current"]').click();
  await page.getByText('Previous vault address (Base network)').waitFor({ timeout: 120000 });
  assert.equal(await page.locator('#copy').isDisabled(), true, 'no deposits into the previous Base vault');
  await page.locator('#vault [data-mode="v2"]').click();
  await page.getByText('Deposit address (Base network)').waitFor({ timeout: 120000 });
  await fitsNarrow('');

  // Gas-account and pasted-request paths are closed in a release build, and nothing runs without a review.
  assert.match(await refusal(page.evaluate(() => window.signer.existingGas())), /Not available/);
  assert.match(await refusal(page.evaluate(() => window.signer.reviewRequest('{}', 'http://127.0.0.1:9/'))), /Not available/);
  assert.match(await refusal(page.evaluate(() => window.signer.review({ kind: 'gas-transfer', asset: 'ETH', recipient: '0x' + '11'.repeat(20), amount: '0.001', submitterEndpoint: 'http://127.0.0.1:9/' }))), /only withdraws from a vault or the native NOID wallet/);
  assert.match(await refusal(page.evaluate(() => window.signer.execute())), /Review the withdrawal first/);

  // Lock closes the vault for the page too.
  await page.locator('#lock').click();
  await page.locator('#open-passkey').waitFor();
  assert.match(await refusal(page.evaluate(() => window.signer.vault('current'))), /Unlock a vault first/);
  assert.match(await refusal(page.evaluate(() => window.signer.copyAddress())), /Unlock a vault first/);

  // Forget requires the real isolated in-app approval. Default Enter cancels.
  const cancelledForget = await nextApproval(app, () => page.locator('#forget-passkey').click(), 'Forget this device');
  assert.equal(await cancelledForget.locator('#approval-title').innerText(), 'Forget this device?');
  await answerApproval(cancelledForget, 'Enter');
  await page.waitForFunction(() => document.getElementById('status').textContent !== 'Working…');
  await fs.access(path.join(storeDir, 'recovery.bin'));
  await answerApproval(await nextApproval(app, () => page.locator('#forget-passkey').click(), 'Forget this device'), true);
  await said(/removed from this computer/);
  await page.locator('#new-code').waitFor();
  assert.deepEqual(await fs.readdir(storeDir).then(names => names.filter(name => name.startsWith('recovery'))), []);

  // New-root generation and passkey protection require no network, and the backup
  // is removed from the renderer once its owner confirms saving it.
  await app.evaluate(() => { globalThis.smokeFetch = globalThis.fetch; globalThis.fetch = async () => { throw Error('Network intentionally unavailable during new-wallet setup'); }; });
  await page.locator('#create-wallet').click(); await page.locator('#backup-code').waitFor();
  assert.match(await page.locator('#backup-code').innerText(), /^NR1-/);
  await page.locator('#backup-next').click(); await said(/Save the recovery code/);
  await page.locator('#backup-check').check(); await page.locator('#backup-next').click();
  assert.equal(await page.locator('#backup-code').innerText(), '');
  await page.locator('#passkey-make').click(); await said('Stored on this computer. Vault unlocked.');
  assert.equal(await page.locator('#vault [aria-pressed="true"]').getAttribute('data-mode'), 'native');
  assert.match(await page.locator('#address').innerText(), /^o1/);
  assert.equal(await page.locator('#holder-panel').isVisible(), true);
  assert.equal(await page.locator('#eth').innerText(), '—');
  await shot('16-native-new-wallet');
  await page.locator('#lock').click(); await page.locator('#open-passkey').click(); await said('Vault unlocked.');
  assert.equal(await page.locator('#holder-panel').isVisible(), true);
  await app.evaluate(() => { globalThis.fetch = globalThis.smokeFetch; delete globalThis.smokeFetch; });
  await page.locator('#lock').click();
  await answerApproval(await nextApproval(app, () => page.locator('#forget-passkey').click(), 'Forget this device'), true);
  await said(/removed from this computer/);

  // Old password stores and damaged files cannot strand the user on an unusable unlock screen.
  // These are synthetic envelopes in this test's isolated folder, never the owner's stored data.
  const oldStore = await app.evaluate(({ safeStorage }) => [...safeStorage.encryptString(JSON.stringify({
    version: 1, salt: '11'.repeat(16), nonce: '22'.repeat(12), tag: '33'.repeat(16), ciphertext: '44'.repeat(32),
  }))]);
  await fs.writeFile(path.join(storeDir, 'recovery.bin'), Buffer.from(oldStore));
  await page.reload();
  await said(/old app password/);
  assert.equal(await page.locator('#open-passkey').isVisible(), false);
  assert.equal(await page.locator('#forget-passkey').isVisible(), true);
  assert.match(await refusal(page.evaluate(() => window.signer.open('irrelevant password', 'current'))), /Not available/);
  await shot('13-password-store-migration');
  await answerApproval(await nextApproval(app, () => page.locator('#forget-passkey').click(), 'Forget this device'), true);
  await said(/removed from this computer/);
  await fs.writeFile(path.join(storeDir, 'recovery.bin'), 'interrupted-write');
  await page.reload();
  await page.locator('#forget-passkey').waitFor();
  assert.equal(await page.locator('#open-passkey').isVisible(), false);
  assert.equal(await page.locator('#status.bad').count(), 1);
  await answerApproval(await nextApproval(app, () => page.locator('#forget-passkey').click(), 'Forget this device'), true);
  await said(/removed from this computer/);
  await assert.rejects(fs.access(path.join(storeDir, 'recovery.bin')), { code: 'ENOENT' });
  console.log('PASS release build: passkey setup, wrong-key refusal and unlock; password IPC closed; endpoints ignored; encrypted storage; mainnet reads; forget confirmation; no quote or proof sent');
  console.log('PASS native release read-only view and new local recovery backup with offline passkey setup/unlock; new-profile holder gate persists; no native payment sent');
  console.log(`PASS release build, Solana: vault ${solanaVault} read from mainnet (0 SOL, 0 USDC), deposit address shown; ${solanaNotice ? 'the app says: ' + solanaNotice : 'the withdrawal service says it is ready'}; no quote and no proof sent`);
} finally {
  raw.fill(0);
  if (clipboardBefore !== undefined) await app?.evaluate(({ clipboard }, text) => clipboard.writeText(text), clipboardBefore).catch(() => {});
  await app?.close();
  await fs.rm(dir, { recursive: true, force: true });
}
