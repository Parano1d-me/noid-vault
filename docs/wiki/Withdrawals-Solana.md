# Withdrawals: Solana

This page covers the **Solana vault** (SOL and USDC). The withdrawal fee is always paid in **SOL from the vault**, also for USDC withdrawals.

Main sources: `independent-exit/solana/DESIGN.md`, `independent-exit/solana/*.mjs`, `multichain/solana-existing-vault-fees/split-service.mjs`.

## How it differs from Base

- You approve once, but your PC builds **two NOID proofs**:
  - approval 0 pays your recipient (SOL or USDC) at vault counter `n`;
  - approval 1 pays the fixed fee in SOL from the vault to the withdrawal service address at counter `n+1`.
- The live Solana vault program has no fee field in its NOID proof. That is why the fee is a second approval.
- The service runs both NOID proofs in a private copy of the chain first. Only if both pass does it send anything.
- The fee step runs only after your payment.

## Step by step

| Step | Who | What happens |
|---|---|---|
| 1 | App | Checks the service is available (at most once a minute). No answer: "Solana withdrawals are not available right now…". Balances and the deposit address still work |
| 2 | You | Choose SOL or USDC, recipient and amount. Press **Review** |
| 3 | App → service | Asks for a quote: two approvals, the fee and the expiry slot |
| 4 | App | Reviews the quote on **two** Solana providers (`solana/review.mjs`). See the checks below |
| 5 | You | **Confirmation 1** |
| 6 | App | Builds the two NOID proofs locally |
| 7 | You | **Confirmation 2** |
| 8 | App | Writes the journal, then sends both NOID proofs to the service |
| 9 | Service | Packs each NOID proof, runs both in a private copy of the chain ("bundle preflight"), then sends |
| 10 | Service | Per NOID proof: opens a NOID proof buffer, uploads the NOID proof in pieces, and the last piece pays and closes the buffer. About 85 transactions per NOID proof, about 170 per withdrawal |
| 11 | App | Asks for status every 3 seconds and shows four steps. On "paused" it calls resume (at most 3 times) |
| 12 | App | Shows "Confirmed" only when both transactions are **final on both providers** and match the review (`solana/verify.mjs`) |

Time: about 6 to 10 minutes. Measured on mainnet (14 Nov 2026): recipient paid after 2.6 to 7.2 minutes, everything done after 5.9 to 9.9 minutes.

The window stays on the progress screen for up to 30 minutes. After that it says "still running" and **Resume** takes over.

## What the app checks before it makes the NOID proofs

Nothing from the service is trusted. Both providers must agree.

- Network, program and USDC mint are the app's built-in values, never the quote's.
- The vault is the address derived from your root.
- The service address is on the built-in allow list (`BuRXNNYa7JWj6xWFTucHXkVKAhsk99a1EwYGyHQggVLq`).
- Recipient and amount are what you typed.
- The vault counter in the quote equals the counter on chain.
- The balance covers amount and fee.
- The fee is at most the fixed network cost, plus the rent of a recipient USDC account only when the app's own providers say it is missing (never more than 0.005 SOL for that part).
- A fresh expiry is between 6,000 and 16,500 slots ahead.
- The recipient is an ordinary wallet address. A token account, a program account or an address no key can exist for is refused.
- Both digests are recomputed by the app from the fields it shows.

## Fees

| Item | Value |
|---|---|
| Fixed fee | `2 × 154 × 5,000 lamports = 1,540,000 lamports = 0.00154 SOL` (`solana/config.mjs`) |
| Extra, USDC only | Rent of a new USDC account for the recipient, if the chain lacks one. Read from chain; the app accepts at most 5,000,000 lamports |
| Charged from | Vault SOL |
| Refund of difference | None. In the normal case the real network cost is lower than the fee |

The service pays every Solana transaction fee up front and fronts the NOID proof buffer rent. The buffer rent returns to the service in the payout transaction.

> [!NOTE]
> **USDC recipient account: not verified.** The app and service code support adding the rent of a new recipient USDC account to the fee. The public website wiki says USDC payouts to a wallet without a USDC account are refused. Which behaviour the live service has was not verified for this wiki.

## Amount rules

- SOL to a brand-new recipient: at least Solana's minimum account balance. The service says "The recipient needs at least … SOL for its account minimum."
- USDC: the vault needs SOL too, for the fee.
- **Max** (app 0.1.5) fills in all USDC, or all SOL above the Solana account minimum minus the withdrawal fee (the fixed network cost, 0.00154 SOL). A new recipient USDC account can add to the fee; Review then checks the quoted fee (`solanaMax` in `independent-exit/solana/review.mjs`).
- If the vault cannot pay, the app says so in numbers: "Not enough SOL in the vault for the withdrawal fee. Fee: … In vault: …, not counting the Solana account minimum of … that stays in the vault. Deposit at least … to this vault." Amounts have at most 6 decimals; a maximum rounds down, a deposit rounds up.

## Approval lifetime

| Value | Slots |
|---|---|
| New quotes (service) | Current slot + 15,000 (about 54 minutes at the slot time measured on 15 Nov 2026; varies) |
| Fresh review must have | 6,000 to 16,500 slots left |
| Saved older approvals | Keep their original bounds (3,000 to 61,500 slots) on Resume |
| Service accepts the NOID proofs | Within 30 minutes of the quote |

## Resume and what ends a journal

The journal is written before the NOID proofs leave your PC. One unfinished withdrawal per vault. A Solana journal resumes only with the Solana vault open.

The journal **never** goes on the service's word. The two NOID proofs the service holds stay valid until the expiry slot, whatever the service says. If the journal were dropped early and you repeated the payment, both could land.

| On Resume, the app finds | Result |
|---|---|
| Counter unused, approval expired | Journal removed: "This withdrawal ran out before it was sent. Nothing left the vault." |
| Both counter values used, or one used and expired | Checks the transactions from the service, then "Confirmed". If the IDs are missing or wrong, the journal goes and the app says plainly it could **not** check which payment used the counter |
| Not expired, service says "review" | The service never got the NOID proofs: make them again and send |
| Not expired, service says "paused" | Calls resume and follows |
| Not expired, service rejected | Shows the service's words. **The journal stays until the approval ends** |
| No answer from the service | Stop, try again later. The journal stays |

While a Solana withdrawal is unfinished, another withdrawal from the **same** vault is blocked. Other vaults, including Base, stay usable.

## What can go wrong

| What you see | Meaning | Funds |
|---|---|---|
| "Solana withdrawals are not available right now: the app cannot reach the withdrawal service…" | Service unreachable | Not moved |
| "The Solana withdrawal service is busy or not ready right now. Try again in a few minutes." | One withdrawal at a time for the whole service, or service not funded | Not moved |
| "The withdrawal service is busy. Try again in a minute." | HTTP 429: the service's per-client limit, or its limit of 20 withdrawals a minute for everyone | Not moved |
| "The NOID proof could not be prepared. No transaction was submitted." (service text) | A NOID proof of the bundle is invalid. The bundle is rejected and cannot be sent again; review a new withdrawal. After a local service problem the same bundle can be retried | Not moved |
| "The quoted fee is above the fixed network cost" | Quote refused | Not moved |
| "The recipient is not a wallet address. Enter the wallet address, not a token account." | Recipient refused | Not moved |
| "Not enough SOL in the vault for the withdrawal fee. …" or "Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: …" | Balance too low (app check, before the quote) | Not moved |
| "Not enough SOL in the vault for this payment and its fee." (service text) | Balance too low (service check at quote) | Not moved |
| "Vault changed. Review the withdrawal again." | Counter moved since the quote | Not moved |
| "Resume the saved withdrawal before reviewing another." | An unfinished withdrawal exists for this vault | |
| "Both withdrawal proofs must pass before funds move. Nothing was submitted." (service text) | Bundle preflight of the two NOID proofs failed | Not moved |
| Messages starting "The withdrawal service says:" | The service's own words, shown with that mark | Depends |

If both Solana providers are down or disagree, nothing can be reviewed, confirmed or resumed. An unfinished withdrawal cannot be cleared in that state. No funds move. There is no manual way to remove a journal.

## Known limits

- The per-vault pending rule only covers this PC. A refused withdrawal could still be repeated from another device while its approval is valid.
- If the counter moved past the payment and the approval is still valid, the journal goes, although the fee NOID proof could still be used by a service that holds it. At most the approved fee, to the service address.
- The app shows the payment transaction ID only. The fee transaction is checked but not shown.
- Finding the two transactions on chain without the service is not built.
- If the payout finishes but the fee step does not finish before expiry, or a run fails halfway, the service loses the fees it spent. An open NOID proof buffer after a failure keeps about 0.056 SOL rent locked until closed by hand (see [Operations](Operations.md#stuck-solana-noid-proof-buffer)).
- According to `independent-exit/README.md`, the app's Solana path was tested with local stand-ins; no Solana withdrawal had run through the app on mainnet when that file was written. Current status: not verified.
