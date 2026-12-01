# Security policy

NOID Vault holds real money. Please report security problems privately.

## Status

- The NOID proof cryptography and this code have **not** had an independent security audit.
- The Windows installer is **not** code-signed.
- Use small amounts only.

## How to report

Email **dev@parano1d.me** with:

- what you found and where (file and line, or the route),
- how to reproduce it,
- what an attacker can do with it (steal funds, block withdrawals, make the operator pay, mislead the user, ...).

Please do not open a public GitHub issue for a security problem, and do not test against
other people's vaults or try to drain the live services. Use a local fork (see
[docs/wiki/Testing.md](docs/wiki/Testing.md)).

We aim to reply within 7 days. There is no paid bug bounty at the moment.

## Scope

In scope: the desktop app (`independent-exit/`), the withdrawal services (`submitter/`,
`multichain/solana-existing-vault-fees/`, `native-gateway/`, `multichain/phone/holder.py`,
`deposit-tracker/`), the shared intent code (`multichain/src/`, `src/`), the contracts and the
Solana program source, and the build and release scripts.

Out of scope: the upstream Parano1dX prover and the Parano1d chain itself. Report those
upstream. Reports about them are still welcome if they affect NOID Vault.

## Known issues

Open findings that are public are listed in [docs/wiki/Known-issues.md](docs/wiki/Known-issues.md).
