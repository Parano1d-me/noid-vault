# Passkey lock for the signer app

Decision (maintainer, 15 Nov 2026): the release app unlocks with a passkey, not a password.
Windows Hello (fingerprint, face or Windows PIN) by default, a security key as a second choice.
No app password in the release build. The way back is always the recovery code.

Status: the modules and desktop integration are complete. Section 6 describes the
integration; the executable implementation is in `desktop/`. Real
Windows Hello worked in the maintainer's probe (15 Nov, section 2). Source and packaged smoke
tests use isolated virtual PRF authenticators. New-wallet creation now generates a
root locally, requires an explicit backup confirmation and uses the same passkey
storage. Unlock itself makes no network request.

## 1. How it works

- A passkey can give a secret 32-byte key (WebAuthn "PRF" extension). The same passkey and the
  same salt always give the same key, and only after Windows has checked finger, face or PIN.
- First start: recovery code typed, then the window makes a passkey (`passkey.mjs`,
  `makePasskey`) and sends `{ credential, salt, prf }` to the main process. The main process
  seals the recovery root with a key made from `prf` (`keystore.mjs`, `savePasskey`).
- Later starts: the window asks the main process for `{ credential, salt }` (not secret), asks
  Windows (`usePasskey`), sends `prf`, the main process opens the root (`unlockPasskey`).
- On disk (`recovery.bin`): `{ version: 2, credential, salt, nonce, tag, ciphertext }`,
  AES-256-GCM, key = HKDF-SHA256(prf, salt, label). The passkey id and salt are bound into the
  seal. Around it the Windows account layer (`safeStorage`, DPAPI), same as before.
- The recovery root never leaves the main process. The window sees `prf` for a moment (today it
  sees the password the same way).
- A password store (version 1) and a passkey store (version 2) never open with the other's key.
  Nothing falls back from passkey to password.
- No wait after a wrong key: there is nothing to guess (256 bits), and Windows guards the passkey.

## 2. Facts

"test" = tried on this laptop, Electron 45.3.1 (Chromium 156), Windows 11 build 26300.
"doc" = read in documentation. Everything else is marked not confirmed.

| Claim | Status |
|---|---|
| On `noid-app://signer/` every passkey call fails at once: `SecurityError`, "only available to HTTPS origins…, HTTP origins that fall under 'localhost', or pages served from an extension" | test |
| A page served by `protocol.handle('https', …)` from local files on a made-up host is accepted, and the request reaches the Windows dialog (`https://signer.noid-vault.invalid/`) | test |
| On such a page, with Chromium's built-in test authenticator (built-in and USB kind): PRF gives 32 bytes, the same for the same salt, different for another salt, user-verified flag set | test |
| Earlier scratch wiring of the two modules (real `safeStorage`, real IPC, strict CSP, historical test origin `https://noid-vault.internal/`): store, reopen, wrong key refused, file holds no root | test (test authenticator) |
| `Uint8Array` values pass window → preload → main and back as `Uint8Array` | test |
| A Playwright test can add the test authenticator from outside (`newCDPSession`, `WebAuthn.addVirtualAuthenticator`), also with `devTools: false` and `<main inert>` | test |
| A deny-all `setPermissionRequestHandler` does not block passkeys | test |
| Cancelling from code (`AbortController`) does not close the Windows dialog; while it is open every new request fails with `NotAllowedError` | test |
| Windows Hello gives PRF since the February 2026 Windows update (KB5077181, builds 26100.7840+), Chromium shows it from version 147 | secondary sources only (Corbado, Bitwarden forum). No Microsoft page found |
| This laptop: `webauthn.dll` 10.0.26100.9278, TPM 2.0 ready, fingerprint reader and face camera present | test (read-only check) |
| Real Windows Hello on this laptop, inside Electron, page `https://signer.noid-vault.invalid/`: passkey made (kind "platform", transport "internal"), PRF given already when it was made, two unlocks gave the same key, user-verified flag set both times | test (maintainer, 15 Nov 2026, probe window) |
| A second click while a Windows box is open fails at once with `OperationError`, "A request is already pending" | test (same run). The real screen is inert while it waits, so this cannot happen there |
| Security keys with "hmac-secret" work through the same Windows dialog | doc only, no key here |
| `http://localhost` variants | not tested cleanly; not wanted anyway (a listening port, and the name is shared with every local page) |
| Electron itself has no Windows Hello function (`promptTouchID` and `app.configureWebAuthn` are macOS only) | doc (the installed `electron.d.ts`) |
| Windows Hello without a passkey (`UserConsentVerifier`) only answers yes or no and protects no data; from Electron it needs a native addon | doc (Microsoft) |
| Calling `webauthn.dll` from the main process needs a native addon | doc. Not needed: last resort, new compiled code inside the signer |

## 3. The page address

Passkeys need an https page, and a passkey belongs to the host name of the page that made it.
The app serves its page from local files under a made-up name and never touches the network.

- Selected on 15 November 2026: `https://signer.noid-vault.invalid/`. This exact
  origin already worked with Windows Hello in the owner's probe. The `.invalid`
  suffix is reserved for names that must not resolve in public DNS.
- The app handles HTTPS through its exact local origin and asset allowlist. Other
  origins, credentials, queries and unlisted resources receive 404.
- Changing the name requires the recovery code and a new passkey. The release smoke
  check pins this origin.
- `passkey.mjs` does not name a host itself: it takes the page's own.

## 4. Threat model

| Threat | Before (password + Windows account) | Passkey |
|---|---|---|
| Copied `recovery.bin` | Safe until the password is cracked offline | No app password to guess; the PRF requires the authenticator (its output enters app memory during unlock) |
| Weak or reused password | Real risk | Gone |
| Malware as the same Windows user, vault locked | Can log the password, or take the file and crack | Must get the user to approve a Windows Hello prompt it started itself |
| Malware as the same Windows user, vault open | Not protected | Not protected |
| Someone at the unlocked computer | Needs the password | Needs finger, face or the Windows PIN |
| Lost or stolen computer | Disk encryption + password | Disk encryption + Windows Hello, with the TPM's own lockout |
| A compromised app window | Sees the password | Sees the key once, per approval |

When the passkey is gone (Windows Hello reset, Windows PIN reset, Windows reinstalled, security
key lost, new computer): the unlock screen says so, the user clicks "Forget this device", types
the recovery code and makes a new passkey. One screen, no files.

## 5. Not covered

- Malware running as the user while the vault is open.
- The Windows PIN: Windows Hello always has one behind finger and face. A weak PIN is the weak
  point; it only works on this computer and the TPM locks after wrong tries.
- A Windows prompt started by other software for the same passkey name: Windows lets any
  program ask. The user would see an unexpected prompt. The stored salt and passkey id are also
  needed, and those sit behind the Windows account layer.
- Old passkeys stay listed in Windows (Settings, Accounts, Passkeys) after "Forget this device".
  They open nothing. Each setup makes a new one.
- No move from an existing password store to a passkey: forget the device, type the code again.
- The signature of the passkey is not checked: the AES-GCM tag already proves the right key.
- The main process cannot check that the key the window sends really came from the passkey. A
  broken or compromised window could store a key no passkey gives (the vault then never opens
  here again: recovery code) or a key it knows. That window has seen the recovery code typed
  anyway. A check would cost a third Windows prompt at setup; not done.
- Windows 11 can hand "use Windows Hello" to another passkey app the user installed (a password
  manager). The lock is then as good as that app, and its passkeys may sync to other devices.
  The app cannot see or stop this.
- Node keeps its own copy of the passkey's key for a moment inside the HKDF step. It cannot be
  zeroed from JavaScript. The password path has the same property.
- Computers without Windows Hello and without a security key: the release app stores nothing
  there and says how to set up Windows Hello.

## 6. Desktop integration (applied)

`desktop/main.mjs` serves the permanent local HTTPS origin and passkey module, checks
IPC senders, exposes setup/unlock handlers and refuses password IPC in release mode.
The preload and screen connect those handlers to first setup, unlock and Forget. A
corrupt or old password store displays its problem and retains the Forget action.

The development password flow remains available. The raw root stays in the main
process; new creation displays its encoded NR1 backup locally until the owner
confirms saving it. Both sides zero their PRF buffers after use. Build traversal includes
`passkey.mjs` through the renderer asset map.

`test-release-smoke.mjs` uses a virtual PRF authenticator and a temporary profile. It
checks the actual setup and unlock buttons, wrong-key refusal, password-handler refusal,
locked storage, release endpoint pinning, Base/Solana/NOID read-only views and Forget.
It also checks new-root backup confirmation and passkey setup/unlock with network
access deliberately unavailable, using a temporary profile only.
Use `--exe <absolute path>` to run the same check against a packaged release.

## 7. Owner verification still needed

Windows Hello already returned the same PRF key on two unlocks in the probe at the
selected origin. A real first setup and unlock in the final release bundle, and a real
security key, have not been tested by this automated integration.

## 8. Tests

- `node --test tests/keystore.test.mjs`: password path as before (12 tests), passkey path (11 tests).
- `node --test tests/passkey.test.mjs`: the window module with a stand-in for Windows (8 tests),
  the last one goes from the prompt to the stored file and back.
- New dependencies: none.
- Scratch experiments behind the "test" rows in section 2 are not in the repo (a probe app, and
  the two modules wired into a small Electron app with the test authenticator and Playwright).

## 9. Security review (independent agent, read-only, 15 Nov 2026)

No critical or high finding. Fixed: a failed write could remove a recovery code that was already
stored (older code, now reached from two places; `write()` rewritten, test added). Added tests
for a cut-off file, odd input types, a leftover wait file. The "passkey is gone" hint now starts
with "Only if". Left as written limits, in section 5: the main process cannot check the key, other passkey
apps, and Node's own copy of the key. The desktop wiring
was outside that earlier review; its later integration has separate verification.
