// Development component: durable single-sender job journal. Not a service.
// The caller must validate proofs and canonical receipts independently.
import { DatabaseSync } from 'node:sqlite';
import { Transaction, getAddress } from 'ethers';

const hashPattern = /^0x[0-9a-f]{64}$/;

export function openSubmitterStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, sender TEXT NOT NULL,
      first_nonce INTEGER NOT NULL, transaction_count INTEGER NOT NULL,
      entries TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK(state IN ('active', 'complete', 'failed'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_job_per_sender ON jobs(sender) WHERE state = 'active';`);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function read(id) {
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
    if (!row) return undefined;
    return { id: row.id, requestHash: row.request_hash, sender: row.sender, firstNonce: row.first_nonce,
      entries: JSON.parse(row.entries), confirmed: row.confirmed, state: row.state };
  }
  return {
    // This must commit before any of the signed bytes are broadcast. A sender
    // is exclusively reserved until every stage is confirmed or an operator
    // reconciles the job; there is intentionally no automatic abandon method.
    accept({ id, requestHash, sender, latestNonce, pendingNonce, rawTransactions }) {
      if (!hashPattern.test(id) || !hashPattern.test(requestHash) || !Number.isSafeInteger(latestNonce) || latestNonce < 0 ||
          !Number.isSafeInteger(pendingNonce) || pendingNonce !== latestNonce || !Array.isArray(rawTransactions) ||
          ![7, 8].includes(rawTransactions.length)) throw Error('Invalid submitter job or sender nonce');
      const account = getAddress(sender).toLowerCase();
      const entries = rawTransactions.map((raw, index) => {
        const tx = Transaction.from(raw);
        if (!tx.isSigned() || tx.chainId !== 8453n || getAddress(tx.from).toLowerCase() !== account ||
            tx.nonce !== latestNonce + index || tx.value !== 0n || !tx.to || !tx.hash)
          throw Error('Signed transaction does not match the reserved sequence');
        return { raw, hash: tx.hash, nonce: tx.nonce };
      });
      if (!Number.isSafeInteger(latestNonce + entries.length)) throw Error('Sender nonce out of range');
      return transaction(() => {
        const old = read(id);
        if (old) {
          if (old.requestHash !== requestHash || old.sender !== account || old.firstNonce !== latestNonce ||
              JSON.stringify(old.entries.map(({ raw, hash, nonce }) => ({ raw, hash, nonce }))) !== JSON.stringify(entries))
            throw Error('Job identifier already belongs to a different request');
          return old;
        }
        if (db.prepare("SELECT id FROM jobs WHERE sender = ? AND state = 'active'").get(account))
          throw Error('Sender already has an active job');
        const last = db.prepare("SELECT first_nonce, transaction_count FROM jobs WHERE sender = ? AND state IN ('complete', 'failed') ORDER BY first_nonce DESC LIMIT 1").get(account);
        if (last && latestNonce !== last.first_nonce + last.transaction_count)
          throw Error('Sender nonce requires manual reconciliation');
        db.prepare("INSERT INTO jobs(id, request_hash, sender, first_nonce, transaction_count, entries, state) VALUES (?, ?, ?, ?, ?, ?, 'active')")
          .run(id, requestHash, account, latestNonce, entries.length, JSON.stringify(entries));
        return read(id);
      });
    },
    get: read,
    // The caller must verify a successful canonical receipt before recording it.
    confirm(id, index, receipt) {
      return transaction(() => {
        const job = read(id);
        if (!job || job.state !== 'active' || !Number.isInteger(index) || index !== job.confirmed ||
            !receipt || receipt.status !== 1 || receipt.hash !== job.entries[index]?.hash ||
            !Number.isSafeInteger(receipt.blockNumber) || receipt.blockNumber < 0 || !hashPattern.test(receipt.blockHash || ''))
          throw Error('Invalid or out-of-order confirmation');
        job.entries[index].blockNumber = receipt.blockNumber;
        job.entries[index].blockHash = receipt.blockHash;
        job.confirmed++;
        const state = job.confirmed === job.entries.length ? 'complete' : 'active';
        db.prepare('UPDATE jobs SET entries = ?, confirmed = ?, state = ? WHERE id = ?')
          .run(JSON.stringify(job.entries), job.confirmed, state, id);
        return read(id);
      });
    },
    // Close a job whose next stage reverted or would revert, so the sender is free again.
    // `nextNonce` is the sender's nonce on chain now: the nonces this job really used.
    // Its unsent transactions must never be broadcast afterwards.
    fail(id, nextNonce) {
      return transaction(() => {
        const job = read(id);
        if (!job || job.state !== 'active' || !Number.isSafeInteger(nextNonce) || nextNonce < job.firstNonce + job.confirmed ||
            nextNonce > job.firstNonce + job.entries.length) throw Error('Invalid job failure');
        db.prepare("UPDATE jobs SET state = 'failed', transaction_count = ? WHERE id = ?").run(nextNonce - job.firstNonce, id);
        return read(id);
      });
    },
    close() { db.close(); },
  };
}
