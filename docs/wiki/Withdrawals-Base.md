# Withdrawals: Base

This page covers the three Base vaults one recovery code can have:

| Vault | Contract | In the app | Assets | Deposits |
|---|---|---|---|---|
| **Base vault** | `FeeReserveV2` (`multichain/contracts/FeeReserveV2.sol`) | **Base** | ETH and USDC | Yes. New deposits go here |
| **Previous Base vault** | `FeeReserve` (`multichain/contracts/FeeReserve.sol`); internal mode name `current` | **Previous Base** | ETH and USDC | No. Withdraw only |
| **Old Base vault** | Legacy vault (`multichain/phone/base-legacy.mjs`) | **Old Base** (development build only, see below) | ETH only | No |

The Base vault and the previous Base vault use the same NOID proof identity and the same ABI. They differ in factory, creation code and signed domain (`independent-exit/base-vaults.mjs`). So they have different addresses.

The withdrawal fee is always paid in **ETH from the vault**, also for USDC withdrawals. To withdraw USDC, the vault also needs a little ETH.

## Why a withdrawal service is needed

A NOID proof is much larger than an ordinary signature. Base checks it in a series of NOID proof transactions (stages). Each transaction needs a sender that pays the Base network fee at that moment. The vault is a contract, not a key-controlled sender.

So a withdrawal service (the **Base submitter**) sends the stages and pays the network fee up front. In the **last stage** the vault pays the withdrawal fee you approved to the submitter.

The submitter cannot change the recipient, amount, fee or expiry. All of them are bound into the NOID proof.

## The last stage

### Base vault (FeeReserveV2)

The last stage runs in this order (`FeeReserveV2.authorize`):

1. **Balance check.** The vault must hold the amount and the fee (ETH), or the fee in ETH and the amount in USDC. If it is short, the whole stage reverts. Nothing is paid, no fee is charged, and the vault counter does not move. The contract keeps the checked stages, so the same NOID proof can still finish after a top-up, before its expiry. Whether the official submitter sends that same NOID proof again: not verified.
2. **Withdrawal fee.** The fee goes to the submitter (relayer).
3. **Payout, with a gas cap.** ETH: the recipient gets at most **100,000 gas** (plus the 2,300 call stipend). USDC: the USDC transfer gets at most **300,000 gas**. The stage reverts if the submitter sent it with too little gas left for this cap, so the submitter cannot starve the payout on purpose.
4. **Result event.** If the payout worked: `Withdrawn`. If the recipient did not accept it: `PayoutFailed`. Then `RelayFeePaid` in both cases.

If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault. To move that amount, withdraw again with a new NOID proof (the counter moved, so a new review is needed). This also costs a new withdrawal fee.

The signed domain is `"NOID-Reserve/v4/withdraw/EVM/fee"`.

### Previous Base vault (FeeReserve)

The last stage pays the recipient first, then the fee, in the same transaction. If the payout fails, the whole stage reverts and no fee is paid. The signed domain is `"NOID-Reserve/v3/withdraw/EVM/fee"`.

## Recipient check before the NOID proof (Base vault)

On the Base vault a refused payout still costs you the fee. So the app checks the payout **before** it builds the NOID proof, and again before it prepares it (`checkPayout` in `independent-exit/submitter-policy.mjs`):

- **ETH:** the app simulates the vault's own call: from the vault, to the recipient, with the amount and the gas the vault gives (21,000 + 100,000 + 2,300). If it fails: "This recipient cannot receive ETH from your vault. Choose another address." Contract wallets that accept ETH within this gas pass.
- **USDC:** refused when Circle would block the transfer (recipient or vault blacklisted, or USDC paused): "USDC transfers to this recipient (or from your vault) are blocked right now."
- If the check itself cannot run (for example, a provider is down): "The recipient could not be checked right now. Nothing was sent. Try again in a minute."

The submitter runs the same check before its first stage. The review shows: "If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault."

A recipient can change after the check (for example, code placed at its address during the withdrawal). Then the payout can still be refused in the last stage.

## Step by step (Base vault and previous Base vault)

| Step | Who | What happens |
|---|---|---|
| 1 | You | Choose the vault, the asset (ETH or USDC), recipient and amount. **Max** can fill the amount (see below). Press **Review** |
| 2 | App | Reads the vault on **two** Base providers. They must agree on vault, counter and initialization. Block heights may differ by at most 60 blocks |
| 3 | App → submitter | Asks for a quote. The answer is the submitter address and a fixed withdrawal fee in ETH |
| 4 | App | Refuses a submitter that is not on its built-in allow list. Refuses a fee above twice its own reading of network cost. Checks the vault balance covers amount and fee. Base vault: checks the recipient accepts the payout |
| 5 | App | Sets expiry = lower of the two block heights + 9,000 blocks |
| 6 | You | Read the review. **Confirmation 1** (main-process dialog) |
| 7 | App | Checks the factory and verifier code hashes on chain. Base vault: checks the recipient again. Builds the NOID proof locally, expands it, and checks it against the Base contracts |
| 8 | You | **Confirmation 2** |
| 9 | App | Saves the encrypted journal, then sends the public NOID proof stages to the submitter |
| 10 | Submitter | Checks recipient, expiry, fee, vault counter and balance first, then the full NOID proof. Then sends 7 transactions (8 if the vault contract does not exist yet) |
| 11 | Vault contract | Last stage, as described above |
| 12 | App | Checks the result events match the review exactly, on both providers. Waits for 600 Base blocks |

The app shows the payment transaction ID. If the app closes, **Resume** continues with the same saved NOID proof.

Step 1 and the review before step 6 in the app (made-up example data, not a real vault):

![Send tab on the Base vault: ETH, amount filled in by Max, recipient address on the Base network](../images/app-send.png)

![Check this withdrawal on the Base vault: from, to, amount, withdrawal fee paid from the vault, total, valid for about 25 minutes, and the note: if the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault](../images/app-review.png)

If someone else creates the vault contract after the NOID proof was made (the factory's `create` is open to anyone), the submitter drops the create call and sends the 7 NOID proof stages. The withdrawal goes on (`submitter-core.mjs`).

## Max

**Max** fills the amount field only. The main process works it out from fresh balances. Review then checks it like any typed amount (`baseMax` in `independent-exit/reimbursed.mjs`).

- **USDC:** the full USDC balance. No quote is needed. The vault still needs ETH for the fee; Review says so if it is short.
- **ETH:** the ETH balance minus the withdrawal fee of a fresh quote from the submitter. If the fee cannot be read: "The withdrawal fee could not be read, so Max cannot fill in an amount."

For ETH, if the balance is not more than the fee, Max shows the same "Not enough ETH in the vault for the withdrawal fee" message as Review (see the table below). For USDC with no USDC: "There is no USDC in this vault to send."

## Fees

| Item | Rule (from `independent-exit/submitter-policy.mjs`) |
|---|---|
| Submitter cost estimate | A fixed execution budget of 76,000,000 units per NOID proof (+1,000,000 to create a new vault), at a fee cap of 1.5 × current base fee + tip, plus the Base data fee for the call sizes |
| Quote | Cost + 25% |
| Smallest fee the submitter accepts | Cost + 10% |
| Largest fee the app signs | 2 × the app's own reading of network cost |
| Charged, Base vault | In the last stage, before the payout is tried. Also when the recipient refuses the payment. Not when the vault is short (the stage reverts) |
| Charged, previous Base vault | Only when the payout succeeds, in the same transaction |
| Difference between fee and real cost | **Not refunded**. The fee is fixed when you approve |

Example from the website: you withdraw 0.01 ETH and the review shows a fee of 0.0008 ETH. The recipient gets 0.01 ETH and 0.0108 ETH leaves the vault. This is only an example; use the fee shown in the review.

If a stage stays unconfirmed for 45 seconds, the submitter re-sends it with a higher fee cap, but **never above** what your approved fee covers. A price rise cannot move cost onto you after approval.

## Approval lifetime

| Value | Blocks | Time (code assumes 0.2 s per Base block) |
|---|---|---|
| New approval | 9,000 | About 30 minutes |
| Old Base vault fee NOID proof | 21,000 | About 70 minutes |
| Submitter refuses to start with less than | 1,500 left | About 5 minutes |

If an approval runs out, nothing is paid. Review again.

## Confirmations

- The app counts the payment block as confirmation 1 and requires **600** Base blocks on **both** providers. This is Base (L2) depth, not L1 finality.
- If the two providers disagree, or the block changes during the check, the app keeps the journal and checks again.
- An approval that expired unused is cleared only when both providers' **finalized** heads are more than 1,500 blocks past the expiry and the vault counter has not moved.
- Base vault with `PayoutFailed`: after 600 blocks the app says "The recipient did not accept the payment. The withdrawal fee was paid; the amount is still in your vault." History shows "Not accepted by the recipient".

## Recipient rules

- Base vault: see [Recipient check](#recipient-check-before-the-noid-proof-base-vault).
- Previous Base vault, ETH: only ordinary wallet addresses. A contract address is refused before anything is spent: "Recipient is a contract. This submitter only pays ETH to plain addresses." The submitter checks it again before every stage.
- Previous Base vault, USDC: refused when Circle would block the transfer: "USDC cannot be transferred for this withdrawal".
- All vaults: the recipient cannot be the vault itself or the zero address.

## Previous Base vault

The previous Base vault is the Base vault contract used before FeeReserveV2. The app shows it as **Previous Base**.

- Withdraw only. The deposit address cannot be copied, and the app says: "This is your previous Base vault. It is only for taking funds out. Do not send new funds to it: new deposits go to your Base vault."
- ETH and USDC.
- Fee only when the payout succeeds (see above).
- The submitter operator can stop **new** previous-vault withdrawals with `SUBMITTER_V1_NEW_JOBS=0`. Then quotes and new withdrawals answer: "The previous Base vault no longer accepts new withdrawals through this service." A withdrawal that already started still finishes. See [Services](Services.md#base-submitter).

## Old Base vault

If you used an older Base vault with the same recovery code, it has a different address (see [Recovery](Recovery.md)).

- In app 0.1.5 the **Old Base** button exists only in the development build. The release build removes it (`data-test` in `independent-exit/desktop/index.html`; the release smoke test expects Base, Previous Base, Solana, NOID). An unfinished old-vault withdrawal still shows its **Resume** reminder.
- ETH only.
- The old contract has no relayer or fee field. So the app makes **two NOID proofs**: the payout at counter `n`, the fee to the submitter at counter `n+1`.
- Both go to the submitter together. The vault counter only lets the fee NOID proof run after the payout, so the fee cannot be taken first.
- A second Base provider is required. The app checks the payout's finality on both before it reports success.
- The old vault's Solidity source is **not** in this repository. The app uses its interface (`multichain/phone/base-legacy.mjs`).

## What can go wrong

Amounts in the app's own messages have at most 6 decimals (`independent-exit/amount-text.mjs`). A "maximum" rounds down and a "deposit at least" rounds up, so following the message works.

| What you see | Meaning | Funds |
|---|---|---|
| "The two Base providers disagree about this vault. Nothing was approved; try again in a minute." | Provider mismatch at review | Not moved |
| "The quoted fee is far above the current network cost" | Quote above 2 × the app's reading | Not moved |
| "The quote names a submitter this signer does not know" | Address not on the built-in allow list | Not moved |
| "Not enough ETH in the vault for the withdrawal fee. Fee: … In vault: … Deposit at least … to this vault." | Vault ETH does not cover the fee (for ETH: fee and amount) | Not moved |
| "Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: … ETH." | ETH amount too high | Not moved |
| "Amount is more than the vault holds. Maximum you can send now: … USDC." | USDC amount too high | Not moved |
| "This recipient cannot receive ETH from your vault. Choose another address." | Base vault: the recipient would refuse the ETH payout | Not moved |
| "USDC transfers to this recipient (or from your vault) are blocked right now." | Base vault: USDC blacklist or pause | Not moved |
| "The recipient could not be checked right now. Nothing was sent. Try again in a minute." | Base vault: the recipient check could not run | Not moved |
| "This approval expires too soon. Review the withdrawal again." | Fewer than 1,500 blocks left | Not moved |
| "Another withdrawal is being submitted. Try again shortly." (HTTP 409) | The submitter runs one job at a time | Not moved |
| "The submitter is busy checking other withdrawals. Send the same request again in a few seconds." (503) | The submitter's check queue is full | Not moved |
| "Too many requests. Try again shortly." (429) | Per-client rate limit | Not moved |
| "Too many withdrawals are starting. Try again shortly." (429) | More than 6 new jobs a minute for all clients together | Not moved |
| HTTP 503 on quote | The submitter has no funds to send right now | Not moved |
| "Base network is slow or unavailable. Send the same request again." (503) | RPC problem; the same request is safe to repeat | Not moved by this reply |
| "A withdrawal from this vault or to this recipient failed recently. Try again after 24 hours." (429) | A failed job that sent at least one transaction bans its vault and recipient for 24 hours | Not moved |
| "Base withdrawals are paused for a safety check. Your vault funds have not moved." (503) | Three such failed jobs in 24 hours paused the service until the operator checks | Not moved |
| "The previous Base vault no longer accepts new withdrawals through this service." (400) | The operator stopped new previous-vault withdrawals | Not moved |
| "Base confirmation could not yet be verified. Recovery record retained; checking again automatically." | Waiting for 600 blocks or provider agreement | Payout may be done; the app keeps checking |
| "The recipient did not accept the payment. The withdrawal fee was paid; the amount is still in your vault." | Base vault: `PayoutFailed` | Fee paid; amount stays in the vault |

A withdrawal whose next stage reverts, or would revert, is closed as failed. It no longer blocks the next withdrawal.

If the Base submitter is down or has no funds, Base withdrawals through the app stop with a clear message until it is back. Funds stay in the vault. The vault itself has no other fee path in the app.

## Known limits

- The fixed fee can be higher or lower than the real network cost. The difference is not refunded.
- Base vault: if the recipient refuses the payment, the fee is paid and you need a new withdrawal (and a new fee) for that amount.
- Base vault: an ETH recipient that needs more than 100,000 gas to accept ETH cannot be paid. A future USDC upgrade that needs more than 300,000 gas for a transfer would stop USDC payouts. Both caps are fixed in the deployed contract.
- If a withdrawal stops before its last stage (for example, the approval expires halfway), the stages already sent are the submitter's loss, not yours.
- Base data charges can change after review.
- The submitter can hold a NOID proof and not send it. It expires after its lifetime; nothing is paid.

More: [Known issues](Known-issues.md).
