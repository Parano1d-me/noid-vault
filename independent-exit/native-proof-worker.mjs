import { parentPort } from 'node:worker_threads';
import { buildNative, buildNativeOwnership } from './native.mjs';

parentPort.once('message', async ({ root, review, type }) => {
  try { parentPort.postMessage({ ok: await (type === 'ownership' ? buildNativeOwnership(root, review) : buildNative(root, review)) }); }
  catch (error) { parentPort.postMessage({ error: String(error.message || 'Native proof failed') }); }
  finally { root.fill(0); }
});
