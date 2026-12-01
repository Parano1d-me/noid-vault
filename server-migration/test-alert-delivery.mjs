// Sends exactly two clearly labeled synthetic messages. Run only with the owner's approval,
// under a temporary systemd unit with its own RuntimeDirectory and StateDirectory.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

if (process.argv[2] !== '--send-approved-test') throw Error('Explicit test-message approval is required');
const runtime = process.env.RUNTIME_DIRECTORY;
if (!runtime || !process.env.STATE_DIRECTORY || !process.env.CREDENTIALS_DIRECTORY)
  throw Error('Use an isolated systemd test unit');
const source = await fs.readFile('/opt/noid/monitoring/paused-alert.mjs', 'utf8');
const marker = 'await send(text(now));';
if (source.split(marker).length !== 2) throw Error('Alert changed; review the delivery test before running');
const script = path.join(runtime, 'test-alert.mjs'), summary = path.join(runtime, 'summary.json');
await fs.writeFile(script, source.replace(marker,
  "await send('[TEST — NO FUNDS MOVED] NEW SERVER (new.parano1d.me): synthetic alert delivery check.\\n' + text(now));"));
const run = () => execFileSync(process.execPath, [script], {
  env: { ...process.env, SUMMARY_FILE: summary }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});
const put = open => fs.writeFile(summary, JSON.stringify({ at: Math.floor(Date.now() / 1000), open }));
await put([{ id: '00000000', stage: 'paused', minutes: 0, message: 'TEST ONLY: no real withdrawal is paused.' }]);
for (let i = 0; i < 2; i++) process.stdout.write(run());
await put([]);
for (let i = 0; i < 2; i++) process.stdout.write(run());
console.log('PASS: Telegram accepted one labeled test alert and one labeled recovery message.');
