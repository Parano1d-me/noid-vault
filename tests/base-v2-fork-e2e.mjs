// FeeReserveV2 (SVC-01) end to end on a local Anvil fork of Base taken after the V2 factory deploy
// (block 64120628): the app's own review and NOID proof code, and the real submitter service process.
//   anvil --fork-url https://mainnet.base.org --fork-block-number 64126000 --port 18589
// Throwaway keys and a random root only. Nothing real is used or sent.
//   (a) V2 ETH to a plain address, vault created in the first stage   (b) V2 USDC
//   (c) refusing recipient: the app and the submitter refuse before anything is signed; forced through
//       (code placed mid-job) the job ends done with payoutFailed, fee paid, amount still in the vault
//   (e) previous vault (FeeReserve v1) still withdraws as before        (d) vault counter moved mid-job
//   (f) someone else creates the pending vault after the proof was made: the job sends the 7 proof stages
//   (g) someone else creates it between the submitter's checks and its first stage: same, no failed job
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AbiCoder, Contract, Wallet, keccak256, toBeHex, zeroPadValue } from 'ethers';
import { connectBase, inspectVault } from '../independent-exit/core.mjs';
import { reviewReimbursed, prepareReimbursed } from '../independent-exit/reimbursed.mjs';
import { verifyReimbursedReceipt } from '../independent-exit/receipts.mjs';
import { checkBaseConfirmations } from '../independent-exit/base-finality.mjs';
import { CREATE_GAS, PROOF_GAS } from '../independent-exit/submitter-policy.mjs';
import { createSubmitter } from '../independent-exit/submitter-core.mjs';
import { baseMainnet, baseMainnetV2 } from '../multichain/phone/base-config.mjs';

const RPC = 'http://127.0.0.1:18589', ORIGIN = 'https://wallet.test', PORT = 18700 + Math.floor(Math.random() * 200);
const provider = connectBase(RPC), witness = connectBase(RPC);
assert.match(await provider.send('web3_clientVersion', []), /anvil/i);
assert.equal(keccak256(await provider.getCode(baseMainnetV2.factory)), baseMainnetV2.factoryHash, 'fork Base after block 64120628');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noid-v2-fork-'));
const state = path.join(directory, 'state'), credentials = path.join(directory, 'credentials');
await fs.mkdir(state); await fs.mkdir(credentials);
const submitter = Wallet.createRandom();
await fs.writeFile(path.join(credentials, 'key'), submitter.privateKey + '\n');
const root = crypto.getRandomValues(new Uint8Array(32));
const base = `http://127.0.0.1:${PORT}/api/base-submitter/`;
const usdc = new Contract(baseMainnet.usdc, ['function balanceOf(address) view returns(uint256)', 'function blacklister() view returns(address)',
  'function blacklist(address)', 'function isBlacklisted(address) view returns(bool)'], provider);
const REVERT = '0x60006000fd', BURN = '0x5b5f56', ACCEPT = '0x00';
const fresh = () => Wallet.createRandom().address;
const setBalance = (address, wei) => provider.send('anvil_setBalance', [address, toBeHex(wei)]);
const setCode = (address, code) => provider.send('anvil_setCode', [address, code]);
// The service renames current.json into place at every save. On Windows a reader holding the file can
// make that rename fail, so current.json is read only while no job runs; progress is followed on chain
// (the submitter's transaction count) and closed jobs through history/ (each file written once).
const readJson = file => fs.readFile(file, 'utf8').then(text => JSON.parse(text)).catch(() => null);
const journal = () => readJson(path.join(state, 'current.json'));
const records = async () => (await Promise.all((await fs.readdir(path.join(state, 'history'))).map(name => readJson(path.join(state, 'history', name))))).filter(Boolean);
// Resolves once the service has sent `count` more stages than `from` (anvil mines each one at once).
async function stagesSent(from, count) {
  for (let attempt = 0; await provider.getTransactionCount(submitter.address) < from + count; attempt++) {
    assert(attempt < 3000, 'the service did not send its stages'); await sleep(100);
  }
}
let service, output = '';
const results = [], gas = {};

async function start() {
  service = spawn(process.execPath, [fileURLToPath(new URL('../submitter/service.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BASE_RPC: RPC, STATE_DIRECTORY: state, CREDENTIALS_DIRECTORY: credentials, SUBMITTER_PORT: String(PORT), SUBMITTER_ORIGINS: ORIGIN } });
  service.stdout.on('data', chunk => { output += chunk; }); service.stderr.on('data', chunk => { output += chunk; });
  for (let attempt = 0; attempt < 100; attempt++) {
    if (service.exitCode !== null) throw Error('Service exited: ' + output.slice(-400));
    if (await fetch(base + 'health').then(reply => reply.ok, () => false)) return;
    await sleep(200);
  }
  throw Error('Service did not start');
}
const stop = () => new Promise(resolve => { if (!service || service.exitCode !== null) return resolve(); service.once('exit', resolve); service.kill(); });
// One loopback client: the per-client limits (SVC-03) may answer 429; wait for the next minute then.
async function post(route, body) {
  for (let attempt = 0; ; attempt++) {
    const reply = await fetch(base + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify(body) });
    const data = await reply.json();
    if (reply.status !== 429 || attempt >= 24) return { status: reply.status, data };
    await sleep(5000);
  }
}
// The app side, as the desktop app runs it: both providers agree, the service quotes, the app reviews
// (V2: the payout check) and makes the NOID proof. relayer/feeWei: a withdrawal sent by someone else.
async function prepare(mode, { asset = 'ETH', to, amount = '0.000001', relayer, feeWei }, secret = root) {
  const vault = await inspectVault(secret, provider, mode);
  const quote = relayer ? { relayer, feeWei } : (await post('quote', { vault: vault.vault, mode })).data;
  if (!relayer) assert.equal(quote.relayer, submitter.address);
  const review = await reviewReimbursed(vault, provider, { asset, recipient: to, amount, submitter: quote.relayer, feeWei: quote.feeWei, witness });
  assert.equal(review.mode, mode);
  return prepareReimbursed(secret, provider, review);
}
async function stageGas(hashes) {
  let total = 0n;
  for (const hash of hashes) total += (await provider.getTransactionReceipt(hash)).gasUsed;
  return total;
}
// The app closes a Base withdrawal only after 600 confirmations on both providers.
async function confirmed(review, txid) {
  await provider.send('anvil_mine', ['0x258']);
  const result = await checkBaseConfirmations({ providers: [provider, witness], reviewed: review, txid });
  assert.equal(result.confirmed, true);
  return result.outcome;
}
let usdcSlot;
async function setUsdc(holder, units) {
  for (let index = 0; index < 64 && !usdcSlot; index++) {
    const slot = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [holder, index]));
    const old = await provider.send('eth_getStorageAt', [baseMainnet.usdc, slot, 'latest']);
    await provider.send('anvil_setStorageAt', [baseMainnet.usdc, slot, zeroPadValue(toBeHex(777777), 32)]);
    if (await usdc.balanceOf(holder) === 777777n) usdcSlot = index;
    else await provider.send('anvil_setStorageAt', [baseMainnet.usdc, slot, toBeHex(BigInt(old), 32)]);
  }
  const slot = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [holder, usdcSlot]));
  await provider.send('anvil_setStorageAt', [baseMainnet.usdc, slot, zeroPadValue(toBeHex(units), 32)]);
  assert.equal(await usdc.balanceOf(holder), units);
}
async function scenario(name, fn) {
  const began = Date.now();
  await fn();
  results.push(name); console.log('PASS', name, `(${Math.round((Date.now() - began) / 1000)} s)`);
}

try {
  const v2 = await inspectVault(root, provider, 'v2'), v1 = await inspectVault(root, provider, 'current');
  const factory = new Contract(baseMainnetV2.factory, ['function addressOf(bytes32,uint256) view returns(address)'], provider);
  assert.equal(await factory.addressOf(v2.commitment, 0), v2.vault, 'app derives the address the deployed V2 factory uses');
  assert.equal(v1.commitment, v2.commitment); assert.notEqual(v1.vault, v2.vault); assert.equal(v2.initialized, false);
  await setBalance(v2.vault, 10n ** 18n); await setBalance(v1.vault, 10n ** 18n); await setBalance(submitter.address, 10n ** 18n);
  await start();

  await scenario('(a) V2 ETH to a plain address, vault created in the first stage, fee paid, 600 confirmations', async () => {
    const to = fresh(), proof = await prepare('v2', { to });
    assert.equal(proof.calls.length, 8); assert.equal(proof.calls[0].to, baseMainnetV2.factory);
    const funds = await provider.getBalance(submitter.address);
    const done = await post('submit', proof);
    assert.equal(done.status, 200, JSON.stringify(done.data)); assert.equal(done.data.outcome, 'paid');
    assert.equal(await provider.getBalance(to), 10n ** 12n);
    assert.equal((await inspectVault(root, provider, 'v2')).nonce, '1');
    assert(await provider.getBalance(submitter.address) > funds, 'the submitter is paid back above its cost');
    assert.equal((await verifyReimbursedReceipt(provider, proof.reviewed, done.data.txid)).outcome, 'paid');
    gas.v2EthWithCreate = await stageGas(done.data.transactions);
    assert(gas.v2EthWithCreate < PROOF_GAS + CREATE_GAS);
    assert.equal(await confirmed(proof.reviewed, done.data.txid), 'paid');
    assert.deepEqual((await post('submit', proof)).data, done.data, 'the same request returns the same result');
  });

  await scenario('(b) V2 USDC withdrawal: recipient paid in USDC, fee in ETH', async () => {
    await setUsdc(v2.vault, 50000n);
    const to = fresh(), proof = await prepare('v2', { asset: 'USDC', to, amount: '0.02' });
    assert.equal(proof.calls.length, 7);
    const done = await post('submit', proof);
    assert.equal(done.status, 200, JSON.stringify(done.data)); assert.equal(done.data.outcome, 'paid');
    assert.equal(await usdc.balanceOf(to), 20000n); assert.equal(await usdc.balanceOf(v2.vault), 30000n);
    gas.v2Usdc = await stageGas(done.data.transactions);
    assert.equal(await confirmed(proof.reviewed, done.data.txid), 'paid');
  });

  await scenario('(c) refusing recipient: refused before signing; forced through, done with payoutFailed and no resume loop', async () => {
    const live = await inspectVault(root, provider, 'v2');
    const quote = (await post('quote', { vault: live.vault, mode: 'v2' })).data;
    const review = recipient => reviewReimbursed(live, provider, { asset: 'ETH', recipient, amount: '0.000001', submitter: quote.relayer, feeWei: quote.feeWei, witness });
    const bad = fresh(); await setCode(bad, REVERT);
    await assert.rejects(review(bad), { message: 'This recipient cannot receive ETH from your vault. Choose another address.' });
    // A contract that accepts ETH is fine for V2 (the v1 submitter refuses every contract).
    const accepting = fresh(); await setCode(accepting, ACCEPT);
    assert.equal((await review(accepting)).to, accepting);
    const blocked = fresh(), blacklister = await usdc.blacklister();
    await provider.send('anvil_impersonateAccount', [blacklister]); await setBalance(blacklister, 10n ** 18n);
    await provider.send('eth_sendTransaction', [{ from: blacklister, to: baseMainnet.usdc, data: usdc.interface.encodeFunctionData('blacklist', [blocked]) }]);
    await provider.send('anvil_stopImpersonatingAccount', [blacklister]);
    assert.equal(await usdc.isBlacklisted(blocked), true);
    await assert.rejects(reviewReimbursed(live, provider, { asset: 'USDC', recipient: blocked, amount: '0.001', submitter: quote.relayer, feeWei: quote.feeWei, witness }),
      { message: 'USDC transfers to this recipient (or from your vault) are blocked right now.' });

    // The submitter runs the same check before its first stage: nothing is signed or spent.
    const to = fresh(), proof = await prepare('v2', { to });
    await setCode(to, REVERT);
    const funds = await provider.getBalance(submitter.address), before = await journal();
    const refused = await post('submit', proof);
    assert.equal(refused.status, 400); assert.equal(refused.data.error, 'This recipient cannot receive ETH from your vault. Choose another address.');
    assert.equal(await provider.getBalance(submitter.address), funds); assert.deepEqual(await journal(), before);

    // Forced: the recipient gets code that burns all its gas after the job started. V2 pays the fee
    // first; the payout fails without reverting the stage.
    await setCode(to, '0x');
    const vaultBefore = await provider.getBalance(v2.vault), nonce = BigInt((await inspectVault(root, provider, 'v2')).nonce);
    const sent = await provider.getTransactionCount(submitter.address);
    const pending = post('submit', proof);
    await stagesSent(sent, 3); // 3 of its 7 stages are on chain; the payout stage is still to come
    await setCode(to, BURN);
    const done = await pending;
    assert.equal(done.status, 200, JSON.stringify(done.data)); assert.equal(done.data.outcome, 'payoutFailed');
    assert.equal(await provider.getBalance(to), 0n);
    assert.equal(vaultBefore - await provider.getBalance(v2.vault), BigInt(proof.reviewed.feeWei), 'only the fee left the vault');
    assert.equal((await inspectVault(root, provider, 'v2')).nonce, String(nonce + 1n));
    const saved = await journal();
    assert.equal(saved.done, true); assert.equal(saved.failed, undefined); assert.equal(saved.outcome, 'payoutFailed');
    const record = (await records()).find(item => item.payout?.at(-1) === done.data.txid);
    assert.equal(record.done, true); assert.equal(record.failed, undefined); assert.equal(record.outcome, 'payoutFailed'); assert.equal(record.mode, 'v2');
    const stages = await post('stages', { vault: v2.vault, txid: done.data.txid });
    assert.equal(stages.data.outcome, 'payoutFailed'); assert.equal(stages.data.transactions.length, 7);
    gas.v2BurningRecipient = await stageGas(done.data.transactions);
    assert(gas.v2BurningRecipient < PROOF_GAS, `V2 with a gas-burning recipient used ${gas.v2BurningRecipient} of the ${PROOF_GAS} quoted`);
    // No resume loop: the same request answers at once with the closed result, and nothing is left to resume.
    const began = Date.now();
    assert.deepEqual((await post('submit', proof)).data, done.data); assert(Date.now() - began < 20000);
    assert.equal((await verifyReimbursedReceipt(provider, proof.reviewed, done.data.txid)).outcome, 'payoutFailed');
    assert.equal(await confirmed(proof.reviewed, done.data.txid), 'payoutFailed');
  });

  await scenario('(e) previous vault (FeeReserve v1): v3 NOID proof, contract recipients still refused, withdrawal paid', async () => {
    assert.equal((await inspectVault(root, provider, 'current')).initialized, false);
    const to = fresh(), proof = await prepare('current', { to });
    assert.equal(proof.calls.length, 8); assert.equal(proof.calls[0].to, baseMainnet.factory);
    const contract = await post('submit', { ...proof, reviewed: { ...proof.reviewed, to: baseMainnet.usdc } });
    assert.equal(contract.status, 400); assert.match(contract.data.error, /Recipient is a contract/);
    const done = await post('submit', proof);
    assert.equal(done.status, 200, JSON.stringify(done.data)); assert.equal(done.data.outcome, 'paid');
    assert.equal(await provider.getBalance(to), 10n ** 12n);
    assert.equal((await inspectVault(root, provider, 'current')).nonce, '1');
    assert.equal(await confirmed(proof.reviewed, done.data.txid), 'paid');
  });

  await scenario('(d) vault counter moved by another withdrawal mid-job: the submitter stops before the next stage', async () => {
    // A second withdrawal for the same vault counter, sent by another relayer (the owner can always do this).
    const other = new Wallet(Wallet.createRandom().privateKey, provider); await setBalance(other.address, 10n ** 18n);
    const to = fresh(), proof = await prepare('v2', { to });
    const competing = await prepare('v2', { to: fresh(), relayer: other.address, feeWei: '1' });
    const sent = await provider.getTransactionCount(submitter.address);
    const pending = post('submit', proof).catch(() => null);
    await stagesSent(sent, 3);
    await stop(); await pending;
    const signed = (await journal()).payout.transactions.filter(entry => entry.attempts?.length).length;
    assert(signed < 7, 'the job was stopped half-way');
    for (const call of competing.calls) assert.equal((await (await other.sendTransaction({ to: call.to, data: call.data, gasLimit: 16000000 })).wait()).status, 1);
    assert.equal((await inspectVault(root, provider, 'v2')).nonce, String(BigInt(proof.reviewed.nonce) + 1n));
    await start(); // the restarted service resumes the interrupted job by itself
    let record;
    for (let attempt = 0; !(record = (await records()).find(item => item.to === to && item.failed)); attempt++) { assert(attempt < 1200, 'the job was not closed'); await sleep(100); }
    assert.equal(record.failed, 'The vault counter changed during this withdrawal. No more stages were sent.');
    const saved = await journal(); // closed: the service no longer writes it
    assert.equal(saved.failed, 'The vault counter changed during this withdrawal. No more stages were sent.');
    assert.equal(saved.payout.transactions.filter(entry => entry.attempts?.length).length, signed, 'no stage signed after the counter moved');
    assert.equal(await provider.getBalance(to), 0n);
  });

  await scenario('(f) the pending vault is created by someone else after the proof was made: the create call is dropped, withdrawal paid', async () => {
    const other = crypto.getRandomValues(new Uint8Array(32));
    try {
      const pending = await inspectVault(other, provider, 'v2');
      assert.equal(pending.initialized, false); await setBalance(pending.vault, 10n ** 18n);
      const to = fresh(), proof = await prepare('v2', { to }, other);
      assert.equal(proof.calls.length, 8); assert.equal(proof.calls[0].to, baseMainnetV2.factory);
      // factory.create is open: anyone may call it for any owner (index 0 is the vault's address).
      const anyone = new Wallet(Wallet.createRandom().privateKey, provider); await setBalance(anyone.address, 10n ** 18n);
      const factory = new Contract(baseMainnetV2.factory, ['function create(bytes32,uint256) returns(address)'], anyone);
      assert.equal((await (await factory.create(pending.commitment, 0)).wait()).status, 1);
      assert.notEqual(await provider.getCode(pending.vault), '0x');
      const before = await records(), sent = await provider.getTransactionCount(submitter.address);
      const done = await post('submit', proof);
      assert.equal(done.status, 200, JSON.stringify(done.data)); assert.equal(done.data.outcome, 'paid');
      assert.equal(done.data.transactions.length, 7);
      assert.equal(await provider.getTransactionCount(submitter.address), sent + 7, 'no create call was sent');
      assert.equal(await provider.getBalance(to), 10n ** 12n);
      assert.equal((await inspectVault(other, provider, 'v2')).nonce, '1');
      assert.equal((await records()).filter(item => item.failed).length, before.filter(item => item.failed).length, 'no failed job recorded');
      assert.equal(await confirmed(proof.reviewed, done.data.txid), 'paid');
    } finally { other.fill(0); }
  });

  await scenario('(g) the pending vault is created between the checks and the first stage: the create call is dropped, withdrawal paid', async () => {
    // The submitter core in this process, so the vault can be created at that exact moment (admit runs
    // inside the job lock after all checks, before anything is signed).
    const other = crypto.getRandomValues(new Uint8Array(32)), key = Wallet.createRandom();
    try {
      const pending = await inspectVault(other, provider, 'v2');
      await setBalance(pending.vault, 10n ** 18n); await setBalance(key.address, 10n ** 18n);
      const anyone = new Wallet(Wallet.createRandom().privateKey, provider); await setBalance(anyone.address, 10n ** 18n);
      const factory = new Contract(baseMainnetV2.factory, ['function create(bytes32,uint256) returns(address)'], anyone);
      let saved;
      const core = await createSubmitter(provider, key, { load: async () => saved && structuredClone(saved), save: async journal => { saved = structuredClone(journal); } },
        { pollMs: 100, admit: async () => { assert.equal((await (await factory.create(pending.commitment, 0)).wait()).status, 1); } });
      const quote = await core.quote({ mode: 'v2', create: true });
      const to = fresh(), proof = await prepare('v2', { to, relayer: key.address, feeWei: quote.feeWei }, other);
      assert.equal(proof.calls.length, 8);
      const done = await core.submit(proof);
      assert.equal(done.outcome, 'paid'); assert.equal(done.transactions.length, 7);
      assert.equal(saved.payout.calls.length, 7); assert.equal(saved.failed, undefined); assert.equal(saved.done, true);
      assert.equal(await provider.getTransactionCount(key.address), 7, 'no create call was sent');
      assert.equal(await provider.getBalance(to), 10n ** 12n);
      assert.equal(await confirmed(proof.reviewed, done.payout), 'paid');
    } finally { other.fill(0); }
  });
  console.log(JSON.stringify({ environment: 'isolated Anvil fork of Base after the FeeReserveV2 factory deploy', passed: results,
    stageGas: Object.fromEntries(Object.entries(gas).map(([key, value]) => [key, String(value)])), PROOF_GAS: String(PROOF_GAS) }, null, 1));
} catch (error) { console.error(output.slice(-2000)); throw error; }
finally { root.fill(0); await stop(); provider.destroy(); witness.destroy(); await fs.rm(directory, { recursive: true, force: true }); }
