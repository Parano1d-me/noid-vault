# Known issues

This page lists public known limitations and open issues that affect users or operators. Each one comes from the code in this repository.

- For limits that are part of the design, see also [Security model](Security-model.md#known-limitations).
- To report a security problem, write to **dev@parano1d.me**. Do not list unfixed vulnerabilities here.

| ID | Area | Issue | Status |
|---|---|---|---|
| KI-1 | Base submitter | A client with very many IP addresses can still fill the submitter's shared NOID proof check queue (2 running, 8 waiting, one queue for all clients). Honest users then get a retryable "busy" answer (503: send the same request again). Funds do not move (`independent-exit/submitter-core.mjs`). | open |
| KI-2 | Solana service | A NOID proof crafted to make the Solana NOID proof preparation time out can hold the Solana service's single withdrawal slot for up to 45 seconds per attempt. A time-out is treated as a local problem, so the bundle stays open for a retry (`multichain/solana-existing-vault-fees/relay-server.mjs`, `split-service.mjs`). | open |
| KI-3 | Availability | The official build has one Base submitter and one Solana service. They are its only withdrawal routes on those chains. An outage delays withdrawals; funds stay in the vault. | open |
| KI-4 | Base vault contract | Payout gas caps are fixed in the deployed FeeReserveV2. An ETH recipient that needs more than 100,000 gas to accept ETH cannot be paid. A future USDC upgrade that needs more than 300,000 gas per transfer would stop USDC payouts. The app's recipient check blocks the ETH case before a NOID proof is made. | open |
| KI-5 | Cryptography and code | The NOID proof cryptography and this code have **not** had an independent security audit. | open |
| KI-6 | Distribution | The Windows installer and app are **not code-signed**. Windows shows an unknown-publisher warning. Check the SHA-256 beside the download. | open |
