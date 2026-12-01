const byId = id => document.getElementById(id);
const page = document.querySelector('main');
function status(message, bad = false) { const line = byId('status'); line.textContent = message; line.classList.toggle('bad', bad); }
// Disable controls, not the page: progress and the live status remain accessible.
// Keep each control's intended state separate from the temporary operation lock.
let busyControls, deferredFocus, shownView, shownStep, baseConfirmationUpdate;
function focusElement(element) {
  if (!element) return;
  if (element.disabled) { if (busyControls) deferredFocus = element; return; }
  if (!element.getClientRects().length) return;
  if (!element.matches('button, input, select, textarea, a[href], [tabindex]')) element.tabIndex = -1;
  deferredFocus = undefined;
  element.focus();
}
function setDisabled(control, disabled) {
  const element = typeof control === 'string' ? byId(control) : control;
  if (busyControls) { busyControls.set(element, Boolean(disabled)); element.disabled = true; }
  else element.disabled = Boolean(disabled);
}
async function action(fn) {
  if (busyControls) return;
  busyControls = new Map([...page.querySelectorAll('button, input, select, textarea')].map(control => [control, control.disabled]));
  for (const control of busyControls.keys()) control.disabled = true;
  page.dataset.busy = 'true';
  try { status('Working…'); await fn(); }
  catch (error) {
    status((error.message || 'Operation failed').replace(/^Error invoking remote method '[^']*': (Error: )?/, ''), true);
    if (byId('resume')) setDisabled('resume', !(await window.signer.pending().catch(() => false)));
  } finally {
    const controls = busyControls; busyControls = undefined;
    for (const [control, disabled] of controls) control.disabled = disabled;
    delete page.dataset.busy;
    const focus = deferredFocus; deferredFocus = undefined;
    if (focus?.isConnected) focusElement(focus);
    void drainBaseConfirmations();
  }
}
const units = (value, decimals) => { const text = value.padStart(decimals + 1, '0'), rest = text.slice(-decimals).replace(/0+$/, ''); return text.slice(0, -decimals) + (rest ? '.' + rest : ''); };
const views = ['dev', 'setup-code', 'setup-backup', 'setup-password', 'setup-passkey', 'login', 'login-passkey', 'wallet'];
function show(view) {
  for (const id of views) { const section = byId(id); if (section) section.hidden = id !== view; }
  byId('bar').hidden = view !== 'wallet';
  if (view !== shownView) focusElement(view === 'wallet' ? byId('address-label') : byId(view).querySelector('h2'));
  shownView = view;
}
let test = true, vault, shownTab = 'receive', historyEntries = [], historyLimit = 20, historyRequest = 0;
window.signer.onProgress(({ message, step }) => {
  status(message);
  if (step) [...byId('steps').children].forEach((item, index) => { item.className = index + 1 < step ? 'done' : index + 1 === step ? 'now' : ''; });
});

// ---- Development form: only in the development build. A release build removes it below. ----
byId('unlock').addEventListener('click', () => action(async () => {
  const input = byId('code'); const code = input.value; input.value = '';
  const state = await window.signer.unlock(code, byId('rpc').value, byId('mode').value, byId('native-rpc').value, byId('witness-rpc').value.trim());
  byId('details').textContent = state.mode === 'native' ? `NOID address: ${state.owner}\nBalance (micro-NOID): ${state.nativeBalance}` :
    `Vault: ${state.vault}\nETH (wei): ${state.eth}\nUSDC (base units): ${state.usdc}`;
  setDisabled('resume', !state.pending); setDisabled('execute', true);
  status(state.pending ? 'A pending withdrawal must be resumed first.' : 'Test vault unlocked.');
}));
byId('review').addEventListener('click', () => action(async () => {
  setDisabled('execute', true);
  byId('reviewed').textContent = (await window.signer.review({ kind: byId('operation').value, asset: byId('asset').value, recipient: byId('recipient').value, amount: byId('amount').value, submitterEndpoint: byId('submitter').value.trim() })).text;
  setDisabled('execute', false); status('Check every detail before continuing.');
}));
byId('review-request').addEventListener('click', () => action(async () => {
  setDisabled('execute', true);
  byId('reviewed').textContent = (await window.signer.reviewRequest(byId('request').value, byId('submitter').value.trim())).text;
  setDisabled('execute', false); status('Check every detail before continuing.');
}));
for (const id of ['request', 'operation', 'asset', 'recipient', 'amount', 'submitter']) byId(id).addEventListener('input', () => { setDisabled('execute', true); byId('reviewed').textContent = ''; });
byId('existing-gas').addEventListener('click', () => action(async () => { const gas = await window.signer.existingGas(); byId('existing-gas-details').textContent = `Previously funded gas account: ${gas.address}\nBalance (wei): ${gas.balance}`; status('Existing gas account checked.'); }));
byId('execute').addEventListener('click', () => action(async () => { setDisabled('execute', true); const result = await window.signer.execute(); setDisabled('resume', !(await window.signer.pending())); status(result.message); }));
byId('resume').addEventListener('click', () => action(async () => { status((await window.signer.resume()).message); setDisabled('resume', !(await window.signer.pending())); }));
byId('wallet-screen').addEventListener('click', () => action(async () => { await window.signer.lock(); await start(); }));

// ---- Wallet screen. The development build reaches it from its form and sends its test endpoints along. ----
const endpoints = () => test ? { rpc: byId('rpc').value, witness: byId('witness-rpc').value.trim(),
  nativeRpc: byId('native-rpc').value.trim(),
  holder: byId('holder-url').value.trim(),
  solanaRpc: byId('solana-rpc').value.trim(), solanaWitness: byId('solana-witness-rpc').value.trim(), solanaService: byId('solana-service').value.trim() } : undefined;
// What differs between the two networks on the wallet screen.
const NETWORKS = {
  native: { name: 'NOID', coin: 'NOID', logo: 'noid-logo.png', decimals: 6, placeholder: 'o1…',
    fee: 'The network fee is paid from this NOID wallet. You see the exact fee before approving.',
    steps: ['Make the NOID proof on this computer', 'Send the signed payment to the NOID node', 'Check six NOID confirmations and the explorer'],
    progress: 'Keep the app open while the proof is made and the payment confirms. The app checks automatically until six confirmations are verified on our NOID node and noidexplorer.org shows the same payment. If the app closes or the connection fails, reopen it and Resume the same payment.' },
  base: { name: 'Base', coin: 'ETH', logo: 'ethereum-mark.svg', decimals: 18, placeholder: '0x…',
    fee: 'The withdrawal fee is paid from the ETH in your vault. You see the exact fee before anything is sent.',
    steps: ['Make the NOID proof on this computer', 'Send the NOID proof to the withdrawal service', 'Both providers verify 600 Base confirmations'],
    progress: 'The NOID proof is made on this computer. After submission the app automatically waits for both providers to verify 600 Base confirmations, usually about two minutes after inclusion on Base. Network or provider delays can take longer. You can use Solana or NOID meanwhile. Reopen and Resume if you close or lock the app.' },
  solana: { name: 'Solana', coin: 'SOL', logo: 'solana-mark.svg', decimals: 9, placeholder: 'Solana wallet address',
    fee: 'The withdrawal fee is paid from the SOL in your vault. You see the exact fee before anything is sent. A Solana withdrawal takes about 6 to 10 minutes.',
    steps: ['Make the two NOID proofs on this computer', 'Send the NOID proofs to the withdrawal service', 'Solana pays the recipient', 'Solana pays the withdrawal fee'],
    progress: 'The two NOID proofs are hash-based. They prove you own the vault without revealing your recovery code. This takes about 6 to 10 minutes. Keep the app open. If it closes, open it again and press Resume.' },
};
const steps = ['send-form', 'send-review-step', 'send-progress', 'send-result'];
function step(name) {
  for (const id of steps) byId(id).hidden = id !== name;
  if (name !== shownStep) focusElement(byId(name).querySelector('h2, input, select'));
  shownStep = name;
}
function tab(name) {
  shownTab = name;
  for (const id of ['receive', 'send', 'history']) {
    byId(id).hidden = id !== name;
    const button = byId('tab-' + id);
    button.setAttribute('aria-selected', String(id === name)); button.tabIndex = id === name ? 0 : -1;
  }
}
function clearHistory(mode) {
  byId('history-coverage').textContent = '';
  byId('history-explorer').removeAttribute('href'); byId('history-explorer').hidden = true;
  byId('history-explorer-note').hidden = true;
  historyRequest++; historyEntries = []; historyLimit = 20;
  const coins = mode === 'native' ? ['NOID'] : mode === 'solana' ? ['SOL', 'USDC'] : ['ETH', 'USDC'];
  byId('history-asset').replaceChildren(...['all', ...coins].map(asset => {
    const option = document.createElement('option'); option.value = asset; option.textContent = asset === 'all' ? 'All assets' : asset; return option;
  }));
  renderHistory();
}
function renderHistory() {
  const filter = byId('history-asset').value, rows = historyEntries.filter(item => filter === 'all' || item.asset === filter);
  const labels = { pending: 'Unfinished', confirmed: 'Confirmed', payoutFailed: 'Not accepted by the recipient', expired: 'Expired — not sent', unknown: 'Outcome unknown', received: 'Incoming' };
  const decimals = { ETH: 18, SOL: 9, USDC: 6, NOID: 6 };
  const logos = { ETH: 'ethereum-mark.svg', SOL: 'solana-mark.svg', USDC: 'usdc-mark.svg', NOID: 'noid-logo.png' };
  const make = (tag, value, className) => {
    const element = document.createElement(tag); if (value != null) element.textContent = value;
    if (className) element.className = className; return element;
  };
  byId('history-empty').hidden = rows.length > 0;
  byId('history-empty').textContent = historyEntries.length ? 'No recorded payments for this asset.' : 'No payments recorded yet.';
  byId('history-list').replaceChildren(...rows.slice(0, historyLimit).map(item => {
    const row = make('li', null, 'history-payment'), top = make('div', null, 'history-summary');
    const logo = make('img', null, 'coin-logo'); logo.src = logos[item.asset]; logo.alt = ''; logo.width = logo.height = 32;
    const description = make('div', null, 'history-description');
    description.append(make('strong', `${item.direction === 'incoming' ? '+ ' : ''}${units(item.amount, decimals[item.asset])} ${item.asset}`),
      make('span', new Date(item.startedAt).toLocaleString(), 'hint'));
    top.append(logo, description, make('span', labels[item.status] || 'Outcome unknown', 'history-state'));
    const detail = make('details'), summary = make('summary', 'Payment details'), fields = make('dl');
    const pairs = [['To', item.recipient], ['From', item.direction === 'incoming' ? item.sender || 'Not available' : item.vault]];
    if (item.fee) {
      const feeLabel = item.fee.status === 'paid' ? 'Fee paid' : item.fee.status === 'uncollected' ? 'Fee not collected' : item.fee.status === 'unknown' ? 'Fee outcome unknown' : 'Approved fee';
      pairs.push([feeLabel, `${units(item.fee.amount, decimals[item.fee.asset])} ${item.fee.asset}`]);
    }
    if (item.direction === 'incoming') pairs.push(['Source', 'Deposit tracker on our server; separate from withdrawal verification']);
    pairs.push(['Transaction ID', item.txid || 'Not yet available']);
    for (const [label, value] of pairs) fields.append(make('dt', label), make('dd', value));
    detail.append(summary, fields);
    if (item.txid) {
      const button = make('button', 'Copy transaction ID', 'quiet'); button.type = 'button'; button.dataset.historyCopy = item.id;
      detail.append(button);
    }
    row.append(top, detail);
    if (['current', 'v2'].includes(item.mode) && item.direction !== 'incoming') row.append(baseHistoryStages(item));
    return row;
  }));
  byId('history-more').hidden = rows.length <= historyLimit;
}
function baseHistoryStages(item) {
  const section = document.createElement('details'); section.className = 'history-stages';
  const summary = document.createElement('summary'), content = document.createElement('div');
  section.append(summary, content);
  const valid = hashes => Array.isArray(hashes) && [7, 8].includes(hashes.length) && hashes.every(hash => /^0x[0-9a-fA-F]{64}$/.test(hash));
  function link(hash, index) {
    const anchor = document.createElement('a'); anchor.className = 'explorer-link stage-hash';
    anchor.href = `https://basescan.org/tx/${hash}`; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
    anchor.textContent = `${hash} ↗`; anchor.setAttribute('aria-label', `View transaction ${hash} on Basescan`);
    anchor.addEventListener('click', event => {
      event.preventDefault();
      void action(async () => { await window.signer.openHistoryStage(item.id, index); status('Transaction opened in your browser.'); });
    });
    return anchor;
  }
  let loading = false, attempted = false, button;
  function paint() {
    content.replaceChildren(); button = undefined;
    const hashes = valid(item.transactions) ? item.transactions : [];
    summary.textContent = hashes.length ? `Withdrawal transactions (${hashes.length})` : 'Withdrawal transactions';
    if (hashes.length) {
      const list = document.createElement('ol'); list.className = 'history-stage-list';
      hashes.forEach((hash, index) => {
        const entry = document.createElement('li'), label = document.createElement('strong');
        const proofIndex = index - (hashes.length === 8 ? 1 : 0);
        label.textContent = proofIndex < 0 ? 'Create vault' : proofIndex === 0 ? 'Initialize proof verification' :
          `Verify proof batch ${proofIndex}${proofIndex === 6 ? ' · Send payment and fee' : ''}`;
        entry.append(label, link(hash, index)); list.append(entry);
      });
      const note = document.createElement('p'); note.className = 'hint';
      note.textContent = 'Stage transaction IDs reported by the withdrawal service. Explorer links open in your browser.';
      content.append(note, list); return;
    }
    const note = document.createElement('p'); note.className = 'hint';
    note.textContent = !item.txid ? 'Transaction IDs will appear after the withdrawal is submitted.' :
      attempted ? 'Earlier stage IDs are unavailable for this withdrawal. The final payment transaction is shown below.' :
      'Expand to load the proof-stage transactions for this withdrawal.';
    content.append(note);
    if (/^0x[0-9a-fA-F]{64}$/.test(item.txid || '')) {
      content.append(link(item.txid, -1));
      button = document.createElement('button'); button.type = 'button'; button.className = 'quiet';
      button.textContent = attempted ? 'Retry loading transactions' : 'Load transactions';
      button.addEventListener('click', () => action(async () => {
        if (loading) return;
        loading = true;
        try {
          const hashes = await window.signer.historyStages(item.id);
          if (!section.isConnected) return;
          item.transactions = hashes; attempted = true; paint(); status('Transaction details updated.');
        } finally { loading = false; }
      }));
      content.append(button);
    }
  }
  paint();
  section.addEventListener('toggle', () => { if (section.open && !attempted && !loading && !busyControls) button?.click(); });
  return section;
}
async function loadHistory() {
  const request = ++historyRequest, mode = vault.mode, address = vault.vault;
  if (!historyEntries.length) byId('history-empty').textContent = 'Loading payment history…';
  try {
    let coverage;
    try { coverage = (await window.signer.syncDeposits()).message; }
    catch { coverage = 'Incoming payments could not be refreshed. Saved history is retained. Try Refresh history again.'; }
    const entries = await window.signer.history();
    if (request !== historyRequest || vault.mode !== mode || vault.vault !== address || shownView !== 'wallet') return;
    historyEntries = entries; renderHistory(); byId('history-coverage').textContent = coverage;
  } catch (error) {
    if (request !== historyRequest) return;
    if (!historyEntries.length) byId('history-empty').textContent = 'History could not be loaded. Try Refresh history.';
    throw error;
  }
}
// Six decimals are enough to read; the exact balance is in the tooltip.
function balance(id, value, decimals, asset) {
  const element = byId(id), label = value == null ? `${asset} balance not loaded` : `${asset} balance: ${units(value, decimals)}`;
  element.setAttribute('aria-label', label);
  element.parentElement.setAttribute('role', 'group'); element.parentElement.setAttribute('aria-label', label);
  if (value == null) { element.textContent = '—'; element.title = 'Not loaded'; return; }
  const exact = units(value, decimals), cut = exact.replace(/(\.\d{6})\d+$/, '$1').replace(/\.?0+$/, '');
  byId(id).textContent = exact.includes('.') && cut === '0' ? '<0.000001' : exact.includes('.') ? cut : exact;
  byId(id).title = exact;
}
// The vault selector: exactly one pressed button, the open vault.
function showVault(mode) {
  for (const button of byId('vault').querySelectorAll('button[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
}
function render(state) {
  if (vault?.mode !== state.mode || vault?.vault !== state.vault) clearHistory(state.mode);
  vault = state;
  const explorer = byId('history-explorer');
  explorer.hidden = !state.explorerUrl;
  byId('history-explorer-note').hidden = !state.explorerUrl;
  if (state.explorerUrl) explorer.href = state.explorerUrl; else explorer.removeAttribute('href');
  // previous: the Base vault before FeeReserveV2 (mode 'current'). Withdraw only, like the old vault.
  const old = state.mode === 'legacy', previous = state.mode === 'current', solana = state.mode === 'solana', native = state.mode === 'native', network = native ? NETWORKS.native : solana ? NETWORKS.solana : NETWORKS.base;
  showVault(state.mode);
  balance('eth', native ? state.nativeBalance : solana ? state.sol : state.eth, network.decimals, network.coin); balance('usdc', state.usdc, 6, 'USDC');
  byId('coin-logo').src = network.logo;
  byId('coin-logo').dataset.coin = network.coin;
  byId('coin').textContent = byId('send-coin').textContent = network.coin;
  byId('usdc-box').hidden = old || native;
  byId('address').textContent = state.depositBlocked ? 'Link an eligible NOID wallet to receive into this vault.' : state.vault;
  setDisabled('copy', state.depositBlocked || previous);
  byId('holder-panel').hidden = !state.holderRequired;
  if (state.holderNotice) byId('holder-message').textContent = state.holderNotice;
  byId('address-label').textContent = old ? 'Old vault address (Base network)' : previous ? 'Previous vault address (Base network)' : `Deposit address (${network.name} network)`;
  byId('address-note').textContent = old ? 'The old vault is only for taking ETH out. Do not send new funds to it.' :
    previous ? 'This is your previous Base vault. It is only for taking funds out. Do not send new funds to it: new deposits go to your Base vault.' :
    native ? 'Send only native NOID on the NOID network to this address. Keep some NOID for network fees.' :
    !solana ? 'Send only ETH or USDC on the Base network to this address.' :
    `Send only SOL or USDC on the Solana network to this address. Keep some SOL in the vault for withdrawal fees.` +
      (state.reserve == null ? '' : ` The first ${units(state.reserve, 9)} SOL stays in the vault as its Solana account minimum and is not part of the balance.`) +
      (state.usdcReady ? '' : ' To receive USDC, use a sending wallet that supports program-owned addresses and can create the associated USDC account. The sender pays that setup fee. Do not send until your sending wallet confirms this support.');
  byId('usdc-details').hidden = !solana || state.depositBlocked;
  byId('usdc-account').textContent = solana && !state.depositBlocked ? state.tokenAccount : '';
  byId('usdc-mint').textContent = solana ? state.mint : '';
  setDisabled('send-usdc', old || native); if (old || native) byId('send-asset').value = network.coin;
  byId('send-to-label').textContent = `Recipient address (${network.name} network)`; byId('send-to').placeholder = network.placeholder;
  byId('fee-hint').textContent = network.fee; byId('progress-hint').textContent = network.progress;
  byId('steps').replaceChildren(...network.steps.map(text => { const item = document.createElement('li'); item.textContent = text; return item; }));
  renderUnfinished(state);
  // A network whose withdrawal service cannot be reached still shows balances and the deposit address.
  byId('send-notice').textContent = state.notice || ''; byId('send-notice').hidden = !state.notice || state.pending;
  setDisabled('send-review', state.pending || state.withdrawals === false);
  setDisabled('send-max', noMax(state));
  show('wallet');
}
// Max needs loaded balances, and is off while a withdrawal is unfinished or sending is unavailable.
const noMax = state => state.pending || state.withdrawals === false || state.loaded === false ||
  (state.mode === 'native' ? state.nativeBalance : state.mode === 'solana' ? state.sol : state.eth) == null;
function renderUnfinished(state) {
  const names = { v2: 'Base vault', current: 'Previous Base vault', legacy: 'Old Base vault', solana: 'Solana vault', native: 'NOID wallet' };
  byId('unfinished').hidden = !state.unfinished.length;
  byId('unfinished').replaceChildren(...state.unfinished.map((item, index) => {
    const row = document.createElement('div'), text = document.createElement('span'), button = document.createElement('button');
    row.className = 'notice';
    const checking = ['current', 'v2'].includes(item.mode) && item.checking === true;
    text.textContent = checking ? `Waiting for 600 Base confirmations — checking automatically: ${item.text}` : `Unfinished withdrawal (${names[item.mode]}): ${item.text}`;
    button.type = 'button'; button.className = 'primary'; button.textContent = 'Resume'; button.dataset.resumeMode = item.mode;
    setDisabled(button, false);
    button.setAttribute('aria-label', `Resume ${names[item.mode]} withdrawal`);
    if (index === 0) { text.id = 'unfinished-text'; button.id = 'resume-wallet'; }
    row.append(text); if (!checking) row.append(button); return row;
  }));
}
async function start() {
  baseConfirmationUpdate = undefined;
  clearHistory();
  const mode = await window.signer.mode();
  for (const id of ['new-code', 'new-password', 'repeat-password', 'password']) byId(id).value = '';
  byId('backup-code').textContent = ''; byId('backup-check').checked = false;
  byId('holder-message').textContent = ''; byId('holder-external-form').hidden = true;
  for (const id of ['holder-owner', 'holder-destination', 'holder-txid']) byId(id).value = '';
  byId('holder-payment').hidden = true; byId('holder-payment').textContent = '';
  show(!mode.stored ? 'setup-code' : test && mode.kind === 'password' ? 'login' : 'login-passkey');
  byId('open-passkey').hidden = Boolean(mode.problem);
  status(mode.problem || '', Boolean(mode.problem));
}
// Runs a withdrawal or resumes one: progress first, then the result or the reason it stopped.
async function send(call) {
  for (const item of byId('steps').children) item.className = '';
  tab('send'); step('send-progress');
  let result;
  try { result = await call(); }
  catch (error) { step('send-form'); await window.signer.vault(vault.mode).then(render, () => {}); throw error; }
  if (!result.done) {
    render(await window.signer.vault(vault.mode));
    // Reading the vault again dropped the review: after a stop the form is the place to start over.
    step(result.awaitingConfirmations ? 'send-progress' : 'send-form');
    if (result.awaitingConfirmations) [...byId('steps').children].forEach((item, index) => { item.className = index < 2 ? 'done' : 'now'; });
    status(result.message); return;
  }
  // Confirmation is authoritative even when a subsequent balance read fails.
  // Show the receipt immediately, before waiting for that independent refresh.
  byId('result-title').textContent = result.message; byId('txid').textContent = result.txid || '';
  step('send-result'); status('');
  try {
    const refreshed = await window.signer.vault(vault.mode);
    render(refreshed);
    if (refreshed.loaded === false) status('Payment confirmed; balance could not refresh.');
  }
  catch { status('Payment confirmed; balance could not refresh.'); }
}

// Completion is queued while another vault is being used. Updating only the
// pending list avoids invalidating its review or replacing its progress screen.
window.signer.onBaseConfirmations?.(update => {
  if (shownView !== 'wallet') return;
  baseConfirmationUpdate = update;
  void drainBaseConfirmations();
});
async function drainBaseConfirmations() {
  if (!baseConfirmationUpdate || busyControls || shownView !== 'wallet') return;
  const update = baseConfirmationUpdate; baseConfirmationUpdate = undefined;
  if (!update.done) {
    if (typeof update.checking === 'boolean') {
      vault = { ...vault, unfinished: vault.unfinished.map(item => item.mode === update.mode ? { ...item, checking: update.checking } : item) };
      renderUnfinished(vault);
    }
    if (vault.mode === update.mode) status(update.message);
    return;
  }
  const priorText = byId('status').textContent, priorBad = byId('status').classList.contains('bad');
  await action(async () => {
    const snapshot = await window.signer.walletStatus();
    vault = snapshot;
    renderUnfinished(snapshot);
    setDisabled('send-review', snapshot.pending || snapshot.withdrawals === false);
    setDisabled('send-max', noMax(snapshot));
    if (snapshot.mode !== update.mode) { status(priorText, priorBad); return; }
    if (shownTab === 'history') { await loadHistory(); status(update.message); return; }
    byId('result-title').textContent = update.message; byId('txid').textContent = update.txid || '';
    tab('send'); step('send-result'); status('');
  });
}

byId('code-next').addEventListener('click', () => action(async () => {
  const input = byId('new-code'), code = input.value; input.value = '';
  await window.signer.setupCode(code);
  show(test ? 'setup-password' : 'setup-passkey'); status('');
}));
byId('create-wallet').addEventListener('click', () => action(async () => {
  const made = await window.signer.createWallet();
  byId('backup-code').textContent = made.code; byId('backup-check').checked = false;
  show('setup-backup'); status('Write down the recovery code now. It is shown only once and never again.');
}));
byId('backup-next').addEventListener('click', () => action(async () => {
  await window.signer.backupSaved(byId('backup-check').checked);
  byId('backup-code').textContent = ''; byId('backup-check').checked = false;
  show(test ? 'setup-password' : 'setup-passkey'); status('');
}));
byId('backup-back').addEventListener('click', () => action(async () => { await window.signer.lock(); await start(); }));
function eligibility(answer) {
  byId('holder-message').textContent = answer.allowed === true ? 'Eligible: your linked wallet holds at least 10 NOID. Select or refresh Base or Solana to receive into that vault.' :
    answer.linked ? `Your linked wallet holds ${units(String(answer.balanceUnits || '0'), 6)} NOID. At least 10 NOID is required to receive into Base or Solana vaults.` :
      'Link this NOID wallet or an existing NOID wallet holding at least 10 NOID.';
}
byId('holder-native').addEventListener('click', () => action(async () => { eligibility(await window.signer.holderNative()); status('Ownership checked. No payment was sent.'); }));
byId('holder-refresh').addEventListener('click', () => action(async () => { eligibility(await window.signer.holder('create')); status('Eligibility checked.'); }));
function holderPayment(challenge) {
  byId('holder-payment').hidden = !challenge;
  if (!challenge) { byId('holder-payment').textContent = ''; return; }
  if (!/^\d+$/.test(String(challenge.units)) || typeof challenge.owner !== 'string' || typeof challenge.destination !== 'string') throw Error('Invalid verification challenge');
  byId('holder-owner').value = challenge.owner; byId('holder-destination').value = challenge.destination;
  byId('holder-payment').textContent = `In your existing wallet, send exactly ${units(String(challenge.units), 6)} NOID from ${challenge.owner} to ${challenge.destination}. Both addresses must be yours. Then enter the transaction ID below. The app does not send this payment.`;
}
byId('holder-external').addEventListener('click', () => action(async () => {
  byId('holder-external-form').hidden = false;
  holderPayment((await window.signer.holder('pending')).challenge); status('');
}));
byId('holder-start').addEventListener('click', () => action(async () => {
  holderPayment(await window.signer.holder('start', { owner: byId('holder-owner').value.trim(), destination: byId('holder-destination').value.trim() })); status('Review the exact amount and both addresses.');
}));
byId('holder-verify').addEventListener('click', () => action(async () => {
  await window.signer.holder('verify', { txid: byId('holder-txid').value.trim() });
  eligibility(await window.signer.holder('create')); status('Existing wallet linked.');
}));
byId('setup-back').addEventListener('click', () => action(async () => { await window.signer.lock(); await start(); }));
byId('save').addEventListener('click', () => action(async () => {
  const password = byId('new-password').value;
  if (password !== byId('repeat-password').value) throw Error('The two passwords are not the same');
  const state = await window.signer.setup(password, 'v2', endpoints()).catch(async error => {
    // Stored but the vault did not open (no connection): the password screen is next.
    if ((await window.signer.mode()).stored) { await start(); }
    throw error;
  });
  byId('new-password').value = byId('repeat-password').value = '';
  tab('receive'); step('send-form'); render(state); status('Stored on this computer. Vault unlocked.');
}));
byId('open').addEventListener('click', () => action(async () => {
  const input = byId('password'), password = input.value; input.value = '';
  const state = await window.signer.open(password, 'v2', endpoints());
  tab('receive'); step('send-form'); render(state);
  status(state.pending ? 'A withdrawal is not finished. Resume it first.' : 'Vault unlocked.');
}));
const passkeys = () => import('./passkey.mjs');
const opened = (state, message) => { tab('receive'); step('send-form'); render(state); status(message); };
async function protect(securityKey) {
  const made = await (await passkeys()).makePasskey({ securityKey });
  try {
    opened(await window.signer.setupPasskey(made, 'v2', endpoints()).catch(async error => {
      // Stored but the vault could not be read: next show the passkey unlock screen.
      if ((await window.signer.mode()).stored) await start();
      throw error;
    }), 'Stored on this computer. Vault unlocked.');
  } finally { made.prf.fill(0); }
}
byId('passkey-make').addEventListener('click', () => action(() => protect(false)));
byId('passkey-key').addEventListener('click', () => action(() => protect(true)));
byId('passkey-back').addEventListener('click', () => action(async () => { await window.signer.lock(); await start(); }));
byId('open-passkey').addEventListener('click', () => action(async () => {
  const prf = await (await passkeys()).usePasskey(await window.signer.passkey());
  let state;
  try { state = await window.signer.openPasskey(prf, 'v2', endpoints()); } finally { prf.fill(0); }
  opened(state, state.pending ? 'A withdrawal is not finished. Resume it first.' : 'Vault unlocked.');
}));
for (const id of ['forget', 'forget-passkey']) byId(id).addEventListener('click', () => action(async () => {
  if (!await window.signer.forget()) { status(''); return; }
  await start(); status('The stored recovery code was removed from this computer.');
}));
byId('lock').addEventListener('click', () => action(async () => { await window.signer.lock(); await start(); }));
byId('vault').addEventListener('click', event => {
  const button = event.target.closest('button[data-mode]');
  if (!button || button.getAttribute('aria-pressed') === 'true') return;
  return action(async () => {
    showVault(button.dataset.mode);
    try { render(await window.signer.vault(button.dataset.mode)); } catch (error) { showVault(vault.mode); throw error; }
    // An address or amount typed for the other network does not carry over.
    byId('send-to').value = byId('send-amount').value = '';
    step('send-form'); status('');
    if (shownTab === 'history') await loadHistory();
  });
});
byId('refresh').addEventListener('click', () => action(async () => {
  const next = await window.signer.vault(vault.mode); render(next);
  status(next.loaded === false ? 'Balances are unavailable for this network.' : 'Balances updated.', next.loaded === false);
}));
byId('copy').addEventListener('click', () => action(async () => { await window.signer.copyAddress(); status('Address copied.'); }));
byId('tab-receive').addEventListener('click', () => tab('receive'));
byId('tab-send').addEventListener('click', () => tab('send'));
byId('tab-history').addEventListener('click', () => action(async () => { tab('history'); await loadHistory(); status(''); }));
byId('history-refresh').addEventListener('click', () => action(async () => { await loadHistory(); status('History updated.'); }));
byId('history-explorer').addEventListener('click', event => {
  event.preventDefault();
  void action(async () => { await window.signer.openAddressExplorer(); status('Address opened in your browser.'); });
});
byId('history-asset').addEventListener('change', () => { historyLimit = 20; renderHistory(); });
byId('history-more').addEventListener('click', () => { historyLimit += 20; renderHistory(); });
byId('history-list').addEventListener('click', event => {
  const button = event.target.closest('button[data-history-copy]');
  if (!button || !byId('history-list').contains(button)) return;
  void action(async () => { await window.signer.copyHistoryTx(button.dataset.historyCopy); status('Transaction ID copied.'); });
});
const walletTabs = ['receive', 'send', 'history'];
for (const name of walletTabs) byId('tab-' + name).addEventListener('keydown', event => {
  if (busyControls || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 'receive' : event.key === 'End' ? 'history' : walletTabs[(walletTabs.indexOf(name) + (event.key === 'ArrowRight' ? 1 : 2)) % 3];
  tab(next); byId('tab-' + next).focus();
  if (next === 'history') void action(async () => { await loadHistory(); status(''); });
});
tab('receive');
byId('send-review').addEventListener('click', () => action(async () => {
  const { rows } = await window.signer.review({ kind: 'vault', asset: byId('send-asset').value, recipient: byId('send-to').value.trim(), amount: byId('send-amount').value.trim(), submitterEndpoint: test ? byId('submitter').value.trim() : undefined });
  byId('rows').replaceChildren(...rows.flatMap(([label, value]) => { const name = document.createElement('dt'), text = document.createElement('dd'); name.textContent = label; text.textContent = value; return [name, text]; }));
  step('send-review-step'); status('Check every detail before continuing.');
}));
// Max only fills the amount. The main process works it out from fresh balances (and, for Base ETH, a fresh
// withdrawal fee quote); Review then checks it again like any typed amount.
byId('send-max').addEventListener('click', () => action(async () => {
  const asset = byId('send-asset').value;
  byId('send-amount').value = await window.signer.max(asset, test ? byId('submitter').value.trim() : undefined);
  focusElement(byId('send-amount'));
  status(`Filled in the maximum: ${byId('send-amount').value} ${asset}. Review shows the exact fee.`);
}));
byId('send-back').addEventListener('click', () => { step('send-form'); status(''); });
byId('send-confirm').addEventListener('click', () => action(() => send(() => window.signer.execute())));
byId('unfinished').addEventListener('click', event => {
  const button = event.target.closest('button[data-resume-mode]');
  if (!button || !byId('unfinished').contains(button)) return;
  const mode = button.dataset.resumeMode;
  return action(async () => {
    if (mode !== vault.mode) render(await window.signer.vault(mode));
    await send(() => window.signer.resume());
  });
});
byId('send-done').addEventListener('click', () => { byId('send-to').value = byId('send-amount').value = ''; step('send-form'); status(''); });

window.signer.mode().then(mode => {
  if (mode.versionInfo) byId('app-version').textContent = `Version ${mode.versionInfo.version} · Build ${mode.versionInfo.build}`;
  test = mode.test;
  if (test) { show('dev'); return; }
  for (const item of document.querySelectorAll('[data-test]')) item.remove();
  document.title = mode.versionInfo ? `NOID Vault ${mode.versionInfo.version}` : 'NOID Vault'; document.querySelector('h1').textContent = 'NOID Vault';
  return start();
});
