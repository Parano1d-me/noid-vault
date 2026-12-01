// Checking a finished Solana withdrawal from public chain data.
// fixtures/mainnet-receipts.json holds the four real mainnet transactions of 14 Nov 2026
// (SOL payment, its fee, USDC payment, its fee) from the public pilot vault, as a public RPC returns them.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { encodeBase58, decodeBase58, toBeArray } from 'ethers';
import { MAIN, digest as siteDigest, verifyPayout as siteVerify } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { checkTransfer, transfers, verifyWithdrawal, standing, readStanding } from '../independent-exit/solana/verify.mjs';
import { reopenReviewed } from '../independent-exit/solana/review.mjs';
import { fakeRpc, vaultAccount } from '../independent-exit/solana/fixtures/test-chain.mjs';
import { SOLANA_MAINNET } from '../independent-exit/solana/config.mjs';

// These receipts are immutable historical evidence, from before the server/key move.
const RELAYER = 'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
const historicalProfile = { ...SOLANA_MAINNET, relayers: [RELAYER] };

const receipts = JSON.parse(await fs.readFile(new URL('../independent-exit/solana/fixtures/mainnet-receipts.json', import.meta.url), 'utf8'));
const identity = { commitment: '0xf8f5b5a36f3d4ef656e4b97d3e8c835007259e20886be12282637629c1608be1', vault: 'EMvy2J3FRo1WNwcAzKo6SLe96oFysoUwowVk8PqB6JQe' };
const TO = '6rkHvYe3U4ur7RPEj4XumXEKHPt1hMMhopG771Ew4Lzb';

// The review that led to those transactions, rebuilt from what the chain shows.
function reviewOf({ asset, amount, feeLamports, tokenSetup, nonce, expiry }) {
  const common = { commitment: identity.commitment, vault: identity.vault, expiry, account: RELAYER };
  const hashes = [siteDigest({ ...common, asset, to: TO, amount, nonce }, MAIN),
    siteDigest({ ...common, kind: 'migration-fee', asset: 'SOL', to: RELAYER, amount: feeLamports, nonce: String(Number(nonce) + 1) }, MAIN)];
  return reopenReviewed({ kind: 'solana', chain: 'solana-mainnet', id: 'ab'.repeat(16), ...identity, asset, to: TO, amount, feeLamports, tokenSetup,
    relayer: RELAYER, nonce, expiry, slot: String(Number(expiry) - 60000), approvals: hashes }, identity, { profile: historicalProfile });
}
const SOL = reviewOf({ asset: 'SOL', amount: '1000000', feeLamports: '1540000', tokenSetup: '0', nonce: '0', expiry: '469192449' });
const USDC = reviewOf({ asset: 'USDC', amount: '100', feeLamports: '3028440', tokenSetup: '1488440', nonce: '2', expiry: '469195342' });
const cases = [[SOL, 0, receipts[0]], [SOL, 1, receipts[1]], [USDC, 0, receipts[2]], [USDC, 1, receipts[3]]];
const sig = tx => tx.transaction.signatures[0];
const refuses = (tx, expected) => assert.throws(() => checkTransfer(tx, expected), /does not match the approved payment/);

test('the four real mainnet transactions match their reviews, for us and for the website code', () => {
  for (const [reviewed, i, tx] of cases) {
    assert.deepEqual(checkTransfer(tx, transfers(reviewed)[i]), { slot: tx.slot });
    const keys = tx.transaction.message.accountKeys, job = keys[tx.transaction.message.instructions[0].accounts[2]];
    const site = i ? { kind: 'migration-fee', asset: 'SOL', to: RELAYER, amount: reviewed.feeLamports } : { asset: reviewed.asset, to: TO, amount: reviewed.amount };
    assert.equal(siteVerify(tx, { ...site, vault: identity.vault, account: RELAYER }, job, MAIN), true);
  }
});

test('a transaction is accepted only for its own approval', () => {
  const expected = [...transfers(SOL), ...transfers(USDC)];
  receipts.forEach((tx, t) => expected.forEach((e, k) => { if (t !== k) refuses(tx, e); }));
});

test('an approval that differs in any field is refused', () => {
  for (const [reviewed, i, tx] of cases) {
    const good = transfers(reviewed)[i];
    for (const change of [{ amount: String(BigInt(good.amount) + 1n) }, { amount: String(BigInt(good.amount) - 1n) }, { nonce: String(BigInt(good.nonce) + 1n) },
      { expiry: String(BigInt(good.expiry) + 1n) }, { to: identity.vault }, { to: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }, { vault: TO },
      { asset: good.asset === 'SOL' ? 'USDC' : 'SOL' }]) refuses(tx, { ...good, ...change });
  }
});

test('a transaction that failed, was altered or is incomplete is refused', () => {
  for (const [reviewed, i, tx] of cases) {
    const good = transfers(reviewed)[i], keys = tx.transaction.message.accountKeys, vault = keys.indexOf(identity.vault);
    const changes = [
      x => { x.meta.err = { InstructionError: [0, { Custom: 157 }] }; },
      x => { delete x.meta.err; },
      x => { x.meta.postBalances[vault] += 1; },
      x => { x.meta.preBalances[vault] -= 1; },
      x => { x.meta.loadedAddresses = { writable: ['11111111111111111111111111111111'], readonly: [] }; },
      x => { x.transaction.message.instructions.shift(); },
      x => { x.transaction.message.instructions[0].programIdIndex = 0; },
      x => { x.transaction.message.instructions[0].accounts[0] = x.transaction.message.instructions[0].accounts[1]; },
      x => { x.transaction.message.instructions[0].data = '6'; },
      x => { x.transaction.message.accountKeys[vault] = TO; },
      x => { x.meta.postBalances.pop(); },
      x => { delete x.meta; },
      x => { delete x.transaction; },
    ];
    for (const change of changes) { const x = structuredClone(tx); change(x); refuses(x, good); }
    // The one proof instruction must be the paying kind, alone, with the program's own account list.
    const retag = (x, tag) => { const ix = x.transaction.message.instructions[0], bytes = toBeArray(decodeBase58(ix.data)); bytes[0] = tag; ix.data = encodeBase58(bytes); };
    const shapes = [
      x => retag(x, 3),
      // The amount written in the instruction differs from the approval, while the balances still fit.
      x => { const ix = x.transaction.message.instructions[0], bytes = toBeArray(decodeBase58(ix.data)); bytes[9] ^= 1; ix.data = encodeBase58(bytes); },
      x => retag(x, 1),
      x => { x.transaction.message.instructions.push(structuredClone(x.transaction.message.instructions[0])); },
      x => { x.transaction.message.instructions[0].accounts.push(0); },
      x => { x.transaction.message.instructions[0].accounts.pop(); },
      x => { x.meta.innerInstructions = [{ index: 0, instructions: [{ programIdIndex: keys.indexOf(MAIN.program), accounts: [], data: '6' }] }]; },
      // Without the list of inner calls the signer cannot tell, so it does not confirm.
      x => { delete x.meta.innerInstructions; },
      x => { x.meta.innerInstructions = null; },
      x => { x.meta.innerInstructions = [{ index: 0 }]; },
    ];
    for (const change of shapes) { const x = structuredClone(tx); change(x); refuses(x, good); }
  }
  // USDC: the mint and the token program handed to the vault program must be the real ones, and
  // balances of another token in the same accounts do not count.
  for (const position of [4, 5, 6, 7]) { const x = structuredClone(receipts[2]); x.transaction.message.instructions[0].accounts[position] = 0; refuses(x, transfers(USDC)[0]); }
  const other = structuredClone(receipts[2]), entry = other.meta.postTokenBalances.find(b => b.owner === TO);
  other.meta.postTokenBalances.push({ ...structuredClone(entry), mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', uiTokenAmount: { ...entry.uiTokenAmount, amount: '777' } });
  assert.deepEqual(checkTransfer(other, transfers(USDC)[0]), { slot: other.slot });
  for (const nothing of [null, undefined, {}, 'tx']) refuses(nothing, transfers(SOL)[0]);
  // Instruction data far longer than the program accepts is not decoded at all.
  const long = structuredClone(receipts[0]); long.transaction.message.instructions[0].data = '2'.repeat(3000000);
  const started = Date.now(); refuses(long, transfers(SOL)[0]); assert.ok(Date.now() - started < 1000);
  // The recipient side of a payment: SOL credit, USDC credit, and no SOL leaving the vault with USDC.
  const sol = structuredClone(receipts[0]); sol.meta.postBalances[sol.transaction.message.accountKeys.indexOf(TO)] -= 1; refuses(sol, transfers(SOL)[0]);
  const usdc = structuredClone(receipts[2]); usdc.meta.postTokenBalances.find(b => b.owner === TO).uiTokenAmount.amount = '99'; refuses(usdc, transfers(USDC)[0]);
  const debit = structuredClone(receipts[2]); debit.meta.postTokenBalances.find(b => b.owner === identity.vault).uiTokenAmount.amount = '1'; refuses(debit, transfers(USDC)[0]);
  const extra = structuredClone(receipts[2]); extra.meta.postBalances[extra.transaction.message.accountKeys.indexOf(identity.vault)] -= 5; refuses(extra, transfers(USDC)[0]);
});

// Two providers that both serve the real receipts and a finalized vault.
const bySignature = Object.fromEntries(receipts.map(tx => [sig(tx), tx]));
const provider = ({ nonce = 4, slot = 469200000, lookup = bySignature, genesis, more = {} } = {}) =>
  fakeRpc({ [identity.vault]: vaultAccount({ commitment: identity.commitment, nonce, lamports: 2431560 }) },
    { slot, genesis, extra: { ...more, getTransaction: ([signature, options]) => { assert.deepEqual(options, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }); return lookup[signature] ?? null; } } });
const solSignatures = { payment: sig(receipts[0]), fee: sig(receipts[1]) }, usdcSignatures = { payment: sig(receipts[2]), fee: sig(receipts[3]) };

test('a withdrawal is confirmed when two providers show both transactions as final', async () => {
  assert.deepEqual(await verifyWithdrawal([provider(), provider()], SOL, solSignatures),
    { payment: { signature: solSignatures.payment, slot: 469134456 }, fee: { signature: solSignatures.fee, slot: 469135208 } });
  const a = provider(), b = provider();
  assert.deepEqual(await verifyWithdrawal([a, b], USDC, usdcSignatures),
    { payment: { signature: usdcSignatures.payment, slot: 469136055 }, fee: { signature: usdcSignatures.fee, slot: 469136984 } });
  // A result is only read from final state.
  assert.deepEqual([...a.levels, ...b.levels], ['finalized', 'finalized']);
  assert.throws(() => transfers(SOL, { ...MAIN, chain: 'solana-devnet' }), /Review the withdrawal first/);
  // Payment only, when the fee was never collected.
  for (const fee of [{}, { fee: undefined }, { fee: null }])
    assert.deepEqual(await verifyWithdrawal([provider({ nonce: 1 }), provider({ nonce: 1 })], SOL, { payment: solSignatures.payment, ...fee }),
      { payment: { signature: solSignatures.payment, slot: 469134456 } });
});

test('one provider, a missing or foreign transaction, or providers that disagree do not confirm', async () => {
  await assert.rejects(verifyWithdrawal([provider()], SOL, solSignatures), /Two Solana providers/);
  // The same provider given twice is one provider.
  const single = provider();
  await assert.rejects(verifyWithdrawal([single, single], SOL, solSignatures), /Two Solana providers/);
  await assert.rejects(readStanding([single, single], SOL), /Two Solana providers/);
  await assert.rejects(verifyWithdrawal([provider(), provider({ lookup: { [solSignatures.payment]: receipts[0] } })], SOL, solSignatures), /not final on Solana yet/);
  await assert.rejects(verifyWithdrawal([provider(), provider({ lookup: {} })], SOL, solSignatures), /not final on Solana yet/);
  // The service names transactions of another withdrawal, or the same one twice.
  await assert.rejects(verifyWithdrawal([provider(), provider()], SOL, usdcSignatures), /does not match the approved payment/);
  await assert.rejects(verifyWithdrawal([provider(), provider()], SOL, { payment: solSignatures.payment, fee: solSignatures.payment }), /Invalid transaction signature/);
  await assert.rejects(verifyWithdrawal([provider(), provider()], SOL, { payment: solSignatures.fee, fee: solSignatures.payment }), /does not match the approved payment/);
  // A provider answers with a different transaction than the one asked for.
  await assert.rejects(verifyWithdrawal([provider(), provider({ lookup: { ...bySignature, [solSignatures.payment]: receipts[2] } })], SOL, solSignatures), /does not match the approved payment/);
  // A provider answers with the right payment under an id that is not that transaction's id.
  const renamed = { lookup: { [solSignatures.fee]: receipts[0] } };
  await assert.rejects(verifyWithdrawal([provider(renamed), provider(renamed)], SOL, { payment: solSignatures.fee }), /does not match the approved payment/);
  const moved = structuredClone(receipts[0]); moved.slot += 1;
  await assert.rejects(verifyWithdrawal([provider(), provider({ lookup: { ...bySignature, [solSignatures.payment]: moved } })], SOL, solSignatures), /providers disagree/);
  // Final transactions but a vault counter that did not move: the providers contradict themselves.
  await assert.rejects(verifyWithdrawal([provider(), provider({ nonce: 1 })], SOL, solSignatures), /providers disagree/);
  await assert.rejects(verifyWithdrawal([provider(), provider({ genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' })], SOL, solSignatures), /Wrong Solana network/);
  for (const bad of [{}, { payment: 'x', fee: solSignatures.fee }, { payment: solSignatures.payment, fee: 5 }, null])
    await assert.rejects(verifyWithdrawal([provider(), provider()], SOL, bad), /Invalid transaction signature/);
  await assert.rejects(verifyWithdrawal([provider(), provider()], { ...SOL }, solSignatures), /Review the withdrawal first/);
});

test('where a withdrawal stands follows from the vault counter and the slot', () => {
  const at = (nonce, slot) => standing(SOL, { nonce: String(nonce), slot: String(slot) });
  const before = 469192449, after = 469192450;
  assert.deepEqual(at(0, before), { used: 0, expired: false });
  assert.deepEqual(at(0, after), { used: 0, expired: true });
  assert.deepEqual(at(1, before), { used: 1, expired: false });
  assert.deepEqual(at(1, after), { used: 1, expired: true });
  assert.deepEqual(at(2, before), { used: 2, expired: false });
  assert.deepEqual(at(2, after), { used: 2, expired: true });
  assert.deepEqual(at(9, after), { used: 2, expired: true });
  assert.deepEqual(standing(USDC, { nonce: '2', slot: '1' }), { used: 0, expired: false });
  for (const sloppy of [{ nonce: ' 4', slot: '' }, { nonce: 4, slot: 5 }, { nonce: '4' }, { nonce: '0x4', slot: '1' }, {}])
    assert.throws(() => standing(SOL, sloppy), /Invalid Solana RPC answer/);
  assert.throws(() => standing(USDC, { nonce: '1', slot: '1' }), /behind/);
  assert.throws(() => standing({ ...SOL }, { nonce: '0', slot: '1' }), /Review the withdrawal first/);
});

test('standing is read from two providers that must agree on the counter', async () => {
  const first = provider({ nonce: 0, slot: 469192000 }), second = provider({ nonce: 0, slot: 469192100 });
  assert.deepEqual(await readStanding([first, second], SOL), { used: 0, expired: false });
  assert.deepEqual([...first.levels, ...second.levels], ['finalized', 'finalized']);
  // Expired only when both providers are past the expiry slot.
  assert.deepEqual(await readStanding([provider({ nonce: 0, slot: 469192450 }), provider({ nonce: 0, slot: 469192449 })], SOL), { used: 0, expired: false });
  assert.deepEqual(await readStanding([provider({ nonce: 0, slot: 469192450 }), provider({ nonce: 0, slot: 469199999 })], SOL), { used: 0, expired: true });
  assert.deepEqual(await readStanding([provider({ nonce: 2 }), provider({ nonce: 2 })], SOL), { used: 2, expired: true });
  await assert.rejects(readStanding([provider({ nonce: 0 }), provider({ nonce: 1 })], SOL), /providers disagree/);
  // The slot that counts is the one the vault was read at, not a later answer to another question.
  const later = { getSlot: () => 469999999 };
  assert.deepEqual(await readStanding([provider({ nonce: 0, slot: 469192000, more: later }), provider({ nonce: 0, slot: 469192000, more: later })], SOL), { used: 0, expired: false });
  await assert.rejects(readStanding([provider()], SOL), /Two Solana providers/);
});
