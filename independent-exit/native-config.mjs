export const NATIVE_MAINNET = Object.freeze({
  rpc: 'https://vault.parano1d.me/app/native-mainnet/',
  confirmations: 6,
  // Highest network fee this app signs, in micro-NOID: 0.1 NOID (owner decision 17 Nov 2026,
  // review APP-02). The node's own fee floor was 0.005 NOID then; a real payment paid 0.009.
  maxFee: 100000,
});
export function nativeEndpoint(input, test = false) {
  if (!test) return NATIVE_MAINNET.rpc;
  const endpoint = new URL(input);
  if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.hash || endpoint.search) throw Error('Development NOID node must be local');
  return endpoint.href;
}
