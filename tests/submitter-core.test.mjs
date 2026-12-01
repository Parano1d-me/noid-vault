// SVC-01: the Base recipient is checked again before every proof stage, so a recipient that gets
// code during the job stops it before the next stage is signed. Fake provider and signer, no network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { keccak256 } from 'ethers';
import { createSubmitter } from '../independent-exit/submitter-core.mjs';

const ACCOUNT = '0x3333333333333333333333333333333333333333';
const VAULT = '0x1111111111111111111111111111111111111111', TO = '0x2222222222222222222222222222222222222222';

function scene({ codeFromStage }) {
  const sent = new Map();
  let signed = 0;
  const provider = {
    getNetwork: async () => ({ chainId: 8453n }),
    getBlock: async () => ({ baseFeePerGas: 1000000n, hash: '0xblock' }),
    send: async () => '0x1',
    getBalance: async () => 10n ** 18n,
    // The recipient is a plain address until the job reaches `codeFromStage`, then it carries code.
    getCode: async address => address === TO && signed >= codeFromStage ? '0xef0100' + '44'.repeat(20) : '0x',
    // The vault has no code yet in this scene, so its counter reads as 0 (the review's nonce).
    call: async () => '0x',
    estimateGas: async () => 12000000n,
    getTransactionReceipt: async hash => sent.has(hash) ? { status: 1, blockNumber: 1, blockHash: '0xblock' } : null,
    getTransaction: async hash => sent.get(hash) ?? null,
    broadcastTransaction: async raw => { sent.set(keccak256(raw), { raw }); },
  };
  const signer = {
    getAddress: async () => ACCOUNT,
    signTransaction: async tx => { signed++; return '0x02' + tx.nonce.toString(16).padStart(8, '0'); },
  };
  const journal = { version: 1, requestHash: '0x' + 'ab'.repeat(32), mode: 'current',
    review: { kind: 'reimbursed', mode: 'current', vault: VAULT, to: TO, asset: 'ETH', amount: '1000', feeWei: '1000', relayer: ACCOUNT, nonce: '0' },
    payout: { chainId: 8453, account: ACCOUNT, vault: VAULT, firstNonce: 0, ceiling: '100000000',
      calls: Array.from({ length: 7 }, (_, i) => ({ to: VAULT, data: '0x0' + i })), transactions: [] } };
  const saves = [];
  const persistence = { load: async () => journal, save: async j => { saves.push(structuredClone(j)); } };
  return { provider, signer, persistence, journal, signedCount: () => signed };
}

test('a recipient that gets code during the job closes it before the next stage is signed', async () => {
  const s = scene({ codeFromStage: 6 });
  const submitter = await createSubmitter(s.provider, s.signer, s.persistence, { pollMs: 1 });
  await assert.rejects(submitter.resume(), /This withdrawal failed and was closed: Recipient is a contract/);
  assert.equal(s.signedCount(), 6, 'stages 0-5 signed, the payout stage was not');
  assert.match(s.journal.failed, /Recipient is a contract/);
});

test('a network error during the re-check asks to try again and does not close the job', async () => {
  const s = scene({ codeFromStage: 99 });
  let calls = 0;
  s.provider.getCode = async () => { if (++calls === 3) throw Object.assign(Error('timeout'), { code: 'TIMEOUT' }); return '0x'; };
  const submitter = await createSubmitter(s.provider, s.signer, s.persistence, { pollMs: 1 });
  await assert.rejects(submitter.resume(), /timeout/);
  assert.equal(s.journal.failed, undefined);
});

// Review M2: the vault counter is read before every stage. Another withdrawal from the same vault
// (it moved the counter) stops the job before the next signature, with a clear reason.
test('a vault counter that moves during the job closes it before the next stage is signed', async () => {
  const s = scene({ codeFromStage: 99 });
  const plain = s.provider.getCode;
  s.provider.getCode = async address => address === VAULT && s.signedCount() >= 4 ? '0x6000' : plain(address);
  s.provider.call = async ({ to, data }) => to === VAULT && data === '0xaffed0e0' ? '0x' + '1'.padStart(64, '0') : '0x';
  const submitter = await createSubmitter(s.provider, s.signer, s.persistence, { pollMs: 1 });
  await assert.rejects(submitter.resume(), /failed and was closed: The vault counter changed during this withdrawal/);
  assert.equal(s.signedCount(), 4, 'stages 0-3 signed, nothing after the counter moved');
});

test('a v2 job skips the recipient-code refusal and signs every stage with at least the estimated gas', async () => {
  const s = scene({ codeFromStage: 0 });
  s.journal.mode = 'v2'; s.journal.review.mode = 'v2';
  const limits = [], sign = s.signer.signTransaction;
  s.signer.signTransaction = async tx => { limits.push(tx.gasLimit); return sign(tx); };
  s.provider.estimateGas = async ({ data }) => data === '0x06' ? 17000000n : 12000000n;
  const submitter = await createSubmitter(s.provider, s.signer, s.persistence, { pollMs: 1 });
  // The fake receipts are not real vault receipts, so the final payment check refuses; every stage was sent.
  await assert.rejects(submitter.resume(), /invalid address|does not match/);
  assert.deepEqual(limits, [...Array(6).fill(16000000n), 17000000n]);
  assert.equal(s.journal.failed, undefined);
});

// A review names its vault type ('current' = FeeReserve v1, 'v2' = FeeReserveV2). The proof check derives
// the vault address from that type, so a v1 vault sent as 'v2' (or the reverse) is refused before any
// stage is signed or saved.
test('a vault sent under the other vault type is refused before anything is signed or saved', async () => {
  const { baseReserve } = await import('../multichain/phone/base-config.mjs');
  const { feeVault } = await import('../independent-exit/base-vaults.mjs');
  const commitment = '0x' + '5a'.repeat(32), word = '0x' + '1'.padStart(64, '0');
  const vaults = Object.fromEntries(['current', 'v2'].map(mode => [mode, baseReserve(commitment, feeVault(mode).bytecode, feeVault(mode).config)]));
  assert.notEqual(vaults.current, vaults.v2);
  for (const [actual, claimed] of [['current', 'v2'], ['v2', 'current']]) {
    let signed = 0, saved = 0;
    const provider = {
      getNetwork: async () => ({ chainId: 8453n }), getBlockNumber: async () => 100,
      getBlock: async () => ({ baseFeePerGas: 1000n }), send: async () => '0x1',
      getBalance: async () => 10n ** 20n, getCode: async () => '0x', call: async () => word,
      estimateGas: async () => 1n, getTransactionCount: async () => 0,
    };
    const signer = { getAddress: async () => ACCOUNT, signTransaction: async () => { signed++; return '0x02'; } };
    const submitter = await createSubmitter(provider, signer, { load: async () => undefined, save: async () => { saved++; } });
    const review = { kind: 'reimbursed', mode: claimed, vault: vaults[actual], commitment, to: TO, asset: 'ETH', amount: '1000',
      nonce: '0', expiry: '100000', relayer: ACCOUNT, feeWei: String(10n ** 18n) };
    const calls = Array.from({ length: 8 }, () => ({ to: vaults[actual], data: '0x' }));
    await assert.rejects(submitter.submit({ version: 1, chainId: 8453, reviewed: review, calls }), /Vault does not match the authority/);
    assert.equal(signed, 0); assert.equal(saved, 0);
  }
});

test('a stage whose gas estimate is above the 40M cap closes the job before it is signed', async () => {
  const s = scene({ codeFromStage: 99 });
  s.journal.mode = 'v2'; s.journal.review.mode = 'v2';
  s.provider.estimateGas = async ({ data }) => data === '0x06' ? 40000001n : 12000000n;
  const submitter = await createSubmitter(s.provider, s.signer, s.persistence, { pollMs: 1 });
  await assert.rejects(submitter.resume(), /failed and was closed: A proof stage needs more gas than this submitter allows/);
  assert.equal(s.signedCount(), 6, 'the final stage was never signed');
});
