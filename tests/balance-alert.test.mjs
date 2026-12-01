// The balance alert against a fake submitter and a fake Telegram on localhost. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../submitter/balance-alert.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-alert-'));
fs.writeFileSync(path.join(dir, 'telegram-token'), 'TESTTOKEN\n');
fs.writeFileSync(path.join(dir, 'telegram-chat'), '4242\n');

let health, fee = '100', telegramUp = true;
const sent = [];
const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', chunk => body += chunk).on('end', () => {
    if (request.url === '/health') {
      if (health === 'down') { response.writeHead(500); return response.end(); }
      return response.end(JSON.stringify({ address: '0x' + 'ab'.repeat(20), balanceWei: health, busy: false }));
    }
    if (request.url === '/quote') {
      // Asked the way the wallet asks: from the site's origin, for a vault that is not deployed.
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.origin, 'https://vault.parano1d.me');
      assert.deepEqual(JSON.parse(body), { vault: '0x' + 'ab'.repeat(20), mode: 'v2' });
      if (fee === 'funds') { response.writeHead(503); return response.end(JSON.stringify({ error: 'The submitter has no gas funds right now' })); }
      if (fee === 'rpc') { response.writeHead(503); return response.end(JSON.stringify({ error: 'Base network is slow or unavailable. Send the same request again.' })); }
      return response.end(JSON.stringify({ relayer: '0x' + 'ab'.repeat(20), feeWei: fee }));
    }
    assert.equal(request.url, '/botTESTTOKEN/sendMessage');
    if (!telegramUp) { response.writeHead(401); return response.end(JSON.stringify({ ok: false, description: 'Unauthorized' })); }
    sent.push(JSON.parse(body));
    response.end(JSON.stringify({ ok: true }));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const run = value => new Promise(resolve => {
  health = value;
  execFile(process.execPath, [script], { env: { ...process.env, CREDENTIALS_DIRECTORY: dir, STATE_DIRECTORY: dir,
    HEALTH_URL: base + '/health', TELEGRAM_API: base, ALERT_BELOW_WEI: '1000' } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
});

try {
  assert.equal((await run('5000')).code, 0);
  assert.equal(sent.length, 0);                                   // fine from the start: silent
  await run('999');
  assert.equal(sent.length, 0);                                   // low once: wait for a second look
  await run('999');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, '4242');
  assert.match(sent[0].text, /is low: 0\.00000 ETH.*0xabab/);
  await run('999'); await run('999');
  assert.equal(sent.length, 1);                                   // stays low: no repeat
  await run('down'); await run('5000'); await run('5000');
  assert.equal(sent.length, 2);                                   // one failed check alone is ignored
  assert.match(sent[1].text, /fine again/);
  await run('down'); await run('down');
  assert.match(sent[2].text, /does not answer \(HTTP 500\)/);
  // Telegram refuses: the run fails without leaking the token, and the next run sends it.
  telegramUp = false;
  await run('5000');
  const failed = await run('5000');
  assert.notEqual(failed.code, 0);
  assert.match(failed.output, /Telegram refused the message: 401 Unauthorized/);
  assert(!failed.output.includes('TESTTOKEN'));
  telegramUp = true;
  await run('5000');
  assert.equal(sent.length, 4);
  // The Base fee rises. The service now needs 8000 to keep quoting, and the alert level is
  // twice that: the same 5000 that was fine a moment ago is low.
  fee = '5000';
  await run('5000'); await run('5000');
  assert.equal(sent.length, 5);
  assert.match(sent[4].text, /is low: .* it needs .* to keep working/);
  fee = '100';
  await run('5000'); await run('5000');
  assert.match(sent[5].text, /fine again/);
  // The service itself refuses to quote for lack of funds.
  fee = 'funds';
  await run('5000'); await run('5000');
  assert.match(sent[6].text, /too low to work: .* Base withdrawals are stopped/);
  // A quote that fails for another reason is reported as not answering, not as low.
  fee = 'rpc';
  await run('5000'); await run('5000');
  assert.match(sent[7].text, /does not answer \(quote HTTP 503\)/);
  assert.equal(sent.length, 8);
  for (const message of sent) assert(!/gas/i.test(message.text), message.text);
  console.log('PASS balance alert: low, down and recovered are each reported once, a single failed check is ignored, a failed send is retried, the level follows the Base fee');
} finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
