# Running your own services

You can run your own Base submitter, Solana withdrawal service or native gateway, and build an app that uses them. This page lists what to change and which keys you must create.

> [!WARNING]
> - The scripts in `server-migration/` are **deployment records**, not a general installer. Read them before you reuse anything.
> - Never commit key material. This page contains none, and neither should your fork.
> - Your own services carry real withdrawals. Test on the development build first, with small amounts.

## Why a new build is needed

A release build **ignores every endpoint its window sends**. It uses only the values compiled into it. It also signs a withdrawal fee only to service addresses on its built-in allow list. So to use your own services you must change the config files and rebuild the app. See [Building from source](Building-from-source.md).

Your build has different hashes from the official one. Users of your build trust you, not the official release.

## App config files to change

| File | Setting | What to put |
|---|---|---|
| `independent-exit/signer-config.mjs` | `MAINNET.submitter` | HTTPS URL of your Base submitter route, ending in `/` |
| | `MAINNET.submitters` | Your Base submitter's public address (the only address the app signs a fee for) |
| | `MAINNET.rpc`, `MAINNET.witness` | Two Base providers run by different operators (optional change) |
| `independent-exit/native-config.mjs` | `NATIVE_MAINNET.rpc` | HTTPS URL of your native gateway route |
| `independent-exit/solana/config.mjs` | `SOLANA_MAINNET.service` | HTTPS URL of your Solana service route, ending in `/` |
| | `SOLANA_MAINNET.relayers` | Your Solana fee account's public address |
| | `SOLANA_MAINNET.rpc`, `SOLANA_MAINNET.witness` | Two Solana providers run by different operators (optional change) |
| `independent-exit/incoming-history.mjs` | `ENDPOINT` | URL of your deposit tracker route, if you run one |
| `independent-exit/native-witness.mjs` | `NATIVE_EXPLORER` | Second view for native confirmations (optional change) |

Do **not** change the contract, program, mint, genesis or parameter values unless you also deploy new contracts. The Base vault factory (FeeReserveV2) and the previous Base vault factory are in `multichain/phone/base-config.mjs` (`baseMainnetV2`, `baseMainnet`). The vault addresses depend on them. Changing them gives every user different vault addresses.

The holder service is reached through the native gateway (`/holder/` routes). It has no separate app setting.

## Server values that are hard-coded

Some services name the production host in code. Review and edit these for your host:

| File | Hard-coded value |
|---|---|
| `submitter/service.mjs` | Allowed web origins: env `SUBMITTER_ORIGINS` (default `https://vault.parano1d.me`). The desktop app sends no Origin header, so it is always served |
| `multichain/solana-existing-vault-fees/relay-server.mjs` | `allowed` set of Host values. Add your host. The service also refuses any program other than the existing deployed vault program |
| `native-gateway/service.mjs` | Holder address `127.0.0.1:8785` and the Host/Origin it sends to the holder; node address `127.0.0.1:19601`; app origin `https://signer.noid-vault.invalid` |
| `multichain/phone/holder.py` | Allowed Host/Origin pairs |
| `submitter/balance-alert.mjs`, `solana-fee-alert.mjs` | Default URLs (override with environment variables) |

## Reverse proxy: client address header

The Base submitter, the Solana service and the native gateway count rate limits per client (`ops/client-limit.mjs`). They trust the `X-Real-IP` header only from a loopback peer. So run nginx on the same host, and set in **every** service location:

```nginx
proxy_set_header X-Real-IP $remote_addr;
```

Without it, all requests through nginx fall into one shared bucket named `unknown`, and the service logs `client-ip-unknown`. The deploy records `server-migration/nginx-staging.conf` and `native-gateway/deploy.py` set this header. See [Services](Services.md#rate-limits-per-client).

## Keys you must create yourself

| Key | Used by | Format (from code) | Notes |
|---|---|---|---|
| Base submitter key | Base submitter | One 32-byte hex private key (`0x…`), file named `key` in `CREDENTIALS_DIRECTORY` | Fund its address with ETH on Base |
| Solana fee account key | Solana service, `close-stuck-buffer.mjs` | Key file; a JSON byte array when `payerKeyJSON` is true | Fund its address with SOL |
| Telegram bot token and chat ID | Alerts (optional) | Files `telegram-token`, `telegram-chat` | |

`server-migration/prepare-service-inputs.mjs` shows one way: it creates the keys locally on the server, writes them with mode `0600` and refuses to overwrite, and prints **public addresses only**. Keep keys out of the repository; `.gitignore` already excludes `.env*`, `*.key`, `*.pem` and `*.dpapi`.

Give each key to its service only, for example with systemd `LoadCredential=` (as in `submitter/noid-base-submitter.service`).

## Funding

- **Base submitter:** it quotes only while it holds at least twice the cost of one withdrawal (`requireFunds` in `submitter-core.mjs`). Below that, `quote` answers 503.
- **Solana service:** it is ready only while its fee account holds the rent of one NOID proof buffer plus 4,000,000 lamports (`availability` in `relay-server.mjs`).

The vault repays the approved fee. In the normal case this covers the service's cost. Some failure cases are the service's loss (see [Withdrawals: Base](Withdrawals-Base.md#known-limits) and [Withdrawals: Solana](Withdrawals-Solana.md#known-limits)).

## What each service needs

### Base submitter

- Node.js (the server install uses 22.18.0).
- A Base RPC (`BASE_RPC`).
- A state folder and the key. See [Services](Services.md#base-submitter).
- Publish `POST quote`, `submit`, `legacy`, `stages` and `GET health` under your route.
- Optional: `SUBMITTER_V1_NEW_JOBS`. `1` (default, also unset or empty) serves the previous Base vault (mode `current`) as before. `0` refuses its quotes and new withdrawals with 400; a previous-vault job that already started still finishes. Any other value stops the service at start. Set it in the unit, for example `Environment=SUBMITTER_V1_NEW_JOBS=0`, then restart. Set `0` only after users moved their funds out of the previous Base vault. It does not cover the `legacy` route.

### Solana withdrawal service

- Node.js and Python.
- The Python tools of the Parano1dX upstream checkout (`experiments/native-vault`), used to pack and preflight NOID proofs (`NOID_PYTHON`, `NOID_PREPARE_PROOF`, `NOID_PROOF_SOURCE`).
- The transaction transport `relay-transport.py`. The server install gives it a separately compiled relay binary (`NOID_TPU_RELAY_BINARY`) and an RPC config (`NOID_SOL_RPC_CONFIG`). Building that binary is **not documented** in this repository.
- A config file (see [Services](Services.md#solana-withdrawal-service)), including `elfSHA256` of the deployed program and a second recovery RPC.
- Publish only `availability`, `quote`, `withdraw`, `status`, `resume`, `pending`. Do **not** publish `rpc` (an open RPC proxy that shares the withdrawal queue) or `legacy-*`.
- The service has its own per-client limits (see [Services](Services.md#solana-withdrawal-service)). Keep nginx limits in front too. A `withdraw` whose NOID proof makes the preparation time out can still keep the single slot busy for up to 45 seconds per attempt (see [Known issues](Known-issues.md)).
- Add a quote clean-up job. The production clean-up script is not in this repository.

### Native gateway

- Node.js and a NOID (Parano1d) node with RPC on `127.0.0.1:19601`.
- `node native-gateway/service.mjs`. It listens on `127.0.0.1:8794`.
- For the 10 NOID holder rule, also run `multichain/phone/holder.py`.

## Moving users to new service addresses

The NOID proofs of an unfinished withdrawal are bound to the old service address. Finish old pending withdrawals with the old build before users switch (`server-migration/README.md`). Saved approvals must stay resumable.

## Test first

Use the development build (`NOID_TEST_MODE=1`, from source). It accepts only loopback endpoints, typed on its development form. Set `NOID_TEST_SUBMITTERS` to the comma-separated submitter addresses it may sign for. See [Testing](Testing.md).
