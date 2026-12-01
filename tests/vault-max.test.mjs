// Max on the Send tab and the "vault cannot pay" messages: exact numbers, never a negative maximum.
// Synthetic values only; no network, no recovery material of anyone.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { parseEther, parseUnits } from 'ethers';
import { baseMax, baseShortfall, reviewReimbursed } from '../independent-exit/reimbursed.mjs';
import { solanaMax, solanaShortfall } from '../independent-exit/solana/review.mjs';
import { shortAmount } from '../independent-exit/amount-text.mjs';
import { NATIVE_GENESIS, nativeLocal, nativeMax, planNative } from '../independent-exit/native.mjs';

const wei = parseEther, usdc = value => parseUnits(value, 6);
const ownerReport = { asset: 'USDC', eth: wei('0.000387'), usdc: usdc('0.061829'), fee: wei('0.000834') };
const FEE_MESSAGE = 'Not enough ETH in the vault for the withdrawal fee. Fee: 0.000834 ETH. In vault: 0.000387 ETH. Deposit at least 0.000447 ETH to this vault.';

test('Base: the owner report names the withdrawal fee, the vault ETH and the deposit needed', () => {
  assert.equal(baseShortfall({ ...ownerReport, value: usdc('0.061829') }), FEE_MESSAGE);
  // Max for USDC fills the whole balance without a quote; Review then gives this message.
  assert.equal(baseMax(ownerReport), '0.061829');
});

test('Base: ETH amount plus fee above the balance names the maximum', () => {
  const vault = { asset: 'ETH', eth: wei('0.002'), usdc: 0n, fee: wei('0.000834') };
  assert.equal(baseShortfall({ ...vault, value: wei('0.002') }), 'Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: 0.001166 ETH.');
  assert.equal(baseShortfall({ ...vault, value: wei('0.001166') }), '');
  // ETH below the fee: the deposit covers the fee and the typed amount.
  assert.equal(baseShortfall({ ...vault, eth: wei('0.0005'), value: wei('0.001') }),
    'Not enough ETH in the vault for the withdrawal fee. Fee: 0.000834 ETH. In vault: 0.0005 ETH. Deposit at least 0.001334 ETH to this vault.');
});

test('Base: USDC above the balance names the maximum, together with an ETH shortfall', () => {
  assert.equal(baseShortfall({ asset: 'USDC', eth: wei('0.001'), usdc: usdc('5'), fee: wei('0.000834'), value: usdc('6') }),
    'Amount is more than the vault holds. Maximum you can send now: 5 USDC.');
  assert.equal(baseShortfall({ ...ownerReport, value: usdc('1') }), `${FEE_MESSAGE} Amount is more than the vault holds. Maximum you can send now: 0.061829 USDC.`);
  assert.equal(baseShortfall({ asset: 'USDC', eth: wei('0.000834'), usdc: usdc('5'), fee: wei('0.000834'), value: usdc('5') }), '', 'ETH equal to the fee pays a USDC withdrawal');
});

test('message amounts: 6 decimals, trailing zeros trimmed, rounded in the safe direction', () => {
  const v = wei('0.0008341234');
  assert.deepEqual(['down', 'nearest', 'up'].map(r => shortAmount(v, 18, r)), ['0.000834', '0.000834', '0.000835']);
  assert.equal(shortAmount(wei('0.0008345'), 18, 'nearest'), '0.000835');
  assert.deepEqual(['down', 'nearest', 'up'].map(r => shortAmount(wei('1.5'), 18, r)), ['1.5', '1.5', '1.5']);
  assert.equal(shortAmount(wei('2'), 18, 'down'), '2');
  assert.equal(shortAmount(0n, 18, 'up'), '0');
  assert.equal(shortAmount(1n, 18, 'down'), '<0.000001');
  assert.equal(shortAmount(1n, 18, 'up'), '0.000001');
  assert.equal(shortAmount(1540000n, 9, 'nearest'), '0.00154');
  assert.equal(shortAmount(61829n, 6, 'down'), '0.061829');
  assert.throws(() => shortAmount(1n, 18), /Invalid rounding/);
});

test('Base: real fees are rounded so following the message works', () => {
  // Fee 0.0008341234 ETH, vault 0.0003879999 ETH: deposit rounds up, maximum rounds down, the vault ETH like the balance display.
  const fee = wei('0.0008341234');
  assert.equal(baseShortfall({ asset: 'USDC', eth: wei('0.0003879999'), usdc: 0n, fee, value: 0n }),
    'Not enough ETH in the vault for the withdrawal fee. Fee: 0.000834 ETH. In vault: 0.000387 ETH. Deposit at least 0.000447 ETH to this vault.');
  assert.equal(baseShortfall({ asset: 'ETH', eth: wei('0.0021'), usdc: 0n, fee, value: wei('0.002') }),
    'Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: 0.001265 ETH.');
  // The rounded maximum and the exact one Max fills both pass.
  assert.equal(baseShortfall({ asset: 'ETH', eth: wei('0.0021'), usdc: 0n, fee, value: wei('0.001265') }), '');
  assert.equal(baseMax({ asset: 'ETH', eth: wei('0.0021'), usdc: 0n, fee }), '0.0012658766');
  assert.equal(baseShortfall({ asset: 'ETH', eth: wei('0.0021'), usdc: 0n, fee, value: wei('0.0012658766') }), '');
});

test('Base Max: all USDC, ETH minus the quoted fee, never zero or negative', () => {
  assert.equal(baseMax({ asset: 'USDC', eth: 0n, usdc: usdc('0.061829'), fee: wei('0.000834') }), '0.061829');
  assert.equal(baseMax({ asset: 'ETH', eth: wei('0.002'), usdc: 0n, fee: wei('0.000834') }), '0.001166');
  assert.equal(baseMax({ asset: 'ETH', eth: wei('0.000834') + 1n, usdc: 0n, fee: wei('0.000834') }), '0.000000000000000001');
  // Exactly the fee: nothing to send; the deposit is never shown as zero.
  assert.throws(() => baseMax({ asset: 'ETH', eth: wei('0.000834'), usdc: 0n, fee: wei('0.000834') }),
    { message: 'Not enough ETH in the vault for the withdrawal fee. Fee: 0.000834 ETH. In vault: 0.000834 ETH. Deposit at least 0.000001 ETH to this vault.' });
  assert.throws(() => baseMax({ asset: 'USDC', eth: wei('1'), usdc: 0n, fee: wei('0.000834') }), { message: 'There is no USDC in this vault to send.' });
  assert.throws(() => baseMax({ asset: 'SOL', eth: wei('1'), usdc: 0n, fee: 1n }), /Unsupported asset/);
});

test('Base review refuses with the clear message, before any network read', async () => {
  const state = { mode: 'v2', vault: '0x' + '11'.repeat(20), eth: String(ownerReport.eth), usdc: String(ownerReport.usdc) };
  const args = { asset: 'USDC', recipient: '0x' + '22'.repeat(20), amount: '0.061829', submitter: '0x' + '33'.repeat(20), feeWei: String(ownerReport.fee) };
  await assert.rejects(reviewReimbursed(state, {}, args), { message: FEE_MESSAGE });
  await assert.rejects(reviewReimbursed({ ...state, eth: String(wei('0.002')) }, {}, { ...args, asset: 'ETH', amount: '0.002' }),
    { message: 'Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: 0.001166 ETH.' });
});

const SOL_FEE = 1540000n; // 2 proofs x 154 signatures x 5,000 lamports
test('Solana: fee in SOL above the account minimum, with the numbers', () => {
  assert.equal(solanaShortfall({ asset: 'USDC', amount: 1000000n, sol: '1000000', usdc: '5000000', rent: '1447680' }),
    'Not enough SOL in the vault for the withdrawal fee. Fee: 0.00154 SOL. In vault: 0.001 SOL, not counting the Solana account minimum of 0.001448 SOL that stays in the vault. Deposit at least 0.00054 SOL to this vault.');
  assert.equal(solanaShortfall({ asset: 'SOL', amount: 1000000n, fee: SOL_FEE, sol: String(SOL_FEE + 999999n), usdc: '0' }),
    'Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: 0.000999 SOL.');
  assert.equal(solanaShortfall({ asset: 'USDC', amount: 2500000n, sol: String(SOL_FEE), usdc: '2499999' }),
    'Amount is more than the vault holds. Maximum you can send now: 2.499999 USDC.');
  assert.equal(solanaShortfall({ asset: 'SOL', amount: 1000000n, sol: String(SOL_FEE + 1000000n), usdc: '0' }), '');
});

test('Solana Max: all USDC, SOL above the minimum after the fixed fee, never zero or negative', () => {
  assert.equal(solanaMax({ asset: 'USDC', sol: '0', usdc: '61829', rent: '1447680' }), '0.061829');
  assert.equal(solanaMax({ asset: 'SOL', sol: String(SOL_FEE + 123456789n), usdc: '0', rent: '1447680' }), '0.123456789');
  assert.throws(() => solanaMax({ asset: 'SOL', sol: String(SOL_FEE), usdc: '0' }), /^Error: Not enough SOL in the vault for the withdrawal fee\. .* Deposit at least 0\.000001 SOL/);
  assert.throws(() => solanaMax({ asset: 'USDC', sol: '5000000', usdc: '0' }), { message: 'There is no USDC in this vault to send.' });
});

// Native NOID: a synthetic node and a synthetic recovery root; the local planner is the real one.
const root = new Uint8Array(32).fill(9);
const owner = (await nativeLocal('inspectSecret', {}, root)).address;
function node(values) {
  return async (method, params = []) => {
    switch (method) {
      case 'getBlockHash': return params[0] === 0 ? NATIVE_GENESIS : 'ab'.repeat(32);
      case 'getChainInfo': return { height: 100, best_hash: 'ab'.repeat(32), active_slot_count: 1, log_slots: 24 };
      case 'getBlockHeader': return { hash: 'ab'.repeat(32), timestamp: Math.floor(Date.now() / 1000) };
      case 'getSlotsByOwner': return values.map((value, i) => ({ owner, empty: false, slot_index: i + 1, value, creation_id: String(100 + i) }));
      case 'getMempoolStats': return { fee_floor: 5000 };
      case 'getEpochAnchor': return '12'.repeat(32);
      case 'getSlotHintsSalted': return [200, 201, 202, 203];
      case 'validateAddress': return { valid: true };
      default: throw Error('Unexpected test request ' + method);
    }
  };
}

test('native Max: everything minus the exact network fee of the local planner', async () => {
  assert.deepEqual(await nativeMax(node([1000000]), root), { amount: 994200, fee: 5800 });
  assert.deepEqual(await nativeMax(node([3000000, 2000000]), root), { amount: 4994100, fee: 5900 });
  // The planner accepts exactly that amount for an ordinary send.
  const plan = await planNative(node([1000000]), root, owner, 994200);
  assert.equal(plan.fee, 5800);
  await assert.rejects(nativeMax(node([5800]), root), { message: 'Not enough NOID for the network fee. In wallet: 0.0058 NOID. Deposit more NOID to this wallet.' });
  await assert.rejects(nativeMax(node([]), root), { message: 'There is no NOID in this wallet to send.' });
});

test('native review above the balance names the network fee and the maximum', async () => {
  await assert.rejects(planNative(node([1000000]), root, owner, 994201),
    { message: 'Amount plus network fee is more than this wallet holds. Network fee: 0.0058 NOID. Maximum you can send now: 0.9942 NOID.' });
});

// The actual main-process Max handler, without Electron or a network.
const source = await fs.readFile(new URL('../independent-exit/desktop/main.mjs', import.meta.url), 'utf8');
const start = source.indexOf('async function maxAmount(asset, submitterEndpoint) {');
const end = source.indexOf('\nfunction handle(name, fn) {', start);
assert(start >= 0 && end > start, 'the actual Max handler must be present');
function mainMax({ mode = 'v2', eth = wei('0.002'), quote = { relayer: 'synthetic-relayer', feeWei: String(wei('0.000834')) }, loaded } = {}) {
  const calls = [];
  const context = vm.createContext({ root: new Uint8Array(32), provider: {}, state: { mode, vault: '0x' + '11'.repeat(20), loaded },
    service: endpoint => ({ quote: async args => { calls.push(['quote', endpoint, args]); if (quote instanceof Error) throw quote; return quote; } }),
    allowedSubmitters: ['synthetic-relayer'],
    checkSubmitter: (relayer, allowed) => { if (!allowed.includes(relayer)) throw Error('Unknown withdrawal service'); },
    inspectVault: async (_root, _provider, selected) => { calls.push(['inspect', selected]); return { eth: String(eth), usdc: String(usdc('0.061829')) }; },
    baseMax, solanaMax, formatUnits: () => { throw Error('unused'); },
  });
  vm.runInContext(source.slice(start, end), context, { filename: 'desktop/main.mjs:maxAmount' });
  return { run: (asset, endpoint) => context.maxAmount(asset, endpoint), calls };
}

test('main Max: Base ETH uses a fresh quote and balance; USDC asks no quote', async () => {
  const eth = mainMax();
  assert.equal(await eth.run('ETH', 'https://synthetic.invalid/'), '0.001166');
  assert.deepEqual(JSON.parse(JSON.stringify(eth.calls)), [['quote', 'https://synthetic.invalid/', { vault: '0x' + '11'.repeat(20), asset: 'ETH', mode: 'v2' }], ['inspect', 'v2']]);
  const usdcOnly = mainMax({ mode: 'current' });
  assert.equal(await usdcOnly.run('USDC'), '0.061829');
  assert.deepEqual(JSON.parse(JSON.stringify(usdcOnly.calls)), [['inspect', 'current']]);
});

test('main Max: a failed or untrusted quote, or ETH below the fee, fills nothing', async () => {
  await assert.rejects(mainMax({ quote: Error('Withdrawal service is unavailable') }).run('ETH'),
    { message: 'The withdrawal fee could not be read, so Max cannot fill in an amount. Withdrawal service is unavailable' });
  await assert.rejects(mainMax({ quote: { relayer: 'someone-else', feeWei: '1' } }).run('ETH'), /could not be read.*Unknown withdrawal service/);
  await assert.rejects(mainMax({ quote: { relayer: 'synthetic-relayer', feeWei: '0' } }).run('ETH'), /could not be read.*Invalid quoted submission fee/);
  await assert.rejects(mainMax({ eth: wei('0.000387') }).run('ETH'),
    { message: 'Not enough ETH in the vault for the withdrawal fee. Fee: 0.000834 ETH. In vault: 0.000387 ETH. Deposit at least 0.000447 ETH to this vault.' });
  await assert.rejects(mainMax({ loaded: false }).run('ETH'), /Refresh this network/);
});
