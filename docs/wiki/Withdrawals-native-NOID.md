# Withdrawals: native NOID

This page covers payments from the **native NOID wallet** on the NOID network (the Parano1d chain). The wallet comes from the same recovery code as your vaults.

Main sources: `independent-exit/native.mjs`, `native-witness.mjs`, `native-config.mjs`, `native-gateway/`, `independent-exit/README.md`.

## How it works

- The app reads wallet state through the native gateway at `https://vault.parano1d.me/app/native-mainnet/`.
- The gateway only passes a fixed list of node reads and one submit call. It accepts no keys and no wallet root.
- The app plans and builds the payment **locally**, with the pinned native WASM (`reserve-native-simd.wasm`) and your recovery root. The app calls this step "Creating the NOID proof locally".
- The signed intent fixes the exact inputs, outputs, amount and network fee.

## Step by step

| Step | Who | What happens |
|---|---|---|
| 1 | App | Reads the node: genesis must be the NOID genesis; the tip must not be stale. "NOID node tip is stale or inconsistent" if it is |
| 2 | You | Enter the recipient (`o1…` address) and the amount. **Max** fills in the whole balance minus the network fee (`nativeMax` in `independent-exit/native.mjs`) |
| 3 | App | Asks the node to validate the address. The local planner returns the exact fee and the total leaving the wallet. Total must equal amount + fee |
| 4 | App | Refuses a fee above **0.1 NOID** |
| 5 | You | Review the exact fee and total. Confirm |
| 6 | App | Builds the signed intent locally (in a worker thread). Saves it in the encrypted journal **before** submission |
| 7 | App → gateway → node | Submits the saved intent |
| 8 | App | Waits for **six confirmations** with the exact saved inputs, outputs, amount and fee |
| 9 | App | Release builds also require **noidexplorer.org** to show the same payment in the same canonical block |
| 10 | App | Shows "Withdrawal confirmed on NOID, checked on our node and at noidexplorer.org" |

## Fees

| Item | Value |
|---|---|
| Network fee | Exact value from the local planner, shown before approval |
| Highest fee the app signs | 0.1 NOID (100,000 micro-NOID; `native-config.mjs`) |
| Unit | 1 NOID = 1,000,000 micro-NOID |

## Confirmations and finality

- Six confirmations on the configured node.
- The explorer must show the same receipt in the same canonical block. If either source is unavailable, or they disagree, the app **keeps the journal**.
- Verified node receipts are saved in the authenticated journal before the app waits for the explorer.
- More blocks lower the risk of a reorganization. On a proof-of-work chain they never make it zero.

### Older, pruned history

If the node has pruned its index and receipt, the app checks the saved intent and the block's transaction tree against the node's canonical header, using the pinned NOID implementation (`verifyArchivedInclusion`). Missing or contradictory evidence keeps the record.

## Resume

- Resume never creates a new NOID proof.
- It retries the **same** signed intent only when neither inclusion nor a mempool entry is found, and all original inputs still exist unchanged.
- A lost submit reply stays uncertain. The gateway says "Submission uncertain; check the same transaction before retrying".

## What can go wrong

| What you see | Meaning | Funds |
|---|---|---|
| "The NOID network fee is above this app's limit of 0.1 NOID. Nothing was sent." | Planner fee above the cap | Not moved |
| "NOID node tip is stale or inconsistent" | Node behind or wrong | Not moved |
| "NOID node changed while reading the wallet. Refresh and try again." | State moved during the read | Not moved |
| "The NOID network service is busy. Try again in a minute." (HTTP 429) | Gateway limit: per client, or 4 active calls for the whole gateway | Not moved |
| "Not enough NOID for the network fee. In wallet: … Deposit more NOID to this wallet." | **Max**: the wallet holds less than the network fee needed to move it | Not moved |
| "noidexplorer.org and our NOID node disagree (…). Recovery record retained." | The two views differ | Check later; the journal stays |
| "NOID recovery lookup unavailable at noidexplorer.org. Recovery record retained; Resume later." | Explorer unreachable | Check later |
| "Payment confirmed on our NOID node, but not independently checked…" | Explorer did not show it in time | Journal stays |

## Receiving

Native NOID receiving is always available. It has no holder requirement.

## Known limits

- Balances come from the configured node only.
- The explorer is an independent community project. Its operator is not verified. It learns your IP address and the transaction ID.
- A dishonest node remains a risk; the explorer check reduces but does not remove it.
- `independent-exit/README.md` says an owner-controlled real app payment was still pending when it was written. Current mainnet test status: not verified.
