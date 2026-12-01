# Solana withdrawals in the signer app: how it works today, and the design

Written 15 Nov 2026. Part 1 of "Solana in the app".

**Decision (maintainer, 15 Nov 2026): option 1, use today's Solana service through a new app route.** The maintainer first picked
option 2 (the one-proof program) and changed to option 1 after hearing that deploying that program costs about
1.51 SOL, a cost he had refused before (`multichain/solana-vault-fees/release-status.json`).
The core for option 1 is built (section 8). Part 2 wired it into the app on 15 Nov 2026 (section 9).
The server route for the app answers since 15 Nov, about 15:00 (section 3). Local simulated end-to-end
withdrawals pass; no real Solana withdrawal through the app has run yet.

Wave 2 recovery update, 15 Nov: the owner approved 15,000-slot new approvals, a 6,000-slot fresh-review
minimum, and one pending journal per vault. The service expiry change was applied at 15:56; evidence is
the private audit records. Existing saved approvals retain their expiry.

Marks used below: **[code]** = I read it in the code. **[chain]** = I checked it on public mainnet data.
**[not confirmed]** = I could not confirm it; treat as a guess.

---

## 1. How a Solana withdrawal works today

Files: `multichain/solana-existing-vault-fees/web/` (browser), `relay-server.mjs` + `split-service.mjs` (service),
`multichain/src/solana-intent.mjs` (what is proven). The original part-1 comparison used the server
backup of 14 Nov (private, head bbe43d5). During recovery, the coordinator
verified and updated the split-service source and production runtime to the shorter-expiry version;
the exact hashes and deployment evidence are in `solana-app-route/EXPIRY-DEPLOYMENT.md` in the audit repo.

### 1.1 What comes from the recovery root

| Thing | How | Mark |
|---|---|---|
| Authority commitment (32 bytes) | The NOID prover (`prover.wasm`) run with the root, the Solana domain and an all-zero request. Domain = `sha256("NOID-Reserve/v2/network/SOL/" + genesis hash)`. Output field `authority_commitment`. | [code] `wallet.js` `openRoot`, `src/prove.js` |
| Vault address | Program address with seeds `"Parano1dX-vault"` + commitment, under program `EWnbjnvW…uvFP`. | [code] |
| Vault USDC account | The standard associated token account of the vault for mint `EPjFWdd5…Dt1v`. | [code] |
| Any Solana key | **None** in the flow that is live. The old "gas account" key derivation (`gasKey`) is still in `sol-fee-core.mjs` but the live screens do not call it. | [code] |

The same `prover.wasm` (sha256 `c468…0df2`) is already inside the app for Base. Only the domain differs.

### 1.2 What the browser does

1. Asks the service for a quote (`quote`): asset, recipient, amount.
2. Checks the quote (`checkBundle`): right vault, right recipient and amount, two approvals, and it **recomputes both
   hashes itself**. It does not check that the fee is reasonable, and it does not check the vault state on its own. **[code]**
3. Makes **two NOID proofs** on the device, one per approval:
   - approval 0: pay `amount` of SOL or USDC from the vault to the recipient, vault counter `n`;
   - approval 1: pay the fee in SOL from the vault to the service address, vault counter `n+1`.
   Each proof is bound to: network, program, vault, counter, asset, recipient, amount, expiry slot. **[code]**
4. Sends both proofs (`withdraw`), then polls `status` until done.
5. Checks the two final transactions (`verifyPayout`). It reads them **through the service** (`rpc` route), so this
   check is not independent of the service. **[code]**

The browser never signs a Solana transaction. **[code]**

### 1.3 What the service does

Service `noid-solana-existing-fees` on the server, port 8790, behind nginx at `/api/solana-mainnet/` with the site
password **[code: `prepare-production.py`, `activate-web.py`]**. Routes (all POST, JSON):

| Route | What |
|---|---|
| `availability`, `info` | Is the service ready; vault balances and counter |
| `quote` | Builds the two approvals and the fixed fee; new expiry = current slot + 15,000 (about 54 minutes at the 0.215-second slot measured on 15 Nov; actual duration varies). Quotes saved before the 15:56 update keep their original 60,000-slot expiry. |
| `withdraw` | Takes the two proofs (refused when the quote is older than 30 minutes), packs them and answers "queued". In the background it then runs both in a private copy of the chain and, only if both pass, sends |
| `status`, `resume`, `pending` | Progress; continue a paused job; open jobs of one vault |
| `rpc` | Pass-through for a fixed list of Solana read calls |
| `legacy-*` | Pass-through to the older wallet service |

- One withdrawal at a time for the whole service (`working`). **[code]**
- Both proofs must pass in the private copy before anything is sent ("bundle preflight"). **[code]**
- The service signs every transaction with its own key (address `AC3iNkQj…BxVi`) and a throwaway key per proof buffer. **[code]**

### 1.4 The roughly 85 transactions, and resume

Per proof **[code: `streamPlan`, `runStream`; chain: 87 and 85 transactions in the mainnet test]**:

1. (only first use) create the vault account; (only USDC) a "create if missing" step for the recipient's USDC account (always sent; it does nothing when the account exists);
2. open a proof buffer account (10,902 bytes);
3. upload the proof in pieces of up to 3,500 bytes; the program checks the proof as the pieces arrive;
4. the last piece pays out and closes the buffer in the same transaction.

Resume: before each send the signed transaction is saved; after a restart the service looks at the buffer's
cursor on chain and continues from there. A new signature is made only after the old one can no longer land.
The vault counter makes each proof usable once, so a repeat cannot pay twice. **[code]**

Two proofs, so about 170 transactions per withdrawal. Measured on mainnet (14 Nov): recipient paid after
2.6 to 7.2 minutes, everything done after 5.9 to 9.9 minutes. **[chain + `results/withdrawals-mainnet-public.json`]**

### 1.5 Who pays, and the owner's rule

- The service pays every Solana transaction fee up front and fronts the rent of the proof buffer. **[code]**
- The buffer rent comes back to the service in the payout transaction. **[chain: buffer balance goes to 0, service balance goes up]**
- The user pays a **fixed fee from vault SOL** with the second proof:
  `2 x 154 x 5,000 lamports = 0.00154 SOL`, plus the rent of a new recipient USDC account if one must be made.
  **[code + chain: 1,540,000 and 3,028,440 lamports]** The code also has a "vault setup" charge for a vault that holds less
  than its account minimum, but such a vault has no SOL to pay a fee, so the service refuses the quote and nobody is ever charged it. **[code]**
- Real network cost of the mainnet test was about 0.00087 SOL (172 transactions). So in the normal case the
  service gets back more than it spent. **[chain]**

Check against "the operator never pays": **true in the normal case, not in every failure case.**

| Case | Who loses | Mark |
|---|---|---|
| Payout done, fee proof does not finish before the expiry slot | Service loses the fees of the first proof (about 0.0004 SOL) and any setup rent | [code] |
| A proof run fails half way after the preflight passed | Service loses the fees already spent | [code] |
| A proof buffer is left open after a failure | About 0.056 SOL of rent stays locked until the buffer is closed. I found no automatic close in the service. | [not confirmed] |

### 1.6 SOL versus USDC, new versus existing vault

| | SOL | USDC |
|---|---|---|
| What moves | Lamports from the vault account | Tokens from the vault's USDC account |
| Fee | From vault SOL | From vault SOL (the vault needs SOL too) |
| Extra step | none | create the recipient's USDC account if missing (rent added to the fee) |
| Recipient minimum | a brand-new recipient must receive at least the account minimum | none |

Existing vault (used before): nothing extra. New vault (never withdrew): one extra "setup" transaction turns the
deposit address into the vault account; the vault address does not change and the fee is the same. **[code]**

### 1.7 Things I could not confirm

- That `streaming-prototype/lib.rs` is the source of the program that is live on mainnet. The offsets in it match
  the client code, and the service checks the program's hash at runtime, but I did not compare the bytes.
- That the server cleans up old quotes (each `quote` call writes three folders and I see no cleanup).
- That abandoned proof buffers get closed (see 1.5).
- A real Solana withdrawal after the gas code was removed on 14 Nov 16:15. The mainnet evidence is from 09:00 that day.
- Whether a devnet copy of this service is still running (needed for an end-to-end test without real funds).

---

## 2. What the app needs (same shape as the Base path)

| Step | Base today | Solana in the app |
|---|---|---|
| Open vault | prover + Base domain | prover + Solana domain, then the program address |
| Review on the app's screen | quote from the service, checked against the app's own reading | same: quote checked against two Solana RPCs the app picks itself |
| Proof | one NOID proof, made locally | two NOID proofs, made locally (about 1 second each on the server; laptop time not measured) |
| Send | straight to the withdrawal service | straight to the Solana service (needs a route without the site password) |
| Check the result | receipt on two providers | both transactions, finalized, on two providers; vault counter went up by 2 |
| Journal | `journal.mjs`, encrypted under the root | same file, same module |

What the app must check before it lets a proof be made (nothing from the service is trusted, and the chain is
read from two providers that must agree, so one lying provider is not enough either):

- network, program, mint: the app's built-in values, never the ones in the quote;
- vault = the address the app derived from the root; service address on the app's allow list;
- recipient and amount = what was typed in the app;
- vault counter in the quote = the counter on chain; balance covers amount and fee;
- fee: at most `2 x 154 x 5,000 lamports`, plus the rent of a USDC account for the recipient only when the app's
  own RPC says the recipient has none (and never more than 0.005 SOL). A higher fee is refused. (The website has no such cap.)
- fresh expiry: between 6,000 and 16,500 slots ahead of the app's own readings (the service uses 15,000). Saved approvals retain their original 3,000-to-61,500-slot validation bounds;
- recipient: an ordinary wallet address. A token account, a program account, or an unused address no key can
  exist for is refused, because funds sent there would be stuck;
- both hashes recomputed by the app from the fields it shows.

### Existing modules

| Module | Use | Note |
|---|---|---|
| `src/prove.js`, `independent-exit/prover.wasm` | as is | already used for Base |
| `multichain/src/solana-intent.mjs` | as is | pure; makes the two hashes |
| `independent-exit/journal.mjs` | as is | |
| `multichain/phone/device.js` (`restore`) | as is | already used by the app |
| `web/sol-fee-core.mjs` | **not imported by the app**, used in tests as the reference | works in Node, but pulls in `@solana/web3.js` (about 30 packages that the app does not ship today) and holds relay code |
| `web/sol-split-ui.js` (`checkBundle`) | **not imported**, reference in tests | lives in a browser screen file; too lenient for a signer (no fee cap, no chain check) |
| `web/wallet.js`, `sol-split-ui.js` screens, `worker.js` | browser-only | the app has its own screen |

So the app gets small Node versions of: address derivation, vault reading, quote review, result check. They use
only `ethers` and `@noble/curves`, which the app already ships. Tests prove they give the same answers as the
website code and as `@solana/web3.js`.

---

## 3. Service work and remaining checks

Items 1–4 were deployed at 14:58 on 15 Nov. The paused-withdrawal alert follow-up was
deployed during recovery at 15:51, and item 7 at 15:56. See the audit folder's deployment evidence.

1. **nginx: a route for the app without the site password**, like `/app/base-submitter/`:
   `/app/solana-mainnet/<route>` -> `http://127.0.0.1:8790/api/solana-mainnet/<route>`, POST only,
   body up to 6 MB, read timeout 180 s, a per-visitor rate limit. The service itself already accepts a caller
   without an `Origin` header as long as the `Host` is `vault.parano1d.me` **[code]**.
2. **Only the routes the app needs on that public route**: `availability`, `quote`, `withdraw`, `status`, `resume`,
   `pending`. Not `rpc` (an open Solana RPC proxy for anyone; its queue is shared with real withdrawals) and not `legacy-*`.
3. **Quote cleanup**: unused quotes older than 2 hours and unsent rejected withdrawals older than 6 hours
   are removed after the implemented safety checks; the cleanup timer runs every 10 minutes.
4. **Tight rate limit on `quote` and `withdraw`**: a quote costs about 12 Solana RPC calls; a `withdraw` with a junk
   proof keeps the single slot busy for up to 45 seconds and blocks everyone else.
5. **A test target**: either the devnet copy of this service with the same public route, or agreement to test on
   mainnet with small amounts. The service cannot run on the laptop (it needs the server's Python tools).
6. Nice to have: close abandoned proof buffers automatically; return unused fee (not needed for the app).
7. **Shorter expiry approved during Wave 2 recovery**: new service quotes use 15,000 slots, approximately
   54 minutes at the previously measured slot rate. Fresh reviews require 6,000 to 16,500 slots remaining.
   Stored approvals keep their original expiry and validation bounds. The server quote edit applies only to
   split-service.mjs; the separate relay-server.mjs info/legacy expiry is unchanged.

Status 15 Nov 2026, 15:00: the route `/app/solana-mainnet/` answers (`availability` 200 and "ready", a quote for an
empty vault refused in the service's words, `rpc` 404), seen from the app's release check. Who applied it and with
which limits is in the server hand-over (private audit notes), not checked by me. Its note
gives the limits the app works with: `status` up to 60 a minute, `availability` and `resume` 6 a minute, `quote`
and `withdraw` 3 a minute; an unused quote is deleted after 2 hours.

No program change or new key. The proof and payout sequence is unchanged; new quote lifetimes now use
the owner-approved shorter expiry.

---

## 4. Options

### Option 1: use today's Solana service through a new app route (recommended, **chosen**)

The app does what the browser does today, but with its own checks and its own Solana RPCs. Two NOID proofs,
fee paid from the vault with the second proof. Same vault address, same program.

- Server work: items 1 to 4 above (small, mostly nginx).
- App work: the core (this part) + service client and resume logic + wiring into the app screen (part 2).
- Cost: a withdrawal takes 6 to 10 minutes and costs 0.00154 SOL (more when a USDC account must be created).

### Option 2: move to the new one-proof program first

`multichain/solana-vault-fees/` holds a newer program (`DrLK9cVn…`) where one proof covers payment and fee.
About half the time and half the transactions. But: it is "staged, not approved for mainnet", it has a **different
vault address** (funds must move), and it is new custody code that nobody outside has reviewed.

- Server work: deploy, new relay, migration. Large. App work: about the same as option 1.

### Option 3: the app sends the transactions itself, no service

The app would need its own funded Solana key to pay the network fees. That is a gas account, which you ruled
out. Listed only so it is clear why it is not proposed.

### Recommendation

**Option 1.** It is the only one that needs no new on-chain code and no moving of funds, and it has run on mainnet.
Option 2 is a speed-up for later, best done together with the specialist review. The core built in part 1
(addresses, review, result check) is the same for options 1 and 2 except for the program address and the number of proofs.

---

## 5. Risks

| Risk | Effect | What limits it |
|---|---|---|
| The service lies in the quote (wrong vault, recipient, fee, counter) | A proof for something the user did not want | The app recomputes everything and shows only its own values; fee cap |
| The service takes the proofs and does nothing | Withdrawal hangs until its stored expiry (new quotes about 54 minutes at the measured rate) | Nothing leaves the vault; the app drops the journal once both RPCs say "expired, counter unchanged" |
| The service says "rejected" or "not sent" but keeps the proofs and sends later | A repeated payment next to it would pay twice | The journal stays until the chain ends it (section 9), so nothing can be repeated from this computer in that time |
| The service pays the recipient but not itself | None for the user | Operator's loss (1.5) |
| Both public RPCs wrong or down | The app cannot review or confirm | Two operators; the app refuses when they disagree |
| Public route abused | Disk fills, service busy | Items 2 to 4 in section 3 |
| A wrong recipient typed by the user | Funds gone | Review on the app's own screen, confirm dialog |
| A token account or program address typed as the recipient | Funds stuck | The app accepts only an ordinary wallet address, for SOL and USDC |
| `@noble/curves` is in `node_modules` only because other packages need it | A later install could drop it | Name it in `package.json` in part 2 |
| The cryptographic claims of the NOID proof | Unknown | Outside this work; the audit asks for a specialist review |

---

## 6. Work, cut into pieces

| # | Piece | Needs | Size |
|---|---|---|---|
| 1 | Core, new files only: addresses, vault reading, quote review, proofs, result check, service client, tests | nothing | **done** (section 8) |
| 2 | Withdraw and resume steps with the journal (section 9) | pieces 1 and 4 together | **done** (`withdraw.mjs`) |
| 3 | Server: app route, route filter, rate limit, quote cleanup | the maintainer's go-ahead for the server | 1 to 2 hours |
| 4 | Wire into the app: Solana in the vault switch, review text, send, resume, progress | pieces 1, 2 and the new wallet screen merged | **done** (section 9) |
| 5 | End-to-end test: devnet if the test service exists, then SOL and USDC on mainnet with small amounts (the maintainer presses the button) | pieces 3 and 4 | half a session |

## 7. What I am unsure about

- The five points in 1.7.
- How long two proofs take on the maintainer's laptop inside Electron.
- Whether the public Solana RPCs stay usable without a key. Today both `api.mainnet-beta.solana.com` and
  `solana-rpc.publicnode.com` answer and return the same mainnet payout transaction (checked 15 Nov, read-only).
- The exact rent numbers change over time; the app reads them from the chain, it does not hard-code them.

---

## 8. What part 1 built

All in `independent-exit/solana/`. Nothing outside this folder was changed. The modules use only `ethers` and
`@noble/curves` (both already shipped with the app), `src/prove.js` and `multichain/src/solana-intent.mjs`.

| File | What it does |
|---|---|
| `config.mjs` | Built-in settings: network, program, USDC mint, the one service address, two RPC providers, the limits |
| `address.mjs` | Solana addresses without `@solana/web3.js`: vault address, USDC account address |
| `vault.mjs` | Vault from the root (`deriveVault`), vault and recipient state from an RPC (`readVault`, `readRecipient`, and `readForReview` for two providers), the RPC caller |
| `review.mjs` | `reviewWithdrawal` (the checks of section 2, on two providers), `summary` (text for the confirm dialog), `makeProofs` (the two NOID proofs), `reopenReviewed` (a review read back from the journal) |
| `verify.mjs` | `verifyWithdrawal` (both transactions, final, on two providers: the only function that says "it happened as approved"), `readStanding` (how many of the two vault counter values are used, and whether the approval has run out) |
| `client.mjs` | Calls to the service: `availability`, `quote`, `withdraw`, `status`, `resume`, `pending` |
| `transport.mjs` | Reads an HTTP answer up to a size limit |
| `withdraw.mjs` (part 2) | The steps after the review: journal, send, follow the service, confirm, and every way an unfinished withdrawal ends (section 9) |
| `fixtures/` | Test data only: the four real mainnet transactions of 14 Nov, a canned RPC, and (part 2) `test-service.mjs`: the real service code on a small chain that changes when a withdrawal runs |

Part 2 also added `rows` to `review.mjs` (the plain rows of the review screen and both confirmation windows),
`slotClock` and `usdcReady` to `vault.mjs`, and the service address to `config.mjs`.

Tests: `tests/solana-*.test.mjs`. They compare against the website code, against `@solana/web3.js`, against the
four real mainnet transactions, and against the real service code (`split-service.mjs` makes the quotes and status
answers in `tests/solana-service.test.mjs`).

Two independent reviews (correctness against the live code, and security) found no way to get a payment proven
that differs from the one shown. Their findings were fixed; what stays open is listed in section 10.

## 9. Part 2: wiring into the app

Built on 15 Nov 2026. `desktop/main.mjs` does the window side (vault switch, review, the two confirmation
windows, the journal file); `solana/withdraw.mjs` does everything after the review and is tested without the app.
Not run end to end with real funds: that is the maintainer's test.

```
start     release build: rpcs = builtInProviders(), service = solanaService(SOLANA_MAINNET.service)
          development build: loopback addresses from the development form, or no Solana in that session

vault     identity = deriveVault(root)                                 once per unlock
          state    = readVault(rpcs[0], identity.commitment)           (rpcs[1] if the first is down) -> balances for the screen
          service.availability()                                       at most once a minute; no answer -> "not available right now", Review is off

review    request  = { asset, recipient, amount: parseAmount(asset, text) }
          quote    = service.quote({ commitment, vault, to: recipient, asset, amount })
          reviewed = reviewWithdrawal({ identity, request, quote, rpcs })    reads vault and recipient on both providers
          screen and both confirmation windows show rows(reviewed); the windows add summary(reviewed)

execute   confirmation 1 -> proofs = makeProofs(root, reviewed) -> confirmation 2
          send(reviewed, proofs):
            write the journal { reviewed } BEFORE anything is sent
            service.withdraw(reviewed.id, proofs)
            follow: ask service.status(id) every 3 seconds; show status.step; on "paused" call service.resume(id) (3 times at most)
            when status.payment and status.fee are there:
              verifyWithdrawal(rpcs, reviewed, { payment, fee })       (repeated for about 2 minutes while "not final on Solana yet")
            only now say "confirmed"; delete the journal

resume    reviewed = reopenReviewed(journal.reviewed, identity)        only with the Solana vault open
          confirmation -> { used, expired } = readStanding(rpcs, reviewed)     used = 0, 1 or 2 counter values
            used 0, expired        -> delete the journal: "ran out before it was sent, nothing left the vault"
            used 2, or used 1 and expired (nothing more can be paid with it):
                                      ids from service.status -> verifyWithdrawal (payment alone when the fee was never collected)
                                      -> "confirmed", delete the journal
                                      the ids are missing or are not this withdrawal's transactions
                                      -> delete the journal and say plainly that the app could NOT check which payment used the counter
                                      no answer from the service and not expired -> stop, try again later
            not expired            -> service.status(id):
                                      review   -> used 0: the service says it never got the proofs: make them again and send
                                                  (the service takes them for 30 minutes after the quote)
                                      paused   -> service.resume(id), then follow as above
                                      rejected, or the service refuses the proofs
                                               -> used 0: tell the user in the service's words; THE JOURNAL STAYS until the approval ends
                                                  used 1: the payment's counter value is gone: as "could not check" above, delete the journal
                                      no answer, or an error in the service's words -> stop, try again later; the journal stays
                                      other    -> follow as above
```

What ends a journal, and what that rests on:

| The journal goes when | Rests on |
|---|---|
| `verifyWithdrawal` returned | both providers, final transactions |
| used 0 and expired | both providers |
| used 2, or used 1 and expired, without a check | both providers: this approval can pay nothing more. Which payment used the counter is not known and is not claimed |
| used 1, not expired, and the service has no payment to show | both providers: the recipient can no longer be paid with it. The fee proof (the approved fee, to the service) could still be used if the service holds it |

**Changed against part 1's plan (security review, 15 Nov):** part 1 wrote "rejected -> delete the journal" and "dropping
a journal is safe once the service says it never accepted the proofs ... a later withdrawal uses the same counter".
That is only true while the counter has not moved. The two proofs the service was given stay valid until the
expiry slot, whatever it says. If it sends the payment later and the user has repeated the payment in the
meantime, the repeat is reviewed at the next counter and both can land: the recipient is paid twice. The real
service also answers "I do not know this withdrawal" and "I am in trouble" with the same text. So the journal
never goes on the service's word. The price: a withdrawal the service refuses stays "unfinished" until its approval
ends (new quotes: 15,000 slots, about 54 minutes at the measured rate; older quotes keep 60,000 slots).
Another withdrawal from that same vault is blocked in that time; other vaults remain available, including
Base while Solana is unfinished. The owner approved both the shorter expiry and separate vault journals
during recovery (section 3, item 7).

Rules that hold in the built code:

- "Confirmed" is said in one place only (`confirm` in `withdraw.mjs`), after `verifyWithdrawal` returned.
- The rows on the screen, the text of both confirmation windows and the two proofs all come from the same
  reviewed object of `review.mjs`. The window sends only asset, recipient and amount and cannot approve.
- `status.serviceMessage` and errors that start with "The withdrawal service says:" are shown with that mark.
- A release build takes the two providers and the service address from `config.mjs`, never from the window.
- `vault-journals.mjs` keeps separate authenticated files: `withdrawal-current.json`,
  `withdrawal-legacy.json`, `withdrawal-solana.json`, and `withdrawal-native.json`. At most one pending
  withdrawal is allowed per vault; an unfinished Solana withdrawal does not block Base. A legacy shared
  `withdrawal.json` is authenticated and classified before migration to its matching vault file. Conflicts
  preserve both files and stop rather than overwrite. `resume` requires the matching open vault, and
  `reopenReviewed` refuses anything that is not a Solana review of that identity.
- "Valid for" on the screen uses the measured time per slot from both providers (the careful reading). Without
  a measurement it names the expiry slot. A provider that is down does not block Resume through this row.

Still open from part 1's list:

- Resolved during recovery: `package.json` pins `@noble/curves` directly at 1.9.7.
- The build file list: `build-files.mjs` (15 Nov) derives it from the imports, so `solana/*.mjs`,
  `multichain/src/solana-intent.mjs` and `multichain/src/networks.mjs` should be picked up. Not checked by me in a built app.
- "Max" amount: not built.
- Making the two proofs blocks the app's main process for a moment (the Base path does the same). The progress line is shown first.
- The pilot vault (`EMvy2J…6JQe`) held 0.00137 SOL above its minimum on 15 Nov. One withdrawal costs 0.00154 SOL, so it needs a top-up before a mainnet test.
- Resolved during recovery: fresh reviews now need 6,000 slots of margin; old saved approvals can still be resumed under the original bounds.

---

## 10. Open points after the reviews

Not fixed, on purpose or because it belongs to part 2 or the server:

- A saved review is checked again when it is read back, but without the chain: the recipient's kind (wallet or not)
  is not looked up a second time. The journal is encrypted under the root, so changing it needs the root.
- The app does not check the packed proof itself. The service runs both proofs in a private copy of the chain
  before sending; a proof the service cannot use costs nothing and moves nothing.
- If the service is down after it took the proofs, the app can see from the vault counter that the withdrawal
  went through, but it needs the transaction ids from the service to show which transactions did it. Finding them
  on chain without the service means reading up to about 170 transactions; not built.
- An address that already exists, is owned by the system program and cannot have a key (rare; some smart
  wallets) is accepted as a recipient. Whether USDC sent to such an address can always be moved again is not checked.
- Public RPC limits: a review makes about 10 calls, a result check about 6. A busy answer is retried twice. Not
  tested against real rate limits.

Added by part 2 (15 Nov 2026):

- The per-vault pending rule only covers this computer. A withdrawal the service refused can still be repeated from the
  website or another computer while its approval is valid; the app cannot see or stop that.
- When the counter moved past the payment (used 1) and the approval is still valid, the journal goes although the
  fee proof could still be used by a service that holds it. At most the approved fee, to the service address.
- If both providers are down or disagree, nothing can be reviewed, confirmed or resumed, and an unfinished
  withdrawal cannot be cleared. No funds move in that state. There is no manual way to remove a journal.
- Future changes to service addresses or validation policy must preserve old pending approvals. This update
  explicitly keeps the original 3,000-to-61,500-slot bounds in `reopenReviewed`; the tighter fresh-review
  lifetime bounds do not prevent an old approval from being resumed.
- The app shows the payment transaction id only. The fee transaction is checked but not shown.
- The window stays on the progress screen while a withdrawal runs (up to 30 minutes of asking, then it says
  "still running" and Resume takes over). Lock does not work during that time, as on Base.
- Not built: finding the two transactions on chain without the service, "Max", a USDC account setup for the
  vault (the Receive tab points to the web wallet for that).
