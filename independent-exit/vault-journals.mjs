// One authenticated pending withdrawal per vault. The app holds its single-instance
// lock; this queue also keeps asynchronous operations within that process ordered.
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJournal, writeJournal } from './journal.mjs';

const MODES = ['current', 'v2', 'legacy', 'solana', 'native'];
const absent = error => error.code === 'ENOENT';
function validMode(mode) {
  if (!MODES.includes(mode)) throw Error('Unknown withdrawal vault');
  return mode;
}
// Call only after readJournal authenticated the envelope (or for a new local review).
function classify(envelope) {
  const review = envelope?.reviewed;
  if (!review || typeof review.vault !== 'string' || !review.vault) throw Error('Unknown withdrawal journal vault');
  if (review.kind === 'solana' && (review.mode == null || review.mode === 'solana')) return 'solana';
  if (review.kind === 'native' && review.mode === 'native') return 'native';
  if (review.kind === 'reimbursed' && ['current', 'v2'].includes(review.mode)) return review.mode;
  if (['legacy-reimbursed', 'legacy-gas'].includes(review.kind) && review.mode === 'legacy') return 'legacy';
  if (review.kind === 'gas-transfer' && ['current', 'legacy'].includes(review.mode)) return review.mode;
  throw Error('Unknown withdrawal journal vault');
}

export function vaultJournals({ dir, history }) {
  const legacy = path.join(dir, 'withdrawal.json');
  const file = mode => path.join(dir, `withdrawal-${validMode(mode)}.json`);
  let queue = Promise.resolve();
  const ordered = operation => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };
  async function read(mode, root) {
    const envelope = await readJournal(file(mode), root);
    if (classify(envelope) !== mode) throw Error('Withdrawal journal belongs to another vault');
    return envelope;
  }
  async function migrate(root) {
    let envelope;
    try { envelope = await readJournal(legacy, root); }
    catch (error) { if (absent(error)) return; throw error; }
    const mode = classify(envelope), target = file(mode);
    // A hard link is exclusive and preserves the exact durable, authenticated file.
    // A crash before unlink leaves identical copies; the next call safely finishes.
    try { await fs.link(legacy, target); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      await read(mode, root);
      const [old, existing] = await Promise.all([fs.readFile(legacy), fs.readFile(target)]);
      if (!old.equals(existing)) throw Error('Conflicting unfinished withdrawals for this vault; both journals were kept');
    }
    await fs.unlink(legacy);
  }
  const prepare = async (mode, root) => { validMode(mode); await migrate(root); };
  return {
    pending(mode, root) { return ordered(async () => {
      await prepare(mode, root);
      try { await read(mode, root); return true; }
      catch (error) { if (absent(error)) return false; throw error; }
    }); },
    pendingAny(root) { return ordered(async () => {
      await migrate(root);
      let found = false;
      for (const mode of MODES) {
        try { await read(mode, root); found = true; }
        catch (error) { if (!absent(error)) throw error; }
      }
      return found;
    }); },
    read(mode, root) { return ordered(async () => { await prepare(mode, root); return read(mode, root); }); },
    write(mode, root, envelope, options = {}) { return ordered(async () => {
      await prepare(mode, root);
      if (classify(envelope) !== mode) throw Error('Withdrawal journal belongs to another vault');
      if (!options.create) await read(mode, root);
      if (options.create) history?.prepare(mode, envelope);
      await writeJournal(file(mode), root, envelope, options);
      await history?.record(mode, root, envelope);
    }); },
    remove(mode, root, outcome = { status: 'unknown' }) { return ordered(async () => {
      await prepare(mode, root);
      const envelope = await read(mode, root);
      // Save the outcome before clearing recovery evidence. If disk writing fails,
      // Resume can retry safely without losing the payment's history.
      await history?.record(mode, root, envelope, outcome);
      await fs.unlink(file(mode));
    }); },
  };
}
