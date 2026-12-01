# Paying Base fees from vault ETH: design investigation

The owner requests that withdrawals use the ETH already held in their existing
vault, without a separate user gas wallet or a sponsored transaction. Existing
gas-account funds must remain recoverable. This document describes constraints
and does not authorize or enable a production change.

The existing Base vault is the `FeeReserve` smart contract. Its `authorize`
requires the caller to be the relayer bound in the user's proof. The final
proof call pays the recipient and can pay the proof-bound `feeWei` in ETH to
that relayer from the vault balance. Each earlier proof call requires gas before
the final reimbursement is executed. A transaction sender therefore needs ETH
to advance those gas costs. A standard key-controlled wallet can use the ETH at
its sending address directly; the existing vault is a contract rather than a
key-controlled transaction sender.

One possible approach is a reimbursed external submitter: the signer binds the
submitter and a user-approved fee into the proof, and the vault pays that fee
from existing ETH after successful completion. No new wallet is presented to
the user. This still requires a funded submitter, a service willing to submit
the stages, and a policy for uncompleted stages. The fixed proof-bound fee is
not automatically equal to actual network costs, and Base data fees can change.
It is therefore unsafe to present the existing quote as exact gas or claim that
reverted/incomplete withdrawals automatically reimburse their costs. The user
approved proceeding with reimbursed submitters on 13 November 2026. Fee bounds,
failures, retries, and submitter independence still need review.

The older legacy vault has a different authorization interface and no direct
relayer-fee field. A synthetic-only two-proof path authorizes the payout first,
then separately authorizes a fixed fee. Since 14 November the signer gives both
proofs to the submitter together: the vault counter only lets the fee proof run
after the payout, so the fee cannot be taken first, and the submitter no longer
depends on the user returning with the fee proof. The signer still checks payout
finality on two configured RPCs before it reports success. Two local test
clients do not prove independent operators or production finality. Account abstraction is also
not a drop-in switch for this deployed contract: it needs compatible account
validation and a bundler/entry-point fee mechanism, and any migration must
preserve existing balances and provide a safe user-authorized exit.

The earlier user-funded gas-account implementation remains in the test source
for recovery of ETH already held there and a legacy exit using an already funded
account; no new user gas
account should be added or required by a future production flow. The live site
and all contracts remain unchanged during this investigation.

## Development implementation and remaining work

`reimbursed.mjs` constructs a proof for a specific recipient, submitter and
fixed ETH fee. Fork tests demonstrate ETH and USDC payments plus the fee coming
from vault ETH. The desktop preview obtains a quote from a loopback test
submitter, displays the fee in its own confirmation, saves the public proof in
an encrypted journal before submission, and checks the final receipt. These are
synthetic-only tests; they are not a deployed relay or a real-world exit.

The test runner verifies the public proof, simulates each not-yet-known call,
persists signed bytes before broadcast, and resumes after synthetic interruption.
It uses a loopback Anvil fork and throwaway signer; it is not a production
service. Production crash recovery, quote fairness, and independent submitter
availability remain unverified. Switching submitters after a
proof has been released is especially delicate: the first authorization may
remain valid until expiry, even while another proof is prepared. A safe design
must prevent silent double approval or fee surprises and handle nonce races.
The fixed reimbursement may exceed or fall short of actual gas, and the current
contract cannot guarantee reimbursement if execution stops before its final
stage. The design therefore cannot yet claim that users pay exactly the actual
network cost or that no submitter ever bears failed-stage costs.

The test signer now compares the submitter's fixed fee with a separately fetched
network reference: a maximum execution allowance and an estimated Base data
fee. These are review information, not a guarantee of the actual gas cost or a
hard cap on Base data charges. A synthetic desktop regression checks the case
where a submitter completes the payout but its reply is lost: the signer keeps
its encrypted journal and retries the same public proof. The mock submitter is
idempotent for this scenario; this does not establish crash-safe partial-stage
recovery or production submitter availability.

## 14 November: the user pays the fee, not the submitter

Owner's rule: withdrawal fees are paid by the user from vault ETH. The submitter
must never end up paying. Four changes in the test code enforce that
(details and evidence are in the private audit notes):

- `submitter-policy.mjs` holds the rules. The submitter computes its own cost
  (gas budget times gas price, plus the Base data fee), quotes cost plus 25%, and
  refuses any proof whose fee is below cost plus 10%.
- The submitter refuses ETH payouts to contract addresses and USDC payouts that
  Circle would block, before it spends anything. Those users can self-submit.
- A withdrawal whose next stage reverts, or would revert, is closed as failed and
  no longer blocks the next withdrawal.
- The signer only signs for submitter addresses it already knows
  (`NOID_TEST_SUBMITTERS` in the test build; a release build must carry them as
  constants) and refuses a fee above twice its own reading of network cost.
- Legacy vault: both proofs go to the submitter up front (see above).

Still test-only. There is no production submitter service, and the remaining review
points (gas price spikes, rate limits, finality on the current vault) are open.
