// Closes a NOID Solana proof buffer that can provably never finish, so its rent (about 0.056 SOL)
// goes back to the fee account. Run by hand on contabo2, next to relay-server.mjs:
//   node close-stuck-buffer.mjs <config.json> <withdrawal part id>          dry run, sends nothing
//   node close-stuck-buffer.mjs <config.json> <withdrawal part id> --send   closes it (mainnet transaction)
// Only `--send` signs, and only the program's closeJob instruction, with the fee account key.
// Runbook: docs/wiki/Operations.md (stuck proof buffer).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PublicKey, Keypair } from '@solana/web3.js';
import { hexlify } from 'ethers';
import { JOB_BYTES, accounts, accountBytes, digest, closeJob, signV1 } from './web/sol-fee-core.mjs';

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// Closable only when no transaction of this approval can succeed any more: the finalized vault
// counter moved past it, or the finalized slot is past its expiry. The payout and closeJob run in
// one transaction, so a buffer that still exists means this approval's payout never ran.
export async function inspectBuffer({ rpc, journal, relayer, profile }) {
  const r = journal?.reviewed;
  if (journal?.stage !== 'paused') throw Error('Only a paused withdrawal can be checked: the service may still be working on it');
  if (!r || r.account !== relayer) throw Error('This withdrawal does not belong to the configured fee account');
  if (await rpc('getGenesisHash', []) !== profile.genesis) throw Error('The RPC is on another Solana network');
  const h = digest(r, profile);
  const [buffer, vault, fee] = (await accounts(rpc, [journal.job, r.vault, relayer], 'finalized')).value;
  if (!buffer) throw Error('No open proof buffer for this withdrawal: nothing to close' +
    (journal.bufferClose ? `. An earlier close was sent (${journal.bufferClose.signature}); check that it landed` : ''));
  const d = accountBytes(buffer);
  if (buffer.owner !== profile.program || d.length !== JOB_BYTES || d.subarray(0, 8).toString('latin1') !== 'STRMv001' ||
      new PublicKey(d.subarray(49, 81)).toBase58() !== relayer || hexlify(d.subarray(81, 113)) !== h.request || hexlify(d.subarray(166, 198)) !== h.context)
    throw Error("The account does not match this withdrawal's proof buffer");
  const v = accountBytes(vault);
  if (!vault || vault.owner !== profile.program || v.length !== 80 || v.subarray(0, 8).toString('latin1') !== 'BANKv001') throw Error('Unexpected vault account');
  const counter = v.readBigUInt64LE(40), slot = await rpc('getSlot', [{ commitment: 'finalized' }]);
  const reason = counter > BigInt(r.nonce) ? `the vault counter ${counter} is past this approval's ${r.nonce}` :
    BigInt(slot) > BigInt(r.expiry) ? `the approval expired at slot ${r.expiry} (finalized slot ${slot})` : null;
  if (!reason) throw Error(`Not closable: this withdrawal could still finish (vault counter ${counter}, approval ${r.nonce}, expiry ${r.expiry}, finalized slot ${slot})`);
  return { id: journal.id, job: journal.job, vault: r.vault, feeAccount: relayer, feeAccountLamports: fee?.lamports ?? 0,
    rentLamports: buffer.lamports, counter: String(counter), approval: r.nonce, expiry: r.expiry, slot, reason };
}

export async function closeBuffer({ rpc, emit, payerKey, journal, save, relayer, profile, pause = delay, polls = 90 }) {
  if (payerKey?.address !== relayer) throw Error('The signing key is not the configured fee account');
  const report = await inspectBuffer({ rpc, journal, relayer, profile });
  const { blockhash } = (await rpc('getLatestBlockhash', [{ commitment: 'finalized' }])).value;
  const signed = signV1(relayer, [closeJob(relayer, report.job, profile)], blockhash, [payerKey]);
  // Saved before broadcast. The old pending transaction can no longer finish anything; dropping it
  // stops a later resume from mistaking someone else's counter change for this payout.
  const marked = { ...journal, pending: null, bufferClose: { signature: signed.signature, startedAt: Date.now() } };
  save(marked);
  const send = () => emit(signed.raw).catch(error => { if (!/timeout|temporarily|fetch|network|blockhash/i.test(error.message)) throw error; });
  await send();
  let status;
  for (let poll = 0; poll < polls; poll++) {
    status = (await rpc('getSignatureStatuses', [[signed.signature], { searchTransactionHistory: true }])).value[0];
    if (status?.err) throw Error(`The close transaction failed on chain (${signed.signature}); nothing was refunded`);
    if (status?.confirmationStatus === 'finalized') break;
    if (poll % 5 === 4) await send();
    await pause(1000);
  }
  if (status?.confirmationStatus !== 'finalized')
    throw Error(`Close sent but not finalized yet (${signed.signature}). Check that signature; running the tool again checks the chain first`);
  const tx = await rpc('getTransaction', [signed.signature, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]);
  const keys = tx?.transaction?.message?.accountKeys ?? [], m = tx?.meta, j = keys.indexOf(report.job);
  if (!m || m.err || keys[0] !== relayer || j < 0 || m.preBalances[j] !== report.rentLamports || m.postBalances[j] !== 0 ||
      m.postBalances[0] - m.preBalances[0] !== report.rentLamports - m.fee)
    throw Error(`The close landed but its refund differs from the buffer rent (${signed.signature}); check it by hand`);
  if ((await accounts(rpc, [report.job], 'finalized')).value[0]) throw Error(`The proof buffer still exists after ${signed.signature}`);
  save({ ...marked, bufferClosed: { signature: signed.signature, lamports: report.rentLamports, fee: m.fee, at: Date.now() },
    error: `Proof buffer closed by hand: ${report.reason}. This withdrawal part cannot finish.` });
  return { signature: signed.signature, refundLamports: report.rentLamports - m.fee, report };
}

// ---- command line (on contabo2) ----
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [configFile, id, flag, ...rest] = process.argv.slice(2);
  if (!configFile || !/^[a-f0-9]{32}$/.test(id ?? '') || (flag && flag !== '--send') || rest.length) {
    console.error('Usage: node close-stuck-buffer.mjs <config.json> <withdrawal part id> [--send]'); process.exit(2);
  }
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const file = path.join(config.state, id, 'journal.json');
  const journal = JSON.parse(fs.readFileSync(file, 'utf8'));
  // ponytail: compare-then-rename leaves a millisecond window against the service; it fails closed on money either way.
  if (Date.now() - fs.statSync(file).mtimeMs < 120000) throw Error('The service changed this withdrawal in the last 2 minutes; wait and try again');
  const rpc = async (method, params = []) => {
    const response = await fetch(config.rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(25000) });
    if (!response.ok) throw Error('Solana RPC temporarily unavailable');
    const value = await response.json(); if (value.error) throw Error('Solana RPC: ' + String(value.error.message).slice(0, 140));
    return value.result;
  };
  const args = { rpc, journal, relayer: config.relayer, profile: config.profile };
  if (!flag) {
    console.log(JSON.stringify(await inspectBuffer(args), null, 2));
    console.log('Dry run: nothing was sent. To close this buffer, run again with --send.');
  } else {
    // Same key handling as relay-server.mjs. The key is never printed.
    let bytes;
    try { bytes = config.payerKeyJSON ? Uint8Array.from(JSON.parse(fs.readFileSync(config.payerKey, 'utf8'))) : new Uint8Array(fs.readFileSync(config.payerKey)); }
    catch { throw Error('The fee account key could not be read'); } // never echo key file content
    const keypair = Keypair.fromSecretKey(bytes), secret = keypair.secretKey.slice(0, 32); bytes.fill(0);
    const payerKey = { address: keypair.publicKey.toBase58(), secret };
    const emit = async raw => {
      const response = await fetch(config.transport, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }), signal: AbortSignal.timeout(45000) });
      if (!response.ok) throw Error('Transport temporarily unavailable'); return response.json();
    };
    // The service writes this file too. Stop if it changed since we read it; own temp name.
    let known = fs.readFileSync(file, 'utf8');
    const save = next => {
      if (next.bufferClose && !next.bufferClosed) console.log('Close transaction: ' + next.bufferClose.signature);
      if (fs.readFileSync(file, 'utf8') !== known) throw Error('The service changed this withdrawal meanwhile; stopped. Check the close transaction printed above, if any');
      const text = JSON.stringify(next);
      fs.writeFileSync(file + '.close-tool', text, { mode: 0o600 }); fs.renameSync(file + '.close-tool', file); known = text;
    };
    try {
      const result = await closeBuffer({ ...args, emit, payerKey, save });
      console.log(JSON.stringify(result, null, 2));
    } finally { secret.fill(0); keypair.secretKey.fill(0); }
  }
}
