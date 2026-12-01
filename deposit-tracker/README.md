# App deposit history

Owner decisions (17 November 2026): no Blockscout integration or API key. Keep
device-local outgoing history, add fixed address explorer links, and run our own
read-only incoming tracker. Base ETH deposits are **explorer-only**, because the
existing Base RPCs refuse traces. Track Base USDC, SOL, Solana USDC and native NOID.

The first History visit registers that wallet's public address (and Solana token
account) on the dedicated server. The tracker then continues while the app is
closed. Opening/refreshing History imports at most 100 new deposits per request
into the same wallet-specific encrypted local history, without duplicates.
Earlier activity is available through the explorer, not backfilled here.

No signing keys, wallet roots, relay credentials or withdrawal journals reach
this service. It is a separate DynamicUser service with its own SQLite state,
loopback HTTP port 8795, fixed RPC destinations, restricted resources and nginx
request limits. History never changes payment authorization or recovery checks.

Base USDC uses canonical Transfer logs at 600 blocks deep; SOL/USDC use finalized
transactions; NOID reads retained receipts at six blocks deep. These are
display-only observations from the existing network providers, not the app's
independent payment confirmation procedure. NOID change outputs and Solana rent
refunds are not labelled incoming payments. Ambiguous Solana credits are omitted
with an explicit coverage-gap flag. Pruned NOID blocks during an outage also flag
a gap. A fresh tracker cannot reconstruct old data from a pruned lightweight node.

State is `/var/lib/noid-deposit-tracker/deposits.sqlite`. Back it up consistently
with SQLite's backup API before migration; preserve watch cursors and row IDs.
Do not delete/recreate the database to clear an error. The service imports no
website history. It sends no Telegram messages or payments.

Tests: `python tests/deposit-tracker.test.py`, plus the JS history, incoming-data,
desktop IPC and renderer tests. Before public scale, include the tracker and new
external-link IPC in specialist review and load testing. Registration is a public
bounded resource (10,000 watches); it is not an authenticated ownership service.
