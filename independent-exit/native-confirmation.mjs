import { NATIVE_MAINNET } from './native-config.mjs';
import { verifyNativeConfirmation } from './native.mjs';

const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// The caller has already saved and submitted its transaction. Poll only cheap public
// inclusion/depth facts until it is ready for the full canonical receipt check.
// This helper never submits or builds proofs. Its callback persists verified receipt evidence.
export async function waitForNativeConfirmation(rpc, review, txid, { onProgress, pause = delay, pollMs = 5000, witness, locate, evidence, onEvidence, transaction, archive } = {}) {
  if (typeof rpc !== 'function' || !hash(txid) || typeof pause !== 'function' || (witness !== undefined && typeof witness !== 'function') ||
      (locate !== undefined && typeof locate !== 'function') || (archive !== undefined && typeof archive !== 'function') || (onEvidence !== undefined && typeof onEvidence !== 'function') ||
      (onProgress !== undefined && typeof onProgress !== 'function') || !Number.isSafeInteger(pollMs) || pollMs < 0)
    throw Error('Invalid NOID confirmation polling request');
  const required = NATIVE_MAINNET.confirmations;
  let savedEvidence = evidence;
  const remember = async snapshot => {
    // Persist before waiting for the explorer: a later node may prune the receipt.
    await onEvidence?.(snapshot);
    savedEvidence = snapshot;
  };
  const ownCheck = () => verifyNativeConfirmation(rpc, review, txid, {
    explain: true, locate, evidence: savedEvidence, onEvidence: remember, transaction, archive,
  });
  const complete = async () => {
    if (!await ownCheck()) return false;
    if (witness) {
      if (await witness(rpc, review, txid, { onProgress, evidence: savedEvidence, onEvidence: remember, transaction, archive }) !== true)
        throw Error('NOID payment was not independently verified. Recovery record retained.');
      // Pin the independently checked inclusion. A reorg can move this same intent to
      // another canonical block between checks; that new block needs its own witness.
      const witnessed = { height: savedEvidence?.height, blockHash: savedEvidence?.blockHash };
      if (!count(witnessed.height) || !hash(witnessed.blockHash))
        throw Error('NOID independent confirmation evidence is unavailable. Recovery record retained.');
      // The external check may retry for minutes. Do not complete using our older node view.
      if (!await ownCheck() || savedEvidence.height !== witnessed.height || savedEvidence.blockHash !== witnessed.blockHash)
        throw Error('NOID confirmation changed during the independent check. Recovery record retained; press Resume later.');
    }
    return true;
  };
  for (;;) {
    const pointer = await rpc('getTx', [txid]);
    let confirmations = 0;
    if (pointer !== null) {
      if (!object(pointer) || pointer.tx_hash !== txid || !count(pointer.height) || !hash(pointer.block_hash) ||
          (pointer.tx_position !== undefined && !count(pointer.tx_position)))
        throw Error('NOID confirmation check stopped: invalid transaction pointer');
      const chain = await rpc('getChainInfo');
      if (!object(chain) || !count(chain.height) || !hash(chain.best_hash) || !count(chain.active_slot_count) || !count(chain.log_slots))
        throw Error('NOID confirmation check stopped: invalid chain information');
      confirmations = chain.height < pointer.height ? 0 : Math.min(required, chain.height - pointer.height + 1);
    }
    if (pointer === null && (savedEvidence || locate)) {
      onProgress?.('Checking saved NOID payment history.');
      if (await complete()) return true;
    }
    if (confirmations < required) {
      onProgress?.(`Waiting for NOID confirmations (${confirmations} of ${required}).`);
    } else {
      onProgress?.(`Checking NOID payment details (${required} of ${required} confirmations observed).`);
      if (await complete()) return true;
      // Inclusion or depth can regress between the cheap read and full verification.
      // A mature receipt mismatch throws instead of silently retrying or resubmitting.
      onProgress?.('NOID inclusion or confirmation depth changed. Checking again.');
    }
    await pause(pollMs);
  }
}
