// Synthetic-only submitter runner. This is not a production service.
// It uses a hard-coded local Anvil fork and a caller-supplied throwaway signer.
// The submitter logic itself lives in submitter-core.mjs and is shared with the service.
import { JsonRpcProvider } from 'ethers';
import { createSubmitter } from './submitter-core.mjs';

export async function createTestSubmitter(signer, persistence, options) {
  const provider = new JsonRpcProvider('http://127.0.0.1:18589', 8453, { batchMaxCount: 1, cacheTimeout: -1, pollingInterval: 100 });
  if (!/anvil/i.test(await provider.send('web3_clientVersion', [])) || (await provider.getBlock(55600500))?.number !== 55600500)
    throw Error('Synthetic Anvil fork required');
  const submitter = await createSubmitter(provider, signer, persistence, options);
  return { ...submitter, close: () => provider.destroy() };
}
