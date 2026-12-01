// The review of a Solana withdrawal quote. The quote is built here the way the service builds it
// (split-service.mjs, with the website's own digest), then changed in every way a wrong or
// dishonest service could change it. Nothing that was not reviewed may reach the prover.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { hexlify } from 'ethers';
import { MAIN, digest as siteDigest, vaultAddress as siteVault } from '../multichain/solana-existing-vault-fees/web/sol-fee-core.mjs';
import { checkBundle as siteCheck } from '../multichain/solana-existing-vault-fees/web/sol-split-ui.js';
import { parseAmount, reviewWithdrawal, reviewWithReading, reopenReviewed, proofRequests, makeProofs, summary } from '../independent-exit/solana/review.mjs';
import { deriveVault, loadProver } from '../independent-exit/solana/vault.mjs';
import { tokenAddress, vaultAddress, SYSTEM, TOKEN } from '../independent-exit/solana/address.mjs';
import { SOLANA_MAINNET, LIMITS, SAVED_APPROVAL_LIMITS } from '../independent-exit/solana/config.mjs';
import { standing } from '../independent-exit/solana/verify.mjs';
import { RELAYER, RENT, fakeRpc, vaultAccount, tokenAccount, wallet } from '../independent-exit/solana/fixtures/test-chain.mjs';

const id16 = () => randomBytes(16).toString('hex');
const keyAddress = () => { for (;;) { const b = randomBytes(32); if (PublicKey.isOnCurve(b)) return new PublicKey(b).toBase58(); } };
const SLOT = 469000000;

// The service's quote (split-service.mjs, quote/make), for the facts it would have read from chain.
function serviceQuote({ commitment, to, asset = 'SOL', amount = '1000000', nonce = '4', slot = SLOT, lifetime = 15000, tokenSetup = 0, relayer = RELAYER, profile = MAIN }) {
  const vault = siteVault(commitment, profile), id = id16(), createdAt = 1794600000000;
  const costs = { feePerSignature: 5000, maxFees: 770000, bufferRent: 56032400, walletRent: RENT[0], tokenSetup, vaultSetup: 0 };
  const fee = String(costs.maxFees * 2 + tokenSetup), expiry = String(slot + lifetime);
  const make = i => {
    const r = { id: id16(), version: 3, commitment, vault, initialized: true, nonce: String(BigInt(nonce) + BigInt(i)), asset: i ? 'SOL' : asset,
      to: i ? relayer : to, amount: String(i ? fee : amount), expiry, account: relayer, quote: { ...costs, tokenSetup: i ? 0 : tokenSetup },
      createdAt, profile, kind: i ? 'migration-fee' : 'withdraw', bundle: id };
    return Object.assign(r, siteDigest(r, profile));
  };
  const approvals = [make(0), make(1)];
  return { id, version: 3, stage: 'review', commitment, asset, vault, to, amount: String(amount), feeLamports: fee, createdAt, quote: costs, approvals, children: approvals.map(r => r.id) };
}

// A complete, honest case: what the user asked, what the service quoted, what the app read from chain.
function scene({ asset = 'SOL', amount = asset === 'SOL' ? '1000000' : '2500000', usdcAccount = 'ready', commitment = hexlify(randomBytes(32)), to = keyAddress() } = {}) {
  const identity = { commitment, vault: vaultAddress(commitment) };
  const tokenSetup = asset === 'USDC' && usdcAccount === 'missing' ? RENT[165] : 0;
  return {
    identity, request: { asset, recipient: to, amount },
    quote: serviceQuote({ commitment, to, asset, amount, tokenSetup }),
    vault: { vault: identity.vault, tokenAccount: tokenAddress(identity.vault, MAIN.mint), initialized: true, lamports: '51056640', rent: String(RENT[80]), nonce: '4', sol: '50000000', usdc: '9000000' },
    recipient: { address: to, slot: String(SLOT), exists: true, plain: true, lamports: '1000000', usdcAccount, walletRent: String(RENT[0]), tokenRent: String(RENT[165]) },
  };
}
const refused = (s, pattern) => assert.throws(() => reviewWithReading(s), pattern);

test('an honest quote is reviewed, and the review holds only values the app checked', () => {
  for (const options of [{}, { asset: 'USDC' }, { asset: 'USDC', usdcAccount: 'missing' }]) {
    const s = scene(options), r = reviewWithReading(s);
    // The website accepts the same quote, so the helper above is a faithful service.
    siteCheck(structuredClone(s.quote), s.identity.commitment, MAIN, RELAYER, { asset: s.request.asset, to: s.request.recipient, amount: s.request.amount });
    assert.deepEqual({ ...r, approvals: undefined }, { kind: 'solana', chain: 'solana-mainnet', network: 'Solana mainnet', slot: String(SLOT), id: s.quote.id, commitment: s.identity.commitment, vault: s.identity.vault,
      asset: s.request.asset, to: s.request.recipient, amount: s.request.amount, feeLamports: s.quote.feeLamports,
      tokenSetup: options.usdcAccount === 'missing' ? String(RENT[165]) : '0', relayer: RELAYER, nonce: '4', expiry: String(SLOT + 15000), approvals: undefined });
    // What will be proven is exactly what the website would prove for this payment and this fee.
    assert.deepEqual(proofRequests(r), s.quote.approvals.map(q => ({ request: q.request, context: q.context })));
    assert.ok(Object.isFrozen(r) && Object.isFrozen(r.approvals) && r.approvals.every(Object.isFrozen));
    assert.throws(() => { 'use strict'; r.amount = '1'; }, TypeError);
  }
});

test('a quote for another vault, payment or shape is refused', () => {
  const other = hexlify(randomBytes(32));
  const changes = [
    [s => { s.quote.commitment = other; }, /does not match this vault/],
    [s => { s.quote.vault = vaultAddress(other); }, /does not match this vault/],
    [s => { s.quote.version = 2; }, /does not match this vault/],
    [s => { s.quote.id = 'x'; }, /does not match this vault/],
    [s => { s.quote.approvals.pop(); }, /does not match this vault/],
    [s => { s.quote.approvals = null; }, /does not match this vault/],
    [s => { s.quote = null; }, /does not match this vault/],
    [s => { s.vault.vault = vaultAddress(other); }, /does not match this vault/],
    [s => { s.quote.to = keyAddress(); }, /amount or recipient changed/],
    [s => { s.quote.amount = '1000001'; }, /amount or recipient changed/],
    [s => { s.quote.asset = 'USDC'; }, /amount or recipient changed/],
    [s => { s.request.asset = 'USDT'; s.quote.asset = 'USDT'; }, /Unsupported asset/],
    // Names that exist on every object are not assets.
    [s => { s.request.asset = s.quote.asset = 'toString'; }, /Unsupported asset/],
    [s => { s.request.asset = s.quote.asset = '__proto__'; }, /Unsupported asset/],
    [s => { s.request.asset = s.quote.asset = 'constructor'; }, /Unsupported asset/],
    [s => { s.request.amount = '0'; s.quote.amount = '0'; }, /Invalid amount/],
    [s => { s.request.amount = '1.5'; s.quote.amount = '1.5'; }, /Invalid amount/],
    [s => { s.request.amount = String(2n ** 64n); s.quote.amount = String(2n ** 64n); }, /Invalid amount/],
  ];
  for (const [change, pattern] of changes) { const s = scene(); change(s); refused(s, pattern); }
});

test('a payment or fee the service changed behind the same numbers is refused', () => {
  const changes = [
    // The approval hashes are for another recipient, amount, counter, expiry, asset, program or network.
    s => { const evil = serviceQuote({ commitment: s.identity.commitment, to: keyAddress(), amount: s.request.amount }); s.quote.approvals[0].request = evil.approvals[0].request; s.quote.approvals[0].context = evil.approvals[0].context; },
    s => { const evil = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, amount: '49000000' }); s.quote.approvals[0] = { ...evil.approvals[0], nonce: '4' }; },
    s => { const evil = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, amount: s.request.amount, slot: SLOT + 1 }); s.quote.approvals[1].request = evil.approvals[1].request; },
    s => { const evil = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, amount: s.request.amount, asset: 'USDC' }); s.quote.approvals[0].context = evil.approvals[0].context; },
    s => { const evil = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, amount: s.request.amount, profile: { ...MAIN, program: 'DZXnDzgM3wW9yXfjewvoX4RFF4zNWoqwysvWf6tESkTz' } }); s.quote.approvals = evil.approvals.map(q => ({ ...q, vault: s.identity.vault })); },
    s => { const evil = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, amount: s.request.amount, profile: { ...MAIN, genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' } }); s.quote.approvals = evil.approvals; },
    // The fee approval pays more than the fee shown, or both approvals use the same counter.
    s => { const big = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, amount: s.request.amount, tokenSetup: 40000000 }); s.quote.approvals[1] = big.approvals[1]; },
    s => { const r = { ...s.quote.approvals[1], nonce: '4' }; s.quote.approvals[1] = Object.assign(r, siteDigest(r, MAIN)); },
    s => { s.quote.approvals[0].request = s.quote.approvals[1].request; },
    s => { delete s.quote.approvals[1].context; },
  ];
  for (const change of changes) { const s = scene(); change(s); refused(s, /quoted a different payment/); }
});

test('only the built-in service address may be paid a fee', () => {
  const s = scene(), stranger = keyAddress();
  s.quote = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, amount: s.request.amount, relayer: stranger });
  refused(s, /Unknown withdrawal service address/);
  const t = scene(); t.quote.approvals[1].account = stranger;
  refused(t, /Unknown withdrawal service address/);
  // Text that is not an address at all gets the same short answer, not a decoder's error.
  for (const junk of ['junk', '', null, 5, { toString: () => RELAYER }, [RELAYER]]) {
    const u = scene(); u.quote.approvals[0].account = u.quote.approvals[1].account = junk;
    assert.throws(() => reviewWithReading(u), /^Error: Unknown withdrawal service address$/);
  }
});

test('a fee above the fixed network cost is refused', () => {
  // A quote that bills an account setup the chain does not need.
  const s = scene({ asset: 'USDC' });
  s.quote = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, asset: 'USDC', amount: s.request.amount, tokenSetup: RENT[165] });
  refused(s, /fee is above the fixed network cost/);
  // One lamport too much.
  const t = scene(); t.quote = serviceQuote({ commitment: t.identity.commitment, to: t.request.recipient, amount: t.request.amount, tokenSetup: 1 });
  refused(t, /fee is above the fixed network cost/);
  // A provider that reports an absurd account rent does not widen the cap.
  const u = scene({ asset: 'USDC', usdcAccount: 'missing' }); u.recipient.tokenRent = '900000000';
  u.quote = serviceQuote({ commitment: u.identity.commitment, to: u.request.recipient, asset: 'USDC', amount: u.request.amount, tokenSetup: 900000000 });
  u.vault.sol = '5000000000';
  refused(u, /fee is above the fixed network cost/);
  for (const fee of ['0', '-5', '1e6', '', undefined]) { const v = scene(); v.quote.feeLamports = fee; refused(v, /Invalid amount|quoted a different payment/); }
});

test('a stale vault counter, a short balance or a bad lifetime is refused', () => {
  const changes = [
    [s => { s.vault.nonce = '5'; }, /Vault changed/],
    [s => { s.vault.nonce = '3'; }, /Vault changed/],
    [s => { s.vault.sol = String(1000000 + 1540000 - 1); }, /Amount plus withdrawal fee is more than the vault holds\. Maximum you can send now: 0\.000999 SOL\.$/],
    [s => { s.recipient.slot = String(SLOT + 15001); }, /lifetime/],
    [s => { s.recipient.slot = String(SLOT + 9500); }, /lifetime/],
    [s => { s.recipient.slot = String(SLOT - 2000); }, /lifetime/],
    // Two providers a little apart: enough time must be left after the later one.
    [s => { s.recipient.latestSlot = String(SLOT + 9500); }, /lifetime/],
    [s => { s.recipient.slot = 'soon'; }, /lifetime/],
    [s => { s.quote.approvals[1].expiry = String(SLOT + 15001); }, /quoted a different payment/],
  ];
  for (const [change, pattern] of changes) { const s = scene(); change(s); refused(s, pattern); }
  const usdc = scene({ asset: 'USDC' }); usdc.vault.usdc = '2499999'; refused(usdc, /Amount is more than the vault holds\. Maximum you can send now: 2\.499999 USDC\.$/);
  const noFee = scene({ asset: 'USDC' }); noFee.vault.sol = '1539999'; refused(noFee, /Not enough SOL in the vault for the withdrawal fee\. Fee: 0\.00154 SOL\. In vault: 0\.001539 SOL.*\. Deposit at least 0\.000001 SOL to this vault\.$/);
  const exact = scene(); exact.vault.sol = String(1000000 + 1540000); reviewWithReading(exact);
});

test('fresh approvals enforce the 6000-slot minimum and 16500-slot maximum on both providers', () => {
  const atMinimum = scene();
  atMinimum.recipient.latestSlot = String(SLOT + 9000);
  reviewWithReading(atMinimum); // 15,000 - 9,000 = exactly 6,000.
  atMinimum.recipient.latestSlot = String(SLOT + 9001);
  refused(atMinimum, /lifetime/);
  for (const [lifetime, accepted] of [[16500, true], [16501, false]]) {
    const s = scene();
    s.quote = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, lifetime });
    if (accepted) reviewWithReading(s); else refused(s, /lifetime/);
  }
  assert.equal(LIMITS.minExpirySlots, 6000n);
  assert.equal(LIMITS.maxExpirySlots, 16500n);
});

test('saved approvals retain their old lifetime bounds and original expiry when resumed', () => {
  for (const lifetime of [3000, 60000, 61500]) {
    const s = scene();
    s.quote = serviceQuote({ commitment: s.identity.commitment, to: s.request.recipient, lifetime });
    const oldReview = reviewWithReading({ ...s, limits: SAVED_APPROVAL_LIMITS });
    const restored = reopenReviewed(JSON.parse(JSON.stringify(oldReview)), s.identity);
    assert.equal(restored.expiry, String(SLOT + lifetime));
    assert.deepEqual(proofRequests(restored), proofRequests(oldReview));
    assert.deepEqual(standing(restored, { nonce: restored.nonce, slot: restored.expiry }), { used: 0, expired: false });
    assert.deepEqual(standing(restored, { nonce: restored.nonce, slot: String(BigInt(restored.expiry) + 1n) }), { used: 0, expired: true });
    refused(s, /lifetime/); // The same lifetime is no longer accepted as a fresh review.
  }
});

test('a recipient that would lose the funds is refused', () => {
  const special = commitment => [vaultAddress(commitment), tokenAddress(vaultAddress(commitment), MAIN.mint), RELAYER, MAIN.program, MAIN.mint, SYSTEM, TOKEN];
  for (let i = 0; i < 7; i++) {
    const commitment = hexlify(randomBytes(32)), s = scene({ commitment });
    s.request.recipient = s.quote.to = s.recipient.address = special(commitment)[i];
    refused(s, /Choose a different recipient/);
  }
  // A token account or a program account typed as the recipient.
  const tokenHolder = scene({ asset: 'USDC' }); tokenHolder.recipient.plain = false;
  refused(tokenHolder, /not a wallet address/);
  // An address nobody has used and nobody can hold a key for (for example a token account not created yet).
  const owner = keyAddress(), offCurve = scene({ asset: 'USDC', to: tokenAddress(owner, MAIN.mint), usdcAccount: 'missing' });
  offCurve.recipient.exists = false; offCurve.recipient.plain = false;
  refused(offCurve, /not a wallet address/);
  // A brand-new wallet is fine for USDC, and for SOL when it receives at least the account minimum.
  const fresh = scene({ asset: 'USDC', usdcAccount: 'missing' }); fresh.recipient.exists = false; fresh.recipient.plain = false; fresh.recipient.lamports = '0';
  reviewWithReading(fresh);
  const dust = scene({ amount: String(RENT[0] - 1) }); dust.recipient.exists = false; dust.recipient.plain = false;
  refused(dust, /must receive at least 0\.00089088 SOL/);
  const enough = scene({ amount: String(RENT[0]) }); enough.recipient.exists = false; enough.recipient.plain = false;
  reviewWithReading(enough);
  const bad = scene(); bad.request.recipient = bad.quote.to = bad.recipient.address = 'not-an-address'; refused(bad, /Solana address/);
  // The chain reading must be the one made for this recipient.
  const stale = scene(); stale.recipient.address = keyAddress(); refused(stale, /does not match this vault/);
  // A frozen or occupied USDC account stops a USDC payment, not a SOL payment to the same wallet.
  const frozen = scene({ asset: 'USDC' }); frozen.recipient.usdcAccount = 'blocked'; refused(frozen, /USDC account is unavailable or frozen/);
  const solToFrozen = scene(); solToFrozen.recipient.usdcAccount = 'blocked'; reviewWithReading(solToFrozen);
});

test('amounts typed by the user become exact base units', () => {
  assert.equal(parseAmount('SOL', '0.001'), '1000000');
  assert.equal(parseAmount('SOL', '1'), '1000000000');
  assert.equal(parseAmount('USDC', '2.5'), '2500000');
  assert.equal(parseAmount('USDC', '0.000001'), '1');
  for (const [asset, text] of [['SOL', '0'], ['SOL', '0.0000000001'], ['USDC', '0.0000001'], ['SOL', '-1'], ['SOL', '1e3'], ['SOL', ''], ['SOL', ' 1'], ['SOL', '1,5'], ['SOL', '.5'], ['SOL', '18446744073.709551616'], ['USDT', '1'], ['SOL', 1]])
    assert.throws(() => parseAmount(asset, text), /amount|asset/i);
});

test('the review text names the NOID proof and every number, and never a gas account', () => {
  const s = scene({ asset: 'USDC', usdcAccount: 'missing' }), text = summary(reviewWithReading(s));
  for (const part of ['Solana mainnet', s.identity.vault, s.request.recipient, '2.5 USDC', '0.00302844 SOL', '0.00148844 SOL', RELAYER, 'NOID proof', String(SLOT + 15000)])
    assert.ok(text.includes(part), 'missing: ' + part);
  assert.ok(!/gas/i.test(text));
  // Only a review made by this module can be turned into text for the dialog.
  assert.throws(() => summary({ ...reviewWithReading(s) }), /Review the withdrawal first/);
  const sol = summary(reviewWithReading(scene()));
  assert.ok(sol.includes('Recipient gets: 0.001 SOL') && sol.includes('Total from your vault: 0.00254 SOL'));
});

test('a saved review can be reopened, a changed one cannot', () => {
  const s = scene({ asset: 'USDC', usdcAccount: 'missing' }), r = reviewWithReading(s);
  const saved = JSON.parse(JSON.stringify(r)), again = reopenReviewed(saved, s.identity);
  assert.deepEqual(again, r);
  assert.deepEqual(proofRequests(again), proofRequests(r));
  // The same checks hold when the saved hashes fit the changed values (a journal rewritten with care).
  const rehash = x => {
    const common = { commitment: x.commitment, vault: x.vault, expiry: x.expiry, account: x.relayer };
    x.approvals = [siteDigest({ ...common, asset: x.asset, to: x.to, amount: x.amount, nonce: x.nonce }, MAIN),
      siteDigest({ ...common, kind: 'migration-fee', asset: 'SOL', to: x.relayer, amount: x.feeLamports, nonce: String(BigInt(x.nonce) + 1n) }, MAIN)];
  };
  const fitted = [
    [x => { x.feeLamports = '3028441'; }, /above the fixed network cost/],
    [x => { x.tokenSetup = '5000001'; x.feeLamports = '6540001'; }, /above the fixed network cost/],
    [x => { x.asset = 'SOL'; }, /above the fixed network cost/],
    [x => { x.relayer = keyAddress(); }, /Unknown withdrawal service address/],
    [x => { x.expiry = String(SLOT + 61501); }, /lifetime/],
    [x => { x.expiry = String(2n ** 64n - 1n); }, /lifetime/],
    [x => { x.slot = String(SLOT + 58000); }, /lifetime/],
    [x => { x.to = x.vault; }, /Choose a different recipient|Check the withdrawal/],
  ];
  for (const [change, pattern] of fitted) { const x = structuredClone(saved); change(x); assert.throws(() => { rehash(x); reopenReviewed(x, s.identity); }, pattern); }
  { const x = structuredClone(saved); rehash(x); assert.deepEqual(reopenReviewed(x, s.identity), r); }
  for (const [change, pattern] of [[x => { x.asset = ['USDC']; }, /Unsupported asset/], [x => { x.id = 'AB'.repeat(16); }, /not valid/], [x => { x.id = 7; }, /not valid/],
    [x => { delete x.slot; }, /not valid/], [x => { x.nonce = ' 4'; }, /not valid/], [x => { x.nonce = String(2n ** 64n - 1n); }, /not valid/]]) {
    const x = structuredClone(saved); change(x); assert.throws(() => reopenReviewed(x, s.identity), pattern);
  }
  const changes = [x => { x.amount = '2500001'; }, x => { x.to = keyAddress(); }, x => { x.feeLamports = '99999999'; }, x => { x.relayer = keyAddress(); },
    x => { x.nonce = '5'; }, x => { x.expiry = '1'; }, x => { x.asset = 'SOL'; }, x => { x.approvals[0].request = x.approvals[1].request; },
    x => { x.tokenSetup = '90000000'; x.feeLamports = '91540000'; }, x => { x.kind = 'reimbursed'; }, x => { x.chain = 'solana-devnet'; }, x => { delete x.approvals; }];
  for (const change of changes) { const x = structuredClone(saved); change(x); assert.throws(() => reopenReviewed(x, s.identity), /Saved withdrawal is not valid|quoted a different payment|above the fixed network cost|Unknown withdrawal service|Invalid amount|lifetime/); }
  const other = hexlify(randomBytes(32));
  assert.throws(() => reopenReviewed(saved, { commitment: other, vault: vaultAddress(other) }), /belongs to another vault/);
  assert.throws(() => reopenReviewed(null, s.identity), /Saved withdrawal is not valid/);
});

test('only a review made by this module reaches the prover', async () => {
  const root = new Uint8Array(randomBytes(32)), wasm = await loadProver();
  const identity = await deriveVault(root, { wasm }), s = scene({ commitment: identity.commitment });
  const r = reviewWithReading(s);
  // Look-alikes: a copy, a hand-made object, the raw quote.
  for (const fake of [{ ...r }, JSON.parse(JSON.stringify(r)), s.quote, undefined])
    await assert.rejects(makeProofs(root, fake, { wasm }), /Review the withdrawal first/);
  const kept = Uint8Array.from(root), steps = [];
  const proofs = await makeProofs(root, r, { wasm, onProgress: text => steps.push(text) });
  assert.deepEqual(root, kept);
  assert.equal(steps.length, 2);
  assert.ok(steps.every(text => /NOID proof/.test(text)));
  // Exactly the two proofs the service expects for its two approvals, in order.
  assert.deepEqual(proofs.map(p => ({ request: p.request, context: p.context })), s.quote.approvals.map(q => ({ request: q.request, context: q.context })));
  for (const p of proofs) { assert.equal(typeof p.proof, 'string'); assert.ok(p.proof.length > 100000 && p.proof.length <= 2500000); assert.equal(typeof JSON.parse(p.proof), 'object'); }
  // Another recovery root cannot make proofs for this vault's review.
  await assert.rejects(makeProofs(new Uint8Array(randomBytes(32)), r, { wasm }), /belongs to another vault/);
  await assert.rejects(makeProofs(new Uint8Array(31), r, { wasm }), /Invalid vault root/);
});

test('proofs are only made for the network the review was made on', async () => {
  const s = scene(), r = reviewWithReading(s), devnet = { ...SOLANA_MAINNET, chain: 'solana-devnet', genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' };
  assert.throws(() => proofRequests(r, devnet), /Review the withdrawal first/);
  await assert.rejects(makeProofs(new Uint8Array(32), r, { profile: devnet }), /Review the withdrawal first/);
});

// The whole review as the app calls it: the chain is read from two providers.
function chainScene({ asset = 'SOL', amount = asset === 'SOL' ? '1000000' : '2500000' } = {}) {
  const commitment = hexlify(randomBytes(32)), identity = { commitment, vault: vaultAddress(commitment) }, to = keyAddress();
  const accounts = { [identity.vault]: vaultAccount({ commitment, nonce: 4, lamports: 51056640 }), [tokenAddress(identity.vault, MAIN.mint)]: tokenAccount({ owner: identity.vault, amount: 9000000 }),
    [to]: wallet(1000000), [tokenAddress(to, MAIN.mint)]: tokenAccount({ owner: to }) };
  return { identity, accounts, request: { asset, recipient: to, amount }, quote: serviceQuote({ commitment, to, asset, amount }) };
}

test('the app\'s review reads two providers and gives the same result as the rules above', async () => {
  for (const asset of ['SOL', 'USDC']) {
    const c = chainScene({ asset }), a = fakeRpc(c.accounts, { slot: SLOT }), b = fakeRpc(c.accounts, { slot: SLOT + 40 });
    const r = await reviewWithdrawal({ identity: c.identity, request: c.request, quote: c.quote, rpcs: [a, b] });
    assert.equal(r.to, c.request.recipient);
    assert.equal(r.slot, String(SLOT));
    assert.deepEqual(proofRequests(r), c.quote.approvals.map(q => ({ request: q.request, context: q.context })));
    // A review reads the newest confirmed state, from both.
    assert.ok(a.levels.length >= 2 && b.levels.length >= 2 && [...a.levels, ...b.levels].every(level => level === 'confirmed'));
  }
});

test('one provider alone, or one that lies with the service, does not get a review through', async () => {
  const c = chainScene(), honest = () => fakeRpc(c.accounts, { slot: SLOT });
  const review = (rpcs, quote = c.quote) => reviewWithdrawal({ identity: c.identity, request: c.request, quote, rpcs });
  const one = honest();
  for (const rpcs of [[one], [one, one], [], undefined, [one, 'https://example.com']]) await assert.rejects(review(rpcs), /Two Solana providers are required/);
  // An approval that would never run out: the service quotes a far expiry, one provider reports a far slot.
  const far = SLOT + 900000000, endless = serviceQuote({ commitment: c.identity.commitment, to: c.request.recipient, slot: far });
  await assert.rejects(review([honest(), fakeRpc(c.accounts, { slot: far })], endless), /lifetime/);
  await assert.rejects(review([fakeRpc(c.accounts, { slot: far }), honest()], endless), /lifetime/);
  // Proofs for a later vault counter: they would become usable long after the user gave up on them.
  const later = { ...c.accounts, [c.identity.vault]: vaultAccount({ commitment: c.identity.commitment, nonce: 900, lamports: 51056640 }) };
  const future = serviceQuote({ commitment: c.identity.commitment, to: c.request.recipient, nonce: '900' });
  await assert.rejects(review([honest(), fakeRpc(later, { slot: SLOT })], future), /providers disagree/);
  // A provider that inflates the rent of a USDC account, or hides what the recipient is.
  const dear = fakeRpc(c.accounts, { slot: SLOT, extra: { getMinimumBalanceForRentExemption: ([size]) => size === 165 ? 5000000 : RENT[size] } });
  await assert.rejects(review([honest(), dear]), /providers disagree/);
  const hidden = { ...c.accounts, [c.request.recipient]: tokenAccount({ owner: c.identity.vault }) };
  await assert.rejects(review([fakeRpc(hidden, { slot: SLOT }), honest()]), /providers disagree/);
  // The lowest balance counts.
  const poor = { ...c.accounts, [c.identity.vault]: vaultAccount({ commitment: c.identity.commitment, nonce: 4, lamports: RENT[80] + 2539999 }) };
  await assert.rejects(review([honest(), fakeRpc(poor, { slot: SLOT })]), /Maximum you can send now: 0\.000999 SOL/);
  await assert.rejects(review([honest(), fakeRpc(c.accounts, { slot: SLOT, genesis: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' })]), /Wrong Solana network/);
});

test('the built-in settings are the default', () => {
  assert.equal(SOLANA_MAINNET.relayers.includes(RELAYER), true);
});
