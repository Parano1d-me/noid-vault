// The Solana fee-account alert (submitter/solana-fee-alert.mjs) against a fake withdrawal service, a fake Solana RPC and a
// fake Telegram on localhost. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../submitter/solana-fee-alert.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'solana-fee-alert-'));
fs.writeFileSync(path.join(dir, 'telegram-token'), 'TESTTOKEN\n');
fs.writeFileSync(path.join(dir, 'telegram-chat'), '4242\n');
const relayer = 'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
// The service accepts a withdrawal while it holds the rent of one proof buffer plus 4,000,000 lamports.
const RENT = 56032400, NEED = RENT + 4000000;

let service = 'Ready', balance = 90000000, rpcUp = true, telegramUp = true;
const sent = [];
const server = http.createServer((request, response) => {
  let body = '';
  request.on('data', chunk => body += chunk).on('end', () => {
    if (request.url === '/api/solana-mainnet/availability') {
      assert.equal(request.method, 'POST');
      assert.equal(request.headers['content-type'], 'application/json');
      // The real service answers 400 "Wrong network" unless the request names its network.
      assert.deepEqual(JSON.parse(body), { chain: 'solana-mainnet' });
      if (service === 'down') { response.writeHead(403); return response.end(); }
      const ready = service === 'Ready';
      return response.end(JSON.stringify({ programReady: service !== 'Deployment pending', ready, status: service, relayer, bufferBytes: 10902 }));
    }
    if (request.url === '/rpc') {
      if (!rpcUp) { response.writeHead(429); return response.end(); }
      const call = JSON.parse(body);
      if (call.method === 'getBalance') { assert.equal(call.params[0], relayer); return response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: balance } })); }
      if (call.method === 'getMinimumBalanceForRentExemption') { assert.equal(call.params[0], 10902); return response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: RENT })); }
      response.writeHead(400); return response.end();
    }
    assert.equal(request.url, '/botTESTTOKEN/sendMessage');
    if (!telegramUp) { response.writeHead(401); return response.end(JSON.stringify({ ok: false, description: 'Unauthorized' })); }
    sent.push(JSON.parse(body));
    response.end(JSON.stringify({ ok: true }));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const run = () => new Promise(resolve => {
  execFile(process.execPath, [script], { env: { ...process.env, CREDENTIALS_DIRECTORY: dir, STATE_DIRECTORY: dir,
    AVAILABILITY_URL: base + '/api/solana-mainnet/availability', SOLANA_RPC: base + '/rpc', TELEGRAM_API: base, ALERT_HEADROOM_LAMPORTS: '5000000' } },
  (error, stdout, stderr) => resolve({ code: error?.code ?? 0, output: stdout + stderr }));
});
const twice = async () => { await run(); return run(); };

try {
  assert.equal((await run()).code, 0);
  assert.equal(sent.length, 0);                                   // fine from the start: silent
  // Under the level (what the service needs plus the headroom), but the service still works.
  balance = NEED + 4999999;
  await run();
  assert.equal(sent.length, 0);                                   // low once: wait for a second look
  await run();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, '4242');
  assert.match(sent[0].text, /Solana withdrawal service is low: 0\.06503 SOL\. It needs 0\.06003 SOL to keep working \(alert below 0\.06503\)\. Top up AC3iNkQj\S+ on Solana\./);
  await twice();
  assert.equal(sent.length, 1);                                   // stays low: no repeat
  // A withdrawal in progress is not a problem.
  balance = 90000000; service = 'Processing withdrawal';
  await twice();
  assert.match(sent[1].text, /fine again: 0\.09000 SOL/);
  // One failed check alone is ignored.
  service = 'down'; await run(); service = 'Ready'; await twice();
  assert.equal(sent.length, 2);
  service = 'down'; await twice();
  assert.match(sent[2].text, /does not answer \(HTTP 403\)\. Solana withdrawals are stopped/);
  // The service itself says it lacks funds.
  service = 'Relay funding pending'; balance = NEED - 1;
  await twice();
  assert.match(sent[3].text, /too low to work: 0\.06003 SOL\. Solana withdrawals are stopped\. Top up AC3iNkQj/);
  // The program check of the service fails: reported as not working, not as low.
  service = 'Deployment pending'; balance = 90000000;
  await twice();
  assert.match(sent[4].text, /does not answer \(the service reports: Deployment pending\)/);
  // The public Solana RPC is busy: the service's own word decides, no false alarm.
  service = 'Ready'; await twice();
  assert.match(sent[5].text, /fine again/);
  rpcUp = false; balance = 1;
  await twice();
  assert.equal(sent.length, 6);
  service = 'Relay funding pending';
  await twice();
  assert.match(sent[6].text, /too low to work\. Solana withdrawals are stopped\. Top up AC3iNkQj/);
  rpcUp = true; service = 'Ready'; balance = 90000000;
  await twice();
  assert.match(sent[7].text, /fine again/);
  // Telegram refuses: the run fails without leaking the token, and the next run sends it.
  telegramUp = false; service = 'down';
  await run();
  const failed = await run();
  assert.notEqual(failed.code, 0);
  assert.match(failed.output, /Telegram refused the message: 401 Unauthorized/);
  assert(!failed.output.includes('TESTTOKEN'));
  telegramUp = true;
  await run();
  assert.equal(sent.length, 9);
  for (const message of sent) assert(!/gas/i.test(message.text), message.text);
  console.log('PASS Solana fee alert: low, too low, down and recovered are each reported once, a single failed check is ignored, a busy RPC gives no false alarm, a failed send is retried');
} finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
