# Destructive install/uninstall test: synthetic GitHub-hosted Windows runner ONLY.
param([Parameter(Mandatory=$true)][string]$Release)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows') { throw 'Installer tests require an isolated GitHub-hosted Windows runner' }
$Release = (Resolve-Path -LiteralPath $Release).Path
$info = Get-Content -LiteralPath (Join-Path $Release 'BUILD-INFO.json') -Raw | ConvertFrom-Json
$installerInfo = Get-Content -LiteralPath (Join-Path $Release 'installer/INSTALLER-INFO.json') -Raw | ConvertFrom-Json
$setup = Join-Path $Release ('installer/' + $installerInfo.installer.name)
if ((Get-FileHash -LiteralPath $setup).Hash.ToLowerInvariant() -cne $installerInfo.installer.sha256) { throw 'Installer hash mismatch' }
$target = Join-Path $env:ProgramFiles 'NOID Vault'
if (Test-Path -LiteralPath $target) { throw 'Expected a clean runner without NOID Vault installed' }
$installedPayload = Join-Path $target ('versions/' + $info.appVersion + '-' + $info.commit.Substring(0,7))
$installedExe = Join-Path $installedPayload ($info.bundle + '/NOID-Vault-Signer.exe')
$profile = Join-Path $env:APPDATA 'noid-independent-signer/noid-vault-signer'
if (Test-Path -LiteralPath $profile) { throw 'Expected no wallet profile on the runner' }
New-Item -ItemType Directory -Path $profile -Force | Out-Null
$sentinel = Join-Path $profile 'SYNTHETIC-INSTALLER-TEST.txt'
[IO.File]::WriteAllText($sentinel, 'Synthetic wallet-data preservation sentinel; no secrets or funds.')
$sentinelHash = (Get-FileHash -LiteralPath $sentinel).Hash
$shortcut = Join-Path ([Environment]::GetFolderPath('CommonStartMenu')) 'Programs/NOID Vault.lnk'
$desktop = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) 'NOID Vault.lnk'
$registry = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\NOID.Vault_is1'
function Preserved {
    if ((Get-FileHash -LiteralPath $sentinel).Hash -cne $sentinelHash) { throw 'Synthetic wallet data was changed' }
}
function RunSetup([string]$Log) {
    $p = Start-Process -FilePath $setup -ArgumentList ('/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TASKS="desktopicon" /LOG="' + (Join-Path $Release $Log) + '"') -WindowStyle Hidden -Wait -PassThru
    return $p.ExitCode
}
function CheckInstalled {
    foreach ($line in Get-Content -LiteralPath (Join-Path $Release 'SHA256SUMS.txt')) {
        if ($line -cnotmatch '^([a-f0-9]{64})  (.+)$') { throw 'Invalid payload manifest' }
        $file = Join-Path (Join-Path $installedPayload $info.bundle) $Matches[2]
        if ((Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant() -cne $Matches[1]) { throw "Installed payload differs: $file" }
    }
    $shell = New-Object -ComObject WScript.Shell
    foreach ($link in @($shortcut, $desktop)) {
        if ($shell.CreateShortcut($link).TargetPath -ine $installedExe) { throw 'Shortcut points to a different build' }
    }
    if ((Get-ItemProperty -LiteralPath $registry).DisplayVersion -cne $info.appVersion) { throw 'Windows app version differs' }
    if (@(Get-ChildItem -LiteralPath (Join-Path $target 'versions')).Count -ne 1) { throw 'More than one app version is installed' }
    Preserved
}
if ((RunSetup 'install.log') -ne 0) { throw 'First installation failed' }
CheckInstalled
if ((RunSetup 'repair.log') -ne 0) { throw 'Repeated installation failed' }
CheckInstalled
# Simulate the previous installer's version record; exercise upgrade and downgrade paths.
Set-ItemProperty -LiteralPath $registry -Name DisplayVersion -Value '0.0.1'
# A previous version's folder must be replaced, not left beside the new one.
$oldPayload = Join-Path $target 'versions/0.0.1-aaaaaaa'
New-Item -ItemType Directory -Path (Join-Path $oldPayload $info.bundle) -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $oldPayload 'SOURCE.txt'), 'Synthetic older version')
if ((RunSetup 'upgrade.log') -ne 0) { throw 'Upgrade failed' }
if (Test-Path -LiteralPath $oldPayload) { throw 'Upgrade left the older version folder' }
CheckInstalled
Set-ItemProperty -LiteralPath $registry -Name DisplayVersion -Value '99.0.0'
if ((RunSetup 'downgrade.log') -eq 0) { throw 'Downgrade was not refused' }
Set-ItemProperty -LiteralPath $registry -Name DisplayVersion -Value $info.appVersion
CheckInstalled
# Harmless process with the wallet's executable name. Never run the real app here.
$fakeDir = Join-Path $env:RUNNER_TEMP 'noid-installer-running-process'
New-Item -ItemType Directory -Path $fakeDir -Force | Out-Null
$fakeExe = Join-Path $fakeDir 'NOID-Vault-Signer.exe'
Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32/ping.exe') -Destination $fakeExe
$fake = Start-Process -FilePath $fakeExe -ArgumentList '-t 127.0.0.1' -WindowStyle Hidden -PassThru
try {
    if ((RunSetup 'running-install.log') -eq 0) { throw 'Setup did not refuse an open wallet' }
    $uninstall = Start-Process -FilePath (Join-Path $target 'unins000.exe') -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -WindowStyle Hidden -Wait -PassThru
    if ($uninstall.ExitCode -eq 0) { throw 'Uninstall did not refuse an open wallet' }
    if ($fake.HasExited) { throw 'Installer closed the running process' }
    CheckInstalled
} finally { if (-not $fake.HasExited) { Stop-Process -Id $fake.Id } }
$uninstall = Start-Process -FilePath (Join-Path $target 'unins000.exe') -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -WindowStyle Hidden -Wait -PassThru
if ($uninstall.ExitCode -ne 0) { throw 'Uninstall failed' }
if ((Test-Path -LiteralPath $installedExe) -or (Test-Path -LiteralPath $shortcut) -or (Test-Path -LiteralPath $desktop) -or (Test-Path -LiteralPath $registry)) { throw 'Uninstall left registered app files or shortcuts' }
Preserved
Write-Output 'PASS: install, repair, upgrade replacing the older version, downgrade refusal, open-wallet refusal, uninstall, exact payload and wallet-data preservation'
