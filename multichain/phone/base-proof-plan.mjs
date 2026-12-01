import { AbiCoder, getAddress } from 'ethers';
import { baseMainnet } from './base-config.mjs';
import { feeDigest } from '../src/fee-intent.mjs';

// Build unsigned calldata from an already expanded public proof. The caller must
// verify the selected vault, the review and current chain state independently.
export async function buildBaseProofCalls({ vault, owner, payment, nonce, request, context, fixture, factoryInterface, vaultInterface, checker, initialized, expectedFeeWei = 0n, config = baseMainnet }) {
  const address = getAddress(vault);
  if (!/^0x[0-9a-f]{64}$/i.test(owner) || getAddress(payment[4]) === address || BigInt(payment[5]) !== BigInt(expectedFeeWei) || BigInt(expectedFeeWei) < 0n)
    throw Error('Invalid user-paid proof request');
  if (!Array.isArray(fixture.queries) || fixture.queries.length !== 64)
    throw Error('Unexpected proof query count');
  const digest = feeDigest({
    chainId: config.chainId, vault: address, parameters: config.parameters, domain: config.feeDomain,
    nonce, asset: payment[0], recipient: payment[1], amount: payment[2],
    expiry: payment[3], relayer: payment[4], feeWei: payment[5],
  });
  if (digest.request.toLowerCase() !== request.toLowerCase() || digest.context.toLowerCase() !== context.toLowerCase())
    throw Error('Proof request does not match the payment');
  const base = fixture.base;
  const header = [base.evaluations, base.roots, base.finalPolynomial, base.outputs, base.outerInverses, base.queryPowWitness];
  if ((await checker.commitment(header)).toLowerCase() !== owner.toLowerCase())
    throw Error('Proof authority does not match the vault');
  const options = { gasLimit: 16000000 };
  const prepared = await checker.prepareCache(header, request, context, options);
  const cache = AbiCoder.defaultAbiCoder().encode(
    [checker.interface.getFunction('prepareCache').outputs[0]], [prepared],
  );
  const chunks = [];
  for (let offset = 0; offset < 64; offset += 12) {
    const queries = fixture.queries.slice(offset, offset + 12).map(q => [q.leaves, q.paths, q.inverses]);
    if (!(await checker.checkQueries(header, offset, queries, prepared.toArray(true), options)))
      throw Error('Proof verification failed');
    chunks.push(queries);
  }
  const calls = [];
  if (typeof initialized !== 'boolean') throw Error('Vault deployment status is required');
  if (!initialized) {
    calls.push({ to: config.factory, data: factoryInterface.encodeFunctionData('create', [owner, 0]) });
  }
  calls.push({ to: address, data: vaultInterface.encodeFunctionData('authorize', [payment, header, [], '0x']) });
  for (const queries of chunks)
    calls.push({ to: address, data: vaultInterface.encodeFunctionData('authorize', [payment, header, queries, cache]) });
  return calls;
}
