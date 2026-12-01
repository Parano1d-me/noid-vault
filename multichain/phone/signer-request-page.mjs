import { parseSignerRequest } from './signer-request-format.mjs';
const el = id => document.getElementById(id);
const inputs = ['vault', 'operation', 'asset', 'recipient', 'amount'];
for (const id of inputs) el(id).addEventListener('input', () => { el('request').value = ''; el('copy').disabled = true; el('status').textContent = ''; });
el('prepare').addEventListener('click', () => {
  try {
    const vault = el('vault').value;
    const request = parseSignerRequest(JSON.stringify({ version: 1, network: vault === 'native' ? 'noid' : 'base', vault,
      operation: el('operation').value, asset: el('asset').value, recipient: el('recipient').value.trim(), amount: el('amount').value.trim() }));
    el('request').value = JSON.stringify(request); el('copy').disabled = false;
    el('status').textContent = 'Copy this request into the test signer and check its independent confirmation.';
  } catch (error) { el('request').value = ''; el('copy').disabled = true; el('status').textContent = error.message; }
});
el('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(el('request').value); el('status').textContent = 'Request copied.'; }
  catch { el('status').textContent = 'Copy the request text manually.'; }
});
