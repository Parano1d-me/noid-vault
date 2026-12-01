// The submitter: takes a user's public withdrawal proof, pays the Base gas up front, and is
// paid back by the vault in the final proof stage. Rule: the user pays, never the submitter.
// Network, key and storage come from the caller: test-submitter.mjs (local fork only) and
// ../submitter/service.mjs (production). This file holds no secrets and reads no files.
import { Contract, getAddress, keccak256, toUtf8Bytes } from 'ethers';
import { verifyPublicCalls } from './public-proof-check.mjs';
import { FEE_MODES } from './base-vaults.mjs';
import { verifyReimbursedReceipt, verifyLegacyPayment } from './receipts.mjs';
import { baseMainnet } from '../multichain/phone/base-config.mjs';
import { CREATE_BYTES, MIN_BLOCKS_LEFT, PROOF_BYTES, callBytes, checkPayout, checkRecipient, feeCeiling, minimumFeeWei, quoteFeeWei, submissionCostWei } from './submitter-policy.mjs';

const fail = (message, status) => Object.assign(Error(message), { status });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// FEE_MODES: 'current' is FeeReserve (v1), 'v2' FeeReserveV2. A review names its vault type; the proof
// check derives the vault address from that type, so a wrong name cannot pass.
// Gas limit of every stage, unless estimateGas asks for more (the final V2 stage must get what it needs).
// A measured stage uses about 12M; an estimate above STAGE_GAS_CAP is refused before signing.
const STAGE_GAS = 16000000n, STAGE_GAS_CAP = 40000000n;

// H1: the slow read-only checks of a new request (payout, fee, proof eth_calls: seconds each) run outside
// the job lock, CHECK_SLOTS at a time; up to CHECK_QUEUE more wait at most CHECK_WAIT_MS for a slot.
// A request whose proof did not verify is refused from memory for FAILED_TTL_MS (at most FAILED_MAX kept).
// ponytail: one in-memory FIFO for all clients; a client with very many addresses can still fill it
// (answer: 503, send again). Per-client fairness would need a trusted client signal first.
const CHECK_SLOTS = 2, CHECK_QUEUE = 8, CHECK_WAIT_MS = 20000, FAILED_TTL_MS = 600000, FAILED_MAX = 1000;
const BUSY = 'Another withdrawal is being submitted. Try again shortly.';

// repriceAfterMs: how long a sent stage may stay unconfirmed before it is re-priced.
// stageWaitMs: how long one call waits for a stage before asking the caller to come back.
// admit: optional; called with a new job after all its checks and before anything is signed. It may throw.
// refuseNew: optional; called with the vault mode of a request that would start a new job, before its
// checks. It may throw. The same request as the saved job is never refused by it (that job may finish).
// verifyCalls: the proof check (tests replace it; the service never does).
export async function createSubmitter(provider, signer, persistence, { repriceAfterMs = 45000, pollMs = 1200, stageWaitMs = 120000, admit, refuseNew,
  verifyCalls = verifyPublicCalls, checkSlots = CHECK_SLOTS, checkQueue = CHECK_QUEUE, checkWaitMs = CHECK_WAIT_MS } = {}) {
  if ((await provider.getNetwork()).chainId !== 8453n) throw Error('Unexpected Base network');
  if (!signer || typeof signer.signTransaction !== 'function' || !persistence?.load || !persistence?.save)
    throw Error('Signer and journal required');
  const account = getAddress(await signer.getAddress());
  let running = false;
  const exclusive = async fn => {
    if (running) throw fail(BUSY, 409);
    running = true; try { return await fn(); } finally { running = false; }
  };
  // A proof that does not verify stays bad for that request. A network error does not mark it, nor does
  // a contract-code or network mismatch (a lagging or empty RPC can answer that for an honest request).
  const proofCheck = (...args) => verifyCalls(...args).catch(error => {
    if ((!error.code || error.code === 'CALL_EXCEPTION' || error.code === 'INVALID_ARGUMENT') &&
        !/^Unexpected Base (contract code|network)$/.test(error.message)) error.invalidProof = true;
    throw error;
  });
  const vaultNonce = async vault => await provider.getCode(vault) === '0x' ? 0n
    : new Contract(vault, ['function nonce() view returns(uint256)'], provider).nonce();
  // The fee cap this submitter signs with: room for the Base fee to rise by half while the
  // stages confirm. The user's fee is measured against the cap, so a rise is never paid here.
  async function pricing() {
    const [block, tip] = await Promise.all([provider.getBlock('latest'), provider.send('eth_maxPriorityFeePerGas', [])]);
    if (block?.baseFeePerGas == null || BigInt(tip) < 0n) throw fail('Base fee data unavailable', 503);
    const maxPriorityFeePerGas = BigInt(tip);
    return { maxPriorityFeePerGas, maxFeePerGas: block.baseFeePerGas * 3n / 2n + maxPriorityFeePerGas };
  }
  // Without gas money of its own the submitter would stop half-way and leave stages unpaid.
  async function requireFunds(cost) {
    if (await provider.getBalance(account) < 2n * cost) throw fail('The submitter has no gas funds right now', 503);
  }
  // The fee the user approves must cover what this submitter can spend at most. Returns the
  // highest fee cap per gas that this fee pays for; no stage is ever signed above it.
  async function requireFee(review, calls) {
    const bytes = callBytes(calls), cost = await submissionCostWei(provider, bytes, (await pricing()).maxFeePerGas);
    if (BigInt(review.feeWei) < minimumFeeWei(cost)) throw fail('The fee is below what this submission costs', 400);
    await requireFunds(cost);
    return String(await feeCeiling(provider, bytes, review.feeWei));
  }
  // A fee for a withdrawal that is about to be prepared. A legacy exit needs two proofs.
  async function quote({ mode, create }) {
    if (![...FEE_MODES, 'legacy'].includes(mode) || typeof create !== 'boolean') throw fail('Invalid quote request', 400);
    const bytes = [...(create ? [CREATE_BYTES] : []), ...PROOF_BYTES, ...(mode === 'legacy' ? PROOF_BYTES : [])];
    const cost = await submissionCostWei(provider, bytes, (await pricing()).maxFeePerGas);
    await requireFunds(cost);
    return { relayer: account, feeWei: String(quoteFeeWei(cost)) };
  }
  // A job is known by what it pays and by its proof calls, not by how the request text was
  // written, so the same request re-serialised by a client still finds its own job.
  function requestId(review, groups) {
    const fields = [review.kind, getAddress(review.vault), String(review.nonce), review.asset ?? 'ETH', getAddress(review.to), String(review.amount),
      getAddress(review.relayer), String(review.feeWei), String(review.expiry), String(review.feeExpiry ?? '')];
    for (const calls of groups) {
      if (!Array.isArray(calls) || !calls.every(call => typeof call?.to === 'string' && typeof call?.data === 'string')) throw fail('Invalid proof calls', 400);
      for (const call of calls) fields.push(call.to.toLowerCase(), call.data.toLowerCase());
    }
    return keccak256(toUtf8Bytes(fields.join('|')));
  }
  // M1: the vault was created (by anyone: factory.create is open) after the proof was made. Its create
  // call would revert; the seven proof calls are the same as for an existing vault, so only they are sent.
  const withoutCreate = (calls, initialized) => initialized && Array.isArray(calls) && calls.length === 8 ? calls.slice(1) : calls;
  const part = (review, calls, firstNonce, ceiling) => ({ chainId: 8453, account, vault: review.vault, firstNonce, ceiling, calls, transactions: [] });

  async function prepare(payload) {
    if (!payload || payload.chainId !== 8453 || payload.version !== 1 || !payload.reviewed || payload.reviewed.kind !== 'reimbursed')
      throw fail('Invalid submission', 400);
    const review = payload.reviewed;
    if (getAddress(review.relayer) !== account) throw fail('Wrong submitter', 400);
    const requestHash = requestId(review, [payload.calls]);
    if (!FEE_MODES.includes(review.mode)) throw fail('Invalid submission', 400);
    return { requestHash, mode: review.mode, start: async () => {
      // Cheap refusals first: recipient, fee, counter and balances are checked before the heavy proof verification.
      // v1: a payout that reverts would cost this submitter. v2: the fee is safe, but the user would
      // pay it for nothing; the app refuses the same recipients before the NOID proof is made.
      await (review.mode === 'v2' ? checkPayout : checkRecipient)(provider, review);
      if (BigInt(review.expiry) < BigInt(await provider.getBlockNumber()) + MIN_BLOCKS_LEFT)
        throw fail('This approval expires too soon. Review the withdrawal again.', 400);
      const ceiling = await requireFee(review, payload.calls);
      const initialized = (await provider.getCode(review.vault)) !== '0x';
      if (await vaultNonce(review.vault) !== BigInt(review.nonce)) throw fail('Vault counter changed', 400);
      if (await provider.getBalance(review.vault) < BigInt(review.feeWei) + (review.asset === 'ETH' ? BigInt(review.amount) : 0n))
        throw fail('Vault ETH does not cover the reviewed fee and payment', 400);
      if (review.asset === 'USDC' && await new Contract(baseMainnet.usdc, ['function balanceOf(address) view returns(uint256)'], provider).balanceOf(review.vault) < BigInt(review.amount))
        throw fail('Vault USDC does not cover the reviewed payment', 400);
      const calls = withoutCreate(payload.calls, initialized);
      await proofCheck(provider, review, calls, { mode: review.mode, create: !initialized });
      const nonce = await provider.getTransactionCount(account, 'pending');
      return { version: 1, requestHash, review, mode: review.mode, payout: part(review, calls, nonce, ceiling) };
    } };
  }
  // Legacy vault: the payout proof and the separate fee proof arrive together. The vault's
  // counter only lets the fee proof run after the payout, so holding both cannot pay the
  // submitter early, and the submitter no longer depends on the user returning later.
  async function prepareLegacy(payload) {
    if (!payload || payload.version !== 1 || payload.chainId !== 8453 || payload.reviewed?.kind !== 'legacy-reimbursed' ||
        !payload.payout || !payload.reimbursement) throw fail('Expected the legacy payout and fee proofs', 400);
    const review = payload.reviewed, payment = payload.payout.payment, fee = payload.reimbursement.payment;
    if (!payment || getAddress(review.relayer) !== account || payment.vault !== review.vault || payment.commitment !== review.commitment ||
        getAddress(payment.to) !== getAddress(review.to) || BigInt(payment.amount) !== BigInt(review.amount) ||
        BigInt(payment.nonce) !== BigInt(review.nonce) || BigInt(payment.expiry) !== BigInt(review.expiry))
      throw fail('Legacy payout differs from the reviewed payment', 400);
    if (!fee || fee.vault !== review.vault || fee.commitment !== review.commitment || getAddress(fee.to) !== account ||
        BigInt(fee.amount) !== BigInt(review.feeWei) || BigInt(fee.nonce) !== BigInt(review.nonce) + 1n ||
        BigInt(fee.expiry) !== BigInt(review.feeExpiry) || BigInt(fee.expiry) <= BigInt(payment.expiry))
      throw fail('Legacy fee differs from the reviewed payment', 400);
    const requestHash = requestId(review, [payload.payout.calls, payload.reimbursement.calls]);
    return { requestHash, mode: 'legacy', start: async () => {
      await checkRecipient(provider, { asset: 'ETH', to: review.to, vault: review.vault });
      // The fee proof runs after the payment, so it needs the payment's time and its own.
      const block = BigInt(await provider.getBlockNumber());
      if (BigInt(review.expiry) < block + MIN_BLOCKS_LEFT || BigInt(review.feeExpiry) < block + 2n * MIN_BLOCKS_LEFT)
        throw fail('This approval expires too soon. Review the withdrawal again.', 400);
      const ceiling = await requireFee(review, [...payload.payout.calls, ...payload.reimbursement.calls]);
      const initialized = (await provider.getCode(review.vault)) !== '0x';
      if (await vaultNonce(review.vault) !== BigInt(review.nonce)) throw fail('Legacy vault counter changed', 400);
      if (await provider.getBalance(review.vault) < BigInt(review.amount) + BigInt(review.feeWei))
        throw fail('Legacy vault ETH does not cover the reviewed payment and fee', 400);
      const calls = withoutCreate(payload.payout.calls, initialized);
      await proofCheck(provider, payment, calls, { mode: 'legacy', create: !initialized });
      await proofCheck(provider, fee, payload.reimbursement.calls, { mode: 'legacy', create: false });
      const nonce = await provider.getTransactionCount(account, 'pending');
      return { version: 1, requestHash, review, mode: 'legacy', payout: part(review, calls, nonce, ceiling), payoutPayment: payment,
        feeCalls: payload.reimbursement.calls, feePayment: fee };
    } };
  }

  // Send one group of calls from consecutive nonces. Each stage is signed when it is sent and
  // saved before it is broadcast. A stage that stays unconfirmed is sent again with a higher
  // fee cap, but never above what the user's fee pays for. Any sent version may be the one
  // that confirms, so all of them are remembered.
  // beforeStage: a check run before the first signature of every stage (SVC-01: a recipient can
  // change after the start). A refusal closes the job; a network error asks to try again.
  async function sendStages(group, persist, beforeStage) {
    stages: for (let index = 0; index < group.calls.length; index++) {
      const call = group.calls[index], nonce = group.firstNonce + index;
      const entry = group.transactions[index] ??= { nonce, attempts: [] };
      const deadline = Date.now() + stageWaitMs;
      for (;;) {
        let receipt;
        for (const attempt of [...entry.attempts].reverse()) {
          receipt = await provider.getTransactionReceipt(attempt.hash);
          if (receipt) { entry.raw = attempt.raw; entry.hash = attempt.hash; break; }
        }
        if (receipt) {
          if (receipt.status !== 1) throw Object.assign(Error('Base rejected a proof stage'), { permanent: true });
          const block = await provider.getBlock(receipt.blockNumber);
          if (block && block.hash === receipt.blockHash) {
            if (entry.blockHash !== receipt.blockHash) { entry.blockNumber = receipt.blockNumber; entry.blockHash = receipt.blockHash; await persist(); }
            break;
          }
        } else {
          const last = entry.attempts.at(-1), price = await pricing(), ceiling = BigInt(group.ceiling);
          let maxFeePerGas = price.maxFeePerGas < ceiling ? price.maxFeePerGas : ceiling, maxPriorityFeePerGas = price.maxPriorityFeePerGas;
          if (last) {
            // A replacement must raise both fee fields by at least 10%. It is only worth sending when
            // the stage has waited and the network now asks more than the last version offers.
            const minFee = BigInt(last.maxFeePerGas) * 1125n / 1000n + 1n, minTip = BigInt(last.maxPriorityFeePerGas) * 1125n / 1000n + 1n;
            if (maxPriorityFeePerGas < minTip) maxPriorityFeePerGas = minTip;
            if (Date.now() - last.at < repriceAfterMs || maxFeePerGas < minFee || price.maxFeePerGas <= BigInt(last.maxFeePerGas)) maxFeePerGas = null;
          } else {
            // Nothing sent yet for this stage: make sure it would succeed before paying for it.
            if (beforeStage) await beforeStage().catch(error => { throw error.code ? error : Object.assign(Error(error.message), { permanent: true }); });
            // The gas limit is never below the estimate (the final V2 stage checks it has the payout gas).
            try {
              const estimate = await provider.estimateGas({ from: account, to: call.to, data: call.data });
              if (estimate > STAGE_GAS_CAP) throw Object.assign(Error('A proof stage needs more gas than this submitter allows'), { permanent: true });
              entry.gasLimit = String(estimate > STAGE_GAS ? estimate : STAGE_GAS);
              await provider.call({ from: account, to: call.to, data: call.data, gasLimit: entry.gasLimit });
            }
            catch (error) {
              if (error.code !== 'CALL_EXCEPTION') throw error;
              // M1: factory.create is open to anyone, so someone may create the vault before this job's
              // first stage. Its create call then reverts, but the seven proof calls do not depend on it
              // (they are the same as for a vault that already exists). Nothing was sent yet: drop the
              // create call and go on from the same nonce.
              if (index === 0 && group.calls.length === 8 && getAddress(call.to) !== getAddress(group.vault) &&
                  await provider.getCode(group.vault) !== '0x') {
                group.calls = group.calls.slice(1); group.transactions = [];
                await persist();
                index = -1; continue stages;
              }
              throw Object.assign(Error('A proof stage would revert'), { permanent: true });
            }
          }
          if (maxFeePerGas !== null) {
            if (maxPriorityFeePerGas > maxFeePerGas) maxPriorityFeePerGas = maxFeePerGas;
            const raw = await signer.signTransaction({ chainId: 8453, type: 2, nonce, to: call.to, data: call.data, value: 0, gasLimit: BigInt(entry.gasLimit ?? STAGE_GAS), maxFeePerGas, maxPriorityFeePerGas });
            entry.attempts.push({ raw, hash: keccak256(raw), maxFeePerGas: String(maxFeePerGas), maxPriorityFeePerGas: String(maxPriorityFeePerGas), at: Date.now() });
            entry.raw = raw; entry.hash = keccak256(raw);
            await persist(); // Durable before the first broadcast of these bytes.
          }
          // Broadcast, or broadcast again: a lost broadcast must not leave the stage waiting for nothing.
          const current = entry.attempts.at(-1);
          if (!(await provider.getTransaction(current.hash)))
            await provider.broadcastTransaction(current.raw).catch(() => {});
        }
        if (Date.now() > deadline) throw fail('Transaction confirmation is pending. Send the same request again.', 503);
        await sleep(pollMs);
      }
    }
    return group.transactions.at(-1).hash;
  }

  async function resume(journal) {
    if (!journal || journal.version !== 1 || getAddress(journal.payout.account) !== account)
      throw fail('Invalid submission journal', 400);
    if (journal.failed) throw fail(`This withdrawal failed and was closed: ${journal.failed}`, 400);
    const persist = async () => persistence.save(journal);
    // A stage that reverts, or would revert, can never succeed. Close the job so it does not
    // block the next withdrawal; nothing more is sent for it.
    const closeIfPermanent = async error => {
      if (!error.permanent) return false;
      journal.failed = String(error.message).slice(0, 200);
      await persist();
      return true;
    };
    const finish = async result => { if (!journal.done) { journal.done = true; await persist(); } return result; };
    let last;
    const review = journal.review, recipient = journal.mode === 'legacy' ? { asset: 'ETH', to: review.to, vault: review.vault } : review;
    // Review M2: every stage is bound to the vault counter of the review. If it moved (only the vault
    // owner can do that, with another withdrawal), the rest of this job cannot pay out: stop before
    // the next signature. The job closes as failed like any other loss of already-sent stages.
    const counter = async () => {
      const nonce = await provider.getCode(review.vault) === '0x' ? 0n : await new Contract(review.vault, ['function nonce() view returns(uint256)'], provider).nonce();
      if (nonce !== BigInt(review.nonce)) throw Error('The vault counter changed during this withdrawal. No more stages were sent.');
    };
    // v1 and legacy: the recipient is checked again before every stage (a payout that reverts costs
    // this submitter). v2: the fee is paid first whatever the recipient does, so only the counter.
    const beforeStage = journal.mode === 'v2' ? counter : journal.mode === 'current' ? async () => { await checkRecipient(provider, recipient); await counter(); }
      : () => checkRecipient(provider, recipient);
    try { last = await sendStages(journal.payout, persist, beforeStage); }
    catch (error) {
      if (await closeIfPermanent(error)) throw fail(`This withdrawal failed and was closed: ${journal.failed}`, 400);
      throw error;
    }
    if (FEE_MODES.includes(journal.mode)) {
      // v2 'payoutFailed': the recipient refused the payment, the fee was paid and the amount stays in
      // the vault. The job is done (not failed): it is no loss for this submitter and no reason to resume.
      const { outcome } = await verifyReimbursedReceipt(provider, journal.review, last);
      journal.outcome = outcome;
      return finish({ payout: last, fee: last, transactions: journal.payout.transactions.map(entry => entry.hash), outcome });
    }
    if (journal.mode !== 'legacy') throw fail('Unsupported journal', 400);
    await verifyLegacyPayment(provider, journal.payoutPayment, last, journal.payout.calls.at(-1).data);
    let fee;
    try {
      if (!journal.reimbursement) {
        // The fee stages start only now, from the nonce that follows the payout.
        journal.reimbursement = part(journal.review, journal.feeCalls, await provider.getTransactionCount(account, 'pending'), journal.payout.ceiling);
        await persist();
      }
      fee = await sendStages(journal.reimbursement, persist);
    } catch (error) {
      // The payout stands whatever happens to the fee, so the caller still gets its hash.
      if (await closeIfPermanent(error)) return { payout: last, fee: null };
      throw error;
    }
    await verifyLegacyPayment(provider, journal.feePayment, fee, journal.feeCalls.at(-1).data);
    return finish({ payout: last, fee });
  }
  // H1: a free check slot, or a short wait for one. A finished check hands its slot to the next in line.
  let checks = 0;
  const waiting = [], failedChecks = new Map(), checking = new Map();
  async function slot(fn) {
    if (checks < checkSlots) checks++;
    else {
      const busy = () => fail('The submitter is busy checking other withdrawals. Send the same request again in a few seconds.', 503);
      if (waiting.length >= checkQueue) throw busy();
      await new Promise((resolve, reject) => {
        const entry = { resolve, timer: setTimeout(() => { waiting.splice(waiting.indexOf(entry), 1); reject(busy()); }, checkWaitMs) };
        waiting.push(entry);
      });
    }
    try { return await fn(); } finally {
      const next = waiting.shift();
      if (next) { clearTimeout(next.timer); next.resolve(); } else checks--;
    }
  }
  // The checks of one request, run once even when it arrives several times at once. A proof that did
  // not verify is remembered, so sending the same request again is refused without any Base call.
  // key: a 32-byte digest, so a large request cannot make the memory large. Expired entries go on read
  // and on every insert; at most FAILED_MAX are kept.
  function check(key, start) {
    const refused = failedChecks.get(key), now = Date.now();
    if (refused && refused.until > now) return Promise.reject(fail(refused.message, 400));
    if (refused) failedChecks.delete(key);
    if (!checking.has(key)) {
      checking.set(key, slot(start).catch(error => {
        if (error.invalidProof) {
          const time = Date.now();
          for (const [old, entry] of failedChecks) if (entry.until <= time) failedChecks.delete(old);
          failedChecks.delete(key);
          if (failedChecks.size >= FAILED_MAX) failedChecks.delete(failedChecks.keys().next().value);
          failedChecks.set(key, { message: String(error.message).slice(0, 200), until: time + FAILED_TTL_MS });
        }
        throw error;
      }).finally(() => checking.delete(key)));
    }
    return checking.get(key);
  }
  // The same request resumes its own job. A different request starts only when the previous job
  // finished or was closed as failed. Its slow checks run before the lock; inside it only quick
  // re-checks (time passed, another job may have run), the save and the stages.
  const begin = async (payload, prepareJob) => {
    const { requestHash, mode, start } = await prepareJob(payload);
    const known = await persistence.load(), same = known?.requestHash === requestHash;
    let journal;
    if (!same) {
      if (known && !known.failed && !known.done) throw fail(BUSY, 409);
      await refuseNew?.(mode);
      // The review is part of the key: fields outside the request hash (commitment, mode) change what the proof check sees.
      journal = await check(keccak256(toUtf8Bytes(requestHash + JSON.stringify(payload.reviewed))), start);
    }
    return exclusive(async () => {
      const saved = await persistence.load();
      if (saved?.requestHash === requestHash) return resume(saved);
      if (!journal || (saved && !saved.failed && !saved.done)) throw fail(BUSY, 409);
      if (await vaultNonce(journal.review.vault) !== BigInt(journal.review.nonce)) throw fail('Vault counter changed', 400);
      journal.payout.firstNonce = await provider.getTransactionCount(account, 'pending');
      await admit?.(journal);
      await persistence.save(journal);
      return resume(journal);
    });
  };
  return { account, quote, submit: payload => begin(payload, prepare), submitLegacy: payload => begin(payload, prepareLegacy),
    // For tests: the failed-check memory (keys and expiry only).
    failedChecks: () => [...failedChecks].map(([key, entry]) => ({ key, until: entry.until })),
    // Finish a job that a crash or restart interrupted. Returns undefined when there is none.
    resume: () => exclusive(async () => { const saved = await persistence.load(); return saved && !saved.failed && !saved.done ? resume(saved) : undefined; }),
    health: async () => ({ address: account, balanceWei: String(await provider.getBalance(account)), busy: running }) };
}
