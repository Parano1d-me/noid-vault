# Recovery

Your **recovery code** is the only backup. It restores the Base vault, the previous Base vault, the old Base vault, the Solana vault and the native NOID wallet.

> [!IMPORTANT]
> Anyone who has your recovery code controls your funds. Enter it only in the installed NOID Vault app. Support never needs it. The website never asks for it.

## The recovery code

- It starts with `NR1-`, then nine groups of eight letters or numbers, separated by hyphens.
- It holds the 32-byte recovery root and a 4-byte checksum.
- The checksum catches some typing errors. It does **not** prove the code belongs to the vault you expect.
- The app shows a new code **only once**, when you create the wallet. It can never show it again, also not after Windows Hello. Nobody can reset it.
- Write it on paper. Not in a screenshot or a file.

## Passkey versus recovery code

| | Windows Hello / security key | Recovery code |
|---|---|---|
| Purpose | Daily unlock on this PC | Full backup on any PC |
| Works on another PC | No | Yes |
| Lost if | Windows Hello or PIN reset, Windows reinstall, key lost, PC replaced | You lose the paper |
| Can be replaced | Yes, with the recovery code | No |

## Restore on a new PC

1. Install NOID Vault (see [Desktop app](Desktop-app.md#install)).
2. On first start, enter the complete recovery code.
3. Set up Windows Hello or a security key.
4. Compare your vault addresses with a record you trust **before** you send funds.

Unlock and address derivation need no network. The addresses come from the root alone.

If a restored address is different:

- Check that you entered the complete, correct code.
- Check that you compare the same network.
- An older Base vault has a different address (see below).
- Do not send more funds until it matches.

## Restore on the same PC (passkey gone)

1. On the unlock screen, choose **Forget this device** and confirm.
2. Enter your recovery code.
3. Make a new passkey.

Forget removes only the local recovery store. It does not move funds and does not delete pending withdrawal journals.

## Unfinished withdrawals

Withdrawal journals are stored per vault on the PC and encrypted with keys derived from your recovery root.

- On the **same** PC, after Forget and restore, Resume can still use those journals.
- On a **new** PC the journals are not there. An approval the service already holds stays valid until its expiry. Wait until it has expired before you repeat a payment. See [Withdrawals: Solana](Withdrawals-Solana.md#resume-and-what-ends-a-journal).

## Lost PC

- The vault funds are on chain, not on the PC. Restore on another PC with your recovery code.
- A thief needs your Windows Hello (finger, face or PIN) to unlock the app. The TPM locks after wrong PIN tries.
- Disk encryption helps. The sealed root on disk is also wrapped with the Windows account protection.
- If you think someone may have your recovery code, withdraw the funds to another wallet you control as soon as you can.

## Lost recovery code

- While the app still unlocks on your PC, you can still withdraw. Withdraw the funds to another wallet you control, and keep its backup safe.
- If the recovery code **and** every working unlock are lost, there is **no reset**. The funds cannot be recovered.

## Older Base vaults

One recovery code has one address per Base vault contract. Restoring does not move funds between addresses.

| Vault | In the app (0.1.5) | Use |
|---|---|---|
| Base vault (FeeReserveV2) | **Base** | Deposits and withdrawals |
| Previous Base vault (FeeReserve) | **Previous Base** | Withdraw only. Its fee is paid from its own ETH |
| Old Base vault (legacy) | **Old Base**, development build only | Withdraw only, ETH only. Its fee is paid from its own ETH |

The release build of app 0.1.5 has no Old Base button. An unfinished old-vault withdrawal still shows its **Resume** reminder. See [Withdrawals: Base](Withdrawals-Base.md#old-base-vault).
