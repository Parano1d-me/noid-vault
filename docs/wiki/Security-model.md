# Security model

> [!WARNING]
> - The NOID proof cryptography and this code have **NOT** had an independent security audit.
> - The Windows installer and app are **not code-signed**.
> - **Use small amounts only.**

## Reporting a problem

Send security reports to **dev@parano1d.me**. See [`SECURITY.md`](../../SECURITY.md). Do not open a public issue for a vulnerability.

## What the design aims for

- The recovery root never leaves your PC. It stays in the app's main process.
- No elliptic-curve key controls a vault. A withdrawal needs a NOID proof. The NOID proof is hash-based, proves ownership without revealing the secret, and is designed to resist quantum attacks on elliptic-curve signatures.
- Each NOID proof is bound to one exact payment: network, vault, counter, asset, recipient, amount, expiry, and on Base the fee and the only allowed submitter. See [How the NOID proof works](How-the-NOID-proof-works.md).
- Servers carry withdrawals but cannot change them, and never hold vault funds or secrets.
- The app trusts no server answer. It rechecks quotes and results against two chain providers.

## Trust boundaries

See the full table in [Architecture](Architecture.md#trust-boundaries). In short:

| You trust | For |
|---|---|
| Your PC and Windows account | Everything. A compromised PC can spend your funds |
| The app build you run | Self-custody still means trusting the code you run. Check the SHA-256 |
| The withdrawal services | Availability only. They cannot change recipient, amount or fee. On the Base vault the fee is paid before the payout is tried |
| Two RPC providers per chain | Chain state. Both must agree |
| noidexplorer.org | A second view for native NOID confirmations |
| The chains | Their own consensus and finality |

## Threat model

| Threat | Protection | Remaining risk |
|---|---|---|
| Copied `recovery.bin` | Sealed with a key from the passkey PRF, plus Windows account (DPAPI) protection | The PRF output enters app memory during unlock |
| Someone at your unlocked PC | Withdrawals need two confirmations in the app | No auto-lock timer. Lock the app or Windows |
| Lost or stolen PC | Windows Hello with the TPM's lockout; disk encryption if enabled | A weak Windows PIN is the weak point |
| Malware as your Windows user, app locked | It must get you to approve a Windows Hello prompt it started | Windows lets any program ask for the same passkey; you would see an unexpected prompt |
| Malware as your Windows user, app unlocked | **None** | Not protected |
| A malicious withdrawal service | Recipient, amount, fee and expiry are bound into the NOID proof; fee capped by the app; allow-listed service addresses. Base vault: the last stage reverts if it has too little gas for the payout | It can delay, refuse, or hold NOID proofs until expiry. On Solana it could send held NOID proofs later; the journal stays to prevent a double payment from this PC |
| A Base vault recipient that refuses the payment | The app and the submitter check the payout before anything is signed | If the recipient changes after the check, the withdrawal fee is still paid and the amount stays in the vault |
| A flood of requests to a service | Per-client limits (IPv6 per /56), counted after cheap checks; client header trusted only from a loopback proxy; global ceilings where operator money is at stake | A client with very many addresses can still get honest users a retryable "busy" answer (see [Known issues](Known-issues.md)) |
| A lying RPC provider | Two providers by different operators must agree | Both down or both wrong: nothing can be reviewed or confirmed |
| A tampered app executable | Published SHA-256, repeatable build, Electron ASAR integrity fuse | Unsigned; a hash is only as good as the source you got it from |
| A tampered website | Static site, no scripts, external release witness | The website never handles secrets, so it cannot leak them |
| Debug attach to the release app | Inspector fuse off; release entry refuses debugging switches | Not protection against malware already running as you or as admin |

## Known limitations

From the code and the docs in this repository:

**Cryptography and contracts**

- No independent specialist review of the NOID proof cryptography yet.
- The Base vault contract sources are in `multichain/contracts/` (`FeeReserveV2.sol`, `FeeReserve.sol`). `multichain/contracts/build-v2.mjs` rebuilds FeeReserveV2 from them plus pinned upstream files.
- The Base verifier contract's Solidity source is not in this repository (the build script reads it from the Parano1dX upstream). The app pins its on-chain code hash.
- Base vault payout gas caps are fixed in the deployed contract: an ETH recipient that needs more than 100,000 gas cannot be paid; a future USDC upgrade that needs more than 300,000 gas per transfer would stop USDC payouts.
- The old Base vault's Solidity source is not in this repository. The app uses its interface only.
- That the Solana program source in `multichain/streaming-mainnet/source/` rebuilds to the deployed bytes is not yet shown. The deployed program is immutable (upgrade authority `null`).
- The NOID proof protects vault ownership only. Base, Solana, the native chain and Windows Hello still use conventional signatures.

**App**

- An unlocked app is not protected from malware running as the same Windows user.
- No auto-lock timer.
- JavaScript memory clearing is best effort. Node keeps its own short-lived copy of the passkey key in the HKDF step.
- The main process cannot check that the key the window sends really came from the passkey.
- Windows can hand "use Windows Hello" to another installed passkey app. The lock is then as good as that app, and its passkeys may sync to other devices.
- No auto-update. You must install new versions yourself.

**Withdrawals**

- Fees are fixed at approval. The difference to the real network cost is not refunded.
- Base: if a withdrawal stops before its last stage, the submitter loses what it spent; Base data charges can change after review.
- Base vault: if the recipient refuses the payment, the withdrawal fee is paid and the amount stays in the vault. Moving it needs a new withdrawal and a new fee.
- Solana: the one-pending-withdrawal rule covers only this PC. A refused withdrawal can still be repeated from another device while its approval is valid.
- Solana: if both providers are down or disagree, an unfinished withdrawal cannot be cleared; there is no manual way to remove a journal.
- Native NOID: balances come from one configured node. The explorer's operator is not verified, and it learns your IP address and the transaction ID.
- Mainnet end-to-end tests through the desktop app were incomplete for Solana and native NOID when `independent-exit/README.md` was written. Current status: not verified.

**Services and distribution**

- Each withdrawal service is a single point of availability. The official build has one Base submitter and one Solana service. If one is down, withdrawals on that chain stop with a message; funds stay in the vault.
- Rate limits are in memory, per client IP. A client with very many addresses can still fill the Base submitter's shared check queue. A NOID proof crafted to make the Solana preparation time out can hold the Solana service for up to 45 seconds per attempt.

The current list of public known limitations is on [Known issues](Known-issues.md).
- The deposit tracker's registration is a public, bounded resource (10,000 watches). It is not an authenticated ownership service. It is display only.
- The installer is a public download. Check its SHA-256 against the download page and this repository before you run it.
- Cross-machine equality of the Windows build depends on a recorded CI run for that exact commit (see [Building from source](Building-from-source.md)).

## Safe use

- Save the recovery code on paper. Never type it anywhere except the installed app.
- Check the installer's SHA-256 before installing.
- Check the full recipient address and the network before you approve.
- Start with small test amounts.
- Never approve a payment you do not understand. Nobody can reverse a confirmed transfer.
