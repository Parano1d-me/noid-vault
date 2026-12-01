// Synthetic loopback services only. No real recovery code, node, quote, or payment.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { backup } from '../multichain/phone/device.js';
import { nativeLocal, NATIVE_GENESIS } from './native.mjs';
import { NATIVE_MAINNET } from './native-config.mjs';
import { readJournal } from './journal.mjs';
import { nextApproval, answerApproval } from './test-approval.mjs';

const root = randomBytes(32), other = randomBytes(32);
const code = await backup(root), recipient = (await nativeLocal('inspectSecret', {}, other)).address;
let owner = (await nativeLocal('inspectSecret', {}, root)).address;
other.fill(0);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-native-desktop-test-'));
const password = 'synthetic native test password';
const tip = 'aa'.repeat(32), block = 'bb'.repeat(32), cookie = 'cd'.repeat(32);
let txid, saved, confirmed = false, corruptReceipt = false, confirmAfterResubmit = false, submissions = 0, nativeCalls = 0, baseCalls = 0, holderCalls = 0;
let funds = 1000000, eligible = false, linked = false, challenge, ownershipLinks = 0;
let mempoolPresent = true;
let failReadsAfterConfirmed = false, postConfirmationReadFailures = 0;
const server = http.createServer(async (request, response) => {
  try {
    let data = ''; for await (const part of request) data += part;
    const input = JSON.parse(data);
    if (request.url === '/base') { baseCalls++; response.writeHead(503); response.end('Synthetic Base outage'); return; }
    if (request.url.startsWith('/holder/')) {
      holderCalls++;
      if (holderCalls > 1) assert.equal(request.headers.cookie, `__Host-noid-holder=${cookie}`);
      const action = request.url.split('/').at(-1);
      let answer;
      if (['create', 'deposit'].includes(action)) answer = { linked, allowed: eligible, balanceUnits: eligible ? '10000000' : '0' };
      else if (action === 'pending') answer = { challenge: challenge || null };
      else if (action === 'start') { challenge = { ...input, units: '12345' }; answer = challenge; }
      else if (action === 'verify') { assert.equal(input.txid, 'ef'.repeat(32)); linked = eligible = true; answer = { linked: true }; }
      else if (action === 'native-challenge') { assert.equal(input.owner, owner); answer = { anchor: '34'.repeat(32) }; }
      else if (action === 'native-challenge-renew') { assert.equal(input.anchor, '34'.repeat(32)); answer = { active: true }; }
      else if (action === 'native-link') { assert.match(input.intentHex, /^a3[0-9a-f]+$/); ownershipLinks++; linked = eligible = true; answer = { linked: true }; }
      else throw Error('Unexpected holder action');
      response.writeHead(200, { 'Content-Type': 'application/json', 'set-cookie': `__Host-noid-holder=${cookie}; Path=/; Secure; HttpOnly` });
      response.end(JSON.stringify(answer)); return;
    }
    assert.equal(request.url, '/native'); nativeCalls++;
    // Only fail balance reads after successful confirmation has removed the journal.
    if (failReadsAfterConfirmed && !await fs.access(path.join(dir, 'withdrawal-native.json')).then(() => true, () => false)) {
      postConfirmationReadFailures++; response.writeHead(503); response.end('Synthetic post-confirmation balance outage'); return;
    }
    const method = input.method.replace(/^paranoid_/, ''), params = input.params;
    let result;
    switch (method) {
      case 'noidTestSandbox': result = { synthetic: true }; break;
      case 'getBlockHash': result = params[0] === 0 ? NATIVE_GENESIS : params[0] === 100000000 ? tip : block; break;
      case 'getChainInfo': result = { height: 100000000, best_hash: tip, active_slot_count: 0, log_slots: 24 }; break;
      case 'getBlockHeader': result = { hash: tip, timestamp: Math.floor(Date.now() / 1000) }; break;
      case 'getSlotsByOwner': assert.equal(params[0], owner); result = [{ owner, empty: false, slot_index: 1, value: funds, creation_id: '1' }]; break;
      case 'getMempoolStats': result = { fee_floor: 5000 }; break;
      case 'getEpochAnchor': result = '12'.repeat(32); break;
      case 'getSlotHintsSalted': result = [2, 3, 4, 5]; break;
      case 'validateAddress': result = { valid: true }; break;
      case 'submitTxIntent': {
        saved = await readJournal(path.join(dir, 'withdrawal-native.json'), root);
        assert.equal(params[0], saved.journal.intentHex); txid = saved.journal.txid; submissions++; result = txid; mempoolPresent = true;
        if (confirmAfterResubmit) setTimeout(() => { confirmed = true; }, 1000);
        break;
      }
      case 'getTx': result = confirmed ? { tx_hash: txid, height: 100000000 - (NATIVE_MAINNET.confirmations - 1), block_hash: block } : null; break;
      case 'getMempoolEntry': result = mempoolPresent ? { txid } : null; break;
      case 'getBlockDetails': {
        const r = saved.reviewed, change = funds - r.amount - r.fee;
        result = { header: { height: 100000000 - (NATIVE_MAINNET.confirmations - 1), hash: block }, retained: { transactions: [{ txid, coinbase: false, development_payout: false,
          contract: null, input_owner: owner, fee_micronoid: r.fee, input_sum_micronoid: String(funds), output_sum_micronoid: String(funds - r.fee),
          live_inputs: 1, live_outputs: 2, inputs: [{ slot_index: 1, owner, amount_micronoid: funds, creation_id: '1' }],
          outputs: [{ owner: recipient, amount_micronoid: corruptReceipt ? r.amount + 1 : r.amount }, { owner, amount_micronoid: change }] }] } }; break;
      }
      default: throw Error('Unexpected synthetic node request');
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ jsonrpc: '2.0', id: input.id, result }));
  } catch (error) { response.writeHead(500); response.end(error.message); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${server.address().port}`;
let app, page;
const said = text => page.locator('#status').filter({ hasText: text }).waitFor({ timeout: 600000 });
const shot = async name => { if (process.env.NOID_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.NOID_SCREENSHOTS, name + '.png') }); };
const refusal = promise => promise.then(() => 'accepted', error => error.message);
async function launch() {
  app = await electron.launch({ ...(process.env.NOID_TEST_PACKAGED_EXE ? { executablePath: process.env.NOID_TEST_PACKAGED_EXE, args: [`--user-data-dir=${dir}`] } : { args: ['.'] }),
    cwd: path.dirname(fileURLToPath(import.meta.url)), env: { ...process.env, NOID_TEST_MODE: '1', NOID_TEST_USER_DATA: dir } });
  const actualData = await app.evaluate(({ app }) => app.getPath('userData'));
  const relativeData = path.relative(dir, actualData);
  assert(!path.isAbsolute(relativeData) && !relativeData.startsWith('..'), 'test data must stay in the throwaway profile');
  page = await app.firstWindow();
  await page.locator('#rpc').fill(`${endpoint}/base`); await page.locator('#native-rpc').fill(`${endpoint}/native`);
  await page.locator('#holder-url').fill(`${endpoint}/holder/`);
  await page.locator('#wallet-screen').click();
}
try {
  await launch();
  await page.locator('#new-code').fill(code); await page.locator('#code-next').click();
  await page.locator('#new-password').fill(password); await page.locator('#repeat-password').fill(password); await page.locator('#save').click();
  await said('Stored on this computer. Vault unlocked.');
  assert.equal(baseCalls + nativeCalls + holderCalls, 0, 'restoring/unlocking is fully local');
  assert.equal(await page.locator('#holder-panel').isVisible(), false, 'restores keep their prior access');
  assert.match(await page.locator('#address').innerText(), /^0x/);
  assert.equal(await page.locator('#eth').innerText(), '—');
  await page.locator('#refresh').click(); await said('Balances are unavailable for this network.');
  assert.match(await page.locator('#send-notice').innerText(), /wallet is unlocked/);
  await page.locator('#vault [data-mode="native"]').click(); await page.getByText('Deposit address (NOID network)', { exact: true }).waitFor();
  assert.equal(await page.locator('#address').innerText(), owner);
  assert.equal(await page.locator('#eth').innerText(), '1');
  assert.equal(await page.locator('#usdc-box').isVisible(), false);
  await shot('native-wallet');
  await page.locator('#tab-send').click(); await page.locator('#send-to').fill(recipient); await page.locator('#send-amount').fill('0.005');
  await page.locator('#send-review').click(); await said('Check every detail before continuing.');
  assert.match(await page.locator('#rows').innerText(), /Network fee, paid from this wallet\n0.009 NOID/);
  await shot('native-payment-review');
  // Enter defaults to Cancel; Escape and closing the view cancel too.
  for (const answer of ['Enter', 'Escape', 'close']) {
    const approval = await nextApproval(app, () => page.locator('#send-confirm').click(), 'Make NOID proof');
    await answerApproval(approval, answer);
    await said('Cancelled');
    assert.equal(await page.locator('#send-form').isVisible(), true);
    assert.equal(submissions, 0, 'cancelling the first approval cannot submit');
    await assert.rejects(fs.access(path.join(dir, 'withdrawal-native.json')), { code: 'ENOENT' });
    await page.locator('#send-to').fill(recipient); await page.locator('#send-amount').fill('0.005');
    await page.locator('#send-review').click(); await said('Check every detail before continuing.');
  }
  const proofApproval = await nextApproval(app, () => page.locator('#send-confirm').click(), 'Make NOID proof');
  const sendApproval = await nextApproval(app, () => answerApproval(proofApproval, true), 'Send');
  assert.equal(submissions, 0, 'approving proof creation alone cannot send');
  await assert.rejects(fs.access(path.join(dir, 'withdrawal-native.json')), { code: 'ENOENT' });
  await answerApproval(sendApproval, true);
  await said(/Waiting.*confirmations/); assert.equal(submissions, 1);
  assert.equal(await page.locator('#send-progress').isVisible(), true, 'confirmation wait stays on the progress screen');
  const pendingBytes = await fs.readFile(path.join(dir, 'withdrawal-native.json'));
  await app.close(); app = undefined;
  await launch();
  await page.locator('#password').fill(password); await page.locator('#open').click(); await said('Vault unlocked.');
  assert.match(await page.locator('#unfinished').innerText(), /NOID wallet.*0.005 NOID/);
  confirmed = corruptReceipt = true;
  await answerApproval(await nextApproval(app, () => page.locator('#resume-wallet').click(), 'Resume'), true);
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy, null, { timeout: 120000 });
  assert.match(await page.locator('#status').innerText(), /NOID confirmation check stopped.*Recovery record retained/);
  assert.equal(submissions, 1, 'a confirmed receipt mismatch must not resubmit the saved transaction');
  assert.deepEqual(await fs.readFile(path.join(dir, 'withdrawal-native.json')), pendingBytes, 'inexact receipt must retain record');
  // The original inputs remain exactly unspent and both inclusion/mempool checks are empty.
  mempoolPresent = false; corruptReceipt = confirmed = false; confirmAfterResubmit = true; failReadsAfterConfirmed = true;
  await answerApproval(await nextApproval(app, () => page.locator('#resume-wallet').click(), 'Resume'), true); await said(/Waiting.*confirmations/);
  assert.equal(await page.locator('#send-progress').isVisible(), true, 'Resume stays on progress until delayed confirmations arrive');
  await page.locator('#result-title').filter({ hasText: 'Withdrawal confirmed on the NOID test node' }).waitFor({ timeout: 120000 });
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert(postConfirmationReadFailures > 0, 'balance refresh actually failed after confirmation');
  assert.equal(await page.locator('#result-title').innerText(), 'Withdrawal confirmed on the NOID test node');
  assert.equal(await page.locator('#txid').innerText(), txid, 'verified receipt survives balance refresh failure');
  failReadsAfterConfirmed = false;
  assert.equal(submissions, 2, 'Resume may retry the same intent only with original inputs unchanged and no mempool entry; automatic checks never rebroadcast'); await assert.rejects(fs.access(path.join(dir, 'withdrawal-native.json')), { code: 'ENOENT' });
  console.log('PASS native wallet despite Base outage, exact fee review, synthetic proof/send, restart, corrupt receipt retained, automatic delayed confirmation');
  // New creation: backup required, persisted provenance, holder checks on deposit.
  await page.locator('#lock').click();
  await answerApproval(await nextApproval(app, () => page.locator('#forget').click(), 'I have a backup — forget device'), true);
  await said(/removed from this computer/);
  await page.locator('#create-wallet').click(); await page.locator('#backup-code').waitFor();
  const newCode = await page.locator('#backup-code').innerText(); assert.match(newCode, /^NR1-/); assert.notEqual(newCode, code);
  assert.match(await refusal(page.evaluate(() => window.signer.setup('synthetic password', 'current'))), /Save the recovery code/);
  await page.locator('#backup-next').click(); await said(/Save the recovery code/);
  await page.locator('#backup-check').check(); await page.locator('#backup-next').click();
  assert.equal(await page.locator('#backup-code').innerText(), '');
  await page.locator('#new-password').fill(password); await page.locator('#repeat-password').fill(password); await page.locator('#save').click();
  await said('Stored on this computer. Vault unlocked.');
  assert.equal(await page.locator('#vault [aria-pressed="true"]').getAttribute('data-mode'), 'native'); owner = await page.locator('#address').innerText();
  assert.equal(await page.locator('#holder-panel').isVisible(), true);
  await page.locator('#vault [data-mode="v2"]').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#copy').isDisabled(), true);
  assert.match(await refusal(page.evaluate(() => window.signer.copyAddress())), /at least 10 NOID/);
  await page.locator('#holder-external').click(); await page.locator('#holder-owner').fill(recipient); await page.locator('#holder-destination').fill(owner);
  await page.locator('#holder-start').click(); await said(/Review the exact amount/);
  assert.match(await page.locator('#holder-payment').innerText(), /exactly 0.012345 NOID/);
  await shot('native-holder-external');
  await page.locator('#lock').click(); await page.locator('#password').fill(password); await page.locator('#open').click(); await said('Vault unlocked.');
  assert.equal(await page.locator('#holder-panel').isVisible(), true);
  await page.locator('#holder-external').click();
  await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.match(await page.locator('#holder-payment').innerText(), /exactly 0.012345 NOID/);
  await page.locator('#holder-txid').fill('ef'.repeat(32)); await page.locator('#holder-verify').click(); await said('Existing wallet linked.');
  await page.locator('#vault [data-mode="v2"]').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#copy').isDisabled(), false);
  assert.match(await page.locator('#address').innerText(), /^0x/);
  eligible = false; await page.locator('#refresh').click(); await said('Balances are unavailable for this network.');
  assert.equal(await page.locator('#copy').isDisabled(), true, 'eligibility is rechecked rather than permanently bypassed');
  await page.locator('#vault [data-mode="native"]').click(); await page.waitForFunction(() => !document.querySelector('main').dataset.busy);
  assert.equal(await page.locator('#copy').isDisabled(), false);
  assert.equal(await page.locator('#send-review').isDisabled(), false, 'native payments stay available below holder minimum');
  await page.locator('#holder-native').click(); await said(/at least 10 NOID/); assert.equal(ownershipLinks, 0);
  funds = 10000000;
  await page.locator('#holder-native').click(); await said('Ownership checked. No payment was sent.');
  assert.equal(ownershipLinks, 1); assert.equal(submissions, 2, 'ownership proof must never reach the transaction submit method');
  await shot('native-holder-verified');
  console.log('PASS new local backup, persisted profile gate, external linking session, minimum10 recheck, native ownership proof without submission');
} finally {
  root.fill(0); await app?.close(); await new Promise(resolve => server.close(resolve));
  await fs.rm(dir, { recursive: true, force: true });
}
