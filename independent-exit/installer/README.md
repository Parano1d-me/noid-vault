# Windows Setup and versioning

`independent-exit/package.json` is the app version source. Use a new numeric
`major.minor.patch` for each release, and update the root entry in that directory's
package-lock.json. The app footer shows the version and seven-character source
commit. The packaged metadata is covered by Electron's ASAR integrity check.

Build the committed Windows app as documented in `../BUILD.md`, then:

```powershell
./installer/install-toolchain.ps1 -Destination C:\BuildTools\noid-inno
node build-installer-windows.mjs dist/wave3-candidate C:\BuildTools\noid-inno\inno-7.1.1\ISCC.exe
```

The bootstrap pins the official Inno Setup 7.1.1 x64 distribution by SHA-256 and
checks its Authenticode publisher before extracting it in current-user portable
mode. It does not require elevation. Setup compilation takes the exact committed
script and verified app payload, and checks the extracted compiler/runtime files
against `toolchain.sha256`. No files are fetched when a user installs the app.

Output: `dist/wave3-candidate/installer/NOID-Vault-<version>-Setup.exe`, its SHA-256,
and `INSTALLER-INFO.json` identifying source, payload and compiler. Private Windows
CI compares two fresh builders with the local app **and installer** hashes.
Installer tests run only on GitHub-hosted Windows runners, using synthetic data.
Never run those installation tests on an owner's computer.

Users double-click Setup, approve Windows elevation, and open NOID Vault from
Start. The installer can also add a desktop shortcut. Upgrades use the same app
registration and update shortcuts, and remove the previous version folder. Old manually installed copies are left alone;
replace an old manually created desktop shortcut with the new Start menu entry
if it still launches an older build.

Installation uses `Program Files\NOID Vault\versions\<version>-<commit>`.
Setup refuses downgrades and refuses to install/uninstall while the wallet is
running; it never force-closes the app. It does not read, write or delete the
wallet's AppData directory. Uninstall removes only installer-owned app files and
shortcuts, retaining wallet and recovery data. It never sends a transaction.

The application and Setup are currently **unsigned**. Building this artifact does
not change the existing publication/signing policy. A public download must be an
explicitly approved artifact with its matching hash, version and signing status.
Signing later changes the executable bytes and requires fresh published hashes.
