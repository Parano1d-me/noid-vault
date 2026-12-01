// A new wallet's recovery code is shown once and can never be shown again (owner, 17 Nov 2026).
// The screen must say so plainly, before the code and in the checkbox the user must tick.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

const html = await fs.readFile(new URL('../independent-exit/desktop/index.html', import.meta.url), 'utf8');
const ui = await fs.readFile(new URL('../independent-exit/desktop/ui.js', import.meta.url), 'utf8');
const section = html.slice(html.indexOf('<section id="setup-backup"'), html.indexOf('</section>', html.indexOf('<section id="setup-backup"')));

test('the backup screen warns that the recovery code is shown only once, before the code itself', () => {
  const warning = section.indexOf('<p id="backup-once" class="warning"><strong>This is the only time your recovery code is shown.</strong>');
  assert(warning > 0, 'warning missing');
  assert(warning < section.indexOf('<code id="backup-code">'), 'warning must come before the code');
  assert.match(section, /can never show it again, and nobody can reset or recover it/);
});

test('continuing requires confirming it will never be shown again', () => {
  assert.match(section, /<input id="backup-check" type="checkbox"> I wrote down the complete recovery code\. I understand it will never be shown again\./);
  assert.match(ui, /status\('Write down the recovery code now\. It is shown only once and never again\.'\)/);
});

test('passkey and forget screens say the app cannot show the code again', () => {
  assert.match(html, /The app cannot show it again\./);
  assert.equal(html.match(/The app cannot show your recovery code; only your own copy works\./g)?.length, 2);
});
