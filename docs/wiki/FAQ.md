# FAQ

Short answers. Each links to the page with details.

### What is NOID Vault?

A self-custody vault app for Windows. It holds ETH and USDC on Base, SOL and USDC on Solana, and NOID on the native NOID chain. Withdrawals need a NOID proof built on your PC. See [Home](Home.md).

### Is it audited?

No. The NOID proof cryptography and this code have **not** had an independent security audit. The installer is not code-signed. Use small amounts. See [Security model](Security-model.md).

### Does it protect against quantum computers?

No guarantee is given. The NOID proof is hash-based and designed to resist quantum attacks on elliptic-curve signatures. It protects vault ownership only. Base, Solana and the native chain still use conventional signatures for their own transactions. See [How the NOID proof works](How-the-NOID-proof-works.md).

### Does anyone hold my funds?

No. Funds stay in the vault contract (Base) or vault program (Solana), or in your native NOID wallet. The withdrawal services never hold vault funds or your recovery root.

### Why does my Base vault need ETH to send USDC?

Base withdrawal fees are always paid in ETH from the vault, also for USDC. Deposit a little ETH to the same vault address. See [Withdrawals: Base](Withdrawals-Base.md).

### Why does my Solana vault need SOL to send USDC?

The Solana withdrawal fee is always paid in SOL from the vault. See [Withdrawals: Solana](Withdrawals-Solana.md).

### How much is the fee?

- Base: a fixed ETH withdrawal fee from the withdrawal service's quote, shown in the review. Base vault: charged in the last stage, also if the recipient refuses the payment. Previous Base vault: charged only if the payout succeeds.
- Solana: 0.00154 SOL, plus the rent of a new recipient USDC account when one is needed.
- Native NOID: the exact network fee from the local planner, at most 0.1 NOID.

The fee is fixed at approval. Any difference to the real network cost is not refunded.

### Why does a withdrawal take so long?

Building a NOID proof is heavy work on your PC. On Base the NOID proof is checked in 7 or 8 transactions. On Solana there are two NOID proofs and about 170 transactions, which takes about 6 to 10 minutes. Keep the app open.

### What if the app closes during a withdrawal?

Open it, unlock, and press **Resume** for that vault. The app saved the withdrawal before anything was sent. The same payment is checked again, not sent twice. See [Desktop app](Desktop-app.md#resume).

### What if the recipient refuses the payment?

On the Base vault the withdrawal fee is paid before the payout is tried. If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault. History shows "Not accepted by the recipient". Withdraw again to another address; that is a new withdrawal with a new fee. The app checks the recipient before it builds the NOID proof, so this is rare. See [Withdrawals: Base](Withdrawals-Base.md#the-last-stage).

### What is the "Previous Base" vault?

The Base vault contract used before the current one. Same recovery code, different address. It is withdraw only: take your funds out and send them to your Base vault. Do not deposit to it. See [Withdrawals: Base](Withdrawals-Base.md#previous-base-vault).

### What does Max do?

It fills in the most the vault can send now: all USDC, or all ETH or SOL minus the withdrawal fee (on Solana also minus the account minimum), or all NOID minus the network fee. Review then checks it again. See [Desktop app](Desktop-app.md#max).

### Why does the app say the service is busy?

The services limit requests per client. On HTTP 429 the app says, for example, "The withdrawal service is busy. Try again in a minute." Wait and try again. Your funds did not move.

### Why does the service say to try again after 24 hours?

After a failed Base withdrawal that already sent transactions, the submitter refuses another one from that vault or to that recipient for 24 hours. This protects against payouts that keep failing. Your funds did not move.

### Why was my Solana USDC withdrawal refused?

Check the recipient. It must be an ordinary wallet address, not a token account or program account. If the recipient has no USDC account yet, see the note in [Withdrawals: Solana](Withdrawals-Solana.md#fees).

### What if I lose my PC?

Install NOID Vault on another PC and restore with your recovery code. See [Recovery](Recovery.md).

### What if I lose my recovery code?

While the app still unlocks on your PC, withdraw your funds to another wallet you control. If the code and every working unlock are lost, there is no reset.

### Why is my restored address different?

Check that you entered the complete code and compare the same network. Each Base vault contract gives a different address: the **Base** vault, the **Previous Base** vault and the old (legacy) Base vault. In app 0.1.5 the release build shows Base and Previous Base; the Old Base button is in the development build only. See [Recovery](Recovery.md#older-base-vaults).

### Why do I need 10 NOID?

New profiles need a linked wallet with at least 10 NOID to create and receive into Base or Solana vaults. Native NOID receiving and all withdrawals stay available without it. See [Desktop app](Desktop-app.md#holder-eligibility-new-profiles).

### Does the website connect to my wallet?

No. It runs no scripts and never asks for your recovery code. Your invite code is separate from your recovery code. See [Website and download](Website-and-download.md).

### Why does Windows warn about an unknown publisher?

The installer is not code-signed yet. Check its SHA-256 against the value beside the download. See [Building from source](Building-from-source.md#verify-a-release-against-published-hashes).

### Can I run my own withdrawal services?

Yes, with your own build of the app. See [Running your own services](Running-your-own-services.md).

### Are there known issues?

Yes. See [Known issues](Known-issues.md).

### How do I report a security problem?

Email **dev@parano1d.me**.
