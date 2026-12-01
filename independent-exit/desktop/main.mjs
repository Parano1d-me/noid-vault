import { app, BrowserWindow, clipboard, ipcMain, Menu, protocol, safeStorage, session, shell } from 'electron';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { formatEther, formatUnits, parseUnits } from 'ethers';
import { backup, restore } from '../../multichain/phone/device.js';
import { creationProfile, holderClient, holderEndpoint } from '../holder-client.mjs';
import { connectBase, inspect, inspectVault, inspectVaultIdentity, reviewWithdrawal, prepareWithdrawal, reviewGasTransfer, prepareGasTransfer, verifyWithdrawalOutcome } from '../core.mjs';
import { vaultJournals } from '../vault-journals.mjs';
import { paymentHistory } from '../payment-history.mjs';
import { addressExplorer } from '../address-explorer.mjs';
import { fetchIncoming } from '../incoming-history.mjs';
import { baseStageHashes, baseTransactionExplorer } from '../base-stage-history.mjs';
import { keystore } from '../keystore.mjs';
import { submitBaseGasTransfer } from '../../multichain/phone/base-gas-transfer.mjs';
import { submitBaseGasJournal } from '../../multichain/phone/base-gas-submit.mjs';
import { nativeNode, nativeLocal, nativeStatus, planNative, nativeMax, submitNative, verifyNativeConfirmation, nativeResumeState } from '../native.mjs';
import { APPROVAL_PAGE, createConfirmations } from './confirmation-view.mjs';
import { waitForNativeConfirmation } from '../native-confirmation.mjs';
import { NATIVE_MAINNET, nativeEndpoint } from '../native-config.mjs';
import { confirmWithExplorer, locateWithExplorer, archiveWithExplorer } from '../native-witness.mjs';
import { parseSignerRequest } from '../../multichain/phone/signer-request-format.mjs';
import { checkBaseConfirmations, checkBaseExpiredUnused } from '../base-finality.mjs';
import { createBaseConfirmationMonitor } from '../base-finality-monitor.mjs';
import { checkBaseWitness } from '../base-witness.mjs';
import { reviewReimbursed, prepareReimbursed, sameVault, baseMax } from '../reimbursed.mjs';
import { reviewLegacyReimbursed, prepareLegacyReimbursed, legacyForSubmitter, verifyLegacyFinal } from '../legacy-reimbursed.mjs';
import { submitterClient } from '../submitter-client.mjs';
import { MAINNET, sessionEndpoints } from '../signer-config.mjs';
import { versionInfo } from '../app-version.mjs';
import { checkSubmitter } from '../submitter-policy.mjs';
import { SOLANA_MAINNET } from '../solana/config.mjs';
import { addressBytes } from '../solana/address.mjs';
import { builtInProviders, deriveVault, readVault, slotClock, solanaRpc } from '../solana/vault.mjs';
import { makeProofs, parseAmount, reopenReviewed, reviewWithdrawal as reviewSolana, rows as solanaRows, summary as solanaSummary, solanaMax, solanaShortfall } from '../solana/review.mjs';
import { SERVICE_BUSY, solanaService } from '../solana/client.mjs';
import { solanaWithdrawals } from '../solana/withdraw.mjs';

// Permanent passkey identity, served only from local files. Changing it requires setup again.
const PAGE = 'https://signer.noid-vault.invalid/';
const here = path.dirname(fileURLToPath(import.meta.url));
const assets = new Map([['/', ['index.html', 'text/html']], ['/ui.js', ['ui.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']], ['/passkey.mjs', ['../passkey.mjs', 'text/javascript']]]);
const approvalAssets = new Map([['/', ['confirmation.html', 'text/html']], ['/confirmation.js', ['confirmation.js', 'text/javascript']], ['/confirmation.css', ['confirmation.css', 'text/css']], ['/style.css', ['style.css', 'text/css']], ['/dm-sans.woff2', ['dm-sans.woff2', 'font/woff2']], ['/vault-logo.png', ['vault-logo.png', 'image/png']]]);
assets.set('/dm-sans.woff2', ['dm-sans.woff2', 'font/woff2']);
assets.set('/noid-logo.png', ['noid-logo.png', 'image/png']);
assets.set('/vault-logo.png', ['vault-logo.png', 'image/png']);
assets.set('/proof-knot.webp', ['proof-knot.webp', 'image/webp']);
assets.set('/base-mark.svg', ['base-mark.svg', 'image/svg+xml']);
assets.set('/solana-mark.svg', ['solana-mark.svg', 'image/svg+xml']);
assets.set('/ethereum-mark.svg', ['ethereum-mark.svg', 'image/svg+xml']);
assets.set('/usdc-mark.svg', ['usdc-mark.svg', 'image/svg+xml']);
let approve;
let window, provider, witness, nativeRpc, root, state, reviewed, busy = false;
// The recovery root between the two steps of a first start: code typed, device lock not yet made.
let fresh;
let freshCreated = false, backupSaved = false, createdWallet = false, nativeOwner, holder, holderUrl;
// Release build unless started as a test: built-in mainnet endpoints, vault withdrawals only.
// The packaged test bundle (build-test-windows.mjs) is always a test build.
const TEST = process.env.NOID_TEST_MODE === '1' || app.getName() === 'noid-signer-test';
const packagedRelease = !TEST && app.isPackaged;
const releaseInfo = packagedRelease ? JSON.parse(await fs.readFile(path.join(app.getAppPath(), 'release-info.json'), 'utf8')) : null;
const applicationVersion = versionInfo(app.getVersion(), releaseInfo, packagedRelease);
const baseLabel = TEST ? 'Base mainnet (TEST FORK)' : 'Base mainnet', word = TEST ? 'test ' : '';
app.setPath('userData', process.env.NOID_TEST_USER_DATA || path.join(app.getPath('userData'), TEST ? 'noid-independent-signer-development' : 'noid-vault-signer'));
if (!app.requestSingleInstanceLock()) app.quit();
const history = paymentHistory({ dir: app.getPath('userData') });
const journals = vaultJournals({ dir: app.getPath('userData'), history });
// The recovery root at rest: passkey (release) or app password (development), plus this Windows account.
const store = keystore({ dir: app.getPath('userData'), safeStorage });
const profile = creationProfile({ dir: app.getPath('userData'), safeStorage });
const CONFIRMED = TEST ? 'Withdrawal confirmed on the test fork' : 'Withdrawal confirmed on Base';
const NATIVE_CONFIRMED = TEST ? 'Withdrawal confirmed on the NOID test node' : 'Withdrawal confirmed on NOID, checked on our node and at noidexplorer.org';
// Only synthetic builds omit the public explorer: their transactions do not exist on mainnet.
const nativeWitness = TEST ? undefined : confirmWithExplorer;
// Submitter addresses this signer will sign a fee for. A quote that names any other address is refused.
// The test build reads them from its environment; a release build carries them as built-in constants.
const allowedSubmitters = TEST ? (process.env.NOID_TEST_SUBMITTERS || '').split(',').filter(Boolean) : MAINNET.submitters;
// A release build talks to its built-in withdrawal service, whatever the window or a journal names.
const serviceUrl = endpoint => TEST ? endpoint : MAINNET.submitter;
const service = endpoint => submitterClient(serviceUrl(endpoint), { test: TEST });
// Solana: two providers and the withdrawal service. A release build has its built-in ones and takes
// nothing from the window. The development build gets loopback addresses from its form (connect).
let solana = TEST ? undefined : { rpcs: builtInProviders(), service: solanaService(SOLANA_MAINNET.service) };
// The Solana vault of the open recovery code: public values, made once per unlock.
let identity;
// When the quote of the Solana withdrawal under review was asked for.
let reviewedAt = 0;
// When the Solana withdrawal service last said it was ready. The server allows 6 such questions a
// minute, so a release build asks at most once a minute.
let solanaReady = 0;
function sender(event) {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== PAGE)
    throw Error('Untrusted application request');
}
// Steps the window shows. Base: 1 the NOID proof is made, 2 it is sent, 3 Base confirms.
// Solana: 1 the two NOID proofs are made, 2 they are sent, 3 the recipient is paid, 4 the fee is paid.
function progress(message, step) { if (window && !window.isDestroyed()) window.webContents.send('progress', { message, step }); }
// The proof modules report in their own words. The window names the NOID proof.
const proofProgress = message => progress(message.replace(/\b(?:local |public )?proof\b/, 'NOID proof'), 1);
function buildNativeInWorker(secret, review, ownership = false) {
  progress('Creating the NOID proof locally. This can take several minutes.');
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../native-proof-worker.mjs', import.meta.url));
    worker.once('message', result => { worker.terminate(); result.error ? reject(Error(result.error)) : resolve(result.ok); });
    worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(Error('NOID proof worker stopped')); });
    const copy = new Uint8Array(secret);
    worker.postMessage({ root: copy, review, type: ownership ? 'ownership' : 'payment' }, [copy.buffer]);
  });
}
function nativeConfirmationOptions(envelope) {
  return {
    onProgress: message => progress(message, 3),
    witness: nativeWitness,
    locate: TEST ? undefined : locateWithExplorer,
    archive: TEST ? undefined : archiveWithExplorer,
    evidence: envelope.nativeConfirmation,
    transaction: envelope.journal,
    onEvidence: async evidence => {
      envelope.nativeConfirmation = evidence;
      await journals.write(state.mode, root, envelope);
    },
  };
}
function summary(r) {
  if (r.kind === 'native') return `Network: ${TEST ? 'NOID (TEST NODE)' : 'NOID mainnet'}\nFrom: ${r.owner}\nRecipient: ${r.recipient}\nAmount: ${formatUnits(r.amount, 6)} NOID\nNetwork fee: ${formatUnits(r.fee, 6)} NOID\nConfirmation requirement: ${NATIVE_MAINNET.confirmations} blocks, ${TEST ? 'checked on the NOID test node' : 'checked on our NOID node and at noidexplorer.org'}`;
  if (r.kind === 'gas-transfer') return `Network: ${baseLabel}\nGas account: ${r.account}\nRecipient: ${r.to}\nAmount: ${formatEther(r.value)} ETH\nMaximum execution fee: ${formatEther(r.maxExecutionFeeWei)} ETH\nEstimated data fee: ${formatEther(r.maxL1FeeWei)} ETH\nData fees can change before inclusion.`;
  if (r.kind === 'legacy-gas') return `Network: ${baseLabel}\nLegacy vault: ${r.vault}\nRecipient: ${r.to}\nAmount: ${formatEther(r.amount)} ETH\nExisting gas account: ${r.account}\nMaximum execution fee: ${formatEther(r.maxExecutionFeeWei)} ETH\nEstimated data fee: ${formatEther(r.maxL1FeeWei)} ETH\nData fees can change before inclusion.`;
  if (r.kind === 'legacy-reimbursed') return `Network: ${baseLabel}\nLegacy vault: ${r.vault}\nRecipient: ${r.to}\nRecipient gets: ${formatEther(r.amount)} ETH\nSubmitter: ${r.relayer}\nFixed fee paid from vault ETH after payout: ${formatEther(r.feeWei)} ETH\nCurrent execution allowance: ${formatEther(r.referenceExecutionWei)} ETH\nEstimated Base data fee: ${formatEther(r.referenceDataWei)} ETH\nThe fixed fee may differ from actual network costs. The submitter receives both approvals; the vault can pay the fee only after the payout.\nPayout expiry block: ${r.expiry}\nFee expiry block: ${r.feeExpiry}`;
  const reference = r.referenceExecutionWei != null && r.referenceDataWei != null
    ? `Current execution allowance: ${formatEther(r.referenceExecutionWei)} ETH\nEstimated Base data fee: ${formatEther(r.referenceDataWei)} ETH\n`
    : 'Network reference estimate was unavailable at the original review.\n';
  return `Network: ${baseLabel}\nVault: ${r.vault}\nRecipient: ${r.to}\nAmount: ${formatUnits(r.amount, r.asset === 'ETH' ? 18 : 6)} ${r.asset}\nSubmitter: ${r.relayer}\nFixed submission fee from vault ETH: ${formatEther(r.feeWei)} ETH\n${reference}The fixed fee may differ from actual network costs. Base data fees can change.\nExpiry block: ${r.expiry}`;
}
// What a withdrawal means in plain words: the rows of the review screen, and the same rows
// on top of every confirmation, above the technical details.
async function detail(r) {
  if (r.kind === 'native') {
    const rows = [['From', r.owner], ['To', r.recipient], ['Amount', `${formatUnits(r.amount, 6)} NOID`],
      ['Network fee, paid from this wallet', `${formatUnits(r.fee, 6)} NOID`],
      ['Total leaving the wallet', `${formatUnits(BigInt(r.amount) + BigInt(r.fee), 6)} NOID`]];
    return { rows, text: `${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\nTechnical details\n${summary(r)}` };
  }
  if (r.kind === 'solana') {
    // slotClock never fails: a provider that is down must not stand between the user and Resume.
    const rows = solanaRows(r, await slotClock(solana.rpcs));
    return { rows, text: `${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\nTechnical details\n${solanaSummary(r)}` };
  }
  if (!['reimbursed', 'legacy-reimbursed'].includes(r.kind)) return { rows: [], text: summary(r) };
  // Block time is measured, not assumed.
  const latest = await provider.getBlock('latest'), earlier = await provider.getBlock(latest.number - 3000);
  const minutes = Math.round((latest.timestamp - earlier.timestamp) / 3000 * Number(BigInt(r.expiry) - BigInt(latest.number)) / 60);
  const fee = `${formatEther(r.feeWei)} ETH`;
  const rows = [['From', `${r.mode === 'legacy' ? 'Old vault' : r.mode === 'current' ? 'Previous vault' : 'Vault'} ${r.vault}`], ['To', r.to],
    ['Amount', `${formatUnits(r.amount, r.asset === 'ETH' ? 18 : 6)} ${r.asset}`],
    ['Withdrawal fee, paid from the vault', fee],
    ['Total leaving the vault', r.asset === 'ETH' ? `${formatEther(BigInt(r.amount) + BigInt(r.feeWei))} ETH` : `${formatUnits(r.amount, 6)} USDC and ${fee}`],
    ['Valid for', minutes > 0 ? `about ${minutes} minute${minutes === 1 ? '' : 's'}` : 'the time to send it has passed']];
  // FeeReserveV2 pays the fee first; a recipient that refuses the payment does not get the fee back.
  if (r.mode === 'v2') rows.push(['Note', 'If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault.']);
  return { rows, text: `${rows.map(([label, value]) => `${label}: ${value}`).join('\n')}\n\nTechnical details\n${summary(r)}` };
}
async function confirmation(title, information, button) {
  const text = typeof information === 'string' ? information : information.text;
  const rows = typeof information === 'string' ? [] : information.rows;
  const technical = text.includes('\n\nTechnical details\n') ? text.split('\n\nTechnical details\n').slice(1).join('\n\nTechnical details\n') : text;
  return approve({ title, rows, technical, button });
}
// An approval that ran out while the vault counter never moved can no longer pay anything.
// Both providers must say so, with five minutes of blocks to spare. Then the journal may go.
async function expiredUnused(review) {
  if (!witness) return false;
  const last = BigInt(review.feeExpiry ?? review.expiry) + 1500n;
  for (const rpc of [provider, witness]) {
    const [block, vault] = await Promise.all([rpc.getBlockNumber(), inspectVault(root, rpc, state.mode)]);
    if (BigInt(block) <= last || vault.nonce !== String(review.nonce)) return false;
  }
  return true;
}
const RAN_OUT = 'This withdrawal ran out before it was sent. Nothing left the vault.';
const pending = () => journals.pending(state.mode, root);
function lock() { baseConfirmationMonitor?.stop(); baseConfirmationMonitor = undefined; baseConfirmationTxid = undefined; root?.fill(0); fresh?.fill(0); root = undefined; fresh = undefined; state = undefined; reviewed = undefined; identity = undefined;
  freshCreated = backupSaved = createdWallet = false; nativeOwner = holder = undefined; }
// Confirmation checks use captured session data, never the currently selected vault.
// Network reads run without the operation lock; journal removal briefly takes it.
let baseConfirmationMonitor;
let baseConfirmationTxid;
const BASE_CONFIRMATION_WAIT = 'Waiting for 600 Base confirmations from both providers. Checking automatically; usually about two minutes after inclusion on Base. Network or provider delays can take longer. You can use Solana or NOID meanwhile.';
// The monitor reports only failed checks, so a payment that will never verify no longer looks
// like a normal wait (review CQ-04). Printable text only, kept short.
function checkReason(error) {
  // Provider errors can carry the request URL; it is left out.
  const text = String(error?.message ?? error ?? '').replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '(address hidden)').replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  return text ? ` Reason: ${text}` : '';
}
// FeeReserveV2: the recipient refused the payment. A closed result, checked like a payment.
const PAYOUT_FAILED = 'The recipient did not accept the payment. The withdrawal fee was paid; the amount is still in your vault.';
function watchBaseConfirmations(envelope) {
  baseConfirmationMonitor?.stop();
  const secret = root, primary = provider, secondary = witness, mode = envelope.reviewed.mode;
  const saved = JSON.stringify(envelope);
  const active = () => root === secret && baseConfirmationMonitor === monitor;
  const notify = update => {
    if (active() && window && !window.isDestroyed()) window.webContents.send('base-confirmations', { mode, txid: envelope.txid, ...update });
  };
  let ranOut = false, refused = false;
  const monitor = createBaseConfirmationMonitor({
    check: async () => {
      ranOut = refused = false;
      try {
        const result = await checkBaseConfirmations({ providers: [primary, secondary], reviewed: envelope.reviewed, txid: envelope.txid });
        refused = result.outcome === 'payoutFailed';
        return result;
      }
      catch (error) {
        // Owner decision 17 Nov 2026 (review CQ-04): a saved transaction ID that does not verify
        // may be cleared once both providers show, finalized past expiry + 1500 blocks, that the
        // vault counter never moved. A payment under any other hash would have moved it.
        if (await checkBaseExpiredUnused({ providers: [primary, secondary], reviewed: envelope.reviewed }).catch(() => false)) {
          ranOut = true; return { confirmed: true };
        }
        throw error;
      }
    },
    finalize: async () => {
      if (!active() || busy) return false;
      busy = true;
      try {
        const current = await journals.read(mode, secret);
        if (!active() || JSON.stringify(current) !== saved) throw Error('The saved Base withdrawal changed; recovery record retained');
        // A record cleared because it ran out unused is history status "expired", never "confirmed".
        await journals.remove(mode, secret, ranOut ? { status: 'expired' } : { status: refused ? 'payoutFailed' : 'confirmed', txid: envelope.txid });
        return true;
      } finally { busy = false; }
    },
    onUpdate: update => notify(update.done ? (ranOut ? { done: true, checking: false, message: RAN_OUT, txid: '' }
      : { done: true, checking: false, message: refused ? PAYOUT_FAILED : 'Withdrawal confirmed on Base' }) :
      { checking: monitor.running, message: (monitor.running
        ? 'Base confirmation could not yet be verified. Recovery record retained; checking again automatically.'
        : 'Automatic Base confirmation checks stopped. Recovery record retained; select Resume to continue.') + checkReason(update.error) }),
  });
  baseConfirmationMonitor = monitor;
  baseConfirmationTxid = envelope.txid;
  monitor.start();
  return { awaitingConfirmations: monitor.running, txid: envelope.txid, message: monitor.running ? BASE_CONFIRMATION_WAIT :
    'Automatic Base confirmation checks stopped. Recovery record retained; select Resume to continue.' };
}
function baseMode(mode) { if (!['v2', 'current', 'legacy'].includes(mode)) throw Error('This build opens Base vaults only'); }
function connect(input) {
  const endpoints = sessionEndpoints(TEST, input);
  provider?.destroy();
  witness?.destroy(); witness = undefined;
  provider = connectBase(endpoints.rpc);
  if (endpoints.witness) witness = connectBase(endpoints.witness);
  const nativeUrl = TEST && !input?.nativeRpc ? undefined : nativeEndpoint(input?.nativeRpc, TEST);
  nativeRpc = nativeUrl ? nativeNode(nativeUrl) : undefined;
  holderUrl = holderEndpoint(input?.holder, TEST);
  // Development build: local Solana test addresses from the form, or no Solana in this session.
  if (TEST) solana = input?.solanaRpc ? { rpcs: [solanaRpc(input.solanaRpc, { test: true }), solanaRpc(input.solanaWitness || input.solanaRpc, { test: true })],
    service: solanaService(input.solanaService, { test: true }) } : undefined;
}
async function anvilOnly() {
  if (!TEST) return;
  if (!/anvil/i.test(await provider.send('web3_clientVersion', []))) throw Error('Development build requires Anvil');
  if (witness && !/anvil/i.test(await witness.send('web3_clientVersion', []))) throw Error('Development witness requires Anvil');
}
// What the window gets about the open vault: public values only.
async function view() {
  let waiting = false;
  const unfinished = [];
  const modes = [state.mode, ...['v2', 'current', 'legacy', 'solana', 'native'].filter(mode => mode !== state.mode)];
  for (const mode of modes) {
    try {
      if (mode === state.mode ? !(waiting = await pending()) : !await journals.pending(mode, root)) continue;
      const envelope = await journals.read(mode, root), r = envelope.reviewed;
      const to = r.kind === 'native' ? r.recipient : r.to, asset = r.kind === 'native' ? 'NOID' : r.asset;
      const checking = ['current', 'v2'].includes(mode) && baseConfirmationMonitor?.running === true && baseConfirmationTxid === envelope.txid;
      unfinished.push({ mode, checking, text: to && asset ? `${formatUnits(r.amount, { ETH: 18, SOL: 9 }[asset] ?? 6)} ${asset} to ${to}` : 'A withdrawal is not finished.' });
    } catch (error) {
      // A damaged journal must stay visible without blocking unlock, also for the open vault
      // (review CQ-01). Review, Send and Resume read it again and still fail closed; no record
      // is discarded or overwritten.
      if (mode === state.mode) waiting = true;
      unfinished.push({ mode, text: 'The saved withdrawal could not be read. Select Resume to check it.', problem: true });
    }
  }
  const depositBlocked = createdWallet && state.mode !== 'native' && state.depositAllowed !== true;
  return { ...state, vault: depositBlocked ? null : state.vault, tokenAccount: depositBlocked ? null : state.tokenAccount,
    explorerUrl: depositBlocked ? null : addressExplorer(state),
    depositBlocked, holderRequired: createdWallet, pending: waiting, unfinished };
}
async function localView(mode) {
  let local;
  if (mode === 'native') {
    const owner = (await nativeLocal('inspectSecret', {}, root)).address;
    local = { mode, owner, vault: owner, account: owner, nativeBalance: null };
  } else if (mode === 'solana') {
    identity ??= await deriveVault(root);
    local = { mode, vault: identity.vault, tokenAccount: identity.tokenAccount, mint: SOLANA_MAINNET.mint, sol: null, usdc: null, usdcReady: false, reserve: null };
  } else local = { ...await inspectVaultIdentity(root, mode), eth: null, usdc: null };
  return { ...local, loaded: false, withdrawals: false, notice: 'Balances have not been loaded. Refresh this network when you are ready.' };
}
async function networkView(mode) {
  const local = await localView(mode);
  let depositAllowed = !createdWallet || mode === 'native', holderNotice = '';
  if (!depositAllowed) {
    try { depositAllowed = (await holder('deposit')).allowed === true; }
    catch (error) { holderNotice = `Holder eligibility could not be checked: ${error.message}`; }
  }
  try {
    if (mode === 'native') return await openNative();
    if (mode === 'solana') return { ...await openSolana(), depositAllowed, holderNotice };
    await anvilOnly();
    return { ...await inspectVault(root, provider, mode), depositAllowed, holderNotice };
  } catch (error) {
    return { ...local, depositAllowed, holderNotice, notice: `This network could not be read: ${error.message}. Your wallet is unlocked. You can refresh or choose another network.` };
  }
}
// Unlock is local. No node is contacted until the owner selects or refreshes a network.
async function openBase(candidate, mode, endpoints) {
  try {
    connect(endpoints); root = candidate;
    nativeOwner = (await nativeLocal('inspectSecret', {}, root)).address;
    createdWallet = await profile.read(nativeOwner);
    holder = holderClient({ dir: app.getPath('userData'), safeStorage, owner: nativeOwner, endpoint: holderUrl });
    state = await localView(createdWallet ? 'native' : mode);
    return await view();
  } catch (e) { candidate.fill(0); lock(); throw e; }
}
async function openNative() {
  if (!nativeRpc) throw Error('Development build: enter the local NOID test node first');
  if (TEST && (await nativeRpc('noidTestSandbox'))?.synthetic !== true) throw Error('Synthetic NOID sandbox required');
  const owner = (await nativeLocal('inspectSecret', {}, root)).address;
  const info = await nativeStatus(nativeRpc, owner);
  return { mode: 'native', owner, vault: owner, account: owner,
    nativeBalance: String(info.utxos.reduce((sum, row) => sum + BigInt(row.value), 0n)), withdrawals: true };
}
// The Solana vault of the open recovery code, as the window may see it: public values only.
async function openSolana() {
  if (!solana) throw Error('Development build: enter the local Solana test addresses first');
  identity ??= await deriveVault(root);
  // Balances are for the screen only, so one provider is enough; a review reads both.
  const [first, second] = solana.rpcs;
  const chain = await readVault(first, identity.commitment).catch(() => readVault(second, identity.commitment));
  // Sending needs the withdrawal service. Without it the app still shows balances and the deposit address.
  let crowded = false;
  const answer = !TEST && Date.now() - solanaReady < 60000 ? { ready: true } : await solana.service.availability().catch(error => { crowded = error.message === SERVICE_BUSY; return null; });
  if (answer?.ready && Date.now() - solanaReady >= 60000) solanaReady = Date.now();
  return { mode: 'solana', vault: identity.vault, tokenAccount: chain.tokenAccount, mint: SOLANA_MAINNET.mint, sol: chain.sol, usdc: chain.usdc, usdcReady: chain.usdcReady, reserve: chain.rent, withdrawals: answer?.ready === true,
    notice: answer?.ready ? '' : crowded ? SERVICE_BUSY : answer ? 'The Solana withdrawal service is busy or not ready right now. Try again in a few minutes.' :
      'Solana withdrawals are not available right now: the app cannot reach the withdrawal service. Your balances and deposit address still work.' };
}
// Balances of the open Solana vault from one provider, the second if the first fails. For Max and
// the check before a quote only; a review reads both providers.
const solanaBalances = () => readVault(solana.rpcs[0], identity.commitment).catch(() => readVault(solana.rpcs[1], identity.commitment));
// Each vault has its own authenticated pending withdrawal; switching networks cannot overwrite it.
const solanaFlow = () => solanaWithdrawals({ ...solana, onProgress: progress, pause: TEST ? 300 : 3000, where: TEST ? 'the Solana test chain' : 'Solana',
  journal: { create: envelope => journals.write('solana', root, envelope, { create: true }), remove: outcome => journals.remove('solana', root, outcome) } });
async function solanaProofs(r) {
  progress('Making the two NOID proofs on this computer', 1);
  // The prover keeps this process busy for a moment; let the window show the line first.
  await new Promise(resolve => setTimeout(resolve, 50));
  return makeProofs(root, r);
}
// A reviewed Solana withdrawal: the same two confirmations as on Base, in windows of this process.
async function sendSolana() {
  const r = reviewed; reviewed = undefined;
  if (!await confirmation(`Confirm ${word}withdrawal`, await detail(r), 'Make NOID proofs')) return { message: 'Cancelled' };
  const proofs = await solanaProofs(r);
  if (!await confirmation(`Send ${word}withdrawal now?`, await detail(r), 'Send')) return { message: 'Cancelled before sending' };
  return solanaFlow().send(r, proofs, reviewedAt);
}
async function finishLegacyReimbursed(envelope) {
  if (!witness) throw Error('A second Base RPC is required to check the legacy payout');
  const review = envelope.reviewed;
  let asked = false;
  // A repeat after a lost reply sends the same proofs; the submitter resumes its own job.
  const ask = async () => {
    progress(`Sending the two NOID proofs to the ${word}withdrawal service`, 2);
    const result = await service(review.submitterEndpoint).legacy(legacyForSubmitter(envelope.journal));
    envelope.payoutTxid = result.payout; envelope.feeTxid = result.fee; asked = true;
    await journals.write(state.mode, root, envelope);
  };
  if (!envelope.payoutTxid) await ask();
  for (;;) {
    try {
      await verifyLegacyFinal(provider, witness, envelope.journal.payout.payment, envelope.payoutTxid, envelope.journal.payout.calls.at(-1).data);
      if (envelope.feeTxid) await verifyLegacyFinal(provider, witness, envelope.journal.reimbursement.payment, envelope.feeTxid, envelope.journal.reimbursement.calls.at(-1).data);
      return null;
    } catch (error) {
      if (/not finalized on both RPCs/.test(error.message)) return 'Legacy payout included; waiting for finality.';
      // The stored transaction did not check out. It is only the service's word: ask once more.
      if (asked) throw error;
      if (await expiredUnused(review)) { await journals.remove(state.mode, root); return RAN_OUT; }
      await ask();
    }
  }
}
async function makeReview(input) {
  if (!root || !state) throw Error('Unlock a vault first');
  if (await pending()) throw Error('Resume the existing withdrawal first');
  if (state.loaded === false) throw Error('Refresh this network before reviewing a withdrawal');
  reviewed = undefined;
  if (!TEST && input.kind !== 'vault') throw Error('This build only withdraws from a vault or the native NOID wallet');
  if (state.mode === 'solana') {
    if (input.kind !== 'vault') throw Error('Choose a valid operation');
    // What was typed in the window. The service's quote is checked against it and against two providers.
    const request = { asset: input.asset, recipient: input.recipient, amount: parseAmount(input.asset, input.amount) };
    addressBytes(request.recipient);
    // Before a quote is asked for: the vault must hold the fixed withdrawal fee, and the amount.
    const short = solanaShortfall({ ...await solanaBalances(), asset: request.asset, amount: request.amount });
    if (short) throw Error(short);
    reviewedAt = Date.now();
    const quote = await solana.service.quote({ commitment: identity.commitment, vault: identity.vault, to: request.recipient, asset: request.asset, amount: request.amount });
    reviewed = await reviewSolana({ identity, request, quote, rpcs: solana.rpcs });
    return detail(reviewed);
  }
  if (state.mode === 'native') {
    if (input.kind !== 'vault') throw Error('Select vault withdrawal for NOID');
    if (input.asset !== 'NOID' && !TEST) throw Error('Choose native NOID');
    const amount = parseUnits(input.amount, 6);
    if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('Invalid NOID amount');
    reviewed = { ...await planNative(nativeRpc, root, input.recipient, Number(amount)), kind: 'native', mode: 'native', asset: 'NOID', to: input.recipient, vault: state.owner, account: state.owner };
  } else if (input.kind === 'gas-transfer') {
    reviewed = await reviewGasTransfer(await inspect(root, provider, state.mode), provider, input);
  } else if (input.kind === 'legacy-gas') {
    if (state.mode !== 'legacy') throw Error('Choose the legacy vault first');
    reviewed = { ...await reviewWithdrawal(await inspect(root, provider, state.mode), provider, input), kind: 'legacy-gas' };
  } else if (input.kind === 'vault') {
    if (state.mode === 'legacy' && (!witness || input.asset !== 'ETH')) throw Error('Legacy ETH exit requires a second configured Base RPC');
    const quote = await service(input.submitterEndpoint).quote({ vault: state.vault, asset: input.asset, recipient: input.recipient, amount: input.amount, mode: state.mode });
    checkSubmitter(quote.relayer, allowedSubmitters);
    const args = { ...input, submitter: quote.relayer, feeWei: quote.feeWei, witness };
    // Confirmation returns before balance refresh. Every new Base review therefore
    // reads its own current balance/nonce, including callers outside the wallet UI.
    // Both providers must agree on the vault and its counter (review APP-01).
    const live = await inspectVault(root, provider, state.mode);
    if (witness) sameVault(live, await inspectVault(root, witness, state.mode));
    else if (!TEST) throw Error('A second Base provider is required to review a withdrawal');
    reviewed = { ...await (state.mode === 'legacy' ? reviewLegacyReimbursed(live, provider, args) : reviewReimbursed(live, provider, args)), submitterEndpoint: serviceUrl(input.submitterEndpoint) };
  } else throw Error('Choose a valid operation');
  return detail(reviewed);
}
// Max on the Send tab: the most the open vault can send now. It only fills the amount field;
// Review then checks everything again, with a fresh quote on Base.
async function maxAmount(asset, submitterEndpoint) {
  if (!root || !state) throw Error('Unlock a vault first');
  if (state.loaded === false) throw Error('Refresh this network before using Max');
  if (state.mode === 'native') {
    if (asset !== 'NOID') throw Error('Choose native NOID');
    return formatUnits((await nativeMax(nativeRpc, root)).amount, 6);
  }
  if (state.mode === 'solana') return solanaMax({ ...await solanaBalances(), asset });
  // Base ETH: the withdrawal fee comes from the same service quote and submitter check as a review.
  let fee = 0n;
  if (asset === 'ETH') {
    try {
      const quote = await service(submitterEndpoint).quote({ vault: state.vault, asset, mode: state.mode });
      checkSubmitter(quote.relayer, allowedSubmitters);
      if (!/^[1-9][0-9]*$/.test(quote.feeWei)) throw Error('Invalid quoted submission fee');
      fee = quote.feeWei;
    } catch (error) { throw Error(`The withdrawal fee could not be read, so Max cannot fill in an amount. ${error.message}`); }
  }
  const live = await inspectVault(root, provider, state.mode);
  return baseMax({ asset, eth: live.eth, usdc: live.usdc, fee });
}
function handle(name, fn) {
  ipcMain.handle(name, async (event, ...args) => {
    sender(event);
    if (busy) throw Error('An operation is already running');
    busy = true;
    try { return await fn(...args); } finally { busy = false; }
  });
}
app.whenReady().then(async () => {
  protocol.handle('https', async request => {
    const url = new URL(request.url);
    const table = url.origin === new URL(PAGE).origin ? assets : url.origin === new URL(APPROVAL_PAGE).origin ? approvalAssets : undefined;
    const entry = table && !url.username && !url.password && !url.search && !url.hash && request.method === 'GET' && table.get(url.pathname);
    if (!entry) return new Response('Not found', { status: 404 });
    return new Response(await fs.readFile(path.join(here, entry[0])), { headers: { 'Content-Type': entry[1], 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'none'; img-src 'self'; font-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'", 'X-Content-Type-Options': 'nosniff' } });
  });
  session.defaultSession.setPermissionRequestHandler((_web, _permission, callback) => callback(false));
  // A release build has no developer tools and no menu that could open them.
  if (!TEST) Menu.setApplicationMenu(null);
  window = new BrowserWindow({ width: 880, height: 820, minWidth: 360, minHeight: 480, icon: path.join(here, 'vault-logo.ico'), webPreferences: { preload: path.join(here, 'preload.cjs'), devTools: TEST, contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true } });
  approve = createConfirmations(() => window, TEST);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('closed', () => { lock(); provider?.destroy(); witness?.destroy(); });
  // First start, step 1: the recovery code is typed once. It stays in this process only.
  handle('setup-code', async code => {
    lock(); store.protect();
    if (await store.exists()) throw Error('A recovery code is already stored on this computer');
    await profile.clear();
    fresh = await restore(code);
    // A pasted recovery code should not stay on the clipboard.
    if ((await clipboard.readText()).trim().toUpperCase() === String(code).trim().toUpperCase()) clipboard.clear();
  });
  handle('create-wallet', async () => {
    lock(); store.protect();
    if (await store.exists()) throw Error('A recovery code is already stored on this computer');
    await profile.clear();
    fresh = randomBytes(32); freshCreated = true;
    return { code: await backup(fresh), owner: (await nativeLocal('inspectSecret', {}, fresh)).address };
  });
  handle('backup-saved', async confirmed => {
    if (!fresh || !freshCreated || confirmed !== true) throw Error('Save the recovery code and confirm before continuing');
    backupSaved = true;
  });
  async function beforeStore() {
    if (freshCreated) {
      if (!backupSaved) throw Error('Save the recovery code and confirm before continuing');
      await profile.create((await nativeLocal('inspectSecret', {}, fresh)).address);
    }
  }
  // First start, step 2: store it under a new app password, then open the vault.
  handle('setup', async (password, mode, endpoints) => {
    if (!TEST) throw Error('Not available in this build');
    baseMode(mode);
    if (!fresh) throw Error('Enter your recovery code first');
    await beforeStore();
    await store.save(fresh, password);
    const candidate = fresh; fresh = undefined;
    return openBase(candidate, mode, endpoints);
  });
  // Later starts: the app password opens the stored recovery code.
  handle('open', async (password, mode, endpoints) => {
    if (!TEST) throw Error('Not available in this build');
    lock(); baseMode(mode);
    return openBase(await store.unlock(password), mode, endpoints);
  });
  // A passkey's PRF seals the root. Only its public credential and salt go back to the window.
  handle('setup-passkey', async (passkey, mode, endpoints) => {
    try {
      baseMode(mode);
      if (!fresh) throw Error('Enter your recovery code first');
      await beforeStore();
      await store.savePasskey(fresh, passkey);
    } finally { if (passkey?.prf instanceof Uint8Array) passkey.prf.fill(0); }
    const candidate = fresh; fresh = undefined;
    return openBase(candidate, mode, endpoints);
  });
  handle('passkey', () => store.passkey());
  handle('open-passkey', async (prf, mode, endpoints) => {
    lock();
    let candidate;
    try { baseMode(mode); candidate = await store.unlockPasskey(prf); }
    finally { if (prf instanceof Uint8Array) prf.fill(0); }
    return openBase(candidate, mode, endpoints);
  });
  // Another vault of the same recovery code (Base, old Base, Solana), or the same one again for fresh balances.
  handle('vault', async mode => {
    if (!root || !state) throw Error('Unlock a vault first');
    reviewed = undefined;
    const previous = state;
    try {
      if (!['v2', 'current', 'legacy', 'solana', 'native'].includes(mode)) throw Error('Choose a supported wallet');
      state = await networkView(mode);
      return await view();
    } catch (error) { state = previous; throw error; }
  });
  handle('lock', async () => { lock(); });
  handle('forget', async () => {
    if (!await confirmation('Is your recovery code backed up?', 'Before continuing, make sure your recovery code is saved somewhere safe outside this app. If you have not backed it up, choose Cancel.\n\nThis removes the stored recovery code from this computer. You will need your original recovery code to access this wallet here again. Without a backup, you may lose access to your funds.\n\nYour vault and funds stay on-chain. Unfinished withdrawal records are kept.', 'I have a backup — forget device')) return false;
    lock(); await store.forget(); await profile.clear();
    return true;
  });
  // The main process copies its own value; the window cannot put other text on the clipboard.
  handle('copy-address', async () => {
    if (!state) throw Error('Unlock a vault first');
    // The previous Base vault (FeeReserve v1) is for taking funds out only.
    if (state.mode === 'current') throw Error('Do not send new funds to the previous Base vault. Use your Base vault.');
    if (createdWallet && state.mode !== 'native' && (await holder('deposit')).allowed !== true) throw Error('Link a wallet holding at least 10 NOID before receiving into this vault');
    await clipboard.writeText(state.vault);
  });
  handle('holder', async (action, input = {}) => {
    if (!root || !holder || !createdWallet) throw Error('Create and unlock the wallet first');
    if (!['pending', 'start', 'verify', 'create', 'deposit'].includes(action)) throw Error('Invalid holder action');
    const data = action === 'start' ? { owner: input.owner, destination: input.destination } : action === 'verify' ? { txid: input.txid } : {};
    return holder(action, data);
  });
  handle('holder-native', async () => {
    if (!root || !holder || !createdWallet || !nativeRpc) throw Error('Create and unlock the NOID wallet first');
    const info = await nativeStatus(nativeRpc, nativeOwner);
    if (info.utxos.reduce((sum, row) => sum + BigInt(row.value), 0n) < 10000000n) throw Error('This NOID wallet must hold at least 10 NOID to verify holder eligibility');
    const { anchor } = await holder('native-challenge', { owner: nativeOwner });
    if (typeof anchor !== 'string' || !/^[0-9a-f]{64}$/.test(anchor)) throw Error('Invalid ownership challenge');
    let renewFailure;
    const timer = setInterval(() => { void holder('native-challenge-renew', { anchor }).catch(error => { renewFailure = error; }); }, 30000);
    try {
      progress('Proving NOID wallet ownership locally. No payment will be sent.');
      const proof = await buildNativeInWorker(root, { owner: nativeOwner, anchor, height: info.height }, true);
      if (renewFailure) await holder('native-challenge-renew', { anchor });
      await holder('native-link', { intentHex: proof.intentHex });
      return holder('create');
    } finally { clearInterval(timer); }
  });
  // Development build only: a recovery code typed at every start, never stored.
  handle('unlock', async (code, rpc, mode, nativeEndpoint, witnessEndpoint) => {
    if (!TEST) throw Error('Not available in this build');
    lock();
    connect({ rpc, witness: witnessEndpoint }); await anvilOnly();
    const candidate = await restore(code);
    try {
      if (mode === 'native') {
        const nativeUrl = new URL(nativeEndpoint);
        if (nativeUrl.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(nativeUrl.hostname)) throw Error('Development build requires a local synthetic NOID node');
        nativeRpc = nativeNode(nativeEndpoint);
        if ((await nativeRpc('noidTestSandbox'))?.synthetic !== true) throw Error('Synthetic NOID sandbox required');
        const owner = (await nativeLocal('inspectSecret', {}, candidate)).address;
        const info = await nativeStatus(nativeRpc, owner);
        state = { mode, owner, vault: owner, account: owner, nativeBalance: String(info.utxos.reduce((sum, row) => sum + BigInt(row.value), 0n)) };
      } else { nativeRpc = undefined; state = await inspectVault(candidate, provider, mode); }
      root = candidate;
    }
    catch (e) { candidate.fill(0); throw e; }
    return view();
  });
  handle('mode', async () => {
    const stored = await store.exists();
    let kind = null, problem;
    try { kind = await store.kind(); } catch (error) { problem = error.message; }
    if (!TEST && kind === 'password') problem = 'This computer still uses the old app password. Choose "Forget this device" and enter your recovery code again to switch to a passkey.';
    return { test: TEST, stored, kind, problem, versionInfo: applicationVersion };
  });
  handle('review', makeReview);
  handle('max', maxAmount);
  handle('pending', async () => Boolean(root) && await pending());
  handle('wallet-status', async () => { if (!root || !state) throw Error('Unlock a vault first'); return view(); });
  handle('history', async () => {
    if (!root || !state) throw Error('Unlock a vault first');
    // Repair the summary after a crash between durable journal and history writes.
    if (await journals.pending(state.mode, root)) await history.record(state.mode, root, await journals.read(state.mode, root));
    return history.list(root, state.mode, state.vault);
  });
  handle('copy-history-tx', async id => {
    if (!root || !state) throw Error('Unlock a vault first');
    const record = (await history.list(root, state.mode, state.vault)).find(item => item.id === id);
    if (!record?.txid) throw Error('No transaction ID is available for this payment');
    clipboard.writeText(record.txid);
  });
  handle('history-stages', async id => {
    if (!root || !state) throw Error('Unlock a vault first');
    const secret = root, selected = state;
    const record = (await history.list(secret, selected.mode, selected.vault)).find(row => row.id === id && row.direction !== 'incoming');
    if (!['current', 'v2'].includes(selected.mode) || !record?.txid) throw Error('No Base withdrawal is available');
    const saved = baseStageHashes(record.transactions, record.txid);
    if (saved.length) return saved;
    const transactions = await service().stages(record.vault, record.txid);
    if (root !== secret || state !== selected) throw Error('Wallet changed while loading transaction details');
    return history.attachStages(secret, selected.mode, selected.vault, record.id, transactions);
  });
  handle('open-history-stage', async (id, index) => {
    if (!root || !state) throw Error('Unlock a vault first');
    const record = (await history.list(root, state.mode, state.vault)).find(row => row.id === id && row.direction !== 'incoming');
    if (!['current', 'v2'].includes(state.mode) || !record || !Number.isInteger(index)) throw Error('No Base withdrawal is available');
    const transactions = baseStageHashes(record.transactions, record.txid);
    const hash = index === -1 ? record.txid : transactions[index];
    await shell.openExternal(baseTransactionExplorer(hash));
  });
  handle('sync-deposits', async () => {
    if (!root || !state) throw Error('Unlock a vault first');
    if (createdWallet && state.mode !== 'native' && state.depositAllowed !== true) throw Error('No wallet address is available');
    if (TEST) return { message: 'Deposit tracking is unavailable in synthetic test builds.' };
    const secret = root, selected = state;
    const entries = await history.list(secret, selected.mode, selected.vault);
    const after = entries.reduce((latest, row) => row.direction === 'incoming' ? Math.max(latest, row.sequence) : latest, 0);
    const page = await fetchIncoming(selected, after);
    if (root !== secret || state !== selected) throw Error('Wallet changed while loading deposit history');
    await history.importIncoming(secret, selected.mode, selected.vault, page.entries);
    return { message: page.message };
  });
  handle('open-address-explorer', async () => {
    if (!root || !state) throw Error('Unlock a vault first');
    if (createdWallet && state.mode !== 'native' && state.depositAllowed !== true) throw Error('No wallet address is available');
    await shell.openExternal(addressExplorer(state));
  });
  handle('existing-gas', async () => {
    if (!TEST) throw Error('Not available in this build');
    if (!root || !state || ['native', 'solana'].includes(state.mode)) throw Error('Unlock a Base vault first');
    const existing = await inspect(root, provider, state.mode);
    return { address: existing.account, balance: existing.gas };
  });
  handle('review-request', async (text, submitterEndpoint) => {
    reviewed = undefined;
    if (!TEST) throw Error('Not available in this build');
    const request = parseSignerRequest(text);
    if (!state || request.vault !== state.mode) throw Error('Request does not match the unlocked wallet');
    return makeReview({ kind: request.operation, asset: request.asset, recipient: request.recipient, amount: request.amount, submitterEndpoint });
  });
  handle('execute', async () => {
    if (!root || !reviewed) throw Error('Review the withdrawal first');
    if (await pending()) throw Error('Resume the existing withdrawal first');
    if (reviewed.kind === 'solana') return sendSolana();
    if (!await confirmation(`Confirm ${word}withdrawal`, await detail(reviewed), 'Make NOID proof')) { reviewed = undefined; return { message: 'Cancelled' }; }
    progress('Making the NOID proof on this computer. This takes a few minutes.', 1);
    const journal = reviewed.kind === 'native' ? await buildNativeInWorker(root, reviewed) : reviewed.kind === 'gas-transfer' ? await prepareGasTransfer(root, provider, reviewed) :
      reviewed.kind === 'legacy-reimbursed' ? await prepareLegacyReimbursed(root, provider, reviewed, { onProgress: proofProgress }) :
      reviewed.kind === 'legacy-gas' ? await prepareWithdrawal(root, provider, reviewed, { onProgress: proofProgress }) :
      await prepareReimbursed(root, provider, reviewed, { onProgress: proofProgress });
    if (!await confirmation(`Send ${word}withdrawal now?`, await detail(reviewed), 'Send')) { reviewed = undefined; return { message: 'Cancelled before sending' }; }
    const envelope = { reviewed, journal };
    await journals.write(state.mode, root, envelope, { create: true });
    if (reviewed.kind === 'native') {
      progress('Sending the signed NOID payment', 2);
      await submitNative(nativeRpc, reviewed, journal);
      progress(`Checking ${NATIVE_MAINNET.confirmations} NOID confirmations`, 3);
      await waitForNativeConfirmation(nativeRpc, reviewed, journal.txid, nativeConfirmationOptions(envelope));
    } else if (reviewed.kind === 'legacy-reimbursed') {
      const waiting = await finishLegacyReimbursed(envelope); if (waiting) return { message: waiting };
    } else if (reviewed.kind === 'gas-transfer') await submitBaseGasTransfer(journal, provider, async updated => { envelope.journal = updated; await journals.write(state.mode, root, envelope); });
    else if (reviewed.kind === 'legacy-gas') {
      await submitBaseGasJournal(journal, provider, async updated => { envelope.journal = updated; await journals.write(state.mode, root, envelope); }, (n, total) => progress(`Confirmed ${n} of ${total} transactions`));
      await verifyWithdrawalOutcome(provider, reviewed, journal);
    }
    else {
      progress(`Sending the NOID proof to the ${word}withdrawal service`, 2);
      Object.assign(envelope, await service(reviewed.submitterEndpoint).submitDetails(journal));
      await journals.write(state.mode, root, envelope);
      reviewed = undefined;
      return watchBaseConfirmations(envelope);
    }
    if (['gas-transfer', 'legacy-gas'].includes(reviewed.kind)) await checkBaseWitness(provider, witness, reviewed, journal);
    await journals.remove(state.mode, root, { status: 'confirmed', txid: envelope.txid ?? envelope.payoutTxid ?? envelope.journal?.txid }); reviewed = undefined;
    // Return the verified receipt before the renderer's independent balance refresh.
    // A balance outage must not turn a completed, journal-cleared payment into an error.
    return { message: state.mode === 'native' ? NATIVE_CONFIRMED : CONFIRMED, txid: envelope.txid ?? envelope.payoutTxid ?? envelope.journal?.txid, done: true };
  });
  handle('resume', async () => {
    if (!root) throw Error('Unlock the vault first');
    const envelope = await journals.read(state.mode, root);
    // A Solana journal is resumed with the Solana vault open and by the Solana steps only; a Base
    // journal never is. reopenReviewed checks the saved review again before anything is done with it.
    const solanaJournal = envelope.reviewed?.kind === 'solana';
    if (solanaJournal !== (state.mode === 'solana')) throw Error('Journal belongs to another vault');
    if (solanaJournal) {
      const r = reopenReviewed(envelope.reviewed, identity);
      if (!await confirmation(`Resume ${word}withdrawal?`, await detail(r), 'Resume')) return { message: 'Cancelled' };
      return solanaFlow().resume(r, () => solanaProofs(r));
    }
    if (envelope.reviewed.vault !== state.vault) throw Error('Journal belongs to another vault');
    if (['gas-transfer', 'legacy-gas'].includes(envelope.reviewed.kind) && envelope.reviewed.account !== (await inspect(root, provider, state.mode)).account)
      throw Error('Journal belongs to another gas account');
    if (envelope.reviewed.kind === 'native' && envelope.reviewed.account !== state.account) throw Error('Journal belongs to another wallet');
    if (['reimbursed', 'legacy-reimbursed'].includes(envelope.reviewed.kind)) checkSubmitter(envelope.reviewed.relayer, allowedSubmitters);
    if (!await confirmation(`Resume ${word}withdrawal?`, await detail(envelope.reviewed), 'Resume')) return { message: 'Cancelled' };
    progress('Checking the unfinished withdrawal', 2);
    if (envelope.reviewed.kind === 'native') {
      if (!await verifyNativeConfirmation(nativeRpc, envelope.reviewed, envelope.journal.txid, { ...nativeConfirmationOptions(envelope), explain: true })) {
        const recovery = await nativeResumeState(nativeRpc, envelope.reviewed, envelope.journal.txid);
        if (recovery === 'retryable') await submitNative(nativeRpc, envelope.reviewed, envelope.journal);
        else if (!['included', 'pending'].includes(recovery))
          throw Error('The saved NOID payment could not be verified and its original inputs are no longer available unchanged. Recovery record retained; no payment was resent.');
      }
      await waitForNativeConfirmation(nativeRpc, envelope.reviewed, envelope.journal.txid, nativeConfirmationOptions(envelope));
    } else if (envelope.reviewed.kind === 'legacy-reimbursed') {
      const waiting = await finishLegacyReimbursed(envelope); if (waiting) return { message: waiting };
    } else if (envelope.reviewed.kind === 'gas-transfer') await submitBaseGasTransfer(envelope.journal, provider, async updated => { envelope.journal = updated; await journals.write(state.mode, root, envelope); });
    else if (envelope.reviewed.kind === 'legacy-gas') {
      await submitBaseGasJournal(envelope.journal, provider, async updated => { envelope.journal = updated; await journals.write(state.mode, root, envelope); }, (n, total) => progress(`Confirmed ${n} of ${total} transactions`));
      await verifyWithdrawalOutcome(provider, envelope.reviewed, envelope.journal);
    }
    else if (envelope.reviewed.kind === 'reimbursed') {
      // A known transaction may be included but below 600 confirmations, or temporarily absent
      // during a reorg/outage. Read-only confirmation checks must never resubmit it or
      // discard its journal through the unused-expiry path.
      if (!envelope.txid) {
        if (await checkBaseExpiredUnused({ providers: [provider, witness], reviewed: envelope.reviewed })) {
          await journals.remove(state.mode, root, { status: 'expired' }); return { message: RAN_OUT };
        }
        Object.assign(envelope, await service(envelope.reviewed.submitterEndpoint).submitDetails(envelope.journal));
        await journals.write(state.mode, root, envelope);
      }
      return watchBaseConfirmations(envelope);
    } else {
      throw Error('This earlier test journal requires the earlier test build');
    }
    if (['gas-transfer', 'legacy-gas'].includes(envelope.reviewed.kind)) await checkBaseWitness(provider, witness, envelope.reviewed, envelope.journal);
    await journals.remove(state.mode, root, { status: 'confirmed', txid: envelope.txid ?? envelope.payoutTxid ?? envelope.journal?.txid });
    return { message: state.mode === 'native' ? NATIVE_CONFIRMED : CONFIRMED, txid: envelope.txid ?? envelope.payoutTxid ?? envelope.journal?.txid, done: true };
  });
  await window.loadURL(PAGE);
});
app.on('window-all-closed', () => app.quit());
