# How the NOID proof works

This page explains the recovery root, the NOID proof, what each NOID proof is bound to, and what the on-chain verifier checks.

> [!WARNING]
> The NOID proof cryptography has **not** had an independent security audit. This page describes what the code does. It does not claim the cryptography is secure.

## In short

- Your vault has no elliptic-curve key. Its owner is a 32-byte **authority commitment**.
- The commitment comes from your **recovery root** (32 secret bytes) and the network.
- To withdraw, your PC builds a **NOID proof** for one exact payment. The NOID proof is hash-based. It proves ownership without revealing the secret.
- The vault contract (Base) or vault program (Solana) checks the NOID proof before it pays anything.
- Change one detail of the payment and the NOID proof no longer matches. The vault refuses to pay.

## The recovery root

The recovery root is 32 random bytes. The app creates it locally when you create a new wallet.

The **recovery code** is the backup form of the root (`multichain/phone/device.js`):

- It starts with `NR1-`, followed by nine groups of eight hex characters.
- The groups hold the 32-byte root plus a 4-byte checksum.
- The checksum is the first 4 bytes of SHA-256 of the root.
- The checksum catches some typing errors. It does not prove the code belongs to the vault you expect.

One recovery code opens all vaults: the Base vault, the previous Base vault, the old Base vault, the Solana vault and the native NOID wallet.

## The authority commitment and the vault address

The app runs the WASM prover (`independent-exit/prover.wasm`, called through `src/prove.js`) with:

- the recovery root,
- a **network domain**, and
- an all-zero request.

The prover returns `authority_commitment` (32 bytes). This is public. It does not reveal the root.

| Network | Domain (from code) |
|---|---|
| Base vault and previous Base vault | `sha256("NOID-Reserve/v2/network/EVM" ‖ chainId as 32 bytes)`, chain ID 8453 (`multichain/src/intent.mjs`). Same commitment; the address differs by factory |
| Old Base vault | Fixed domain with prefix `Parano1dX/network/EVM` (`multichain/phone/base-legacy.mjs`) |
| Solana vault | `sha256("NOID-Reserve/v2/network/SOL/" + genesis hash)` (`multichain/src/solana-intent.mjs`) |

The vault address comes from the commitment:

- **Base:** a CREATE2 address from the vault factory. Salt = `keccak256(commitment, 0, parameters)`. The address exists before the contract is deployed. The contract is created during your first withdrawal.
- **Solana:** a program address with seeds `"Parano1dX-vault"` + commitment, under the vault program.

`parameters` is the proof-system parameter ID `0xa692e546bbc0778766470ec85997ed100e3565d13e9fe13574ef2ab5b621662e`. It is fixed in the contracts and the app.

Unlock derives these addresses without any network request.

## Building a NOID proof for a withdrawal

1. The app builds a **message** with every detail of the payment.
2. It computes two digests of the message:
   - `request = SHA-256(message)`
   - `context = Keccak-256(message)`
3. It runs the prover with the root, the network domain, `request` and `context`.
4. The prover writes the public NOID proof packet. The app checks that the packet's authority commitment equals the vault's commitment.
5. For Base, the app expands the packet into the query paths the contract checks (`independent-exit/expand.mjs`, a JavaScript port of `prepare.py`). No Python runs in the app.

The root is held only in the app's main process. The prover's memory and the root copy are zeroed after use (best effort in JavaScript).

## What is bound into the NOID proof

### Base vault and previous Base vault

Message layout: `abi.encode(...)` of these fields (`multichain/src/fee-intent.mjs`, `FeeReserveV2.digests` and `FeeReserve.digests`):

| Field | Meaning |
|---|---|
| Version tag | `"NOID-Reserve/v4/withdraw/EVM/fee"` for the Base vault (FeeReserveV2). `"NOID-Reserve/v3/withdraw/EVM/fee"` for the previous Base vault (FeeReserve). A NOID proof for one does not verify on the other |
| `chainId` | 8453 (Base mainnet) |
| `vault` | The vault contract address |
| `parameters` | Proof-system parameter ID |
| `nonce` | The vault counter. Each NOID proof works once |
| `asset` | ETH (zero address) or USDC |
| `recipient` | Who gets paid |
| `amount` | How much |
| `expiry` | Last Base block number for this approval |
| `relayer` | The only address allowed to submit (the withdrawal service) |
| `feeWei` | The withdrawal fee in ETH, paid from the vault to the relayer |

### Old Base vault (legacy)

Message: `solidityPacked("Parano1dX/v1/withdraw/EVM", 8453, vault, parameters, nonce, recipient, amount, expiry)` (`multichain/phone/base-legacy.mjs`).

The old vault has no relayer or fee field. So a withdrawal uses **two** NOID proofs: one pays the recipient at counter `n`, the other pays the fee in ETH to the withdrawal service at counter `n+1`. ETH only.

### Solana vault

Message: the concatenation below (`multichain/src/solana-intent.mjs`):

| Field | Meaning |
|---|---|
| `"NOID-Reserve/v2/withdraw/SOL"` | Version tag |
| domain | Solana network domain (includes the genesis hash) |
| `program` | The vault program ID |
| `vault` | The vault address |
| `parameters` | Proof-system parameter ID |
| `nonce` | The vault counter (u64) |
| token flag + mint | SOL, or USDC with the Circle USDC mint |
| `recipient` | Who gets paid |
| `amount` | How much (u64) |
| `expiry` | Last Solana slot for this approval (u64) |

The intent code also supports an optional `"/relay-fee/v1"` extension with a relayer and fee. The live Solana program does not use it (`sol-fee-core.mjs` refuses it: "This verifier requires a separate fee proof"). So a Solana withdrawal uses **two** NOID proofs: one pays the recipient at counter `n`, the other pays the fee in SOL to the withdrawal service address at counter `n+1`.

### Native NOID

Native NOID payments use a different path. The app runs the pinned native WASM (`reserve-native-simd.wasm`) to plan and build the signed payment from your recovery root. The app calls this step "Creating the NOID proof locally". The intent fixes the exact inputs, outputs, amount and network fee. See [Withdrawals: native NOID](Withdrawals-native-NOID.md).

## What the on-chain verifier checks

### Base vault contracts (`multichain/contracts/FeeReserveV2.sol`, `FeeReserve.sol`)

Both contracts check the NOID proof the same way. Only the last stage differs.

The NOID proof is too large for one transaction. So the contract checks it in **stages**:

1. **First call:** checks the basic fields and stores a cache of the verifier's challenges for this exact NOID proof and payment.
2. **Query calls:** each call checks some of the 64 NOID proof queries against the stored cache.
3. **Last call:** when all 64 queries pass, the contract pays.

On every `authorize` call the contract checks:

- the caller is the `relayer` named in the payment, and the relayer is not the vault itself;
- the current block is not past `expiry`;
- `amount > 0`, the recipient is not the zero address and not the vault;
- the asset is ETH or the configured USDC;
- `verifier.commitment(proof) == authority` (the NOID proof belongs to this vault's owner);
- the stored cache matches (both Keccak-256 and SHA-256 of the cache).

The digests are recomputed **inside the contract** from the payment fields and the current `nonce`. So the NOID proof only passes for that exact payment at that exact counter.

On the last stage the **Base vault** (FeeReserveV2) contract:

1. checks the vault holds the amount and the fee; if not, the whole call reverts (no fee, counter unchanged, the checked stages stay),
2. increases `nonce` (the NOID proof can never be used again),
3. pays `feeWei` in ETH to the relayer,
4. tries the payout with a gas cap (ETH 100,000 gas, USDC 300,000 gas); the call reverts if too little gas is left for the cap,
5. emits `Withdrawn` if the payout worked, or `PayoutFailed` if the recipient did not accept it (the amount stays in the vault), then `RelayFeePaid`.

On the last stage the **previous Base vault** (FeeReserve) contract:

1. increases `nonce`,
2. pays the recipient (ETH or USDC),
3. pays `feeWei` in ETH to the relayer,
4. emits `Withdrawn` and `RelayFeePaid`.

In both, a guard (`paying`) blocks re-entry during payment. In FeeReserve, if a payment transfer fails, the whole last call reverts. In FeeReserveV2, a failed payout does not revert it; it gives `PayoutFailed`. A failed fee transfer still reverts it.

The verifier contract is at `0xd49617c1C0414ba1205524C24ca34DC440C03459` on Base. Its Solidity source is **not** in this repository; the app pins its code hash (`multichain/phone/base-config.mjs`). See [Security model](Security-model.md).

### Solana vault program (`multichain/streaming-mainnet/source/`)

From the client and service code (`independent-exit/solana/DESIGN.md`):

1. The service opens a **NOID proof buffer** account on chain.
2. It uploads the NOID proof in pieces. The program checks the proof as the pieces arrive.
3. The last piece pays the recipient and closes the buffer in the same transaction.
4. The vault counter makes each NOID proof usable once.

The program ID is `EWnbjnvWkmmgRTG3ShVfEjPoGXDL67S5Ay6jN654uvFP`. Its upgrade authority is `null`, so it can never change (`multichain/streaming-mainnet/SOURCE.md`). That the source in this repository rebuilds to the deployed bytes is **not yet shown**.

## What the NOID proof does not do

- It protects **vault ownership**. It does not change how Base, Solana or the native chain sign their own transactions. The withdrawal services still send ordinary signed transactions.
- It does not make payments private. Addresses, amounts and fees are public on chain.
- It does not protect a PC that is already compromised while the app is unlocked.
- This page makes no claim about the strength of the cryptography. It has not had an independent audit.

## Related pages

- [Architecture](Architecture.md)
- [Security model](Security-model.md)
- [Glossary](Glossary.md)
