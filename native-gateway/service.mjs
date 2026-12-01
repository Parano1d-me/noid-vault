// Narrow desktop transport. No keys, wallet roots, arbitrary URLs or general RPC.
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { clientIp, limiter } from '../ops/client-limit.mjs';
export const GENESIS = '860e70453390bf815718e933aa4927167a13d098b0151391eefd722ee1add610';
const ADDRESS = /^o1[023456789acdefghjklmnpqrstuvwxyz]{58}$/;
const HASH = /^[0-9a-f]{64}$/;
const height = v => Number.isSafeInteger(v) && v >= 0;
// Limits per client IP per minute (SVC-03), counted after the shape check. This gateway holds no keys
// and spends no money, so there is no global refusal beyond `active` (4 requests at a time).
const LIMIT = {
  early: 240,      // every request before its body is read; nginx already allows only 120 + 40 burst per IP
  read: 120,       // a wallet read is about 10 queries; confirmation checks add a few
  submit: 3,       // one transaction per send, plus a retry
  holder: 10,      // challenge, a renewal every 30 s, holder status checks
  holderProof: 3,  // one ownership proof per link; each runs the verifier
};
const holderValidators = {
  pending: d => Object.keys(d).length === 0,
  create: d => Object.keys(d).length === 0,
  deposit: d => Object.keys(d).length === 0,
  start: d => Object.keys(d).length === 2 && ADDRESS.test(d.owner) && ADDRESS.test(d.destination),
  verify: d => Object.keys(d).length === 1 && HASH.test(d.txid),
  'native-challenge': d => Object.keys(d).length === 1 && ADDRESS.test(d.owner),
  'native-challenge-renew': d => Object.keys(d).length === 1 && HASH.test(d.anchor),
  'native-link': d => Object.keys(d).length === 1 && typeof d.intentHex === 'string' && /^a3(?:[0-9a-f]{2}){1,303494}$/.test(d.intentHex),
};
export function validateHolderRequest(method, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(holderValidators, method) ||
      !holderValidators[method](body)) throw Error('Invalid holder request');
}
const validators = {
  getBlockHash: p => p.length === 1 && height(p[0]),
  getBlockHeader: p => p.length === 1 && height(p[0]),
  getBlockDetails: p => p.length === 1 && height(p[0]),
  getChainInfo: p => p.length === 0,
  getMempoolStats: p => p.length === 0,
  getEpochAnchor: p => p.length === 0,
  getSlotsByOwner: p => p.length === 1 && typeof p[0] === 'string' && ADDRESS.test(p[0]),
  validateAddress: p => p.length === 1 && typeof p[0] === 'string' && ADDRESS.test(p[0]),
  getSlotHintsSalted: p => p.length === 2 && p[0] === 4 && typeof p[1] === 'string' && /^[0-9a-f]{32}$/.test(p[1]),
  getTx: p => p.length === 1 && typeof p[0] === 'string' && HASH.test(p[0]),
  getMempoolEntry: p => p.length === 1 && typeof p[0] === 'string' && HASH.test(p[0]),
  submitTxIntent: p => p.length === 1 && typeof p[0] === 'string' && /^a3(?:[0-9a-f]{2}){1,303494}$/.test(p[0]),
};
export function validateRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' ||
      !Number.isSafeInteger(body.id) || body.id < 1 || typeof body.method !== 'string' ||
      !body.method.startsWith('paranoid_') || !Array.isArray(body.params) ||
      Object.keys(body).some(key => !['jsonrpc', 'id', 'method', 'params'].includes(key))) throw Error('Invalid request');
  const method = body.method.slice(9);
  if (!Object.hasOwn(validators, method) || !validators[method](body.params)) throw Error('Unsupported request');
  return method;
}
async function boundedBody(stream, limit) {
  const chunks = []; let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > limit) throw Error('Body limit exceeded');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export function createGateway({ upstream = 'http://127.0.0.1:19601/', fetcher = fetch, now = Date.now } = {}) {
  const endpoint = new URL(upstream);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash) throw Error('Gateway upstream must be local');
  let active = 0, genesisUntil = 0;
  const limits = Object.fromEntries(Object.entries(LIMIT).map(([kind, perIp]) => [kind, limiter(perIp)]));
  async function rpc(body, timeout) {
    const response = await fetcher(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw Error('Node unavailable');
    const reply = JSON.parse(await boundedBody(response.body, 16 * 1024 * 1024), (key, value, context) => {
      // NOID creation IDs are uint64. Preserve original decimal digits across this relay.
      if (key === 'creation_id' && typeof value === 'number') {
        if (!/^(0|[1-9][0-9]*)$/.test(context?.source ?? '')) throw Error('Invalid creation ID');
        return context.source;
      }
      return value;
    });
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) || reply.error || !Object.hasOwn(reply, 'result'))
      throw Error('Node did not accept request');
    return reply.result;
  }
  const server = http.createServer(async (request, response) => {
    let id = null;
    const ip = clientIp(request);
    const holderMethod = /^\/holder\/([a-z-]+)$/.exec(request.url)?.[1];
    const reply = (status, result, error) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', ...(status === 429 ? { 'Retry-After': '60' } : {}) });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error: { code: -32000, message: error } } : { result }) }));
    };
    if (request.url !== '/' && !holderMethod) return reply(404, null, 'Not found');
    if (limits.early(ip)) return reply(429, null, 'Too many requests; retry later');
    if (request.method !== 'POST') return reply(405, null, 'POST required');
    if (request.headers.origin && request.headers.origin !== 'https://signer.noid-vault.invalid')
      return reply(403, null, 'Origin not allowed');
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
        request.headers['content-encoding'] || Number(request.headers['content-length'] || 0) > 608000)
      return reply(400, null, 'Invalid request');
    let body, method;
    try {
      body = JSON.parse(await boundedBody(request, holderMethod && holderMethod !== 'native-link' ? 2048 : 608000));
      if (holderMethod) validateHolderRequest(holderMethod, body);
      else { method = validateRequest(body); id = body.id; }
    }
    catch { return reply(400, null, 'Invalid request'); }
    const submit = method === 'submitTxIntent', holderProof = holderMethod === 'native-link';
    if (active >= 4) return reply(429, null, 'Gateway busy; retry later');
    if (limits[holderProof ? 'holderProof' : holderMethod ? 'holder' : submit ? 'submit' : 'read'](ip))
      return reply(429, null, 'Too many requests; retry later');
    active++;
    try {
      if (holderMethod) {
        const cookie = request.headers.cookie;
        if (cookie && !/^__Host-noid-holder=[0-9a-f]{64}$/.test(cookie)) return reply(400, null, 'Invalid session');
        const checked = await fetcher(`http://127.0.0.1:8785/api/holder/${holderMethod}`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
          headers: { 'Content-Type': 'application/json', Host: 'vault.parano1d.me', Origin: 'https://vault.parano1d.me',
            ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
        });
        const data = JSON.parse(await boundedBody(checked.body, 16384));
        if (![200, 400, 503].includes(checked.status) || !data || typeof data !== 'object' || Array.isArray(data))
          throw Error('Holder service unavailable');
        const session = checked.headers.get('set-cookie');
        const validSession = session && /^__Host-noid-holder=[0-9a-f]{64}; Max-Age=31536000; Path=\/; HttpOnly; Secure; SameSite=Strict$/.test(session);
        response.writeHead(checked.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', ...(validSession ? { 'Set-Cookie': session } : {}) });
        response.end(JSON.stringify(data)); return;
      }
      if (now() >= genesisUntil) {
        if (await rpc({ jsonrpc: '2.0', id: 1, method: 'paranoid_getBlockHash', params: [0] }, 12000) !== GENESIS)
          throw Error('Wrong network');
        genesisUntil = now() + 30000;
      }
      reply(200, await rpc(body, submit ? 90000 : 12000));
    } catch {
      reply(503, null, submit ? 'Submission uncertain; check the same transaction before retrying' : 'NOID node unavailable');
    } finally { active--; }
  });
  server.requestTimeout = 100000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000; server.maxConnections = 32;
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createGateway();
  server.listen(8794, '127.0.0.1', () => console.log('Native NOID app gateway listening on loopback:8794'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}
