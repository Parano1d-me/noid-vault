// Device-local outgoing payment summaries, never proofs or recovery material.
// A separate derived key and filename isolate each recovery code's history.
import { createHash, hkdfSync, randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJournal, writeJournal } from './journal.mjs';
import { baseStageHashes } from './base-stage-history.mjs';

const supported = { current: 'reimbursed', v2: 'reimbursed', solana: 'solana', native: 'native' };
// payoutFailed: a FeeReserveV2 recipient refused the payment; the fee was paid, the amount stayed in the vault.
const statuses = ['pending', 'confirmed', 'payoutFailed', 'expired', 'unknown'];
const baseVault = mode => mode === 'current' || mode === 'v2';
const units = value => {
  const text = String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(text) || text.length > 78) throw Error('Invalid payment history amount');
  return text;
};
const text = value => {
  if (typeof value !== 'string' || !value || value.length > 200) throw Error('Invalid payment history detail');
  return value;
};
const identifier = value => value == null ? null : text(value);

export function paymentHistory({ dir, now = () => new Date().toISOString() }) {
  let queue = Promise.resolve();
  const ordered = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
  function location(root) {
    if (!(root instanceof Uint8Array) || root.length !== 32) throw Error('Unlock the wallet to read history');
    const key = Buffer.from(hkdfSync('sha256', root, 'NOID Vault', 'local payment history v1', 32));
    const id = createHash('sha256').update(key).digest('hex');
    return { key, file: path.join(dir, `payment-history-${id}.json`) };
  }
  async function read(file, key) {
    let data;
    try { data = await readJournal(file, key); }
    catch (error) { if (error.code === 'ENOENT') return { exists: false, entries: [] }; throw error; }
    if (data?.kind !== 'payment-history' || data.version !== 1 || !Array.isArray(data.entries))
      throw Error('Payment history is damaged; the existing file was kept');
    return { exists: true, entries: data.entries };
  }
  return {
    attachStages(root, mode, vault, id, transactions) {
      const { key, file } = location(root);
      return ordered(async () => {
        try {
          const data = await read(file, key);
          const record = data.entries.find(row => row.id === id && row.mode === mode && row.vault === vault && row.direction !== 'incoming');
          if (!baseVault(mode) || !record) throw Error('No Base withdrawal is available');
          const hashes = baseStageHashes(transactions, record.txid);
          if (hashes.length) {
            record.transactions = hashes;
            await writeJournal(file, key, { kind: 'payment-history', version: 1, entries: data.entries });
          }
          return baseStageHashes(record.transactions, record.txid);
        } finally { key.fill(0); }
      });
    },
    importIncoming(root, mode, vault, entries) {
      // The caller validates the read-only tracker response before it reaches
      // this store. Incoming IDs cannot collide with local withdrawal IDs.
      if (!Array.isArray(entries) || entries.length > 100 || entries.some(row =>
        row.mode !== mode || row.vault !== vault || row.direction !== 'incoming' ||
        row.status !== 'received' || !/^incoming-[0-9a-f]{64}$/.test(row.id)))
        throw Error('Invalid incoming history batch');
      if (!entries.length) return Promise.resolve();
      const { key, file } = location(root);
      return ordered(async () => {
        try {
          const data = await read(file, key), ids = new Set(entries.map(row => row.id));
          const merged = [...entries, ...data.entries.filter(row => !ids.has(row.id))];
          await writeJournal(file, key, { kind: 'payment-history', version: 1, entries: merged }, { create: !data.exists });
        } finally { key.fill(0); }
      });
    },
    prepare(mode, envelope) {
      if (envelope.reviewed?.kind === supported[mode])
        envelope.history = { id: randomUUID(), startedAt: now() };
    },
    record(mode, root, envelope, outcome = { status: 'pending' }) {
      // Older pending journals have no marker. Never backfill another build's history.
      if (!envelope.history || envelope.reviewed?.kind !== supported[mode]) return Promise.resolve();
      const { key, file } = location(root);
      return ordered(async () => {
        try {
          const r = envelope.reviewed, stamp = envelope.history;
          if (!/^[0-9a-f-]{36}$/.test(stamp.id) || !Number.isFinite(Date.parse(stamp.startedAt)) || !statuses.includes(outcome.status))
            throw Error('Invalid payment history record');
          const data = await read(file, key), previous = data.entries.find(item => item.id === stamp.id);
          // An interrupted unlink may leave an already-completed journal. Listing
          // or retrying it must never downgrade the saved terminal history result.
          if (previous && previous.status !== 'pending' && outcome.status === 'pending') return;
          const asset = mode === 'native' ? 'NOID' : r.asset;
          if (!(baseVault(mode) ? ['ETH', 'USDC'] : mode === 'solana' ? ['SOL', 'USDC'] : ['NOID']).includes(asset))
            throw Error('Unsupported payment history asset');
          const feeValue = mode === 'native' ? r.fee : mode === 'solana' ? r.feeLamports : r.feeWei;
          const entry = {
            id: stamp.id, mode, vault: text(r.vault), asset, amount: units(r.amount),
            recipient: text(mode === 'native' ? r.recipient : r.to),
            startedAt: stamp.startedAt, updatedAt: now(), status: outcome.status,
            txid: identifier(outcome.txid ?? envelope.txid ?? envelope.journal?.txid ?? previous?.txid),
            fee: { amount: units(feeValue), asset: mode === 'native' ? 'NOID' : mode === 'solana' ? 'SOL' : 'ETH',
              status: outcome.status === 'confirmed' ? outcome.feeStatus ?? 'paid' : outcome.status === 'payoutFailed' ? 'paid' : 'approved' },
          };
          if (baseVault(mode)) entry.transactions = baseStageHashes(envelope.transactions ?? previous?.transactions, entry.txid);
          data.entries = [entry, ...data.entries.filter(item => item.id !== entry.id)];
          await writeJournal(file, key, { kind: 'payment-history', version: 1, entries: data.entries }, { create: !data.exists });
        } finally { key.fill(0); }
      });
    },
    list(root, mode, vault) {
      const { key, file } = location(root);
      return ordered(async () => {
        try {
          const data = await read(file, key);
          return data.entries.filter(item => item.mode === mode && item.vault === vault)
            .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        } finally { key.fill(0); }
      });
    },
  };
}
