// Per-client request limits for the services that sit behind nginx on loopback (SVC-03).
// Used by submitter/service.mjs, native-gateway/service.mjs and the Solana relay-server.mjs.
import net from 'node:net';
import { performance } from 'node:perf_hooks';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
let warned = false;

// nginx sets X-Real-IP to the address it saw. The header is trusted only from a loopback peer
// (nginx on this host); from any other peer the socket address is used and the header ignored.
// A loopback request without a valid header (nginx misconfigured, or a local tool) is counted as
// 'unknown': one shared bucket of its own, so it cannot use up real clients' quota.
export function clientIp(request) {
  const peer = request.socket.remoteAddress ?? '';
  if (!LOOPBACK.has(peer)) return group(peer);
  const header = request.headers['x-real-ip'];
  if (typeof header === 'string' && net.isIP(header)) return group(header);
  if (!warned) {
    warned = true;
    console.error(JSON.stringify({ time: new Date().toISOString(), event: 'client-ip-unknown', detail: 'loopback request without a valid X-Real-IP; counted as "unknown"' }));
  }
  return 'unknown';
}

// IPv6 is counted per /56: one home or mobile subscriber usually gets a /56 or a /64.
function group(ip) {
  if (!net.isIPv6(ip)) return ip;
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) return ip.slice(7);
  const [head, tail] = ip.toLowerCase().split('::'), left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const parts = (tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]).map(part => parseInt(part, 16));
  return [parts[0], parts[1], parts[2], parts[3] & 0xff00].map(part => part.toString(16)).join(':') + '::/56';
}

// take(key) counts one request and returns true when it must be refused: this key used perKey
// requests in the current minute, or all keys together used `all` (only when given: an explicit
// money ceiling). At most maxKeys keys are kept a minute; once full, a key not yet seen is let
// through uncounted (L1), so many addresses at once cannot get everyone refused.
// ponytail: in-memory fixed one-minute windows; counts reset on restart and up to twice a limit
// can pass across a window edge. Enough to stop one client from using up everyone's quota.
export function limiter(perKey, all = Infinity, { windowMs = 60000, now = () => performance.now(), maxKeys = 1000 } = {}) {
  let start = -Infinity, total = 0, counts = new Map();
  return key => {
    const time = now();
    if (time - start >= windowMs) { start = time; total = 0; counts = new Map(); }
    if (total >= all) return true;
    const used = counts.get(key) ?? 0;
    if (used >= perKey) return true;
    total++;
    if (used || counts.size < maxKeys) counts.set(key, used + 1);
    return false;
  };
}
