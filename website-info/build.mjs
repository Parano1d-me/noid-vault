import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist');
await fs.mkdir(out, { recursive: true });
const files = ['index.html', 'wiki.html', 'download.html', 'style.css', 'noid-logo.png', 'proof-knot.webp', 'dm-sans.woff2', 'font-license.txt',
  'base-mark.svg', 'ethereum-mark.svg', 'solana-mark.svg', 'usdc-mark.svg', 'vault-logo.png'];
const existing = await fs.readdir(out);
if (existing.some(name => !files.includes(name))) throw Error('Unexpected file in information-site output; use a clean output directory');
for (const name of files) {
  const source = name === 'noid-logo.png' ? path.join(here, '../multichain/phone/noid-logo.png') : path.join(here, name);
  const data = await fs.readFile(source);
  if (name.endsWith('.html')) {
    let checked = data.toString();
    // The only permitted input is the owner-approved, same-origin invite form.
    if (['index.html', 'download.html'].includes(name)) {
      const forms = checked.match(/<form\b[\s\S]*?<\/form>/g) || [];
      if (forms.length !== 1 || !forms[0].startsWith('<form class="invite-form" action="/download" method="post" autocomplete="off">') ||
          (forms[0].match(/<input\b/g) || []).length !== 1 ||
          !forms[0].includes('<input id="invite-code" name="invite_code" type="text" required maxlength="64" autocomplete="off" spellcheck="false" autocapitalize="characters" aria-describedby="invite-help">') ||
          /formaction|formmethod|<textarea|<select|<iframe|<script|\son\w+\s*=/i.test(forms[0])) throw Error('Unexpected invitation form');
      checked = checked.replace(forms[0], '');
    }
    if (/<script|<form|<input|<iframe|\son\w+\s*=|javascript:/i.test(checked)) throw Error('Unexpected active site content');
  }
  // Pictures and the stylesheet may not carry code either, and nothing may load from another host.
  if (/\.(html|css|svg)$/.test(name) && /<script|\son\w+\s*=|javascript:|@import|https?:\/\//i.test(
      data.toString().replace(/xmlns(:\w+)?="http:\/\/www\.w3\.org\/[^"]*"/g, '')))
    throw Error(`${name} must not run code or load anything from another host`);
  await fs.writeFile(path.join(out, name), data);
}
const manifest = [];
for (const name of files.sort()) { const data = await fs.readFile(path.join(out, name)); manifest.push({ path: name, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }); }
await fs.writeFile(path.join(here, 'artifact-manifest.json'), JSON.stringify({ version: 1, files: manifest }, null, 2) + '\n');
console.log(`Built website: ${files.length} files; invite form only, no scripts, outside hosts or wallet dependencies`);
