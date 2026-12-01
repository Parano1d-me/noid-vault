// Reconcile the exact browser receipts against finalized devnet account changes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { rpc } from '../tests/network-snapshot.mjs';
const report = JSON.parse(readFileSync(new URL('../evidence/phone-web-timings.json', import.meta.url)));
const url = 'https://api.devnet.solana.com';
const mint = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
assert.equal(await rpc(url, 'getGenesisHash', []), 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
for (const row of report.withdrawals) {
  const { signature, vault, to, asset, amount } = row;
  const tx = await rpc(url, 'getTransaction', [
    signature,
    { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 1 },
  ]);
  assert(tx && !tx.meta.err);
  const keys = tx.transaction.message.accountKeys;
  assert(
    tx.transaction.message.instructions.some(
      (ix) => keys[ix.programIdIndex] === '9tb8xXgDBDEVvFpwUM32iSZ7PUgtFM1SXw8JC4sJ2hPZ',
    ),
  );
  const balance = (side, who) => {
    if (asset === 'USDC')
      return tx.meta[side + 'TokenBalances']
        .filter((b) => b.owner === who && b.mint === mint)
        .reduce((total, b) => total + BigInt(b.uiTokenAmount.amount), 0n);
    const index = keys.indexOf(who);
    assert(index >= 0);
    return BigInt(tx.meta[side + 'Balances'][index]);
  };
  assert.equal(balance('post', to) - balance('pre', to), BigInt(amount));
  assert.equal(balance('pre', vault) - balance('post', vault), BigInt(amount));
  assert.equal(row.approvalToPaintMs, row.receiptPaint - row.observerApproval);
  assert(Math.abs(row.approvalToPaintMs - row.elapsedMs) < 5000);
  console.log(
    asset,
    amount,
    'base units finalized at slot',
    tx.slot,
    'approval to display',
    row.approvalToPaintMs,
    'ms',
  );
}
