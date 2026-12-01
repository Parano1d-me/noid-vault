// Availability (final audit H1, M1, M2): slow or failing proof checks run outside the one-job lock, a
// pending vault created by someone else does not fail the job, and the previous-vault switch only stops
// new jobs. Fake provider, signer and proof check; no network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256 } from 'ethers';
import { createSubmitter } from '../independent-exit/submitter-core.mjs';

const ACCOUNT = '0x3333333333333333333333333333333333333333', FACTORY = '0x4444444444444444444444444444444444444444';
const VAULT = '0x1111111111111111111111111111111111111111', TO = '0x2222222222222222222222222222222222222222';
const WORD0 = '0x' + '0'.repeat(64), WORD1 = '0x' + '1'.padStart(64, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

// A chain where every check of a new request passes: plain recipient, cheap fee, funded vault.
function chain({ vaultCode = () => '0x' } = {}) {
  const sent = new Map(), signed = [];
  let reads = 0;
  const provider = {
    getNetwork: async () => ({ chainId: 8453n }), getBlockNumber: async () => { reads++; return 100; },
    getBlock: async () => ({ baseFeePerGas: 1000n, hash: '0xblock' }), send: async () => '0x1',
    getBalance: async () => 10n ** 20n, getTransactionCount: async () => 0,
    getCode: async address => address === VAULT ? vaultCode() : '0x',
    // The fee oracle reads 1; a created vault's counter reads 0.
    call: async ({ to }) => to === VAULT ? WORD0 : WORD1,
    estimateGas: async () => 12000000n,
    getTransactionReceipt: async hash => sent.has(hash) ? { status: 1, blockNumber: 1, blockHash: '0xblock' } : null,
    getTransaction: async hash => sent.get(hash) ?? null,
    broadcastTransaction: async raw => { sent.set(keccak256(raw), { raw }); },
  };
  const signer = { getAddress: async () => ACCOUNT, signTransaction: async tx => { signed.push(tx); return '0x02' + tx.nonce.toString(16).padStart(8, '0'); } };
  return { provider, signer, signed, reads: () => reads };
}
const memory = () => {
  const box = { journal: undefined, saves: 0 };
  return Object.assign(box, { load: async () => box.journal && structuredClone(box.journal), save: async journal => { box.saves++; box.journal = structuredClone(journal); } });
};
const request = (amount = '1000', mode = 'current') => ({ version: 1, chainId: 8453, calls: Array.from({ length: 8 }, (_, i) => ({ to: i ? VAULT : FACTORY, data: '0x0' + i })),
  reviewed: { kind: 'reimbursed', mode, vault: VAULT, commitment: '0x' + '5a'.repeat(32), to: TO, asset: 'ETH', amount, nonce: '0', expiry: '100000', relayer: ACCOUNT, feeWei: String(10n ** 18n) } });
// A proof check that waits for release() and then refuses, like a junk proof after its slow eth_calls.
function gatedCheck() {
  const gates = [];
  let active = 0, most = 0, calls = 0;
  const verifyCalls = async (_provider, review) => {
    calls++;
    if (review.amount === '1000') return true; // the honest request
    active++; most = Math.max(most, active);
    await new Promise(resolve => gates.push(resolve));
    active--;
    throw Error('Proof query verification failed');
  };
  return { verifyCalls, release: () => gates.shift()?.(), waiting: () => gates.length, most: () => most, calls: () => calls };
}
const admitted = () => { throw Object.assign(Error('admitted'), { status: 418 }); };

test('H1: a slow failing check does not hold the job lock; the honest request gets the lock while it runs', async () => {
  const c = chain(), check = gatedCheck();
  const submitter = await createSubmitter(c.provider, c.signer, memory(), { verifyCalls: check.verifyCalls, admit: admitted });
  const junk = submitter.submit(request('7')).catch(error => error);
  while (!check.waiting()) await tick();
  await assert.rejects(submitter.submit(request()), /admitted/, 'all checks passed and admit ran inside the lock');
  check.release();
  assert.match((await junk).message, /Proof query verification failed/);
});

test('H1: two checks at a time, a short queue, then 503; a queued honest request runs when a slot frees', async () => {
  const c = chain(), check = gatedCheck();
  const submitter = await createSubmitter(c.provider, c.signer, memory(), { verifyCalls: check.verifyCalls, admit: admitted, checkQueue: 2 });
  const junk = ['1', '2'].map(amount => submitter.submit(request(amount)).catch(error => error));
  while (check.waiting() < 2) await tick();
  const honest = submitter.submit(request()).catch(error => error);
  const queued = submitter.submit(request('3')).catch(error => error);
  await tick();
  const refused = await submitter.submit(request('4')).catch(error => error);
  assert.equal(refused.status, 503); assert.match(refused.message, /busy checking other withdrawals/);
  check.release(); // one junk check ends: its slot goes to the first in line, the honest request
  assert.equal((await honest).message, 'admitted');
  while (check.waiting() < 2) await tick();
  while (check.waiting()) check.release(), await tick();
  for (const result of [...junk, queued]) assert.match((await result).message, /Proof query verification failed/);
  assert.equal(check.most(), 2, 'never more than two checks at once');
});

test('H1: a queued request gives up after the wait limit with a retryable 503', async () => {
  const c = chain(), check = gatedCheck();
  const submitter = await createSubmitter(c.provider, c.signer, memory(), { verifyCalls: check.verifyCalls, checkWaitMs: 30 });
  const junk = ['1', '2'].map(amount => submitter.submit(request(amount)).catch(error => error));
  while (check.waiting() < 2) await tick();
  const late = await submitter.submit(request('3')).catch(error => error);
  assert.equal(late.status, 503);
  check.release(); check.release();
  await Promise.all(junk);
  assert.equal(check.calls(), 2, 'the request that gave up never ran its check');
});

test('H1: a proof that failed is refused from memory; a network error is not remembered', async () => {
  const c = chain();
  let calls = 0, mode = 'invalid';
  const verifyCalls = async () => { calls++; throw mode === 'invalid' ? Error('Proof authority mismatch') : Object.assign(Error('timeout'), { code: 'TIMEOUT' }); };
  const submitter = await createSubmitter(c.provider, c.signer, memory(), { verifyCalls });
  await assert.rejects(submitter.submit(request('9')), /Proof authority mismatch/);
  const reads = c.reads();
  const again = await submitter.submit(request('9')).catch(error => error);
  assert.equal(again.status, 400); assert.equal(again.message, 'Proof authority mismatch');
  assert.equal(calls, 1); assert.equal(c.reads(), reads, 'refused without any Base call');
  // The same request with another review (here another commitment) is checked on its own.
  const other = request('9'); other.reviewed.commitment = '0x' + '6b'.repeat(32);
  await assert.rejects(submitter.submit(other), /Proof authority mismatch/); assert.equal(calls, 2);
  mode = 'network';
  await assert.rejects(submitter.submit(request('8')), /timeout/);
  await assert.rejects(submitter.submit(request('8')), /timeout/);
  assert.equal(calls, 4, 'a network error is checked again');
});

test('H1: the same request twice at once is checked once; sent again later it resumes its own job', async () => {
  const c = chain(), box = memory();
  let calls = 0;
  const verifyCalls = async () => { calls++; await tick(); return true; };
  const submitter = await createSubmitter(c.provider, c.signer, box, { verifyCalls, pollMs: 1 });
  const results = await Promise.all([submitter.submit(request()), submitter.submit(request())].map(p => p.catch(error => error)));
  assert.equal(calls, 1, 'one check for both');
  // One of them ran the job (the fake receipts fail the final payment check); the other found it running.
  assert(results.some(error => error.status === 409), results.map(error => error.message).join(' | '));
  assert.equal(box.journal.payout.transactions.length, 8);
  await assert.rejects(submitter.submit(request()), /invalid address|does not match/);
  assert.equal(calls, 1, 'resumed from the journal, not checked again');
  assert.equal(c.signed.length, 8, 'the same signed stages, nothing new');
});

test('M2: refuseNew stops a new job before its checks, but the same request and a restart still finish the started job', async () => {
  const c = chain(), box = memory();
  let calls = 0, closed = false;
  const verifyCalls = async () => { calls++; return true; };
  const refuseNew = mode => { if (closed && mode === 'current') throw Object.assign(Error('The previous Base vault no longer accepts new withdrawals through this service.'), { status: 400 }); };
  const submitter = await createSubmitter(c.provider, c.signer, box, { verifyCalls, refuseNew, pollMs: 1 });
  await assert.rejects(submitter.submit(request()), /invalid address|does not match/); // job started
  closed = true;
  await assert.rejects(submitter.submit(request()), /invalid address|does not match/, 'the same request resumes');
  await assert.rejects(submitter.resume(), /invalid address|does not match/, 'the restart resume is not refused');
  box.journal.done = true;
  await assert.rejects(submitter.submit(request('2000')), /no longer accepts new withdrawals/);
  assert.equal(calls, 1, 'refused before any check');
  const v2 = await submitter.submit(request('2000', 'v2')).catch(error => error);
  assert.doesNotMatch(v2.message, /no longer accepts/, 'V2 is not affected');
});

// M1: anyone can call factory.create for a pending vault. The job's create stage then reverts, but its
// seven proof stages are still good: it drops the create call and sends them from the same nonce.
test('M1: a vault created by someone else before the first stage: the create call is dropped and the proof stages are sent', async () => {
  let created = false;
  const c = chain({ vaultCode: () => created ? '0x6000' : '0x' });
  c.provider.estimateGas = async ({ to }) => {
    if (to === FACTORY && created) throw Object.assign(Error('execution reverted'), { code: 'CALL_EXCEPTION' });
    return 12000000n;
  };
  const box = memory();
  const submitter = await createSubmitter(c.provider, c.signer, box, { pollMs: 1, verifyCalls: async () => true,
    admit: () => { created = true; } }); // created between the checks and the first stage
  await assert.rejects(submitter.submit(request('1000', 'v2')), /invalid address|does not match/); // fake receipts: every stage was sent
  assert.equal(c.signed.length, 7);
  assert.deepEqual(c.signed.map(tx => tx.nonce), [0, 1, 2, 3, 4, 5, 6]);
  assert(c.signed.every(tx => tx.to === VAULT), 'the create call was never signed');
  assert.equal(box.journal.payout.calls.length, 7); assert.equal(box.journal.failed, undefined);
});

test('M1: a create stage that reverts while the vault still does not exist closes the job with nothing sent', async () => {
  const c = chain();
  c.provider.estimateGas = async ({ to }) => { if (to === FACTORY) throw Object.assign(Error('execution reverted'), { code: 'CALL_EXCEPTION' }); return 12000000n; };
  const box = memory();
  const submitter = await createSubmitter(c.provider, c.signer, box, { pollMs: 1, verifyCalls: async () => true });
  await assert.rejects(submitter.submit(request('1000', 'v2')), /failed and was closed: A proof stage would revert/);
  assert.equal(c.signed.length, 0);
  assert(box.journal.payout.transactions.every(entry => !entry.hash), 'no transaction hash: the ledger does not count it');
});

test('M1: a vault created after the proof was made but before submit: checked and sent as the seven proof calls', async () => {
  const c = chain({ vaultCode: () => '0x6000' });
  const box = memory(), seen = [];
  const verifyCalls = async (_provider, _review, calls, options) => { seen.push({ length: calls.length, ...options }); return true; };
  const submitter = await createSubmitter(c.provider, c.signer, box, { pollMs: 1, verifyCalls });
  await assert.rejects(submitter.submit(request('1000', 'v2')), /invalid address|does not match/);
  assert.deepEqual(seen, [{ length: 7, mode: 'v2', create: false }]);
  assert.equal(c.signed.length, 7); assert(c.signed.every(tx => tx.to === VAULT));
  assert.equal(box.journal.payout.calls.length, 7);
  await assert.rejects(submitter.submit(request('1000', 'v2')), /invalid address|does not match/, 'the original 8-call request still finds its job');
  assert.equal(seen.length, 1); assert.equal(c.signed.length, 7);
});

// Review H-1: the failed-check memory is keyed by a 32-byte digest, whatever the size of the request,
// and expired entries are removed.
test('H1: the failed-check key is 32 bytes even for a huge request; expired entries are removed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const c = chain();
  const verifyCalls = async () => { throw Error('Proof authority mismatch'); };
  const submitter = await createSubmitter(c.provider, c.signer, memory(), { verifyCalls });
  const huge = request('5'); huge.reviewed.padding = 'x'.repeat(3000000);
  await assert.rejects(submitter.submit(huge), /Proof authority mismatch/);
  const [entry] = submitter.failedChecks();
  assert.match(entry.key, /^0x[0-9a-f]{64}$/);
  assert.equal(submitter.failedChecks().length, 1);
  t.mock.timers.tick(600001); // past the 10-minute memory
  await assert.rejects(submitter.submit(request('6')), /Proof authority mismatch/);
  assert.equal(submitter.failedChecks().length, 1, 'the expired entry was swept when the new one was stored');
  assert.notEqual(submitter.failedChecks()[0].key, entry.key);
  t.mock.timers.tick(600001);
  await assert.rejects(submitter.submit(request('6')), /Proof authority mismatch/, 'checked again, not refused from memory');
});

// Review L-1: a contract-code or network mismatch can come from a lagging RPC; it is not remembered.
test('H1: "Unexpected Base contract code" and "Unexpected Base network" are not remembered', async () => {
  const c = chain();
  let calls = 0, message = 'Unexpected Base contract code';
  const verifyCalls = async () => { calls++; throw Error(message); };
  const submitter = await createSubmitter(c.provider, c.signer, memory(), { verifyCalls });
  await assert.rejects(submitter.submit(request('7')), /Unexpected Base contract code/);
  message = 'Unexpected Base network';
  await assert.rejects(submitter.submit(request('7')), /Unexpected Base network/);
  assert.equal(calls, 2); assert.equal(submitter.failedChecks().length, 0);
});
