// SVC-01 loss guard. Reads the closed-job records in history/ (written by service.mjs).
// A failed job bans its vault and its recipient for a day. PAUSE_AFTER failed jobs in a day
// stop the submitter until the owner deletes the pause file (owner decision 16 Nov 2026: 3).
// Only a failed job that sent a transaction counts (M1): one closed before its first signature (a stage
// that would revert, e.g. after someone else created the vault) cost this submitter nothing.
import { getAddress } from 'ethers';

export const DAY_MS = 86400000, PAUSE_AFTER = 3;

export function ledger(records, now = Date.now()) {
  const sent = record => [...(record.payout ?? []), ...(record.fee ?? [])].some(Boolean);
  const failed = records.filter(record => record?.failed && sent(record) && now - Date.parse(record.closed) < DAY_MS);
  return { banned: new Set(failed.flatMap(record => [getAddress(record.vault), getAddress(record.to)])), pause: failed.length >= PAUSE_AFTER };
}
