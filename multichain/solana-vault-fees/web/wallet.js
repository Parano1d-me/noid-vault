import {solanaScreens} from './sol-fee-ui.js';
import {gasKey as solGasKey} from './sol-stream.mjs';
import holderPolicy from './holder-policy.json';
import QRCode from 'qrcode';
import { Buffer } from 'buffer';
import { PublicKey } from '@solana/web3.js';
import { Contract, JsonRpcProvider, formatUnits, parseUnits, hexlify, getAddress, ZeroAddress } from 'ethers';
import { backup, restore, enroll, unlock, hasDevice } from './device.js';
import { solanaAuthorityDomain, solanaIntent } from '../src/solana-intent.mjs';
import { baseMainnet, baseReserve } from './base-config.mjs';
import { authorityDomain } from '../src/intent.mjs';
import { feeDigest as signedFeeDigest, FEE_V3 } from '../src/fee-intent.mjs';
// This code only knows the FeeReserve (v1) vault: its NOID proofs sign the v3 domain.
const feeDigest = fields => signedFeeDigest({ ...fields, domain: FEE_V3 });
import { verifyBaseReceipt } from './base-receipt.mjs';
import { baseGasAccount } from './base-gas-account.mjs';
import { prepareBaseUserWithdrawal } from './base-user-withdrawal.mjs';
import { submitBaseGasJournal } from './base-gas-submit.mjs';
import { signBaseGasTransfer, submitBaseGasTransfer } from './base-gas-transfer.mjs';
import { legacyBaseDomain, legacyBaseAddress, legacyBaseDigest, legacyVaultInterface, signLegacyBaseExit } from './base-legacy.mjs';
globalThis.Buffer ??= Buffer;
const genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const program = 'DrLK9cVnzRnPLSZDS3ecRkzdiTJ5o9Wh6Lrw2fMqTHXg';
const sponsor = 'AC3iNkQjq1GnNTjsBqNpkRoWJdiSBKeVjBt6saDBvxVi';
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const parameters = '0xa692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e';
const selected = new URL(location.href).searchParams.get('network');
const retired = !!selected && !['base-mainnet','solana-mainnet'].includes(selected);
const isBase = selected !== 'solana-mainnet';
const base = baseMainnet;
const baseProvider = new JsonRpcProvider('https://mainnet.base.org', 8453, { batchMaxCount: 1 });
const baseChecker = new Contract(base.verifier, __BASE_VERIFIER_ABI__, baseProvider);
const chain = isBase ? 'base-mainnet' : 'solana-mainnet';
const native = isBase ? 'ETH' : 'SOL';
const networkName = isBase ? 'Base mainnet' : 'Solana mainnet';
const domain = (isBase ? authorityDomain(base.chainId) : solanaAuthorityDomain(genesis)).slice(2);
const device = 'noid.devnet.v2.device'; // Preserve existing passkeys on this origin.
const prefix = 'noid.' + chain + '.v2.';
const decimals = { SOL: 9, ETH: 18, USDC: 6, NOID: 6 };
let solReady = false;
let availabilityText = 'Checking deployment';
const $ = (id) => document.getElementById(id),
  sheet = $('sheet'),
  body = $('sheet-body');
const read = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(prefix + key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const store = (key, val) => localStorage.setItem(prefix + key, JSON.stringify(val));
$('asset-caption').textContent = 'Choose an asset to open its wallet or vault.';
$('footer-network').textContent = networkName;
$('asset-kind').textContent = 'Real assets';
let gasAddress,
  legacyHistoryVault,
  legacyHistoryError = false,
  current,
  state,
  pending = read('pending', null),
  activity = read('activity', []),
  busy = false,
  monitoring = false,
  timer;
let gasOverview = {status:'idle', balance:null, updated:0}, gasOverviewRequest = 0;
let solMigrationState=null,solMigrationError=false;
const migrationPanel=node('section',undefined,'panel');
migrationPanel.hidden=true;
$('asset-list').closest('section').before(migrationPanel);
function paintSolMigration(){
  migrationPanel.replaceChildren();migrationPanel.hidden=isBase||!current;
  if(migrationPanel.hidden)return;
  const inner=node('div',undefined,'empty');migrationPanel.append(inner);
  if(solMigrationError){
    inner.append(node('p','Your original Solana vault could not be checked. Its funds have not moved.'));
    button(inner,'Retry original vault balance','outline',()=>action(refresh));return;
  }
  const old=solMigrationState?.old;
  if(!old){inner.append(node('p','Checking your original Solana vault...'));return;}
  const pendingUpgrade=read('solMigration',null),oldPending=read('solStream',null);
  const funded=BigInt(old.balances.SOL)>0n||BigInt(old.balances.USDC)>0n;
  inner.append(node('strong',funded?'Funds remain in your original Solana vault':'Original Solana vault'));
  if(funded)inner.append(node('p',amount(old.balances.SOL,'SOL')+' SOL and '+amount(old.balances.USDC,'USDC')+' USDC. Move them to pay future fees from one vault.'));
  else inner.append(node('p','Your original address and any old gas-account funds remain accessible.'));
  button(inner,pendingUpgrade?'Resume migration':oldPending?'Resume previous withdrawal':funded?'Review vault upgrade':'Original vault details','outline',()=>action(()=>solScreens.migrate()));
}
const amount = (n, a) => formatUnits(n, decimals[a]).replace(/\.0$/, '');
const short = (s) => s.slice(0, 6) + '…' + s.slice(-5);
const duration = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};
function node(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
const paths = {
  grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  key: 'M14 6a5 5 0 1 0-3 8l7 7 3-3-2-2-2 1-3-3',
  back: 'M10 5l-7 7 7 7M3 12h17',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 6v6l4 2',
  copy: 'M8 8h12v13H8z M16 8V3H3v13h5',
  refresh: 'M20 4v5h-5M4 20v-5h5M5 8a8 8 0 0 1 14-2l1 3M4 15l2 3a8 8 0 0 0 13-2',
  shield: 'M12 2l8 3v5c0 6-4 10-8 12-4-2-8-6-8-12V5z M8 12l3 3 5-6',
  bolt: 'M13 2L4 14h7l-1 8 10-13h-7z',
};
function icon(key) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('class', 'icon');
  const p = document.createElementNS(el.namespaceURI, 'path');
  p.setAttribute('d', paths[key]);
  el.append(p);
  return el;
}
document.querySelectorAll('[data-icon]').forEach((e) => e.replaceWith(icon(e.dataset.icon)));
function nav() {
  document.querySelectorAll('[data-nav]').forEach((e) => {
    const active = e.dataset.nav === (location.hash === '#activity' ? 'activity' : 'overview');
    e.classList.toggle('selected', active);
    if (active) e.setAttribute('aria-current', 'page');
    else e.removeAttribute('aria-current');
  });
}
nav();
addEventListener('hashchange', nav);
function message(text, error = false) {
  const t = sheet.open ? $('sheet-error') : $('feedback');
  t.hidden = !text;
  t.textContent = text;
  t.classList.toggle('error', error);
}
const chainLogos = {'base-mainnet':'base-mark.png','solana-mainnet':'solana-mark.svg',noid:'noid-logo.png'};
function assetNetworkLabel(network, text) {
  const label = node('small',text,'asset-network');
  const mark = node('img');
  mark.src = chainLogos[network];
  mark.alt = '';
  label.prepend(mark);
  return label;
}
function dialog(title, network) {
  const heading = $('sheet-title');
  heading.textContent = title;
  if (chainLogos[network]) {
    const mark = node('img',undefined,'dialog-chain-logo');
    mark.src = chainLogos[network];
    mark.alt = '';
    heading.prepend(mark);
  }
  body.replaceChildren();
  $('sheet-error').hidden = true;
  if (!sheet.open) sheet.showModal();
}
function close() {
  if (sheet.open) sheet.close();
  body.replaceChildren();
}
$('dismiss').onclick = () => {
  if (!busy) close();
};
sheet.addEventListener('cancel', (e) => {
  if (busy) e.preventDefault();
});
function paint() {
  document
    .querySelectorAll('#main-action,#second-action,#address,#refresh,[data-action],#sheet-body button')
    .forEach((b) => {
      const fieldId = b.dataset.requiresInput;
      b.disabled = busy || !!pending || (retired && b.dataset.action === 'recovery') || (!!fieldId && !$(fieldId).value.trim());
    });
}
async function action(f) {
  if (busy || pending) return;
  busy = true;
  message('');
  paint();
  try {
    await f();
  } catch (e) {
    message(
      e.name === 'NotAllowedError'
        ? 'Passkey approval was cancelled or unavailable. Try again on your device.'
        : e.message,
      true,
    );
  } finally {
    busy = false;
    paint();
  }
}
function p(s) {
  body.append(node('p', s));
}
function code(s) {
  body.append(node('div', s, 'code'));
}
function field(label, tag = 'input') {
  const box = node('label', label),
    input = node(tag);
  input.id = 'field-' + body.querySelectorAll('label').length;
  box.htmlFor = input.id;
  input.autocomplete = 'off';
  input.spellcheck = false;
  body.append(box, input);
  return input;
}
function buttons() {
  const d = node('div', undefined, 'actions');
  body.append(d);
  return d;
}
function button(parent, text, cls, fn) {
  const b = node('button', text, cls);
  b.type = 'button';
  b.onclick = fn;
  parent.append(b);
  return b;
}
function details(pairs) {
  const dl = node('dl', undefined, 'details');
  for (const [k, v] of pairs) dl.append(node('dt', k), node('dd', v));
  body.append(dl);
}
async function copy(s) {
  try {
    await navigator.clipboard.writeText(s);
    message('Copied to clipboard.');
  } catch {
    message('Select the displayed address or code to copy it.');
  }
}
function paintGasOverview() {
  if (!isBase) {
    $('gas-card-title').textContent = 'Withdrawals';
    $('gas-card-balance').textContent = 'One vault';
    $('gas-card-hint').textContent = 'Your SOL pays withdrawal fees directly from this vault. Review the fee before you approve.';
    for (const id of ['gas-card-funding','gas-card-actions','gas-card-refresh']) $(id).hidden = true;
    return;
  }
  const available = Boolean(current && gasAddress);
  $('gas-card-title').textContent = isBase ? 'Base gas account' : 'Solana gas account';
  $('gas-card-withdraw').textContent = 'Withdraw ' + native;
  $('gas-card-funding').hidden = !available;
  $('gas-card-actions').hidden = !available;
  $('gas-card-refresh').hidden = !available;
  if (!available) {
    $('gas-card-balance').textContent = hasDevice(device) ? 'Unlock to view' : 'Open a vault';
    $('gas-card-hint').textContent = 'Your gas account pays ' + networkName + ' fees.';
  } else {
    $('gas-card-address').textContent = gasAddress;
    if (gasOverview.status === 'error') {
      $('gas-card-balance').textContent = 'Balance unavailable';
      $('gas-card-hint').textContent = 'Refresh to try again. You can still copy the funding address.';
    } else if (gasOverview.balance == null) {
      $('gas-card-balance').textContent = 'Checking balance…';
      $('gas-card-hint').textContent = 'Your gas account pays ' + networkName + ' fees.';
    } else {
      $('gas-card-balance').textContent = amount(gasOverview.balance, native) + ' ' + native;
      $('gas-card-hint').textContent = gasOverview.status === 'loading'
        ? 'Updating your gas balance...'
        : native + ' available for network fees.';
    }
  }
}
async function refreshGasOverview() {
  if (!isBase) { paintGasOverview(); return; }
  if (!current || !gasAddress) return;
  const address = gasAddress, vault = current.vault, request = ++gasOverviewRequest;
  gasOverview.status = 'loading';
  paintGasOverview();
  try {
    const balance = BigInt(isBase ? await baseProvider.send('eth_getBalance', [address, 'latest']) : (await solScreens.rpc('getBalance',[address,{commitment:'confirmed'}])).value);
    if (request !== gasOverviewRequest || address !== gasAddress || vault !== current?.vault) return;
    gasOverview = {status:'ready', balance, updated:Date.now()};
  } catch {
    if (request !== gasOverviewRequest || address !== gasAddress || vault !== current?.vault) return;
    gasOverview = {status:'error', balance:null, updated:Date.now()};
  }
  paintGasOverview();
}
$('gas-card-refresh').onclick = () => void refreshGasOverview();
$('gas-card-copy').onclick = () => { if (gasAddress) void copy(gasAddress); };
$('gas-card-withdraw').onclick = () => action(() => {
  if (read('userGasJournal', null) || read('legacyGasJournal', null)) return withdraw();
  return isBase ? withdrawGasAccount() : solScreens.withdrawGas();
});
function coin(a) {
  const e = node('span', a === 'USDC' ? '$' : a === 'ETH' ? 'Ξ' : undefined, 'coin ' + a.toLowerCase());
  e.setAttribute('aria-hidden', 'true');
  if (a === 'SOL') e.append(node('i'));
  return e;
}
const verifiedBaseReceipts = new Set();
function proofHashes(r) {
  const hashes = r?.proofTransactions;
  return isBase && r?.mode === 'withdraw' && r.chain === chain && verifiedBaseReceipts.has(r.signature) && r.canonical !== false &&
    Array.isArray(hashes) && hashes.length > 0 && hashes.length === r.confirmedGroups &&
    hashes.every(h => /^0x[0-9a-f]{64}$/i.test(h)) && hashes.at(-1) === r.signature ? hashes : [];
}
function explorerLink(hash, label) {
  const link = node('a',label);
  link.href = 'https://basescan.org/tx/' + hash;
  link.target = '_blank';
  link.rel = 'noreferrer';
  return link;
}
function renderProofReceipt(r) {
  const card = $('proof-receipt');
  const hashes = proofHashes(r);
  card.hidden = !hashes.length || read('dismissed-receipt.' + r.vault, null) === r.signature;
  if (card.hidden) { card.replaceChildren(); return; }
  const key = r.id + ':' + Boolean(r.finalized);
  if (card.childElementCount && card.dataset.receipt === key) return;
  const expanded = card.querySelector('details')?.open && card.dataset.receipt?.startsWith(r.id + ':');
  card.dataset.receipt = key;
  const mark = node('img'); mark.src='noid-logo.png'; mark.alt=''; mark.width=40; mark.height=40;
  const content = node('div',undefined,'proof-content');
  const status = r.finalized ? 'Finalized on Ethereum' : 'Included on Base';
  content.append(node('small',status + (r.elapsedMs ? ' · '+duration(r.elapsedMs)+' from approval to inclusion' : '')),
    node('h2','NOID proof verified. ' + r.asset + ' sent.'),
    node('p','Your vault verified the proof for this withdrawal and sent '+amount(r.amount,r.asset)+' '+r.asset+' to '+short(r.to)+'.'),
    explorerLink(r.signature,'View payout on BaseScan'));
  const evidence = node('details');
  evidence.open = Boolean(expanded);
  evidence.append(node('summary','View relay-provided transaction links ('+hashes.length+')'));
  const list = node('ol');
  hashes.forEach((hash,i) => {
    const li = node('li');
    li.append(explorerLink(hash,i===0?'Start verification':i===hashes.length-1?'Complete verification and pay recipient':'Verify proof group '+(i+1)));
    list.append(li);
  });
  evidence.append(list); content.append(evidence);
  const dismiss = node('button',String.fromCharCode(215),'icon-button dismiss-proof');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label','Dismiss withdrawal receipt');
  dismiss.onclick = () => {
    store('dismissed-receipt.' + r.vault,r.signature);
    renderProofReceipt(r);
    $('native-asset-balance')?.closest('button')?.focus({preventScroll:true});
  };
  card.replaceChildren(mark,content,dismiss);
}
const reserveAssets = [['base-mainnet','ETH'],['base-mainnet','USDC'],['solana-mainnet','SOL'],['solana-mainnet','USDC']];
let solStatus = 'Checking availability';
async function openAsset(network, symbol) {
  const label = network === 'base-mainnet' ? 'Base mainnet' : 'Solana mainnet';
  dialog(symbol + ' on ' + label, network);
  if (network === 'solana-mainnet' && !solReady) {
    p(solStatus + '. Deposits and withdrawals will open when the Solana vault is ready.');
    button(buttons(),'Refresh status','outline',() => action(async () => {
      await checkAvailability();
      return openAsset(network,symbol);
    }));
    return;
  }
  if (network !== chain || retired) {
    const url = new URL(location.href);
    url.searchParams.set('network',network);
    url.searchParams.set('asset',symbol);
    location.assign(url);
    return;
  }
  if (current && state?.factoryReady) {
    p('Available: ' + amount(state.balances[symbol],symbol) + ' ' + symbol);
    const row = buttons();
    button(row,'Deposit','primary',() => action(() => deposit(symbol)));
    button(row,'Withdraw','outline',() => action(() => withdraw(symbol)));
  } else if (hasDevice(device)) {
    button(buttons(),'Unlock vault','primary',() => action(async () => {
      await openDevice();
      if (current && state?.factoryReady) await openAsset(network,symbol);
      else if (current) p('The vault is currently unavailable.');
    }));
  } else {
    p('Create or restore your vault to use ' + symbol + ' on ' + label + '.');
    const row = buttons();
    button(row,'Create vault','primary',() => action(create));
    button(row,'Restore','outline',() => action(restoreForm));
  }
}
const historyFeeds = new Map();
function historyFor(source, address) {
  if (!address) return;
  const key = source + ':' + address;
  if (!historyFeeds.has(key)) {
    const feed = {source,address,rows:new Map(),busy:false,next:null};
    historyFeeds.set(key,feed);
    void (async () => {
      await loadHistory(feed);
      // Search recent Base history in small pages so results appear as they arrive.
      for (let i = 0; source.startsWith('Base') && i < 3 && feed.next !== null && !feed.error; i++)
        await loadHistory(feed, true);
    })();
  }
  return historyFeeds.get(key);
}
async function loadHistory(feed, older = false) {
  if (feed.busy) return;
  feed.busy = true;
  feed.error = false;
  const baseFeed = feed.source.startsWith('Base');
  const args = baseFeed ? {vault:feed.address, gasAccount:feed.source === 'Base' ? gasAddress : undefined} : {owner:feed.address};
  if (older) args[baseFeed ? 'before' : 'page'] = feed.next;
  try {
    const result = await holder(baseFeed ? 'base-history' : 'native-history',args);
    if (baseFeed) {
      for (const [key,r] of feed.rows) if (r.block >= result.fromBlock && r.block <= result.toBlock) feed.rows.delete(key);
    } else if (!older && result.next === null) feed.rows.clear();
    for (const r of result.rows) {
      const key = r.signature + ':' + r.event;
      feed.rows.set(key,{...r,network:baseFeed ? 'Base' : feed.source,legacy:feed.source === 'Base legacy'});
    }
    if (older || feed.next === null && !feed.loaded) feed.next = result.next;
    feed.loaded = true;
    feed.updated = Date.now();
  } catch { feed.error = true; feed.retryOlder = older; }
  finally { feed.busy = false; render(); }
}
function render() {
  paintSolMigration();
  const exists = hasDevice(device);
  const ready = Boolean(current && state?.factoryReady);
  const main = $('main-action'), sec = $('second-action');
  const unavailable = retired || (!isBase && !solReady);
  $('refresh').hidden = !current || unavailable;
  $('address').hidden = !ready || unavailable;
  main.hidden = retired;
  sec.hidden = unavailable;
  if (unavailable) {
    $('hero-title').textContent = retired ? 'Choose a mainnet wallet' : availabilityText;
    $('hero-caption').textContent = retired ? 'This test network has been retired. Choose an asset below.' :
      'Solana deposits will open when the vault program and relay are ready.';
    main.textContent = 'Refresh status';
    main.onclick = () => action(checkAvailability);
  } else {
    $('hero-title').textContent = ready ? 'Your vault is open' : current ? 'Check vault availability' :
      exists ? 'Unlock your vault' : 'Open your vault';
    $('hero-caption').textContent = ready ? networkName + ' · ' + short(current.vault) : current ? 'Check the mainnet deployment status.' :
      exists ? 'Use the passkey saved on this device.' : 'Use a passkey on this device or restore with your recovery code.';
    main.textContent = ready ? 'Deposit' : current ? 'Refresh status' : exists ? 'Unlock vault' : 'Create vault';
    main.onclick = () => action(ready ? () => deposit() : current ? refresh : exists ? openDevice : create);
    sec.textContent = ready ? 'Withdraw' : current ? 'Recovery' : 'Restore';
    sec.onclick = () => action(ready ? () => withdraw() : current ? recovery : restoreForm);
  }
  $('asset-list').replaceChildren();
  const noidRow = node('button', undefined, 'asset wallet-asset');
  noidRow.type = 'button';
  noidRow.dataset.action = 'native-asset';
  noidRow.setAttribute('aria-label', 'Open native NOID wallet');
  noidRow.disabled = busy || !!pending;
  noidRow.onclick = () => action(() => nativeHome());
  const logo = node('img', undefined, 'coin');
  logo.src = 'noid-logo.png';
  logo.alt = '';
  const noidLabel = node('span');
  noidLabel.append(node('strong','NOID'), assetNetworkLabel('noid','Native NOID wallet'));
  const noidName = node('span', undefined, 'asset-main');
  noidName.append(logo,noidLabel);
  const noidValue = node('span',undefined,'asset-value');
  noidValue.id = 'native-asset-balance';
  noidValue.textContent = nativeBalanceText();
  noidRow.append(noidName,noidValue);
  $('asset-list').append(noidRow);
  for (const [network, symbol] of reserveAssets) {
    const label = network === 'base-mainnet' ? 'Base mainnet' : 'Solana mainnet';
    const row = node('button', undefined, 'asset wallet-asset');
    row.type = 'button';
    row.dataset.action = 'reserve-asset';
    row.setAttribute('aria-label',symbol + ' on ' + label);
    row.onclick = () => action(() => openAsset(network,symbol));
    const left = node('span',undefined,'asset-main'), name = node('span');
    name.append(node('strong',symbol),assetNetworkLabel(network,label));
    left.append(coin(symbol),name);
    const balance = network === 'solana-mainnet' && !solReady ? solStatus :
      network === chain && state ? amount(state.balances[symbol],symbol) + ' ' + symbol : 'Open vault';
    row.append(left,node('span',balance,'asset-value'));
    $('asset-list').append(row);
  }
  $('rows').replaceChildren();
  const local = current ? activity.filter(r => r.vault === current.vault || !isBase&&r.vault===solMigrationState?.old?.vault) : [];
  const feeds = [historyFor('Base',isBase && current?.vault),historyFor('Base legacy',isBase && legacyHistoryVault),historyFor('NOID',nativeOwner)].filter(Boolean);
  const extra = feeds.flatMap(f => [...f.rows.values()]);
  for (const r of local) {
    if (isBase && /^0x[0-9a-f]{64}$/i.test(r.creationTransaction || '') &&
        !extra.some(x => x.signature === r.creationTransaction)) {
      extra.push({mode:'creation', network:'Base', asset:'ETH', signature:r.creationTransaction, displayedAt:null,sortTime:r.displayedAt-1});
    }
  }
  const visibleExtra = extra.filter(r => !(r.mode === 'withdraw' && local.some(
    item => item.mode === 'withdraw' && item.signature?.toLowerCase() === r.signature?.toLowerCase())));
  const items = [...local,...visibleExtra].sort((a,b)=>(b.sortTime ?? b.displayedAt)-(a.sortTime ?? a.displayedAt));
  renderProofReceipt(local.find(r => r.mode === 'withdraw'));
  const tools = $('history-tools');
  tools.replaceChildren();
  for (const f of feeds) {
    if (f.busy) tools.append(node('small','Loading '+f.source+' history...'));
    else if (f.error) button(tools,'Retry '+f.source+' history','quiet',() => {void loadHistory(f,f.retryOlder);render();});
    else if (f.next !== null) button(tools,'Load earlier '+f.source+' activity','quiet',() => {void loadHistory(f,true);render();});
  }
  if (isBase && current && legacyHistoryError) button(tools,'Retry legacy Base history','quiet',() => action(async () => {
    const root = await unlock(device);
    try {
      const legacy = await prove(root, '0'.repeat(64), '0'.repeat(64), legacyBaseDomain);
      legacyHistoryVault = legacyBaseAddress(hexlify(Uint8Array.from(legacy.meta.authority_commitment)));
      legacyHistoryError = false;
    } finally { root.fill(0); }
    render();
  }));
  if (!items.length)
    $('rows').append(
      node(
        'div',
        current
          ? 'Your confirmed transactions will appear here.'
          : 'Open a vault to view its activity.',
        'empty',
      ),
    );
  for (const r of items) {
    const row = node('div', undefined, 'activity-row'),
      left = node('div', undefined, 'activity-main'),
      words = node('div');
    words.append(
      node(
        'strong',
        ({migration:'Vault upgraded',withdraw:'Withdrawal',deposit:'Deposit',creation:'Vault contract created',received:'NOID received',sent:'NOID sent',
          gas_received:'Gas account received',gas_sent:'Gas account sent',gas_transaction:'Gas account transaction'})[r.mode] || 'Vault activated',
      ),
      node(
        'small',
        (r.network ? r.network + ' mainnet' + (r.displayedAt ? ' / ' : '') : '') + (r.displayedAt ? new Date(r.displayedAt).toLocaleString(undefined, {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }) : '') + (r.elapsedMs ? ' · ' + duration(r.elapsedMs) + ' after approval' : ''),
      ),
    );
    if (isBase && r.mode === 'withdraw' && !r.indexed) {
      if (proofHashes(r).length) words.append(node('small','NOID proof verified on Base'));
      if (r.feeWei)
        words.append(node('small', 'Relay fee paid from vault · ' + amount(r.feeWei, 'ETH') + ' ETH'));
      const settlement = node(
        'small',
        !verifiedBaseReceipts.has(r.signature)
          ? 'Receipt awaiting independent verification'
          : r.finalized
          ? 'Ethereum mainnet finality seen ' +
              duration(r.finalitySeenAt - r.approvedAt) +
              ' after approval'
          : r.canonical === false
            ? 'Receipt changed · rechecking Base'
            : 'Included on Base · awaiting Ethereum finality',
      );
      settlement.dataset.settlement = r.id;
      settlement.dataset.finalized = String(Boolean(r.finalized));
      words.append(settlement);
    }
    if (!isBase && r.userPaidGas) {
      words.append(node('small','NOID proof verified on Solana. '+(r.feesFromVault?'Fee paid from your vault: ':'Fee paid by your previous gas account: ')+amount(r.feeLamports,'SOL')+' SOL'));
      words.append(node('small','Device proof '+duration(r.proofMs)+' / submission '+duration(r.networkMs)));
      button(words,'View timing receipt','text',()=>solScreens.receipt(r.timing));
    }
    if (r.failed) words.append(node('small','Transaction failed on Base; network fees may have been charged.'));
    if (r.legacy) words.append(node('small','Legacy Base vault'));
    if (r.mode === 'sent') words.append(node('small','Balance change includes the NOID network fee.'));
    if (r.asset === 'NOID') {
      const logo = node('img',undefined,'coin'); logo.src = 'noid-logo.png'; logo.alt = ''; left.append(logo);
    } else left.append(coin(r.asset || native));
    left.append(words);
    const right = node('div', undefined, 'row-value');
    if (r.amount)
      right.append(
        node('span', (r.mode === 'withdraw' || r.mode === 'sent' || r.mode === 'gas_sent' ? '−' : '+') + amount(r.amount, r.asset) + ' ' + r.asset),
      );
    const link = node('a', 'View receipt ↗');
    link.href = r.network === 'NOID' ? 'https://noidexplorer.org/tx/' + encodeURIComponent(r.signature) : isBase
      ? 'https://basescan.org/tx/' +
        encodeURIComponent(r.signature)
      : 'https://explorer.solana.com/tx/' + encodeURIComponent(r.signature);
    link.target = '_blank';
    link.rel = 'noreferrer';
    right.append(link);
    row.append(left, right);
    $('rows').append(row);
  }
  paintGasOverview();
  paint();
}
async function api(mode, d) {
  const r = await fetch((isBase ? '/api/mainnet/' : '/api/solana-mainnet/') + mode, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...d, chain }),
  });
  let v;
  try {
    v = await r.json();
  } catch {
    throw Error('Relay unavailable. Check your connection.');
  }
  if (!r.ok) {
    const e = Error(v.error || 'Relay request failed');
    e.status = r.status;
    throw e;
  }
  return v;
}
async function checkAvailability() {
  try {
    const response = await fetch('/api/solana-mainnet/availability', {
      method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({chain:'solana-mainnet'})
    });
    if (!response.ok) throw Error();
    const status = await response.json();
    solReady = status.chain === 'solana-mainnet' && status.ready === true;
    solStatus = status.status;
    availabilityText = 'Solana mainnet: ' + status.status;
  } catch {
    solReady = false;
    solStatus = availabilityText = 'Solana status unavailable';
  }
  render();
}
function prove(seed, request = '0'.repeat(64), context = '0'.repeat(64), proofDomain = domain) {
  const w = new Worker(new URL('worker.js', document.baseURI));
  return new Promise((resolve, reject) => {
    w.onerror = (e) => {
      w.terminate();
      reject(Error(e.message || 'Device proof failed'));
    };
    w.onmessage = (e) => {
      w.terminate();
      e.data.error ? reject(Error(e.data.error)) : resolve(e.data);
    };
    w.postMessage({ root: seed, network: proofDomain, request, context });
  });
}
async function refresh() {
  if (!current) return;
  const next = await api('info', { commitment: current.commitment });
  if (next.vault !== current.vault) throw Error('Unexpected vault address');
  state = next;
  if(!isBase){
    try{solMigrationState=await api('migration-info',{commitment:current.commitment});solMigrationError=false;}
    catch{solMigrationError=true;}
  }
  render();
  void refreshGasOverview();
}
async function openRoot(seed) {
  let meta, nextGasAddress, nextLegacyHistoryVault, nextLegacyHistoryError = false;
  try {
    ({ meta } = await prove(seed));
    if (isBase) {
      nextGasAddress = (await baseGasAccount(seed)).address;
      try {
        const legacy = await prove(seed, '0'.repeat(64), '0'.repeat(64), legacyBaseDomain);
        nextLegacyHistoryVault = legacyBaseAddress(hexlify(Uint8Array.from(legacy.meta.authority_commitment)));
      } catch { nextLegacyHistoryError = true; }
    }
    if (!isBase) { const key = await solGasKey(seed); nextGasAddress=key.address; key.destroy(); }
    setNativeBalance(undefined);
    nativeOwner = await getNativeOwner(seed).catch(() => undefined);
    if (nativeOwner) void refreshNativeBalance(nativeOwner);
  } finally {
    seed.fill(0);
  }
  if (hexlify(Uint8Array.from(meta.parameter_id)) !== parameters)
    throw Error('Unexpected proof parameters');
  const bytes = Uint8Array.from(meta.authority_commitment);
  const commitment = hexlify(bytes);
  const vault = isBase
    ? baseReserve(commitment, __MAINNET_VAULT_CODE__, base)
    : PublicKey.findProgramAddressSync(
        [Buffer.from('Parano1dX-vault'), Buffer.from(bytes)],
        new PublicKey(program),
      )[0].toBase58();
  if (isBase) {
    gasAddress = nextGasAddress;
    gasOverviewRequest++;
    gasOverview = {status:'idle', balance:null, updated:0};
    legacyHistoryVault = nextLegacyHistoryVault;
    legacyHistoryError = nextLegacyHistoryError;
  }
  if (!isBase) { gasAddress=nextGasAddress;gasOverview={status:'idle',balance:null,updated:0}; }
  current = { commitment: hexlify(bytes).slice(2), vault };
  state = undefined;
  if (isBase || solReady) await refresh();
  close();
  render();
}
async function openDevice() {
  if (localStorage.getItem(device+'.setup') && !(await holder('create')).allowed) return nativeHome();
  localStorage.removeItem(device+'.setup');
  await openRoot(await unlock(device));
}
async function holder(actionName, data = {}, options = {}) {
  const response = await fetch('/api/holder/' + actionName, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: options.signal,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = Error(result.error || 'Holder verification is temporarily unavailable.');
    error.status = response.status;
    throw error;
  }
  if (actionName === 'create' || actionName === 'deposit') {
    linkedEligible = result.allowed === true;
    paintHoldingNotice();
  }
  return result;
}
function nativeCore(method, args, root, onStage, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('native-worker-v2.js', document.baseURI));
    const finish = (error, result) => {
      signal?.removeEventListener('abort', aborted);
      worker.terminate();
      error ? reject(error) : resolve(result);
    };
    const aborted = () => finish(Error('Wallet verification expired. Please try again.'));
    if (signal?.aborted) return aborted();
    signal?.addEventListener('abort', aborted, {once:true});
    worker.onerror = () => finish(Error('The NOID wallet could not start.'));
    worker.onmessage = ({data}) => {
      if (data.stage) { onStage?.(data.stage); return; }
      finish(data.error ? Error(data.error) : null, data.ok);
    };
    worker.postMessage({method,args,root});
  });
}
async function nativeProof(args, root, verifyOwnership = false, lease = null, signal = null) {
  const began = performance.now();
  const panel = node('div', undefined, 'proof-progress');
  const spinner = node('span', undefined, 'proof-spinner');
  spinner.setAttribute('aria-hidden','true');
  const info = node('div');
  const stage = node('strong', 'Preparing proof inputs');
  stage.setAttribute('role','status');
  let normalHint = 'Keep this tab open. The proof engine does not report a percentage.';
  const hint = node('p', normalHint);
  const timer = node('span', 'Elapsed 0:00', 'proof-elapsed');
  timer.setAttribute('role','timer');
  info.append(stage,hint,timer);
  panel.append(spinner,info);
  body.append(panel);
  const tick = setInterval(() => {
    timer.textContent = 'Elapsed ' + duration(performance.now()-began);
    hint.textContent = lease?.connectionError ? 'Connection interrupted. Trying to keep verification active; keep this tab open.' : normalHint;
  },1000);
  try {
    const proof = await nativeCore('buildTransaction',args,root, name => { stage.textContent = name; },signal);
    if (verifyOwnership) {
      stage.textContent = 'Verifying ownership with the node';
      normalHint = 'Your device has finished preparing the proof.';
      hint.textContent = normalHint;
      await holder('native-link',{intentHex:proof.intentHex});
    }
    return proof;
  } finally { clearInterval(tick); panel.remove(); }
}
const minimumNoid = holderPolicy.minimumNoid;
$('guide-minimum').textContent = minimumNoid;
const guide = $('vault-flow');
if (!isBase) {
  $('guide-title').textContent = 'How the vault works on Solana';
  guide.children[1].querySelector('b').textContent = 'Deposit on Solana';
  guide.children[1].querySelector('p').textContent = 'Send SOL or USDC to your vault. Keep some SOL in the same vault for withdrawal fees.';
  guide.children[3].querySelector('b').textContent = 'Receive on Solana';
  guide.children[3].querySelector('p').textContent = 'The relay submits your proof. After verification, your vault pays the recipient and the approved fee together.';
}
const guideMotion = {
  dial: [{transform:'rotate(-70deg)'}, {transform:'rotate(0deg)'}],
  drop: [{transform:'translateY(-5px)',opacity:0.25}, {transform:'translateY(0)',opacity:1}],
  check: [{strokeDasharray:'1',strokeDashoffset:'1'}, {strokeDasharray:'1',strokeDashoffset:'0'}],
  slide: [{transform:'translateX(-4px)',opacity:0.25}, {transform:'translateX(0)',opacity:1}],
};
const reducedGuideMotion = matchMedia('(prefers-reduced-motion: reduce)');
function animateGuide() {
  for (const [index, step] of Array.from(guide.children).entries()) {
    step.getAnimations({subtree:true}).forEach(animation => animation.cancel());
    if (reducedGuideMotion.matches) continue;
    const timing = {duration:1000, delay:index*850, easing:'ease-out'};
    step.animate([{backgroundColor:'#e3f3c1'}, {backgroundColor:'transparent'}],timing);
    const glyph = step.querySelector('.guide-icon');
    glyph.querySelector('.guide-detail').animate(guideMotion[glyph.dataset.motion],timing);
  }
}
reducedGuideMotion.addEventListener('change', () => {
  if (reducedGuideMotion.matches) animateGuide();
});
$('replay-guide').onclick = animateGuide;
const guideObserver = new IntersectionObserver(entries => {
  if (entries.some(entry => entry.isIntersecting)) { animateGuide(); guideObserver.disconnect(); }
});
const guidePanel = $('vault-guide');
const guidePreference = 'noid.vault.walkthrough.dismissed';
guidePanel.hidden = localStorage.getItem(guidePreference) === '1';
if (!guidePanel.hidden) guideObserver.observe(guide);
$('dismiss-guide').onclick = () => {
  guideObserver.disconnect();
  guidePanel.hidden = true;
  localStorage.setItem(guidePreference,'1');
  const activityHeading = $('activity').querySelector('h2');
  activityHeading.tabIndex = -1;
  activityHeading.focus({preventScroll:true});
};
const minimumUnits = BigInt(minimumNoid) * 1000000n;
let nativeOwner, nativeBalance, linkedEligible;
const holdingNotice = $('holding-notice');
holdingNotice.textContent = 'Hold at least ' + minimumNoid + ' NOID to create a vault or make new deposits. You can always withdraw or recover your vault.';
function paintHoldingNotice() {
  const nativeKnown = nativeBalance != null || !hasDevice(device);
  holdingNotice.hidden = retired || linkedEligible !== false || !nativeKnown || nativeBalance >= minimumUnits;
}
let checkingHolding = false;
async function refreshHoldingNotice() {
  if (checkingHolding || retired || document.hidden) return;
  checkingHolding = true;
  try {
    await Promise.all([holder('create'), nativeOwner && refreshNativeBalance(nativeOwner)]);
  } catch {
    linkedEligible = undefined;
    paintHoldingNotice();
  } finally {
    checkingHolding = false;
  }
}
function nativeBalanceText() {
  return nativeBalance == null ? (hasDevice(device) ? 'Open wallet ›' : 'Set up ›') : formatUnits(nativeBalance,6) + ' NOID ›';
}
function setNativeBalance(units) {
  nativeBalance = units;
  paintHoldingNotice();
  const value = $('native-asset-balance');
  if (value) value.textContent = nativeBalanceText();
}
async function refreshNativeBalance(owner) {
  try {
    const status = await holder('native-status',{owner});
    if (nativeOwner === owner) setNativeBalance(status.utxos.reduce((n,u) => n + BigInt(u.value),0n));
  } catch {
    if (nativeOwner === owner) setNativeBalance(undefined);
  }
}
async function getNativeOwner(root) {
  const info = await nativeCore('inspectSecret', {}, root);
  return info.address;
}
async function nativeHome(mode = 'create', resume = openDevice) {
  if (!hasDevice(device)) return create();
  if (!nativeOwner) {
    const root = await unlock(device);
    try { nativeOwner = await getNativeOwner(root); } finally { root.fill(0); }
  }
  historyFor('NOID',nativeOwner);
  const status = await holder('native-status', {owner:nativeOwner});
  const units = status.utxos.reduce((sum, u) => sum + BigInt(u.value), 0n);
  setNativeBalance(units);
  dialog('Your NOID wallet', 'noid');
  details([['Available', formatUnits(units,6) + ' NOID']]);
  p(`Receive native NOID at this address. Holding ${minimumNoid} NOID unlocks vault creation and new deposits.`);
  const qr = node('canvas');
  qr.setAttribute('aria-label','QR code for your native NOID address');
  await QRCode.toCanvas(qr, nativeOwner, {width:172});
  body.append(qr);
  code(nativeOwner);
  const row = buttons();
  button(row, 'Copy address', 'outline', () => copy(nativeOwner));
  button(row, 'Refresh balance', 'outline', () => action(() => nativeHome(mode,resume)));
  const ownerAtOpen = nativeOwner;
  if (units < minimumUnits) {
    const watch = async () => {
      if (!qr.isConnected || !sheet.open || nativeOwner !== ownerAtOpen) return;
      try {
        const latest = await holder('native-status',{owner:ownerAtOpen});
        if (!qr.isConnected || !sheet.open || nativeOwner !== ownerAtOpen) return;
        const balance = latest.utxos.reduce((n,u) => n + BigInt(u.value),0n);
        if (balance !== units && !busy) { await action(() => nativeHome(mode,resume)); return; }
      } catch { /* A manual refresh can surface a node error. */ }
      if (qr.isConnected && sheet.open) setTimeout(watch,15000);
    };
    setTimeout(watch,15000);
  }
  if (units > 0n) button(row, 'Send NOID', 'outline', nativeSend);
  if (units >= minimumUnits) button(buttons(), 'Continue to vault', 'primary', () => action(async () => {
    await verifyNativeHolding(status.height);
    if (!(await holder(mode)).allowed) throw Error('Your confirmed balance changed. Refresh your wallet and try again.');
    await resume();
  }));
  button(buttons(), 'Use an existing NOID wallet', 'outline', () => action(async () => {
    if ((await holder(mode)).allowed) await resume(); else await externalHolder(mode,resume);
  }));
}
async function verifyNativeHolding(height) {
  const root = await unlock(device);
  let renewTimer;
  try {
    const {anchor} = await holder('native-challenge',{owner:nativeOwner});
    const lease = {connectionError:false};
    const proofController = new AbortController();
    let renewing = false;
    const renew = async () => {
      if (renewing) return;
      renewing = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        await holder('native-challenge-renew',{anchor},{signal:controller.signal});
        lease.connectionError = false;
      } catch (error) {
        if (error.status === 400) proofController.abort();
        else lease.connectionError = true;
      }
      finally { clearTimeout(timeout); renewing = false; }
    };
    renewTimer = setInterval(() => void renew(), 30000);
    await nativeProof({keyIndex:0,to:nativeOwner,amount:1,fee:5800,
      selectedSlots:[1],utxos:[{slotIndex:1,value:5801,creationId:'1'}],epochAnchorHex:anchor,
      slotHints:[2],tipHeight:height},root,true,lease,proofController.signal);
  } finally { clearInterval(renewTimer); root.fill(0); }
}
function nativeSend() {
  dialog('Send native NOID', 'noid');
  const to = field('Recipient NOID address'), qty = field('Amount in NOID');
  button(buttons(), 'Review payment', 'primary', () => action(async () => {
    const recipient = to.value.trim(), value = qty.value.trim();
    if (!/^o1[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(recipient)) throw Error('Enter a native NOID address.');
    if (!/^\d+(\.\d{1,6})?$/.test(value)) throw Error('Use an amount with up to six decimal places.');
    const units = parseUnits(value,6);
    if (units <= 0n || units > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('Invalid NOID amount.');
    const response = await holder('native-status',{owner:nativeOwner});
    const {utxos, height, activeSlotCount, logSlots, relayFloor, epochAnchorHex, slotHints} = response;
    const status = {utxos, height, activeSlotCount, logSlots, relayFloor, epochAnchorHex, slotHints};
    const plan = await nativeCore('planSend',{...status,amount:Number(units)});
    dialog('Confirm NOID payment', 'noid');
    details([['Recipient',recipient],['Amount',value+' NOID'],['Network fee',formatUnits(plan.fee,6)+' NOID']]);
    button(buttons(), 'Approve with passkey', 'primary', () => action(async () => {
      const seed = await unlock(device);
      let built;
      try {
        built = await nativeProof({...status,keyIndex:0,selectedSlots:plan.selectedSlots,
          amount:plan.amount,fee:plan.fee,to:recipient,tipHeight:status.height},seed);
      } finally { seed.fill(0); }
      // Replace approval before broadcasting. A lost reply can be retried with exactly the same signed bytes.
      const broadcast = async () => {
        dialog('NOID payment', 'noid');
        code(built.txid);
        button(buttons(), 'Recheck or retry this payment', 'outline', () => action(broadcast));
        const result = await holder('native-submit',{intentHex:built.intentHex,txid:built.txid});
        if (result.txid !== built.txid) throw Error('The node returned a different transaction ID.');
        const feed = historyFor('NOID',nativeOwner);
        if (feed) void loadHistory(feed);
        dialog('NOID payment submitted', 'noid');
        code(built.txid);
        button(buttons(), 'Back to NOID wallet', 'primary', () => action(() => nativeHome()));
      };
      await broadcast();
    }));
  }));
}

async function externalHolder(mode,resume) {
  const { challenge } = await holder('pending');
  if (challenge) { showTransfer(challenge, resume); return false; }
  dialog('Link your NOID wallet', 'noid');
  p(`Link a native NOID address that holds at least ${minimumNoid} NOID. Withdrawals and recovery stay available at any balance.`);
  const from = field(`NOID address holding the ${minimumNoid} NOID`);
  const to = field('Second NOID address you control');
  p(`Use a second receiving address from your own NOID wallet. You will send up to 1.01 NOID between your addresses and pay the network fee. The sending address needs ${minimumNoid} NOID when you create or deposit.`);
  button(buttons(), 'Get verification amount', 'primary', () => action(async () => {
    const challenge = await holder('start', {owner:from.value.trim(),destination:to.value.trim()});
    showTransfer(challenge, resume);
  }));
  return false;
}
function showTransfer(c, resume) {
  dialog('Verify your NOID address', 'noid');
  p('In your regular NOID wallet, send exactly ' + formatUnits(c.units,6) + ` NOID once. Keep at least ${minimumNoid} NOID at the sending address after the payment and fee.`);
  details([['From', c.owner],['To your second address',c.destination]]);
  p('Paste the transaction ID here within one hour. Wait for the payment and one more block to confirm. You can return to this browser without sending again.');
  const tx = field('NOID transaction ID');
  button(buttons(), 'Verify payment', 'primary', () => action(async () => {
    await holder('verify',{txid:tx.value.trim().toLowerCase()});
    await resume();
  }));
}
async function create() {
  dialog('Set up your NOID wallet', 'noid');
  p('Get a native NOID address backed up by your vault recovery code.');
  button(buttons(), 'Set up NOID wallet', 'primary', () => action(() => createBackup(true)));
  button(buttons(), 'Use an existing NOID wallet', 'outline', () => action(async () => {
    const finish = () => createBackup(false);
    if ((await holder('create')).allowed) await finish(); else await externalHolder('create',finish);
  }));
}
async function createBackup(integrated) {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  let nr;
  try {
    nr = await backup(seed);
  } finally {
    seed.fill(0);
  }
  dialog('Create a vault');
  p('Save this recovery code privately. Anyone with it can spend from this vault.');
  code(nr);
  const row = buttons();
  button(row, 'Copy code', 'outline', () => copy(nr));
  button(row, 'Saved · create passkey', 'primary', () =>
    action(async () => {
      if (!integrated && !(await holder('create')).allowed) throw Error(`Creating a vault requires a current balance of ${minimumNoid} NOID. Recheck your balance.`);
      if (hasDevice(device)) throw Error('A wallet is already saved here. Unlock it or use Restore.');
      const root = await restore(nr);
      try {
        await enroll(root, device);
        nativeOwner = undefined;
        setNativeBalance(undefined);
        if (integrated) {
          nativeOwner = await getNativeOwner(root);
          localStorage.setItem(device+'.setup','pending');
          render();
          await nativeHome();
        } else { await openRoot(root); }
      } finally {
        root.fill(0);
      }

    }),
  );
}
function restoreForm() {
  dialog('Restore a vault');
  p('Paste the NR1- code you saved when you created this vault. Then set up a passkey for this browser.');
  if (hasDevice(device))
    p('Restoring replaces the vault saved in this browser. Keep the recovery code for your current vault before continuing.');
  const input = field('Recovery code', 'textarea');
  input.placeholder = 'NR1-…';
  const submit = button(buttons(), 'Restore with passkey', 'primary', () =>
    action(async () => {
      const seed = await restore(input.value);
      try {
        await enroll(seed, device);
        nativeOwner = undefined;
        setNativeBalance(undefined);
        localStorage.removeItem(device+'.setup');
        input.value = '';
        await openRoot(seed);
      } finally {
        seed.fill(0);
      }
      message(
        !isBase && !solReady
          ? 'Vault restored on this device. Solana transactions will be available once the mainnet program and relay are ready.'
          : state?.factoryReady
          ? 'Vault restored.'
          : 'Recovery code accepted. Activate this vault to receive assets.',
      );
    }),
  );
  submit.dataset.requiresInput = input.id;
  input.oninput = () => {
    message('');
    paint();
  };
  paint();
}
function hideRevealedCode() {
  if ($('revealed-recovery-code')) close();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hideRevealedCode();
});
window.addEventListener('pagehide', hideRevealedCode);
sheet.addEventListener('close', () => {
  if (!sheet.open) hideRevealedCode();
});
async function revealRecoveryCode() {
  const seed = await unlock(device);
  try {
    const value = await backup(seed);
    if (!sheet.open || document.hidden) return;
    dialog('Your recovery code');
    p('Anyone with this code can access your vault. Save it somewhere private.');
    const display = node('div', value, 'code');
    display.id = 'revealed-recovery-code';
    body.append(display);
    button(buttons(), 'Hide code', 'primary', recovery);
  } finally {
    seed.fill(0);
  }
}
function recovery() {
  if (!hasDevice(device)) return restoreForm();
  dialog('Recovery');
  p('Use your passkey to see the recovery code for the vault saved in this browser.');
  button(buttons(), 'Show recovery code', 'primary', () => action(revealRecoveryCode));
  button(buttons(), 'Open legacy Base vault', 'outline', () => action(openLegacyBase));
  p('Already have a saved copy? Paste it below to check it.');
  const input = field('Recovery code', 'textarea');
  input.placeholder = 'NR1-…';
  const row = buttons();
  const verify = button(row, 'Verify code', 'outline', () =>
    action(async () => {
      const seed = await restore(input.value);
      input.value = '';
      let saved;
      try {
        saved = await unlock(device);
        if (hexlify(saved) !== hexlify(seed))
          throw Error('This code belongs to a different vault.');
        message('Verified. This code restores this vault.');
      } finally {
        saved?.fill(0);
        seed.fill(0);
      }
    }),
  );
  verify.dataset.requiresInput = input.id;
  input.oninput = () => { message(''); paint(); };
  button(row, 'Restore from a code', 'outline', restoreForm);
  paint();
}
function assetField(a) {
  const s = field('Asset', 'select');
  for (const symbol of [native, 'USDC']) s.add(new Option(symbol, symbol));
  s.value = a;
  return s;
}
async function deposit(a = native) {
  dialog('Deposit on ' + networkName, chain);
  const select = assetField(a);
  select.disabled = true;
  let access, status;
  try {
    access = await holder('deposit');
    if (!access.allowed && nativeOwner) status = await holder('native-status',{owner:nativeOwner}).catch(() => undefined);
  } finally {
    select.disabled = false;
    select.onchange = () => action(() => deposit(select.value));
  }
  if (!access.allowed) {
    const resume = () => deposit(a);
    if (status) {
      const units = status.utxos.reduce((n,u) => n + BigInt(u.value),0n);
      setNativeBalance(units);
      if (units >= minimumUnits) {
        p('Your ' + formatUnits(units,6) + ' NOID meets the minimum. Verify ownership with your passkey to show your deposit address.');
        button(buttons(), 'Verify with passkey', 'primary', () => action(async () => {
          select.disabled = true;
          try {
            await verifyNativeHolding(status.height);
            await resume();
          } finally { select.disabled = false; }
        }));
        return;
      }
    }
    p('Hold ' + minimumNoid + ' NOID to see your ' + a + ' deposit address on ' + networkName + '.');
    const units = access.linked ? BigInt(access.balanceUnits) : nativeBalance;
    if (units != null && units < minimumUnits) {
      const wallet = access.linked ? 'Your linked wallet' : 'Your NOID wallet';
      p(wallet + ' holds ' + formatUnits(units,6) + ' NOID. You need ' + formatUnits(minimumUnits-units,6) + ' more NOID.');
    }
    if (access.linked) button(buttons(), 'Recheck eligibility', 'outline', () => action(resume));
    button(buttons(), 'Open NOID wallet', 'primary', () => action(() => nativeHome('deposit',resume)));
    button(buttons(), 'Use an existing NOID wallet', 'outline', () => action(() => externalHolder('deposit',resume)));
    return;
  }
  p(
    'Send ' + a + ' on ' + networkName + ' to this vault address.' +
    (!isBase && a === 'USDC' ? ' Use a wallet that supports SPL tokens for a program-owned address.' : '')
  );
  code(current.vault);
  button(body, 'Copy vault address', 'text', () => copy(current.vault));
  details([
    ['Network', networkName],
    ['Asset', a === 'USDC' ? 'Native Circle USDC' : 'Native ' + native],
  ]);
  if (a === 'USDC') {
    const extra = node('details', undefined, 'token-details');
    if (isBase) extra.append(node('summary', 'USDC contract'), node('div', base.usdc, 'code'));
    else
      extra.append(
        node('summary', 'Token account and mint'),
        node('p', 'Associated token account'),
        node('div', state.tokenAccount, 'code'),
        node('p', 'Circle USDC mint'),
        node('div', mint, 'code'),
      );
    body.append(extra);
  }
  {
    if (a === 'USDC' || !isBase) p(isBase ? 'Fund your Base gas account with ETH to pay withdrawal fees.' : 'Keep some SOL in this vault for withdrawal fees, including USDC withdrawals.');
    if (!isBase && state.rentLamports) p('Vault storage requires ' + amount(state.rentLamports,'SOL') + ' SOL, in addition to spendable funds.');
    button(buttons(), 'I’ve sent it · refresh balance', 'primary', () =>
      action(async () => {
        await refresh();
        close();
        message('Mainnet balances updated.');
      }),
    );
    return;
  }

}
let ethUsdQuote;
function showEthUsd(input) {
  const hint = node('small', '', 'usd-hint');
  hint.id = 'withdraw-usd';
  input.setAttribute('aria-describedby',hint.id);
  input.after(hint);
  let loading = false, failed = false;
  async function update() {
    const value = input.value.trim();
    if (!/^\d+(?:\.\d{0,18})?$/.test(value)) { hint.textContent = ''; return; }
    if (ethUsdQuote && Date.now()-ethUsdQuote.time < 60000) {
      const usd = Number(value)*ethUsdQuote.rate;
      hint.textContent = 'Estimated value: ' + (usd > 0 && usd < 0.01 ? '< $0.01' :
        usd.toLocaleString('en-US',{style:'currency',currency:'USD'})) + ' USD';
      return;
    }
    hint.textContent = failed ? 'USD estimate unavailable' : 'Getting USD estimate...';
    if (loading || failed) return;
    loading = true;
    try {
      const res = await fetch('/api/mainnet/eth-usd');
      if (!res.ok) throw Error();
      const {rate} = await res.json();
      if (!Number.isFinite(rate) || rate <= 0) throw Error();
      ethUsdQuote = {rate,time:Date.now()};
    } catch { failed = true; }
    finally { loading = false; }
    if (hint.isConnected) update();
  }
  input.addEventListener('input',update);
  update();
}
async function withGasAccountLock(task) {
  if (!navigator.locks) return task();
  return navigator.locks.request('noid-base-gas-' + gasAddress, { ifAvailable: true }, async lock => {
    if (!lock) throw Error('A withdrawal is already running in another tab.');
    return task();
  });
}

async function finishLegacyBaseExit(saved, locked = false) {
  if (saved.reviewed.account !== gasAddress) throw Error('Open the vault that created this withdrawal.');
  const run = async () => {
    dialog('Submitting legacy withdrawal', 'base-mainnet');
    const progress = node('p', 'Checking Base transactions.'); body.append(progress);
    await submitBaseGasJournal(saved.journal, baseProvider,
      async journal => store('legacyGasJournal', { ...saved, journal }),
      (done, total) => { progress.textContent = 'Base transactions confirmed: ' + done + ' / ' + total; });
    const last = saved.journal.transactions.at(-1);
    const transaction = await baseProvider.getTransaction(last.hash);
    const decoded = legacyVaultInterface.decodeFunctionData('authorize', transaction.data);
    if (getAddress(transaction.to) !== getAddress(saved.reviewed.vault) ||
        getAddress(decoded.recipient) !== getAddress(saved.reviewed.to) ||
        decoded.amount !== BigInt(saved.reviewed.amount) || decoded.expiry !== BigInt(saved.reviewed.expiry) ||
        decoded.queries.length !== 4) throw Error('The final legacy transaction does not match your withdrawal.');
    localStorage.removeItem(prefix + 'legacyGasJournal');
    dialog('Legacy withdrawal included', 'base-mainnet');
    p('Your legacy vault paid ' + amount(saved.reviewed.amount, 'ETH') + ' ETH on Base.');
    body.append(explorerLink(last.hash, 'View transaction on BaseScan'));
  };
  if (locked) await run(); else await withGasAccountLock(run);
}

async function openLegacyBase() {
  if (!isBase) throw Error('Open the Base wallet to access a legacy Base vault.');
  const root = await unlock(device);
  let owner;
  try {
    const { meta } = await prove(root, '0'.repeat(64), '0'.repeat(64), legacyBaseDomain);
    owner = hexlify(Uint8Array.from(meta.authority_commitment));
    gasAddress = (await baseGasAccount(root)).address;
  } finally { root.fill(0); }
  const saved = read('legacyGasJournal', null);
  if (saved) {
    if (saved.reviewed.commitment !== owner) throw Error('The pending withdrawal belongs to another recovery code.');
    dialog('Resume legacy withdrawal', 'base-mainnet');
    p('Resume the signed withdrawal before starting another.');
    button(buttons(), 'Resume withdrawal', 'primary', () => action(() => finishLegacyBaseExit(saved)));
    button(buttons(), 'Review a failed withdrawal', 'outline', () => action(() => withGasAccountLock(async () => {
      const receipts = await Promise.all(saved.journal.transactions.map(entry => baseProvider.getTransactionReceipt(entry.hash)));
      if (!receipts.some(receipt => receipt?.status === 0)) throw Error('No rejected transaction was found. Resume the existing withdrawal.');
      const codeBytes = await baseProvider.getCode(saved.reviewed.vault);
      const counter = codeBytes === '0x' ? 0n : await new Contract(saved.reviewed.vault,legacyVaultInterface,baseProvider).nonce();
      if (counter !== BigInt(saved.reviewed.nonce)) throw Error('The vault counter changed. Check the withdrawal on Base.');
      localStorage.removeItem(prefix + 'legacyGasJournal');
      await openLegacyBase();
    })));
    return;
  }
  const vault = legacyBaseAddress(owner);
  const codeBytes = await baseProvider.getCode(vault);
  const nonce = codeBytes === '0x' ? 0n : await new Contract(vault, legacyVaultInterface, baseProvider).nonce();
  const balance = await baseProvider.getBalance(vault);
  dialog('Legacy Base vault', 'base-mainnet');
  p('Legacy vault balance: ' + amount(balance, 'ETH') + ' ETH');
  code(vault);
  p('Your gas account pays the network fees. Fund this account with Base ETH.');
  code(gasAddress);
  button(body, 'Copy gas account address', 'text', () => copy(gasAddress));
  button(body, 'Withdraw gas account ETH', 'text', () => action(withdrawGasAccount));
  if (balance === 0n) return;
  const recipient = field('Recipient address'), quantity = field('Amount in ETH');
  quantity.inputMode = 'decimal';
  button(buttons(), 'Use maximum', 'outline', () => { quantity.value = amount(balance, 'ETH'); });
  button(buttons(), 'Review withdrawal', 'primary', () => action(async () => {
    const destination = getAddress(recipient.value.trim());
    if (!/^\d+(?:\.\d{1,18})?$/.test(quantity.value.trim())) throw Error('Enter a valid ETH amount.');
    const value = parseUnits(quantity.value.trim(),18);
    if (destination === ZeroAddress || destination === vault || value <= 0n || value > balance)
      throw Error('Choose a valid recipient and amount.');
    const price = BigInt(await baseProvider.send('eth_gasPrice', []));
    const lengths = [10600,126900,126900,126900,126900,126900,57000];
    if (codeBytes === '0x') lengths.unshift(900);
    const execution = 16000000n * BigInt(lengths.length) * price;
    const oracle = new Contract('0x420000000000000000000000000000000000000F',
      ['function getL1FeeUpperBound(uint256) view returns(uint256)'], baseProvider);
    const l1 = (await Promise.all(lengths.map(length => oracle.getL1FeeUpperBound(length)))).reduce((sum,fee)=>sum+fee,0n);
    const gasBalance = await baseProvider.getBalance(gasAddress);
    dialog('Review legacy withdrawal', 'base-mainnet');
    details([['Recipient',destination],['Amount',amount(value,'ETH')+' ETH'],
      ['Maximum execution gas',amount(execution,'ETH')+' ETH'],['Estimated Base data fee',amount(l1,'ETH')+' ETH'],
      ['Gas account balance',amount(gasBalance,'ETH')+' ETH']]);
    p('Base data fees can change after approval; the actual charge may exceed this estimate.');
    if (gasBalance < execution+l1) {
      p('For the current estimate, fund the gas account with another ' + amount(execution+l1-gasBalance,'ETH') + ' ETH and review again.');
      code(gasAddress); return;
    }
    const expiry=String(BigInt(await baseProvider.getBlockNumber())+2400n);
    const reviewed={vault,commitment:owner,account:gasAddress,to:destination,amount:String(value),nonce:String(nonce),expiry,
      gasPrice:String(price),gasLimits:lengths.map(()=>String(16000000)),maxExecutionFeeWei:String(execution),maxL1FeeWei:String(l1)};
    button(buttons(),'Approve with passkey','primary',()=>action(()=>withGasAccountLock(async()=>{
      if (read('legacyGasJournal',null)||read('userGasJournal',null)||read('gasTransfer',null)) throw Error('Resume the existing transaction first.');
      const seed=await unlock(device);
      try {
        const digest=legacyBaseDigest(reviewed);
        dialog('Preparing legacy withdrawal','base-mainnet'); p('Your device is creating the proof. Keep this page open.');
        const packet=await prove(seed,digest.request.slice(2),digest.context.slice(2),legacyBaseDomain);
        if(hexlify(Uint8Array.from(packet.meta.authority_commitment))!==owner) throw Error('Passkey belongs to another legacy vault.');
        const id=crypto.randomUUID().replaceAll('-','');
        await api('prepare-legacy-proof',{id,commitment:owner.slice(2),vault,asset:'ETH',to:destination,amount:String(value),
          nonce:String(nonce),expiry,request:digest.request.slice(2),context:digest.context.slice(2),proof:packet.proof});
        let result;
        for(;;){result=await api('status',{id});if(result.state==='confirmed')break;if(result.state!=='pending')throw Error(result.error||'Proof preparation stopped.');await new Promise(resolve=>setTimeout(resolve,1200));}
        if(result.vault!==vault)throw Error('Prepared proof belongs to another legacy vault.');
        const journal=await signLegacyBaseExit({root:seed,reviewed,calls:result.calls,provider:baseProvider,checker:baseChecker});
        const saved={id,reviewed,journal};store('legacyGasJournal',saved);
        await finishLegacyBaseExit(saved,true);
      } finally {seed.fill(0);}
    })));
  }));
}

async function finishUserGasWithdrawal(saved, locked = false) {
  if (!current || saved.reviewed.vault !== current.vault || saved.journal.account !== gasAddress)
    throw Error('Open the vault that created this withdrawal.');
  const run = async () => {
    dialog('Submitting withdrawal', chain);
    const progress = node('p', 'Checking Base transactions.');
    body.append(progress);
    const persist = async journal => store('userGasJournal', { ...saved, journal });
    await submitBaseGasJournal(saved.journal, baseProvider, persist, (done, total) => {
      progress.textContent = 'Base transactions confirmed: ' + done + ' / ' + total;
    });
    const hashes = saved.journal.transactions.map(entry => entry.hash);
    const proofTransactions = hashes.slice(hashes.length - 7);
    const verified = await verifyBaseReceipt({ ...saved.reviewed, relayer: gasAddress,
      feeWei: '0', signature: hashes.at(-1) }, base.usdc);
    const record = { ...saved.reviewed, ...verified, id: saved.id, mode: 'withdraw',
      chain, relayer: gasAddress, feeWei: '0', signature: hashes.at(-1),
      proofTransactions, confirmedGroups: 7, displayedAt: Date.now(),
      creationTransaction: hashes.length === 8 ? hashes[0] : null };
    verifiedBaseReceipts.add(record.signature);
    if (!activity.some(item => item.id === record.id)) activity.unshift(record);
    store('activity', activity);
    localStorage.removeItem(prefix + 'userGasJournal');
    close();
    await refresh();
    message('Withdrawal included on Base.');
  };
  if (locked) await run(); else await withGasAccountLock(run);
}

async function finishGasTransfer(saved) {
  if (saved.account !== gasAddress) throw Error('Open the vault that created this gas transfer.');
  dialog('Sending gas account ETH', chain);
  p('Waiting for Base confirmation.');
  const receipt = await submitBaseGasTransfer(saved, baseProvider, async journal => store('gasTransfer', journal));
  localStorage.removeItem(prefix + 'gasTransfer');
  void refreshGasOverview();
  dialog('Gas account transfer included', chain);
  p('The transfer is included on Base.');
  body.append(explorerLink(receipt.hash, 'View transaction on BaseScan'));
}

function withdrawGasAccount() {
  const saved = read('gasTransfer', null);
  if (saved) {
    dialog('Resume gas account transfer', chain);
    p('A signed gas account transfer is awaiting confirmation.');
    button(buttons(), 'Resume transfer', 'primary', () => action(() => withGasAccountLock(() => finishGasTransfer(saved))));
    button(buttons(), 'Review a failed transfer', 'outline', () => action(() => withGasAccountLock(async () => {
      const receipt = await baseProvider.getTransactionReceipt(saved.hash);
      if (!receipt || receipt.status !== 0) throw Error('No rejected transfer was found. Resume the existing transfer.');
      localStorage.removeItem(prefix + 'gasTransfer');
      withdrawGasAccount();
    })));
    return;
  }
  dialog('Withdraw gas account ETH', chain);
  const to = field('Recipient address'), qty = field('Amount in ETH');
  qty.inputMode = 'decimal';
  button(buttons(), 'Review transfer', 'primary', () => action(async () => {
    const destination = getAddress(to.value.trim());
    if (!/^\d+(?:\.\d{1,18})?$/.test(qty.value.trim())) throw Error('Enter a valid ETH amount.');
    const value = parseUnits(qty.value.trim(), 18);
    if (value <= 0n || destination === ZeroAddress || destination === gasAddress) throw Error('Choose a valid amount and recipient.');
    const price = BigInt(await baseProvider.send('eth_gasPrice', []));
    const estimated = await baseProvider.estimateGas({ from: gasAddress, to: destination, value });
    const gasLimit = estimated * 120n / 100n;
    const execution = gasLimit * price;
    const oracle = new Contract('0x420000000000000000000000000000000000000F',
      ['function getL1FeeUpperBound(uint256) view returns(uint256)'], baseProvider);
    const l1 = await oracle.getL1FeeUpperBound(500);
    const balance = await baseProvider.getBalance(gasAddress);
    if (balance < value + execution + l1) throw Error('The gas account needs enough ETH for the transfer and network fees.');
    const reviewed = { account: gasAddress, to: destination, value: String(value), gasLimit: String(gasLimit),
      gasPrice: String(price), maxExecutionFeeWei: String(execution), maxL1FeeWei: String(l1) };
    dialog('Review gas account transfer', chain);
    details([['Recipient', destination], ['Amount', amount(value, 'ETH') + ' ETH'],
      ['Maximum execution gas', amount(execution, 'ETH') + ' ETH'], ['Estimated Base data fee', amount(l1, 'ETH') + ' ETH']]);
    p('Base data fees can change after approval; the actual charge may exceed this estimate.');
    button(buttons(), 'Approve with passkey', 'primary', () => action(() => withGasAccountLock(async () => {
      if (read('userGasJournal', null) || read('legacyGasJournal', null) || read('gasTransfer', null)) throw Error('Resume the existing transaction first.');
      const root = await unlock(device);
      try {
        const journal = await signBaseGasTransfer(root, reviewed, baseProvider);
        store('gasTransfer', journal);
        await finishGasTransfer(journal);
      } finally { root.fill(0); }
    })));
  }));
}

async function baseWithdrawalGasQuote(initialized) {
  const price = BigInt(await baseProvider.send('eth_gasPrice', []));
  const lengths = [10600, 126900, 126900, 126900, 126900, 126900, 57000];
  if (!initialized) lengths.unshift(900);
  const gasLimits = lengths.map(() => '16000000');
  const execution = 16000000n * BigInt(lengths.length) * price;
  const oracle = new Contract('0x420000000000000000000000000000000000000F',
    ['function getL1FeeUpperBound(uint256) view returns(uint256)'], baseProvider);
  const dataFees = await Promise.all(lengths.map(length => oracle.getL1FeeUpperBound(length)));
  const l1 = dataFees.reduce((sum, fee) => sum + fee, 0n);
  const gasBalance = BigInt(await baseProvider.send('eth_getBalance', [gasAddress, 'latest']));
  return { price, gasLimits, execution, l1, gasBalance };
}

function withdrawWithUserGas(a = 'ETH', recipient = '', quantity = '') {
  if (read('gasTransfer', null)) return withdrawGasAccount();
  if (read('legacyGasJournal', null)) return openLegacyBase();
  const saved = read('userGasJournal', null);
  if (saved) {
    dialog('Resume withdrawal', chain);
    p('A signed withdrawal is waiting for confirmation. Resume it before starting another.');
    button(buttons(), 'Resume withdrawal', 'primary', () => action(() => finishUserGasWithdrawal(saved)));
    button(buttons(), 'Review a failed withdrawal', 'outline', () => action(() => withGasAccountLock(async () => {
      const receipts = await Promise.all(saved.journal.transactions.map(entry => baseProvider.getTransactionReceipt(entry.hash)));
      if (!receipts.some(receipt => receipt?.status === 0))
        throw Error('No rejected transaction was found. Resume the existing withdrawal.');
      const vault = new Contract(saved.reviewed.vault, ['function nonce() view returns(uint256)'], baseProvider);
      const deployed = await baseProvider.getCode(saved.reviewed.vault);
      const nonce = deployed === '0x' ? 0n : await vault.nonce();
      if (nonce !== BigInt(saved.reviewed.nonce))
        throw Error('The vault counter changed. Check the withdrawal on Base before starting again.');
      localStorage.removeItem(prefix + 'userGasJournal');
      await refresh();
      withdrawWithUserGas(saved.reviewed.asset, saved.reviewed.to, amount(saved.reviewed.amount, saved.reviewed.asset));
    })));
    return;
  }
  dialog('Withdraw on Base', chain);
  const select = assetField(a);
  select.onchange = () => withdrawWithUserGas(select.value);
  p('Available: ' + amount(state.balances[a], a) + ' ' + a);
  const to = field('Recipient address'); to.value = recipient;
  const qty = field('Amount in ' + a); qty.value = quantity; qty.inputMode = 'decimal';
  p('Your gas account pays Base network fees. Fund it with Base ETH.');
  const gasRequirement = node('p', 'Checking the ETH required for this withdrawal…');
  const gasAccountBalance = node('p');
  const gasShortfall = node('p');
  body.append(gasRequirement, gasAccountBalance, gasShortfall);
  code(gasAddress);
  const gasActions = buttons();
  button(gasActions, 'Copy gas account address', 'text', () => copy(gasAddress));
  button(gasActions, 'Withdraw gas account ETH', 'text', () => action(withdrawGasAccount));
  const refreshGas = button(gasActions, 'Refresh gas estimate', 'text', () => updateGasRequirement());
  async function updateGasRequirement() {
    refreshGas.disabled = true;
    gasRequirement.textContent = 'Checking the ETH required for this withdrawal…';
    gasAccountBalance.textContent = '';
    gasShortfall.textContent = '';
    try {
      const { execution, l1, gasBalance } = await baseWithdrawalGasQuote(state.initialized);
      if (!gasRequirement.isConnected) return;
      const required = execution + l1;
      gasRequirement.textContent = 'Estimated gas account balance needed: ' + amount(required, 'ETH') + ' ETH. Base data fees may change.';
      gasAccountBalance.textContent = 'Gas account balance: ' + amount(gasBalance, 'ETH') + ' ETH';
      gasShortfall.textContent = gasBalance < required
        ? 'Estimated additional ETH needed: ' + amount(required - gasBalance, 'ETH') + ' ETH.'
        : 'Your gas account covers the current estimate; fees may change.';
    } catch {
      if (gasRequirement.isConnected) gasRequirement.textContent = 'Gas estimate unavailable. Refresh to try again.';
    } finally {
      refreshGas.disabled = false;
    }
  }
  void updateGasRequirement();
  button(buttons(), 'Use maximum', 'outline', () => { qty.value = amount(state.balances[a], a); });
  button(buttons(), 'Review withdrawal', 'primary', () => action(async () => {
    const destination = getAddress(to.value.trim());
    if (destination === ZeroAddress || destination === current.vault) throw Error('Choose a different recipient.');
    if (!new RegExp('^\\d+(?:\\.\\d{1,' + decimals[a] + '})?$').test(qty.value.trim()))
      throw Error('Enter a valid withdrawal amount.');
    const units = parseUnits(qty.value.trim(), decimals[a]);
    await refresh();
    if (units <= 0n || units > BigInt(state.balances[a])) throw Error('Amount exceeds the vault balance.');
    const { price, gasLimits, execution, l1, gasBalance } = await baseWithdrawalGasQuote(state.initialized);
    dialog('Review withdrawal', chain);
    details([['Recipient', destination], ['Amount', amount(units, a) + ' ' + a],
      ['Maximum execution gas', amount(execution, 'ETH') + ' ETH'],
      ['Estimated Base data fee', amount(l1, 'ETH') + ' ETH'],
      ['Gas account balance', amount(gasBalance, 'ETH') + ' ETH']]);
    p('Base data fees can change after approval; the actual charge may exceed this estimate.');
    if (gasBalance < execution + l1) {
      p('For the current estimate, add ' + amount(execution + l1 - gasBalance, 'ETH') + ' ETH to the gas account, then review again.');
      code(gasAddress);
      button(buttons(), 'Back', 'outline', () => withdrawWithUserGas(a, destination, qty.value));
      return;
    }
    const expiry = String(BigInt(await baseProvider.getBlockNumber()) + 2400n);
    const reviewed = { vault: current.vault, commitment: '0x' + current.commitment, account: gasAddress,
      asset: a, to: destination, amount: String(units), expiry, nonce: state.nonce,
      gasPrice: String(price), gasLimits, maxExecutionFeeWei: String(execution), maxL1FeeWei: String(l1),
      approvedAt: Date.now() };
    button(buttons(), 'Approve with passkey', 'primary', () => action(() => withGasAccountLock(async () => {
      if (read('userGasJournal', null)) throw Error('Resume the existing withdrawal first.');
      const root = await unlock(device);
      try {
        const digest = feeDigest({ chainId: 8453, vault: reviewed.vault, parameters, nonce: reviewed.nonce,
          asset: a === 'ETH' ? ZeroAddress : base.usdc, recipient: destination, amount: units,
          expiry, relayer: gasAddress, feeWei: 0 });
        dialog('Preparing withdrawal', chain);
        p('Your device is creating the proof. Keep this page open.');
        const packet = await prove(root, digest.request.slice(2), digest.context.slice(2));
        if (hexlify(Uint8Array.from(packet.meta.authority_commitment)) !== reviewed.commitment)
          throw Error('Passkey belongs to another vault.');
        const id = crypto.randomUUID().replaceAll('-', '');
        await api('prepare-user-proof', { id, commitment: current.commitment, vault: reviewed.vault,
          asset: a, to: destination, amount: String(units), nonce: reviewed.nonce, expiry,
          relayer: gasAddress, request: digest.request.slice(2), context: digest.context.slice(2), proof: packet.proof });
        let result;
        for (;;) {
          result = await api('status', { id });
          if (result.state === 'confirmed') break;
          if (result.state !== 'pending') throw Error(result.error || 'Proof preparation stopped. Review again.');
          await new Promise(resolve => setTimeout(resolve, 1200));
        }
        if (result.vault !== reviewed.vault) throw Error('Prepared proof belongs to another vault.');
        const journal = await prepareBaseUserWithdrawal({ root, reviewed, calls: result.calls,
          vaultCode: __MAINNET_VAULT_CODE__, provider: baseProvider, checker: baseChecker });
        const saved = { id, reviewed, journal };
        store('userGasJournal', saved);
        await finishUserGasWithdrawal(saved, true);
      } finally { root.fill(0); }
    })));
  }));
}

function withdraw(a = native, recipient = '', quantity = '') {
  if (isBase) return withdrawWithUserGas(a, recipient, quantity);
  return solScreens.withdraw(a, recipient, quantity);
}
function retiredRelayWithdrawal(a = native, recipient = '', quantity = '') {
  dialog('Withdraw on ' + networkName, chain);
  const select = assetField(a);
  select.onchange = () => withdraw(select.value);
  p('Available: ' + amount(state.balances[a], a) + ' ' + a);
  const to = field('Recipient address');
  to.placeholder = isBase ? '0x… ' + networkName + ' address' : 'Solana wallet address';
  to.value = recipient;
  const qty = field('Amount in ' + a);
  qty.inputMode = 'decimal';
  qty.placeholder = '0.00';
  qty.value = quantity;
  function destination() {
    let dest;
      try {
        dest = isBase ? getAddress(to.value.trim()) : new PublicKey(to.value.trim()).toBase58();
      } catch {
        throw Error('Enter a valid ' + networkName + ' address.');
      }
      if (dest === current.vault || (isBase && dest === ZeroAddress))
        throw Error('Choose a different recipient.');
      return dest;
  }
  let maxQuote;
  const label = qty.previousElementSibling;
  const heading = node('div', undefined, 'amount-heading');
  label.before(heading);
  heading.append(label);
  const maxButton = button(heading, 'Max', 'max-amount', () => action(async () => {
    const dest = destination();
    select.disabled = to.disabled = qty.disabled = true;
    try {
      await refresh();
      if (BigInt(state.balances[a]) === 0n) throw Error('Your available ' + a + ' balance is zero.');
      const q = await api('quote',{commitment:current.commitment,vault:current.vault,asset:a,to:dest,amount:'max'});
      if (q.unavailable) {
        qty.value = '';
        qty.dispatchEvent(new Event('input'));
        throw Error('Available: ' + amount(q.nativeBalance,native) + ' ' + native + '. Quoted fee: ' +
          amount(isBase ? q.feeWei : q.feeLamports,native) + ' ' + native + '. No amount can be sent at this quote.');
      }
      if (q.to !== dest || q.asset !== a || q.vault !== current.vault || !/^\d+$/.test(q.amount))
        throw Error('The maximum quote does not match this withdrawal.');
      qty.value = amount(q.amount,a);
      qty.dispatchEvent(new Event('input'));
      maxQuote = {quote:q,received:Date.now()};
    } finally { select.disabled = to.disabled = qty.disabled = false; }
  }));
  maxButton.setAttribute('aria-label', 'Use maximum withdrawable amount');
  qty.oninput = to.oninput = () => { maxQuote = undefined; message(''); };
  if (a === 'ETH') showEthUsd(qty);
  button(buttons(), 'Review withdrawal', 'primary', () =>
    action(async () => {
      const dest = destination();
      const value = qty.value.trim();
      if (!new RegExp('^\\d+(?:\\.\\d{1,' + decimals[a] + '})?$').test(value))
        throw Error('Enter a positive amount with up to ' + decimals[a] + ' decimal places.');
      const units = parseUnits(value, decimals[a]);
      await refresh();
      if (units <= 0n || units > BigInt(state.balances[a]))
        throw Error('Amount exceeds the available balance or is zero.');
      const cached = maxQuote?.quote;
      const quote = cached && cached.to === dest && cached.amount === String(units) && cached.nonce === state.nonce &&
        Date.now() - maxQuote.received < 60000 ? cached : await api('quote', {
            commitment: current.commitment,
            vault: current.vault,
            asset: a,
            to: dest,
            amount: String(units),
          });
      const fee = isBase ? quote.feeWei : quote.feeLamports;
      if (
        quote &&
        (quote.vault !== current.vault ||
          quote.to !== dest ||
          quote.amount !== String(units) ||
          quote.asset !== a ||
          quote.nonce !== state.nonce ||
          quote.relayer !== (isBase ? base.sponsor : sponsor) ||
          !/^\d+$/.test(fee))
      )
        throw Error('The fee quote does not match your withdrawal.');
      const totalNative = (a === native ? units : 0n) + BigInt(fee);
      if (quote && totalNative > BigInt(state.balances[native]))
        throw Error(
          'Quoted fee: ' + amount(fee,native) + ' ' + native + '. Including the payment, you need ' +
          amount(totalNative,native) + ' ' + native + '. Your vault is short by ' +
          amount(totalNative-BigInt(state.balances[native]),native) + ' ' + native + '.'
        );
      const expiry = quote?.expiry ?? state.expiry;
      const intent = isBase
        ? feeDigest({
            ...(quote ? { feeWei: quote.feeWei, relayer: quote.relayer } : {}),
            chainId: base.chainId,
            vault: current.vault,
            parameters,
            nonce: state.nonce,
            asset: a === 'ETH' ? ZeroAddress : base.usdc,
            recipient: dest,
            amount: units,
            expiry,
          })
        : solanaIntent({
            genesis,
            program,
            vault: current.vault,
            recipient: dest,
            parameters,
            nonce: state.nonce,
            expiry, relayer: quote.relayer, feeLamports: fee,
            mint: a === 'USDC' ? mint : null,
            amount: units,
          });
      const fields = {
        asset: a,
        to: dest,
        vault: current.vault,
        amount: String(units),
        nonce: state.nonce,
        expiry,
        ...(quote ? { quoteId: quote.id, ...(isBase ? { feeWei: fee } : { feeLamports: fee }), relayer: quote.relayer } : {}),
        request: intent.request.slice(2),
        context: intent.context.slice(2),
      };
      dialog('Review withdrawal', chain);
      const payment = amount(units, a) + ' ' + a;
      const feeText = amount(fee, native) + ' ' + native;
      p('Recipient receives on ' + networkName);
      body.append(node('div', payment, 'receipt-amount'));
      code(dest);
      details([
        ['Withdrawal fee paid from your vault', feeText],
        ['Total leaving your vault', a === native ? amount(totalNative, native) + ' ' + native : payment + ' + ' + feeText],
      ]);
      if (a === native && BigInt(fee) > units)
        body.append(node('p', 'The fee is higher than the amount you are sending.', 'fee-notice'));
      if (quote.includesCreation)
        p('This first withdrawal also sets up your vault contract on ' + networkName + '. The quoted fee covers setup and proof verification.');
      const relayInfo = node('details', undefined, 'token-details');
      relayInfo.append(node('summary','View relay fee recipient'),node('div',quote.relayer,'code'));
      body.append(relayInfo);
      p('When you approve, your device builds a NOID proof for this payment. The relay submits it. Once verified, the vault sends the payment and pays the relay.');
      p(isBase ? 'Estimated time after approval: 1\u20134 minutes.' : 'Timing depends on your device and the network. Track confirmation in Activity.');
      const row = buttons();
      button(row, 'Back', 'outline', () => withdraw(a, dest, value));
      button(row, 'Approve with passkey', 'primary', () =>
        action(async () => {
          let approvedAt;
          const seed = await unlock(device, () => {
            approvedAt = Date.now();
          });
          dialog('Creating your NOID proof', chain);
          const stage = node('div',undefined,'proof-progress withdrawal-proof');
          const text = node('div');
          const clock = node('small',undefined,'proof-elapsed');
          clock.setAttribute('role','timer');
          text.append(node('p','Your device is authorizing ' + payment + ' to ' + short(dest) + ' on ' + networkName + '.'),clock);
          stage.append(proofMark(true),text);
          body.append(stage);
          const tick = () => { clock.textContent = 'Elapsed ' + duration(Date.now() - approvedAt); };
          tick();
          const ticker = setInterval(tick,1000);
          let packet;
          try {
            packet = await prove(seed, fields.request, fields.context);
            if (hexlify(Uint8Array.from(packet.meta.authority_commitment)).slice(2) !== current.commitment)
              throw Error('Passkey belongs to another vault.');
          } catch (error) {
            dialog('Proof could not be created', chain);
            p('Your withdrawal has not been submitted.');
            button(buttons(),'Back to withdrawal','outline',() => withdraw(a,dest,value));
            throw error;
          } finally {
            clearInterval(ticker);
            seed.fill(0);
          }
          await submit('withdraw', { ...fields, proof: packet.proof }, approvedAt);
        }),
      );
    }),
  );
}
function proofMark(pulse) {
  const mark = node('span',undefined,'noid-progress-mark' + (pulse ? ' pulse' : ''));
  mark.setAttribute('aria-hidden','true');
  const logo = node('img');
  logo.src = 'noid-logo.png';
  logo.alt = '';
  const ns = 'http://www.w3.org/2000/svg';
  const ring = document.createElementNS(ns,'svg');
  ring.setAttribute('viewBox','0 0 48 48');
  const arc = document.createElementNS(ns,'circle');
  for (const [name,value] of Object.entries({cx:24,cy:24,r:21,pathLength:100,'stroke-dasharray':'0 100'}))
    arc.setAttribute(name,String(value));
  ring.append(arc);
  mark.append(logo,ring);
  return mark;
}
function panel(label, progress) {
  $('job').hidden = false;
  const tracking = pending.mode === 'withdraw';
  const mark = $('job-mark');
  mark.hidden = !tracking;
  $('job-payment').hidden = !tracking;
  if (tracking) {
    if (!mark.firstChild) mark.append(proofMark(false));
    const percent = progress ? (100 * progress.confirmed / progress.total) : 0;
    mark.querySelector('circle').setAttribute('stroke-dasharray',percent + ' 100');
    $('job-payment').textContent = amount(pending.amount,pending.asset) + ' ' + pending.asset + ' to ' + short(pending.to);
  }
  $('job-title').textContent =
    tracking && progress ? 'Verifying your NOID proof on ' + (isBase ? 'Base' : 'Solana') :
    pending.mode === 'withdraw'
      ? 'Withdrawal in progress'
      : pending.mode === 'deposit'
        ? 'Deposit in progress'
        : 'Activating vault';
  if ($('job-label').textContent !== label) $('job-label').textContent = label;
  const bar = $('progress');
  if (progress) {
    bar.max = progress.total;
    bar.value = progress.confirmed;
  } else bar.removeAttribute('value');
  const tick = () => {
    if (!pending?.approvedAt) {
      $('elapsed').textContent = '';
      return;
    }
    const elapsed = Date.now() - pending.approvedAt;
    $('elapsed').textContent = duration(elapsed) + ' elapsed';
  };
  tick();
  if (!timer) timer = setInterval(tick, 1000);
}
function clearJob() {
  clearInterval(timer);
  timer = null;
  pending = null;
  localStorage.removeItem(prefix + 'pending');
  $('job').hidden = true;
  $('job-mark').replaceChildren();
  $('resume').hidden = true;
  paint();
}
async function submit(mode, fields, approvedAt) {
  if (pending) throw Error('A request is already pending');
  const id = crypto.randomUUID().replaceAll('-', '');
  pending = {
    id,
    mode,
    approvedAt,
    vault: current.vault,
    asset: fields.asset,
    amount: fields.amount,
    to: fields.to,
      nonce: fields.nonce,
    feeWei: fields.feeWei, feeLamports: fields.feeLamports, relayer: fields.relayer,
  };
  store('pending', pending);
  close();
  message('');
  panel('Contacting the relay…');
  try {
    await api(mode, { id, commitment: current.commitment, ...fields });
  } catch (e) {
    if (e.status && e.status < 500) clearJob();
    else $('resume').hidden = false;
    throw e;
  }
  await monitor();
}
async function monitor() {
  if (!pending || monitoring) return;
  monitoring = true;
  paint();
  $('resume').hidden = true;
  panel('Checking the relay…');
  try {
    for (;;) {
      const s = await api('status', { id: pending.id });
      if (s.state === 'paused') {
        panel('Connection interrupted. Resume this same request.');
        $('resume').hidden = false;
        return;
      }
      if (s.state === 'error') {
        clearJob();
        throw Error(s.error || 'Transaction failed');
      }
      if (s.state === 'confirmed') {
        if (
          s.vault !== pending.vault ||
          !(isBase
            ? /^0x[0-9a-f]{64}$/.test(s.signature) && s.chain === chain
            : /^[1-9A-HJ-NP-Za-km-z]{70,100}$/.test(s.signature)) ||
          (pending.mode === 'withdraw' &&
            (pending.asset !== s.asset ||
              pending.amount !== s.amount ||
              pending.to !== s.to ||
              (s.chain !== chain || s.feeWei !== pending.feeWei || s.feeLamports !== pending.feeLamports || s.relayer !== pending.relayer) ||
              (!isBase && !s.finalized)))
        )
          throw Error('Receipt does not match your request.');
        const verified = isBase && pending.mode === 'withdraw'
          ? await verifyBaseReceipt({ ...pending, signature: s.signature }, base.usdc)
          : {};
        if (isBase && pending.mode === 'withdraw') verifiedBaseReceipts.add(s.signature);
        const record = { ...pending, ...s, ...verified };
        const stamp = Date.now();
        record.displayedAt = stamp;
        record.elapsedMs = pending.approvedAt ? stamp - pending.approvedAt : null;
        if (!activity.some((r) => r.id === record.id)) {
          activity.unshift(record);
          store('activity', activity);
        }
        clearJob();
        render();
        if (!current || !proofHashes(record).length) message(
          record.mode === 'withdraw'
            ? (isBase ? 'Withdrawal included on Base · ' : 'Withdrawal confirmed · ') +
                duration(record.elapsedMs) +
                ' after approval.'
            : record.mode === 'deposit'
              ? 'Deposit confirmed.'
              : 'Vault activated.',
        );
        if (current)
          try {
            await refresh();
          } catch {
            message('Transaction confirmed. Refresh to update the balances.');
          }
        return;
      }
      if (s.progress)
        panel(
          pending.mode === 'withdraw' ? s.progress.confirmed + ' of ' + s.progress.total + ' proof steps confirmed.' +
            (s.progress.confirmed === s.progress.total ? ' Checking the payout receipt.' : '') :
          s.progress.confirmed === s.progress.total
            ? isBase
              ? 'Checking the Base payout receipt…'
              : 'Waiting for the finalized receipt…'
            : 'Proof groups confirmed: ' + s.progress.confirmed + ' / ' + s.progress.total,
          s.progress,
        );
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  } catch (e) {
    if (e.status === 404) clearJob();
    message(e.message, true);
    if (pending) $('resume').hidden = false;
  } finally {
    monitoring = false;
    paint();
  }
}
$('refresh').onclick = () => action(async () => {
  await refresh();
  for (const feed of [historyFor('Base',isBase && current?.vault),historyFor('Base legacy',isBase && legacyHistoryVault),historyFor('NOID',nativeOwner)]) {
    if (feed) void loadHistory(feed);
  }
});
$('address').onclick = () => action(() => deposit());
$('resume').onclick = async () => {
  try {
    await api('resume', { id: pending.id });
    await monitor();
  } catch (e) {
    if (e.status === 404) {
      clearJob();
      message('The relay has no record of this request. Review your withdrawal again.', true);
      return;
    }
    message(e.message, true);
  }
};
const solScreens = solanaScreens({api,dialog,p,code,field,buttons,button,details,node,body,action,unlock,device,prove,read,store,refresh,copy,message,
  legacyCurrent:()=>({commitment:current.commitment,vault:solMigrationState?.old?.vault}),legacyState:()=>solMigrationState?.old,
  remove:key=>localStorage.removeItem(prefix+key),state:()=>state,current:()=>current,gasAddress:()=>gasAddress,
  record:r=>{activity=[r,...activity.filter(v=>v.id!==r.id)];store('activity',activity);render();}});
document.querySelector('[data-action=recovery]').onclick = () => action(recovery);
render();
void refreshHoldingNotice();
setInterval(refreshHoldingNotice, 30000);
document.addEventListener('visibilitychange', refreshHoldingNotice);
const initialAsset = new URL(location.href).searchParams.get('asset');
void checkAvailability().then(() => {
  if (!pending && !sheet.open && !retired && reserveAssets.some(([n,s]) => n === chain && s === initialAsset)) {
    const url = new URL(location.href);
    url.searchParams.delete('asset');
    history.replaceState(null,'',url);
    void action(() => openAsset(chain,initialAsset));
  }
});
if (!retired && pending) monitor();
setInterval(() => {
  if (document.hidden) return;
  if (current && gasAddress && gasOverview.status !== 'loading' && Date.now()-gasOverview.updated >= 60000)
    void refreshGasOverview();
  for (const feed of historyFeeds.values()) {
    if (feed.address !== nativeOwner && feed.address !== current?.vault && feed.address !== legacyHistoryVault) continue;
    if (!feed.busy && !feed.error && Date.now()-feed.updated >= 60000) void loadHistory(feed);
  }
},60000);
let checkingSettlement = false;
async function checkSettlement() {
  if (!isBase || !current || checkingSettlement) return;
  checkingSettlement = true;
  try {
    for (const row of activity.filter(
      (r) => r.vault === current.vault && r.mode === 'withdraw' && (!r.finalized || !verifiedBaseReceipts.has(r.signature)),
    )) {
      let s;
      try {
        s = await verifyBaseReceipt(row, base.usdc);
      } catch {
        if (verifiedBaseReceipts.delete(row.signature)) render();
        continue;
      }
      const newlyVerified = !verifiedBaseReceipts.has(row.signature);
      verifiedBaseReceipts.add(row.signature);
      if (
        newlyVerified || s.finalized ||
        s.canonical !== row.canonical ||
        (s.canonical && s.blockHash !== row.blockHash)
      ) {
        row.canonical = s.canonical;
        if (s.canonical) {
          row.blockHash = s.blockHash;
          row.block = s.block;
        }
        if (s.finalized && !row.finalized) {
          row.finalitySeenAt = Date.now();
        }
        row.finalized = s.finalized;
        store('activity', activity);
        render();
      }
    }
  } catch {
    /* A later poll rechecks the receipt. */
  } finally {
    checkingSettlement = false;
  }
}
if (isBase) setInterval(checkSettlement, 8000);
