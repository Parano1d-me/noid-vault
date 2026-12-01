# Desktop app

The NOID Vault app is a Windows desktop app built with Electron. Its code is in `independent-exit/`. Everything that moves funds happens in this app.

> [!WARNING]
> The app and its installer are **not code-signed**, and the code has **not** had an independent security audit. Use small amounts.

## Two builds

| | Release build | Development build |
|---|---|---|
| Started | Without `NOID_TEST_MODE`, and always the packaged release bundle | `NOID_TEST_MODE=1` from source, and the test bundle |
| Networks | Base, Solana and native NOID mainnet | Loopback only: a local Anvil fork, a local test submitter, local Solana stand-ins, a local synthetic NOID node |
| Endpoints | Built in (see [Architecture](Architecture.md#fixed-endpoints-in-a-release-build)). Ignores any endpoint the window sends | Typed on the development form; must be loopback |
| Unlock | Passkey only | Password flow kept for automated tests |

The release bundle removes every `NOID_` variable before the app loads, so test variables do nothing there. See [Building from source](Building-from-source.md).

## Install

1. Download the installer from <https://parano1d.me/download> and check its SHA-256. See [Website and download](Website-and-download.md).
2. Check the installer's SHA-256 against the value published beside the download. In PowerShell: `Get-FileHash .\NOID-Vault-<version>-Setup.exe -Algorithm SHA256`.
3. Close NOID Vault if it is running. Setup refuses to install or uninstall while the wallet runs. It never force-closes the app.
4. Run Setup and approve Windows elevation. Windows may warn about an unknown publisher, because the installer is not signed.
5. Open NOID Vault from the Start menu. Setup can also add a desktop shortcut.

What Setup does (`independent-exit/installer/README.md`):

- Installs to `Program Files\NOID Vault\versions\<version>-<commit>`.
- Refuses downgrades.
- Upgrades remove the previous version folder.
- Never reads, writes or deletes the wallet's data folder. Uninstall keeps wallet and recovery data.
- Never sends a transaction.
- No command line, Node.js or Python is needed.

The app has **no auto-update**. It downloads no code at run time.

## First start: create or restore

### Create a new wallet

1. Choose **Create a new wallet**.
2. The app generates a new recovery root locally, in the main process.
3. It shows the recovery code (starts with `NR1-`). **This is the only time it is shown.** The app can never show it again, and nobody can reset it.
4. Write it down on paper. Not in a screenshot or a file.
5. Tick "I wrote down the complete recovery code. I understand it will never be shown again." and continue.
6. The code is removed from the page. Then set up the passkey (below).

### Restore an existing wallet

1. Enter your complete recovery code.
2. Set up the passkey (below).
3. Compare your vault addresses with a record you trust before you send funds.

See [Recovery](Recovery.md).

## Passkey unlock (Windows Hello)

The release app unlocks with a passkey, not a password (`independent-exit/PASSKEY.md`).

- **Windows Hello** (fingerprint, face or Windows PIN) by default.
- A **security key** as a second choice ("Use a security key instead").
- No app password in the release build. The way back is always the recovery code.

At setup Windows asks two times: once to make the passkey, once to check that it works.

How it protects the root:

- The passkey gives a secret 32-byte key through the WebAuthn PRF extension, only after Windows checks your finger, face or PIN.
- The app derives an AES-256-GCM key from it with HKDF-SHA256 and seals the recovery root.
- Electron `safeStorage` adds Windows account (DPAPI) protection around it.
- The file is `recovery.bin` in the app's data folder.
- The passkey belongs to the fixed local origin `https://signer.noid-vault.invalid/`. The app serves its page from local files under that name and never contacts that name on the network.
- Unlock makes no network request.

If the computer has neither Windows Hello nor a security key, the release app stores nothing and explains how to set up Windows Hello.

### Forget this device

Use this when the passkey is gone (Windows Hello reset, PIN reset, Windows reinstalled, security key lost) or when an old password store is found.

- Choose **Forget this device** and confirm in the main-process dialog.
- It removes the local recovery store.
- It does **not** move funds and does **not** delete pending withdrawal journals.
- Then enter your recovery code again and make a new passkey.

Old passkeys stay listed in Windows Settings after Forget. They open nothing.

### Lock

- **Lock**, closing the window, and a failed open clear the root from memory.
- There is **no auto-lock timer**.
- Lock does not work while a withdrawal is running.

## The wallet screen

![Wallet screen with the Base vault open: vault switch (Base, Previous Base, Solana, NOID), ETH and USDC balances, the Receive, Send and History tabs, and the deposit address](../images/app-wallet.png)

_Made-up example data, not a real vault._

The window also works at narrow width. The vault switch and balances wrap:

<img src="../images/app-narrow.png" width="240" alt="The wallet screen in a narrow window: the vault switch on two rows, the balances stacked, and the long deposit address wrapped">

### Vault switch

The release build of app 0.1.5 shows **Base**, **Previous Base**, **Solana** and **NOID** (native wallet).

- **Base** is the Base vault (FeeReserveV2). New Base deposits go here.
- **Previous Base** is the Base vault used before it (FeeReserve). Withdraw only.
- **Old Base** (the legacy vault) shows only in the development build.

Each vault keeps its own unfinished-withdrawal record. One reminder with its own **Resume** button shows for each unfinished vault, also vaults that are not selected. See [Withdrawals: Base](Withdrawals-Base.md).

### Balances

After unlock, balances show as "not loaded". Press **Refresh** or select a network to read it. A Base outage does not block unlocking or using NOID or Solana. A failed read leaves the wallet unlocked with a notice.

On Solana the balance is what can be spent. The vault account minimum is not part of it.

### Holder eligibility (new profiles)

New profiles open in the native NOID wallet. To create and receive into Base or Solana vaults, a linked wallet must hold at least **10 NOID**.

- **Verify this NOID wallet:** proves the app's own native wallet locally. No payment is sent.
- **Use an existing NOID wallet:** send an exact amount between two NOID addresses you control. Keep at least 10 NOID in the sending wallet after that payment and its fee.

Only public addresses and ownership proofs go to the holder service. No recovery root is sent. Native NOID receiving and **withdrawals always stay available**, also if the NOID balance drops. Restored profiles keep their earlier access.

### Receive (deposit)

The Receive tab shows the deposit address for the selected vault.

- Base vault: one address for ETH and USDC on Base.
- Previous Base vault: no deposits. The copy button is off, and the app says: "This is your previous Base vault. It is only for taking funds out. Do not send new funds to it: new deposits go to your Base vault."
- Solana vault: the vault address, plus the associated USDC token account and the Circle USDC mint.
- Native NOID: your NOID address.

Rules:

- Use the matching network in the sending wallet. An address alone does not tell which network it is on.
- Use native Circle USDC only.
- Send a small test amount first.
- A Base vault address can receive before its contract exists. The contract is created at the first withdrawal.
- Keep a little ETH in the Base vault and a little SOL in the Solana vault for withdrawal fees.
- A new Solana USDC receiving account is created by the external sending wallet (it pays that setup).

### Send (withdraw)

1. Choose the asset, enter the recipient and the amount, then **Review**. **Max** can fill the amount (see below).

   ![Send tab: ETH selected, amount 0.142 filled in by Max, a recipient address on the Base network, and the Review button](../images/app-send.png)

2. Check the review: network, asset, recipient, amount, withdrawal fee, and how long the approval stays valid. On the Base vault it also says: "If the recipient refuses the payment, the withdrawal fee is still paid and the amount stays in your vault."

   ![Check this withdrawal: rows for from, to, amount, withdrawal fee paid from the vault, total leaving the vault, valid for about 25 minutes, and the note about a refused payment](../images/app-review.png)

3. Approve **twice** inside the app: once before it makes the NOID proof, once before it sends. Both confirmations are dialogs of the main process. The window only shows and asks; it cannot approve.
4. Keep the app open while the NOID proof is built and sent. Building takes real computing time. The time depends on the machine.

   ![Sending your withdrawal: step 1 Make the NOID proof on this computer is done, step 2 Send the NOID proof to the withdrawal service is running, step 3 Both providers verify 600 Base confirmations is next](../images/app-progress.png)

5. The result shows the transaction ID.

Per chain: [Base](Withdrawals-Base.md), [Solana](Withdrawals-Solana.md), [native NOID](Withdrawals-native-NOID.md).

#### Max

**Max** fills the amount field with the most the open vault can send now. It only fills the field; **Review** checks everything again. The main process works it out from fresh balances. Max is off while balances are not loaded, while a withdrawal is unfinished, or while sending is unavailable.

| Vault and asset | Max |
|---|---|
| Base USDC | The full USDC balance |
| Base ETH | ETH balance minus the withdrawal fee of a fresh quote |
| Solana USDC | The full USDC balance |
| Solana SOL | SOL above the Solana account minimum, minus the withdrawal fee (the fixed network cost) |
| Native NOID | The wallet balance minus the network fee |

After Max the app says: "Filled in the maximum: … Review shows the exact fee."

#### When the vault cannot pay the fee

The app says what is missing, in numbers you can act on. Examples:

- "Not enough ETH in the vault for the withdrawal fee. Fee: … In vault: … Deposit at least … to this vault."
- "Amount plus withdrawal fee is more than the vault holds. Maximum you can send now: …"
- "Not enough SOL in the vault for the withdrawal fee. …" (Solana; the account minimum that stays in the vault is named)
- "Not enough NOID for the network fee. In wallet: … Deposit more NOID to this wallet." (native)

Amounts in these messages have at most 6 decimals. A maximum rounds down. A "deposit at least" rounds up. So following the message works (`independent-exit/amount-text.mjs`).

#### Busy services

When a service limits requests (HTTP 429), the app says:

| Service | Message |
|---|---|
| Solana withdrawal service | "The withdrawal service is busy. Try again in a minute." |
| Native gateway | "The NOID network service is busy. Try again in a minute." |
| Holder service | "The holder service is busy. Try again in a minute." |
| Base submitter | The service's own text, for example "Too many requests. Try again shortly." |

### Resume

The app saves a record of every approved withdrawal **before** anything is sent. If the app closes or a reply gets lost, open it, unlock and press **Resume** for that vault. The same payment is checked again; it is not sent twice. At most one unfinished withdrawal per vault.

### History

The History tab shows:

- payments sent from this app (saved on this device, encrypted, one file per recovery code), and
- incoming payments tracked from your **first History visit** for this wallet.

On the first visit the app registers the wallet's public address with the deposit tracker. The tracker then keeps watching while the app is closed. Each refresh imports at most 100 new deposits.

Not covered: Base ETH deposits and older activity. Use **View address on explorer** for those (Basescan, Solscan or noidexplorer.org). History is display only. It never changes payment approval or recovery checks.

A Base vault withdrawal whose recipient refused the payment shows as **Not accepted by the recipient**. The withdrawal fee was paid and the amount stayed in the vault.

![Payment history: a confirmed 0.05 ETH withdrawal with its details open (to, from, fee paid, transaction ID), an incoming 25 USDC payment, and a 10 USDC withdrawal marked Not accepted by the recipient](../images/app-history.png)

_Made-up example data, not a real vault._

## Data on disk

The release app keeps its data in `%APPDATA%\noid-independent-signer\noid-vault-signer` (`independent-exit/BUILD.md`).

| File | Content |
|---|---|
| `recovery.bin` | Sealed recovery root (passkey + Windows account protection) |
| `withdrawal-v2.json` | Unfinished Base vault withdrawal journal |
| `withdrawal-current.json` | Unfinished previous Base vault withdrawal journal |
| `withdrawal-legacy.json` | Unfinished old Base vault journal |
| `withdrawal-solana.json` | Unfinished Solana journal |
| `withdrawal-native.json` | Unfinished native NOID journal |

Journals are encrypted and authenticated with keys derived from the recovery root.

## Hardening of the release executable

From `independent-exit/BUILD.md`:

- Electron fuses: `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and `NODE_EXTRA_CA_CERTS` do nothing. App code loads only from `resources\app.asar` with the hash stored in the exe.
- The Node inspector fuse is off. The release entry refuses inspector and remote-debugging switches and exits before wallet code loads.
- The release window has no developer tools and no menu.
- The build stops if shipped code uses `child_process`. The app starts no other program.

This does not protect against malware already running as your Windows user or as an administrator.
