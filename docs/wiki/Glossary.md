# Glossary

| Term | Meaning |
|---|---|
| **Approval** | One payment the NOID proof authorizes. It has a counter and an expiry. A Solana withdrawal has two approvals (payment and fee) |
| **Authority commitment** | 32 public bytes that identify a vault's owner. Made by the prover from the recovery root and the network domain. Does not reveal the root |
| **Base vault** | The current Base vault contract (`FeeReserveV2`, internal mode `v2`). Holds ETH and USDC. In the last stage it checks the balance, pays the withdrawal fee, then tries the payout with a gas cap |
| **Bundle** | The Solana service's record of one withdrawal: two approvals, two NOID proof runs |
| **Bundle preflight** | The Solana service runs both NOID proofs in a private copy of the chain before it sends anything |
| **Confirmation (app)** | A main-process dialog. Every withdrawal needs two: before the NOID proof is made and before it is sent |
| **Confirmations (chain)** | Blocks on top of the payment block. The app needs 600 on Base and 6 on native NOID. On Solana it needs both transactions finalized |
| **Context** | Keccak-256 of the withdrawal message. Bound into the NOID proof with the request |
| **Counter (nonce)** | The vault's withdrawal counter. Each NOID proof works at one counter value only, so it works once |
| **Deposit tracker** | Read-only service that lists incoming deposits for the History tab |
| **Development build** | The app started with `NOID_TEST_MODE=1`. Loopback test endpoints only |
| **Domain** | A network-specific value mixed into the authority commitment, so each network has its own vault owner |
| **Expiry** | The last block (Base) or slot (Solana) at which an approval can still pay |
| **Forget this device** | Removes the local sealed recovery root. Funds and journals stay. Needs the recovery code to set up again |
| **Holder service** | Checks the 10 NOID rule for new Base/Solana vaults |
| **Journal** | The app's encrypted record of an unfinished withdrawal, saved before anything is sent. One per vault |
| **Max** | Send-tab button that fills in the most the open vault can send now. Review checks it again |
| **Native gateway** | Narrow server route to a NOID node for the app |
| **Native NOID wallet** | Your wallet on the NOID (Parano1d) chain, from the same recovery code |
| **Network fee** | What a chain charges for a transaction |
| **NOID proof** | The hash-based proof your PC builds for one exact payment. It proves ownership without revealing the secret |
| **NOID proof buffer** | A temporary Solana account that holds an uploaded NOID proof until the program has checked it. Closed in the payout transaction |
| **NOID proof stages** | The 7 Base transactions (8 for a new vault) that check one NOID proof and then pay |
| **NR1 code** | The recovery code format: `NR1-` plus nine groups of eight hex characters |
| **Old Base vault** | The legacy Base vault contract, older than the previous Base vault. Different address. ETH only. Withdrawals use two NOID proofs. In app 0.1.5 its button is in the development build only |
| **Parameters** | The proof-system parameter ID fixed in the contracts and the app |
| **Parano1d** | The native NOID chain |
| **Parano1dX** | The upstream project the NOID proof prover comes from (Apache-2.0) |
| **Passkey** | A WebAuthn credential (Windows Hello or a security key). Its PRF output unlocks the sealed root |
| **Payout gas cap** | The most gas the Base vault gives the payout: 100,000 for ETH (plus the 2,300 stipend), 300,000 for a USDC transfer |
| **PayoutFailed** | Base vault event: the recipient did not accept the payment. The withdrawal fee was paid and the amount stays in the vault |
| **Previous Base vault** | The Base vault contract used before FeeReserveV2 (`FeeReserve`, internal mode `current`). Different address. Withdraw only. Pays the recipient, then the fee, in the same call |
| **PRF** | WebAuthn extension that gives a secret 32-byte key from a passkey after user verification |
| **Quote** | A withdrawal service's offer: its address, the fee and (Solana) the approvals. Untrusted; the app rechecks it |
| **Rate limit** | A service's limit of requests per client per minute. Client = IP address (IPv6 per /56) |
| **Recovery code** | The written backup of the recovery root. Shown once |
| **Recovery root** | 32 secret bytes that control all your vaults. Never leaves your PC |
| **Relayer** | The address allowed to submit a Base NOID proof and receive its fee. In the app: the Base submitter or Solana service address |
| **Release build** | The packaged mainnet app. Uses only built-in endpoints |
| **Release witness** | External job that compares the live website bytes with an approved baseline |
| **Request** | SHA-256 of the withdrawal message. Bound into the NOID proof with the context |
| **Resume** | Continue or check an unfinished withdrawal from its journal |
| **Solana vault** | The vault account of the Solana vault program. Holds SOL and USDC |
| **Submitter** | The Base withdrawal service. Sends the NOID proof stages and is repaid from the vault |
| **Withdrawal fee** | The fixed fee you approve, paid from the vault to the withdrawal service. On the Base vault it is paid also when the recipient refuses the payment |
