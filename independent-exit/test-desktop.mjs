// Desktop app end to end on a local Anvil fork. The wallet screen's Base vault is FeeReserveV2 (mode
// 'v2'), so the fork must be taken after its factory deploy (block 64120628), for example:
//   anvil --fork-url https://mainnet.base.org --fork-block-number 64126000 --port 18589
// The development form part uses the previous Base vault (FeeReserve v1, mode 'current').
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { _electron as electron, chromium } from 'playwright';
import { JsonRpcProvider, Wallet, formatEther, toBeHex } from 'ethers';
import { createTestSubmitter } from './test-submitter.mjs';
import { recordApprovals } from './test-approval.mjs';
import { deriveVault } from './solana/vault.mjs';
import { tokenAddress } from './solana/address.mjs';
import { SOLANA_MAINNET } from './solana/config.mjs';
import { RENT, tokenAccount, wallet } from './solana/fixtures/test-chain.mjs';
import { keyAddress, testRpcServer, testService, testWorld } from './solana/fixtures/test-service.mjs';

const provider = new JsonRpcProvider('http://127.0.0.1:18589', 8453, { batchMaxCount: 1, cacheTimeout: -1 });
provider.pollingInterval = 100;
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
assert.equal((await provider.getBlock(55600500)).number, 55600500);
assert.notEqual(await provider.getCode('0x049592eF52C6cb74bCF8d8c514dC4E054F78Fbeb'), '0x', 'fork Base after block 64120628 (FeeReserveV2 factory)');
const raw = randomBytes(32), code = 'NR1-' + Buffer.concat([raw, createHash('sha256').update(raw).digest().subarray(0, 4)]).toString('hex').match(/.{8}/g).join('-');
const password = randomBytes(9).toString('base64');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-desktop-test-'));
const folder = path.dirname(fileURLToPath(import.meta.url));
const publicFiles = new Set(['signer-request.html', 'signer-request-page.mjs', 'signer-request-format.mjs', 'signer-request.css']);
const relay = Wallet.createRandom().connect(provider);
const fees = {};
let submitted, runner, legacyRunner, quoteRunner, savedJournal, legacyJournal, submitAttempts = 0, firstProofHash, dropReply = false;
const persistence = { load: async () => savedJournal && structuredClone(savedJournal), save: async journal => { savedJournal = structuredClone(journal); } };
const legacyPersistence = { load: async () => legacyJournal && structuredClone(legacyJournal), save: async journal => { legacyJournal = structuredClone(journal); } };
const server = http.createServer(async (request, response) => {
  try {
    if (request.method === 'POST') {
      let body = ''; for await (const part of request) body += part;
      const data = JSON.parse(body);
      if (request.url === '/quote') {
        // The fee is the submitter's own quote: its cost estimate plus a margin.
        quoteRunner ??= await createTestSubmitter(relay, { load: async () => undefined, save: async () => {} });
        const quote = await quoteRunner.quote({ mode: data.mode, create: await provider.getCode(data.vault) === '0x' });
        fees[data.mode] = BigInt(quote.feeWei);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(quote)); return;
      }
      if (request.url === '/submit') {
        assert.equal(data.reviewed.relayer, relay.address);
        const proofHash = createHash('sha256').update(body).digest('hex');
        if (firstProofHash) assert.equal(proofHash, firstProofHash);
        else firstProofHash = proofHash;
        submitAttempts++;
        runner ??= await createTestSubmitter(relay, persistence);
        const result = await runner.submit(data);
        submitted = result.payout;
        // Simulate a lost reply after payout; retry must send the same approved proof.
        if (submitAttempts === 1 || dropReply) { dropReply = false; request.socket.destroy(); return; }
        // Then a wrong transaction id. The signer must not accept it, and must not get stuck on it.
        if (submitAttempts === 2) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ txid: '0x' + 'ee'.repeat(32) })); return; }
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ txid: submitted })); return;
      }
      if (request.url === '/legacy') {
        assert(data.payout && data.reimbursement);
        legacyRunner ??= await createTestSubmitter(relay, legacyPersistence);
        const result = await legacyRunner.submitLegacy(data);
        response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result)); return;
      }
    }
    const name = request.url.slice(1);
    if (!publicFiles.has(name)) { response.writeHead(404); response.end(); return; }
    const type = name.endsWith('.mjs') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html';
    response.writeHead(200, { 'Content-Type': type }); response.end(await fs.readFile(path.join(folder, '../multichain/phone', name)));
  } catch (error) { console.error('Synthetic test submitter:', String(error.message).slice(0, 180)); response.writeHead(500); response.end('Synthetic test submitter failed'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
// Solana stand-ins on this computer: a small chain behind a JSON-RPC address, and the real service
// code in front of it (solana/fixtures/test-service.mjs). Nothing here reaches Solana.
const world = testWorld(), solanaChain = await testRpcServer(world), solanaService = await testService(world);
let app, browser;
try {
  app = await electron.launch({ ...(process.env.NOID_TEST_PACKAGED_EXE ? { executablePath: process.env.NOID_TEST_PACKAGED_EXE, args: [`--user-data-dir=${dir}`] } : { args: ['.'] }),
    cwd: path.dirname(fileURLToPath(import.meta.url)), env: { ...process.env, NOID_TEST_MODE: '1', NOID_TEST_USER_DATA: dir, NOID_TEST_SUBMITTERS: relay.address } });
  const actualData = await app.evaluate(({ app }) => app.getPath('userData'));
  const relativeData = path.relative(dir, actualData);
  assert(!path.isAbsolute(relativeData) && !relativeData.startsWith('..'), 'test data must stay in the throwaway profile');
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await page.waitForURL('https://signer.noid-vault.invalid/');
  assert.match(await page.locator('h1').innerText(), /independent signer/i);
  // Exercise the witness path using the same isolated fork; this does not test provider independence.
  await page.locator('#witness-rpc').fill('http://127.0.0.1:18589');
  await page.locator('#submitter').fill(`http://127.0.0.1:${server.address().port}/`);
  await page.locator('#solana-rpc').fill(solanaChain.url);
  await page.locator('#solana-service').fill(solanaService.url);
  // The development form and the website request use the previous Base vault (v1); the dev form defaults to v2.
  await page.locator('#mode').selectOption('current');
  await page.locator('#code').fill(code);
  await page.locator('#unlock').click();
  await page.getByText('Test vault unlocked.').waitFor({ timeout: 120000 });
  const details = await page.locator('#details').innerText();
  const previousVault = details.match(/Vault: (0x[0-9a-fA-F]{40})/)[1];
  assert(!details.includes('Gas account'));
  await page.locator('#existing-gas').click();
  await page.getByText('Existing gas account checked.').waitFor({ timeout: 120000 });
  const gasDetails = await page.locator('#existing-gas-details').innerText();
  const account = gasDetails.match(/account: (0x[0-9a-fA-F]{40})/)[1];
  await provider.send('anvil_setBalance', [previousVault, toBeHex(10n ** 18n)]);
  await provider.send('anvil_setBalance', [account, toBeHex(10n ** 18n)]);
  await provider.send('anvil_setBalance', [relay.address, toBeHex(10n ** 18n)]);
  await page.locator('#code').fill(code);
  await page.locator('#unlock').click();
  await page.getByText('Test vault unlocked.').waitFor({ timeout: 120000 });
  const recipient = Wallet.createRandom().address;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const site = await browser.newPage();
  await site.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await site.goto(`http://127.0.0.1:${server.address().port}/signer-request.html`);
  await site.locator('#recipient').fill(recipient);
  await site.locator('#amount').fill('0.000001');
  await site.locator('#prepare').click();
  const request = await site.locator('#request').inputValue();
  assert(request && !request.includes('NR1-'));
  await page.locator('#request').fill(JSON.stringify({ ...JSON.parse(request), vault: 'legacy' }));
  await page.locator('#review-request').click();
  await page.getByText(/Request does not match the unlocked wallet/).waitFor({ timeout: 30000 });
  assert(await page.locator('#execute').isDisabled());
  await page.locator('#request').fill(request);
  await page.locator('#review-request').click();
  await page.getByText('Check every detail before continuing.').waitFor({ timeout: 30000 });
  assert.match(await page.locator('#reviewed').innerText(), new RegExp(recipient, 'i'));
  // Drive and record real isolated approval views for these synthetic scenarios.
  const approvalDriver = recordApprovals(app);
  await page.locator('#execute').click();
  await page.getByText('Cancelled', { exact: true }).waitFor({ timeout: 30000 });
  assert.equal(await provider.getBalance(recipient), 0n);
  const cancelled = approvalDriver.details[0];
  assert.match(cancelled, new RegExp(recipient, 'i'));
  assert.match(cancelled, /0\.000001 ETH/);
  approvalDriver.accepted = true;
  await page.locator('#review-request').click();
  await page.getByText('Check every detail before continuing.').waitFor({ timeout: 30000 });
  await page.locator('#execute').click();
  await page.getByText(/Withdrawal service is unavailable/i).waitFor({ timeout: 300000 });
  assert.equal(await page.locator('#resume').isDisabled(), false);
  await page.locator('#resume').click();
  await page.getByText(/receipt does not match/i).waitFor({ timeout: 120000 });
  assert.equal(await page.locator('#resume').isDisabled(), false);
  await page.locator('#resume').click();
  await page.getByText('Withdrawal confirmed on the test fork').waitFor({ timeout: 180000 });
  assert.equal(submitAttempts, 3);
  assert.equal(await provider.getBalance(recipient), 10n ** 12n);
  assert.equal(await provider.getBalance(previousVault), 10n ** 18n - fees.current - 10n ** 12n);
  assert.equal(await provider.getBalance(account), 10n ** 18n);
  const confirmations = approvalDriver.details;
  assert.equal(confirmations.length, 5);
  assert(confirmations.every(detail => detail.includes(recipient)));
  const gasRecipient = Wallet.createRandom().address;
  await page.locator('#operation').selectOption('gas-transfer');
  await page.locator('#recipient').fill(gasRecipient);
  await page.locator('#amount').fill('0.000002');
  await page.locator('#review').click();
  await page.getByText('Check every detail before continuing.').waitFor({ timeout: 30000 });
  assert.match(await page.locator('#reviewed').innerText(), new RegExp(gasRecipient, 'i'));
  await page.locator('#execute').click();
  await page.getByText('Withdrawal confirmed on the test fork').waitFor({ timeout: 120000 });
  assert.equal(await provider.getBalance(gasRecipient), 2n * 10n ** 12n);
  console.log('PASS desktop synthetic gas-account ETH transfer on the isolated fork');
  await page.locator('#mode').selectOption('legacy');
  await page.locator('#code').fill(code);
  await page.locator('#unlock').click();
  await page.getByText('Test vault unlocked.').waitFor({ timeout: 120000 });
  const legacyVault = (await page.locator('#details').innerText()).match(/Vault: (0x[0-9a-fA-F]{40})/)[1];
  await provider.send('anvil_setBalance', [legacyVault, toBeHex(10n ** 18n)]);
  await page.locator('#code').fill(code);
  await page.locator('#unlock').click();
  await page.getByText('Test vault unlocked.').waitFor({ timeout: 120000 });
  const legacyRecipient = Wallet.createRandom().address;
  await page.locator('#operation').selectOption('legacy-gas');
  await page.locator('#recipient').fill(legacyRecipient);
  await page.locator('#amount').fill('0.000003');
  await page.locator('#review').click();
  await page.getByText('Check every detail before continuing.').waitFor({ timeout: 30000 });
  await page.locator('#execute').click();
  await page.getByText('Withdrawal confirmed on the test fork').waitFor({ timeout: 300000 });
  assert.equal(await provider.getBalance(legacyRecipient), 3n * 10n ** 12n);
  console.log('PASS desktop synthetic legacy exit with previously funded gas account');
  const recipientFromVault = Wallet.createRandom().address;
  await page.locator('#operation').selectOption('vault');
  await page.locator('#recipient').fill(recipientFromVault);
  await page.locator('#amount').fill('0.000004');
  await page.locator('#review').click();
  await page.getByText('Check every detail before continuing.').waitFor({ timeout: 30000 });
  const legacyReview = await page.locator('#reviewed').innerText();
  assert.match(legacyReview, /Fixed fee paid from vault ETH after payout/);
  await page.locator('#execute').click();
  await page.getByText(/Legacy payout included; waiting for finality/).waitFor({ timeout: 300000 });
  assert.equal(await provider.getBalance(recipientFromVault), 4n * 10n ** 12n);
  assert.equal(await page.locator('#resume').isDisabled(), false);
  // The submitter held both approvals and collected its fee right after the payout.
  assert(legacyJournal.reimbursement && !legacyJournal.failed);
  await provider.send('anvil_mine', ['0x50']);
  await page.locator('#resume').click();
  await page.getByText('Withdrawal confirmed on the test fork').waitFor({ timeout: 300000 });
  console.log('PASS desktop synthetic legacy vault-funded fee: both approvals up front, fee paid after payout');
  console.log('PASS website-to-signer synthetic withdrawal with fee paid from vault ETH');

  // The wallet screen of the release build, here on the fork: the recovery code is stored once
  // under an app password, then a withdrawal runs from the Send tab.
  const shot = async name => { if (process.env.NOID_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.NOID_SCREENSHOTS, name + '.png') }); };
  const said = text => page.locator('#status').filter({ hasText: text }).waitFor({ timeout: 300000 });
  const stopped = () => page.waitForFunction(() => document.getElementById('status').textContent !== 'Working…', null, { timeout: 300000 });
  await page.locator('#wallet-screen').click();
  await page.locator('#new-code').fill(code);
  await page.locator('#code-next').click();
  await page.locator('#new-password').fill(password); await page.locator('#repeat-password').fill(password);
  await page.locator('#save').click();
  await said('Stored on this computer. Vault unlocked.');
  assert.equal(await page.locator('#eth').innerText(), '—', 'unlock does not wait for any network');
  await page.locator('#refresh').click(); await said('Balances updated.');
  assert.equal(await page.locator('#dev').isVisible(), false);
  // The wallet screen opens the Base vault: FeeReserveV2, a new address for the same recovery code.
  const vault = await page.locator('#address').innerText();
  assert.match(vault, /^0x[0-9a-fA-F]{40}$/); assert.notEqual(vault, previousVault);
  assert.equal(await page.locator('#copy').isDisabled(), false);
  await provider.send('anvil_setBalance', [vault, toBeHex(10n ** 18n)]);
  await page.locator('#refresh').click(); await said('Balances updated.');
  assert.equal(await page.locator('#eth').getAttribute('title'), formatEther(await provider.getBalance(vault)));
  const stored = await fs.readFile(path.join(dir, 'recovery.bin'));
  assert.equal(stored.includes(raw), false);
  assert.equal(stored.includes(raw.toString('hex')), false);
  assert.equal(stored.includes('ciphertext'), false, 'the password layer must be wrapped by the Windows layer');

  const walletRecipient = Wallet.createRandom().address, before = await provider.getBalance(vault);
  await page.locator('#tab-send').click();
  // Max: the vault ETH minus the withdrawal fee the service quotes now. It only fills the field.
  await page.locator('#send-max').click();
  await said(/^Filled in the maximum: /);
  assert.equal(await page.locator('#send-amount').inputValue(), formatEther(before - fees.v2));
  // More than the vault holds: the review names the maximum, not a general refusal.
  await page.locator('#send-to').fill(walletRecipient);
  await page.locator('#send-amount').fill('2');
  await page.locator('#send-review').click();
  await said(/Amount plus withdrawal fee is more than the vault holds\. Maximum you can send now: /);
  assert.equal(await page.locator('#send-review-step').isVisible(), false);
  await page.locator('#send-to').fill(walletRecipient);
  await page.locator('#send-amount').fill('0.000005');
  await page.locator('#send-review').click();
  await page.locator('#send-review-step').waitFor({ timeout: 60000 });
  const rows = await page.locator('#rows').innerText();
  for (const expected of [vault, walletRecipient, '0.000005 ETH', 'Withdrawal fee, paid from the vault', 'Total leaving the vault', 'Valid for'])
    assert(rows.includes(expected), expected);
  assert(!/gas account|submitter/i.test(await page.locator('#wallet').innerText()));
  await shot('7-review');
  // The page cannot approve: a no in the window of the main process stops it.
  const asked = approvalDriver.details.length;
  approvalDriver.accepted = false;
  await page.locator('#send-confirm').click();
  await said('Cancelled');
  assert.equal(await provider.getBalance(walletRecipient), 0n);
  approvalDriver.accepted = true;
  await page.locator('#send-review').click();
  await page.locator('#send-review-step').waitFor({ timeout: 60000 });
  // The service's reply gets lost once: the withdrawal stays visible and can be resumed.
  firstProofHash = undefined; dropReply = true;
  await page.locator('#send-confirm').click();
  await page.locator('#steps li.now').first().waitFor({ timeout: 60000 });
  await shot('8-progress');
  await said(/Withdrawal service is unavailable/i);
  await page.locator('#unfinished').waitFor();
  assert.match(await page.locator('#unfinished-text').innerText(), new RegExp('0\\.000005 ETH to ' + walletRecipient, 'i'));
  assert.equal(await page.locator('#send-review').isDisabled(), true);
  await shot('9-unfinished');
  const completedBaseFixture = await fs.readFile(path.join(dir, 'withdrawal-v2.json'));
  await page.locator('#resume-wallet').click();
  await page.locator('#send-result').waitFor({ timeout: 300000 });
  assert.equal(await page.locator('#result-title').innerText(), 'Withdrawal confirmed on the test fork');
  assert.equal(await page.locator('#txid').innerText(), submitted);
  assert.equal(await page.locator('#unfinished').isVisible(), false);
  await shot('10-result');
  assert.equal(await provider.getBalance(walletRecipient), 5n * 10n ** 12n);
  assert.equal(await provider.getBalance(vault), before - fees.v2 - 5n * 10n ** 12n);
  assert.equal(await page.locator('#eth').getAttribute('title'), formatEther(await provider.getBalance(vault)));
  const walletConfirmations = approvalDriver.details.slice(asked);
  assert.equal(walletConfirmations.length, 4);
  for (const detail of walletConfirmations) {
    assert.match(detail, new RegExp('^From: Vault ' + vault + '\\nTo: ' + walletRecipient + '\\nAmount: 0\\.000005 ETH\\nWithdrawal fee, paid from the vault: '));
    assert.match(detail, /\nTotal leaving the vault: [0-9.]+ ETH\nValid for: /);
    assert.match(detail, /\nNote: If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault\.\n/);
    assert.match(detail, /\n\nTechnical details\nNetwork: /);
  }
  await page.locator('#send-done').click();
  assert.equal(await page.locator('#send-to').inputValue(), '');

  // ---- Solana, from the same stored recovery code ----
  const control = solanaService.control, journalFile = path.join(dir, 'withdrawal-solana.json');
  const asked2 = async () => approvalDriver.details.length;
  const refused = promise => promise.then(() => 'accepted', error => error.message);
  await page.locator('#tab-receive').click();
  await page.locator('#vault [data-mode="solana"]').click();
  await page.getByText('Deposit address (Solana network)').waitFor({ timeout: 120000 });
  const solVault = await page.locator('#address').innerText();
  assert.equal(solVault, (await deriveVault(new Uint8Array(raw))).vault);
  assert.deepEqual([await page.locator('#eth').innerText(), await page.locator('#coin').innerText(), await page.locator('#usdc').innerText()], ['0', 'SOL', '0']);
  assert.match(await page.locator('#address-note').innerText(), /Send only SOL or USDC on the Solana network.*0\.00105664 SOL stays in the vault.*sending wallet that supports program-owned addresses/);
  // A deposit arrives: SOL and USDC.
  const solUsdc = tokenAddress(solVault, SOLANA_MAINNET.mint);
  world.accounts[solVault] = wallet(RENT[80] + 50000000);
  world.accounts[solUsdc] = tokenAccount({ owner: solVault, amount: 9000000 });
  await page.locator('#refresh').click();
  await said('Balances updated.');
  assert.deepEqual([await page.locator('#eth').getAttribute('title'), await page.locator('#usdc').getAttribute('title')], ['0.05', '9']);
  assert(!/USDC setup/.test(await page.locator('#address-note').innerText()));
  // While the app cannot reach the service: a clear line, no Review, and the rest still works.
  control.route = false;
  await page.locator('#refresh').click();
  await said('Balances updated.');
  await page.locator('#tab-send').click();
  assert.equal(await page.locator('#send-notice').innerText(), 'Solana withdrawals are not available right now: the app cannot reach the withdrawal service. Your balances and deposit address still work.');
  assert.equal(await page.locator('#send-review').isDisabled(), true);
  assert.equal(await page.locator('#address').innerText(), solVault);
  assert.match(await refused(page.evaluate(to => window.signer.review({ kind: 'vault', asset: 'SOL', recipient: to, amount: '0.002' }), keyAddress())), /Withdrawal service is unavailable/);
  control.route = true;
  await page.locator('#refresh').click();
  await said('Balances updated.');
  assert.equal(await page.locator('#send-notice').isVisible(), false);
  assert.equal(await page.locator('#send-coin').innerText(), 'SOL');
  // Only a vault withdrawal exists for Solana, and a Base address is not a recipient.
  assert.match(await refused(page.evaluate(() => window.signer.review({ kind: 'gas-transfer', asset: 'SOL', recipient: '11111111111111111111111111111112', amount: '0.002' }))), /Choose a valid operation/);
  assert.match(await refused(page.evaluate(to => window.signer.review({ kind: 'vault', asset: 'SOL', recipient: to, amount: '0.002' }), walletRecipient)), /Invalid Solana address/);
  assert.match(await refused(page.evaluate(() => window.signer.existingGas())), /Unlock a Base vault first/);

  // A dishonest quote (one lamport more fee than the fixed cost) never reaches the review screen.
  const solRecipient = keyAddress();
  await page.locator('#send-to').fill(solRecipient);
  await page.locator('#send-amount').fill('0.002');
  control.tamper = quote => { quote.feeLamports = String(BigInt(quote.feeLamports) + 1n); };
  await page.locator('#send-review').click();
  await said(/quoted fee is above the fixed network cost/);
  assert.equal(await page.locator('#send-review-step').isVisible(), false);
  control.tamper = quote => { quote.to = quote.approvals[0].to = keyAddress(); };
  await page.locator('#send-review').click();
  await said(/Withdrawal amount or recipient changed/);
  assert.match(await refused(page.evaluate(() => window.signer.execute())), /Review the withdrawal first/);
  control.tamper = null;

  // Review: the app's own values, in plain words.
  await page.locator('#send-review').click();
  await page.locator('#send-review-step').waitFor({ timeout: 60000 });
  const solRows = `From\nSolana vault ${solVault}\nTo\n${solRecipient}\nAmount\n0.002 SOL\nWithdrawal fee, paid from the vault\n0.00154 SOL\nTotal leaving the vault\n0.00354 SOL\nValid for\nabout 54 minutes\nTakes\nabout 6 to 10 minutes`;
  assert.equal((await page.locator('#rows').innerText()).replace(/\n+/g, '\n'), solRows);
  assert(!/gas account|submitter/i.test(await page.locator('#wallet').innerText()));
  await shot('11-solana-review');
  // A no in the window of the main process: nothing is proven, nothing is sent.
  let before2 = await asked2();
  approvalDriver.accepted = false;
  await page.locator('#send-confirm').click();
  await said('Cancelled');
  assert.deepEqual([control.requests.includes('withdraw'), await asked2() - before2], [false, 1]);
  await assert.rejects(fs.access(journalFile), { code: 'ENOENT' });
  assert.match(await refused(page.evaluate(() => window.signer.execute())), /Review the withdrawal first/);
  approvalDriver.accepted = true;

  // Send. The service's answer gets lost: the withdrawal stays visible while the service works on.
  await page.locator('#send-review').click();
  await page.locator('#send-review-step').waitFor({ timeout: 60000 });
  control.slow = 1500; control.dropReply = 'withdraw';
  await page.locator('#send-confirm').click();
  await said(/Withdrawal service is unavailable/i);
  await page.locator('#unfinished').waitFor();
  assert.equal(await page.locator('#unfinished-text').innerText(), `Unfinished withdrawal (Solana vault): 0.002 SOL to ${solRecipient}`);
  assert.equal(await page.locator('#send-review').isDisabled(), true);
  await fs.access(journalFile);
  // The two NOID proofs the service got are the ones for the reviewed payment and its fee.
  assert.equal(control.received.length, 2);
  assert(control.received.every(p => /^0x[0-9a-f]{64}$/.test(p.request) && typeof p.proof === 'string' && p.proof.length > 10000));
  // Same-vault repeats remain blocked, while Base can proceed independently. Simulate a pre-upgrade
  // single journal and prove that switching vaults migrates it without losing or bypassing it.
  assert.match(await refused(page.evaluate(to => window.signer.review({ kind: 'vault', asset: 'SOL', recipient: to, amount: '0.002' }), solRecipient)), /Resume the existing withdrawal first/);
  const solJournal = await fs.readFile(journalFile);
  await fs.rename(journalFile, path.join(dir, 'withdrawal.json'));
  await page.locator('#vault [data-mode="v2"]').click();
  await page.locator('#coin').filter({ hasText: 'ETH' }).waitFor({ timeout: 120000 });
  assert.equal(await page.locator('#unfinished').isVisible(), true);
  assert.equal(await page.locator('#unfinished button[data-resume-mode="solana"]').count(), 1);
  assert.equal(await page.locator('#send-review').isDisabled(), false);
  assert.deepEqual(await fs.readFile(journalFile), solJournal);
  await assert.rejects(fs.access(path.join(dir, 'withdrawal.json')), { code: 'ENOENT' });
  assert.match(await refused(page.evaluate(() => window.signer.resume())), /ENOENT/);
  const baseWhileSolanaPending = await page.evaluate(to => window.signer.review({ kind: 'vault', asset: 'ETH', recipient: to, amount: '0.000001', submitterEndpoint: document.getElementById('submitter').value }), walletRecipient);
  assert(baseWhileSolanaPending.rows.some(([label, value]) => label === 'Amount' && value === '0.000001 ETH'));
  assert.deepEqual(await fs.readFile(journalFile), solJournal, 'Base review must preserve the Solana approval');
  // A failed switch must keep both the displayed vault and main-process vault on Base.
  const damaged = JSON.parse(solJournal); damaged.tag = '00'.repeat(16);
  await fs.writeFile(journalFile, JSON.stringify(damaged));
  await page.locator('#refresh').click();
  await said('Balances updated.');
  assert.match(await page.locator('#unfinished-text').innerText(), /Solana vault.*could not be read/);
  assert.equal(await page.locator('#send-review').isDisabled(), false);
  await page.locator('#vault [data-mode="solana"]').click();
  await said(/journal authentication failed/);
  assert.equal(await page.locator('#vault [aria-pressed="true"]').getAttribute('data-mode'), 'v2');
  await page.locator('#tab-receive').click();
  await page.locator('#copy').click();
  await said('Address copied.');
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), vault);
  await page.locator('#tab-send').click();
  await fs.writeFile(journalFile, solJournal);
  await page.locator('#vault [data-mode="solana"]').click();
  await page.locator('#coin').filter({ hasText: 'SOL' }).waitFor({ timeout: 120000 });
  assert.equal(await page.locator('#unfinished').isVisible(), true);
  assert.match(await refused(page.evaluate(to => window.signer.review({ kind: 'vault', asset: 'SOL', recipient: to, amount: '0.002' }), solRecipient)), /Resume the existing withdrawal first/);
  // Restore a completed test-only Base record to exercise two reminders. No Base proof is sent.
  await fs.writeFile(path.join(dir, 'withdrawal-v2.json'), completedBaseFixture);
  // Close the vault and come back with the password: the withdrawal is still there. The development
  // build takes only loopback Solana addresses.
  await page.locator('#lock').click();
  await page.locator('#password').waitFor();
  assert.match(await refused(page.evaluate(([password, rpc]) => window.signer.open(password, 'v2', { rpc, solanaRpc: 'https://api.mainnet-beta.solana.com', solanaService: 'https://vault.parano1d.me/app/solana-mainnet/' }), [password, 'http://127.0.0.1:18589'])), /local Solana endpoint/);
  await page.locator('#password').fill(password);
  await page.locator('#open').click();
  await said('A withdrawal is not finished. Resume it first.');
  assert.equal(await page.locator('#address').innerText(), vault);
  assert.equal(await page.locator('#unfinished').isVisible(), true);
  assert.deepEqual(await page.locator('#unfinished button').evaluateAll(buttons => buttons.map(button => button.dataset.resumeMode)), ['v2', 'solana']);
  await shot('14-multiple-unfinished');
  // The chosen reminder switches from Base to Solana and resumes only that withdrawal.
  before2 = await asked2();
  await page.locator('#unfinished button[data-resume-mode="solana"]').click();
  await page.locator('#send-result').waitFor({ timeout: 300000 });
  assert.equal(await page.locator('#result-title').innerText(), 'Withdrawal confirmed on the Solana test chain');
  const solPayment = world.transactions[await page.locator('#txid').innerText()];
  assert(solPayment.transaction.message.accountKeys.includes(solRecipient), 'the id shown is the payment to the recipient');
  assert.deepEqual(await page.locator('#unfinished button').evaluateAll(buttons => buttons.map(button => button.dataset.resumeMode)), ['v2']);
  assert.deepEqual(await fs.readFile(path.join(dir, 'withdrawal-v2.json')), completedBaseFixture);
  // Remove the completed test-only fixture after proving the Solana resume left it untouched.
  await fs.rm(path.join(dir, 'withdrawal-v2.json'));
  await page.locator('#refresh').click();
  await said('Balances updated.');
  assert.equal(await page.locator('#unfinished').isVisible(), false);
  await assert.rejects(fs.access(journalFile), { code: 'ENOENT' });
  await shot('12-solana-result');
  assert.equal(control.received.length, 2, 'the proofs were sent once');
  assert.equal(world.accounts[solRecipient].lamports, 2000000);
  assert.equal(world.accounts[solVault].lamports, RENT[80] + 50000000 - 2000000 - 1540000);
  assert.equal(await page.locator('#eth').getAttribute('title'), '0.04646');
  assert.equal(await asked2() - before2, 1);
  const solConfirmations = approvalDriver.details.slice(-4);
  for (const detail of solConfirmations) {
    const remainingMinutes = Number(detail.match(/\nValid for: about (\d+) minutes\n/)?.[1]);
    assert(remainingMinutes > 0 && remainingMinutes <= 54, 'the approval countdown decreases during proof and resume');
    assert.equal(detail.split('\n\nTechnical details\n')[0], `From: Solana vault ${solVault}\nTo: ${solRecipient}\nAmount: 0.002 SOL\nWithdrawal fee, paid from the vault: 0.00154 SOL\nTotal leaving the vault: 0.00354 SOL\nValid for: about ${remainingMinutes} minutes\nTakes: about 6 to 10 minutes`);
    assert.match(detail, new RegExp(`\\n\\nTechnical details\\nNetwork: Solana mainnet\\nVault: ${solVault}\\nRecipient: ${solRecipient}\\nRecipient gets: 0\\.002 SOL\\n`));
  }
  await page.locator('#send-done').click();

  // USDC to a wallet that has no USDC account yet, straight through. The service pauses once on the
  // way; the app asks it to go on. The steps show how far it is.
  const usdcRecipient = keyAddress();
  world.accounts[usdcRecipient] = wallet(1000000);
  await page.locator('#send-asset').selectOption('USDC');
  await page.locator('#send-to').fill(usdcRecipient);
  await page.locator('#send-amount').fill('1.5');
  await page.locator('#send-review').click();
  await page.locator('#send-review-step').waitFor({ timeout: 60000 });
  const usdcRows = (await page.locator('#rows').innerText()).replace(/\n+/g, '\n');
  for (const expected of ['Amount\n1.5 USDC', 'Withdrawal fee, paid from the vault\n0.00302844 SOL (0.00148844 SOL of it opens a USDC account for the recipient)', 'Total leaving the vault\n1.5 USDC and 0.00302844 SOL'])
    assert(usdcRows.includes(expected), expected);
  control.pauseFee = 1;
  await page.locator('#send-confirm').click();
  await said(/^Paying the recipient: transaction \d+ of 87$/);
  assert.deepEqual(await page.locator('#steps li').evaluateAll(items => items.map(item => item.className)), ['done', 'done', 'now', '']);
  await shot('13-solana-progress');
  await page.locator('#send-result').waitFor({ timeout: 300000 });
  assert.equal(await page.locator('#result-title').innerText(), 'Withdrawal confirmed on the Solana test chain');
  assert.equal(control.pauseFee, 0);
  assert.equal(Buffer.from(world.accounts[tokenAddress(usdcRecipient, SOLANA_MAINNET.mint)].data[0], 'base64').readBigUInt64LE(64), 1500000n);
  assert.equal(await page.locator('#usdc').getAttribute('title'), '7.5');
  await assert.rejects(fs.access(journalFile), { code: 'ENOENT' });
  await page.locator('#send-done').click();
  console.log('PASS Solana on the wallet screen (stand-in chain and service): balances, deposit address, service out of reach, dishonest quote refused, SOL with a lost reply and resume, USDC with a pause');

  // The old vault of the same recovery code, then lock and come back with the password alone.
  await page.locator('#tab-receive').click();
  await page.locator('#vault [data-mode="legacy"]').click();
  await page.getByText('Old vault address').waitFor({ timeout: 120000 });
  assert.equal(await page.locator('#address').innerText(), legacyVault);
  assert.equal(await page.locator('#usdc-box').isVisible(), false);
  await page.locator('#lock').click();
  await page.locator('#password').waitFor();
  assert.match(await page.evaluate(() => window.signer.vault('current').then(() => 'accepted', error => error.message)), /Unlock a vault first/);
  await page.locator('#password').fill(password + 'x');
  await page.locator('#open').click();
  await said(/Wrong password/);
  await page.waitForTimeout(2100);
  await page.locator('#password').fill(password);
  await page.locator('#open').click();
  await said('Vault unlocked.');
  assert.equal(await page.locator('#address').innerText(), vault);
  // Forget this device: the main process asks, then the file is gone.
  await page.locator('#lock').click();
  await page.locator('#forget').click();
  await said(/removed from this computer/);
  await page.locator('#new-code').waitFor();
  assert.deepEqual((await fs.readdir(dir)).filter(name => name.startsWith('recovery')), []);
  await stopped();
  console.log('PASS wallet screen on the fork: stored recovery code, send, lost reply, resume, vault switch, lock, password, forget');
} finally {
  raw.fill(0);
  await app?.close();
  await browser?.close();
  await runner?.close();
  await legacyRunner?.close();
  await quoteRunner?.close();
  await new Promise(resolve => server.close(resolve));
  await solanaChain.close();
  await solanaService.close();
  await provider.destroy();
  await fs.rm(dir, { recursive: true, force: true });
}
