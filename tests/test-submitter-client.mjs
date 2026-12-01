import assert from 'node:assert/strict';
import http from 'node:http';
import { submitterClient } from '../independent-exit/submitter-client.mjs';
const txid = '0x' + '12'.repeat(32);
let oversized = false;
const server = http.createServer(async (req, res) => {
  let data = ''; for await (const part of req) data += part;
  if (oversized) { res.writeHead(200); res.write('a'.repeat(8192)); res.end('a'); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(req.url === '/quote' ? { relayer: '0x' + '12'.repeat(20), feeWei: '10' } : { txid }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const url = `http://127.0.0.1:${server.address().port}/`;
  const client = submitterClient(url, { test: true });
  assert.equal((await client.quote({})).feeWei, '10');
  assert.equal(await client.submit({}), txid);
  assert.throws(() => submitterClient('https://example.com/', { test: true }), /local test submitter/);
  oversized = true;
  await assert.rejects(client.quote({}), /Invalid withdrawal service response/);
  console.log('PASS local-only submitter transport and bounded responses');
} finally { await new Promise(resolve => server.close(resolve)); }
