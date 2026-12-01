; Compile only through build-installer-windows.mjs, after payload verification.
#if VER < EncodeVer(7, 1, 1)
  #error Inno Setup 7.1.1 is required
#endif
#define AppExe "NOID-Vault-Signer.exe"
#define PayloadDir "versions\" + AppVersion + "-" + Copy(SourceCommit, 1, 7)
#define AppDir PayloadDir + "\NOID-Vault-Signer-win32-x64"

[Setup]
AppId=NOID.Vault
AppName=NOID Vault
AppVersion={#AppVersion}
AppVerName=NOID Vault {#AppVersion}
AppPublisherURL=https://parano1d.me/
AppSupportURL=https://parano1d.me/wiki
DefaultDirName={autopf}\NOID Vault
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupArchitecture=x64
MinVersion=10.0
WizardStyle=modern
OutputDir={#OutputPath}
OutputBaseFilename=NOID-Vault-{#AppVersion}-Setup
VersionInfoVersion={#AppVersion}.0
VersionInfoDescription=NOID Vault {#AppVersion} Setup
VersionInfoProductName=NOID Vault
VersionInfoProductVersion={#AppVersion}
UninstallDisplayName=NOID Vault {#AppVersion}
UninstallDisplayIcon={app}\{#AppDir}\{#AppExe}
Compression=lzma2/normal
SolidCompression=yes
TimeStampsInUTC=yes
CloseApplications=no
RestartApplications=no
SetupMutex=NOIDVaultSetup
InfoBeforeFile=install-notes.txt

[Tasks]
Name: desktopicon; Description: "Create a desktop shortcut"; Flags: unchecked

[InstallDelete]
; An upgrade replaces the installed version: earlier version folders are removed first (owner
; decision 17 Nov 2026). Only this program folder; wallet data in AppData is never touched, and
; PrepareToInstall already refuses while the app runs.
Type: filesandordirs; Name: "{app}\versions\*"

[Files]
Source: "{#ReleasePath}\NOID-Vault-Signer-win32-x64\*"; DestDir: "{app}\{#AppDir}"; Flags: ignoreversion recursesubdirs createallsubdirs notimestamp
Source: "{#ReleasePath}\SHA256SUMS.txt"; DestDir: "{app}\{#PayloadDir}"; Flags: ignoreversion notimestamp
Source: "{#ReleasePath}\SOURCE.txt"; DestDir: "{app}\{#PayloadDir}"; Flags: ignoreversion notimestamp
Source: "{#MetadataPath}"; DestDir: "{app}\{#PayloadDir}"; Flags: ignoreversion notimestamp

[Icons]
Name: "{commonprograms}\NOID Vault"; Filename: "{app}\{#AppDir}\{#AppExe}"; WorkingDir: "{app}\{#AppDir}"
Name: "{commondesktop}\NOID Vault"; Filename: "{app}\{#AppDir}\{#AppExe}"; WorkingDir: "{app}\{#AppDir}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppDir}\{#AppExe}"; Description: "Open NOID Vault"; Flags: nowait postinstall skipifsilent runasoriginaluser

[Code]
function AppIsRunning: Boolean;
var Locator, Services, Processes: Variant;
begin
  { Fail closed if the process check cannot complete. Never close a wallet. }
  Result := True;
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Services := Locator.ConnectServer('', 'root\CIMV2');
    Processes := Services.ExecQuery('SELECT ProcessId FROM Win32_Process WHERE Name = ''{#AppExe}''');
    Result := Processes.Count > 0;
  except
    Log('Could not check whether NOID Vault is open.');
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Installed: String; InstalledNumber, NewNumber: Int64;
begin
  Result := '';
  if AppIsRunning then begin
    Result := 'Close NOID Vault normally, then try again. Setup will never close your wallet for you.';
    exit;
  end;
  if RegQueryStringValue(HKLM64, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\NOID.Vault_is1', 'DisplayVersion', Installed) then begin
    if not StrToVersion(Installed, InstalledNumber) then
      Result := 'The installed version could not be checked. Setup cannot continue.'
    else if StrToVersion('{#AppVersion}', NewNumber) and (ComparePackedVersion(InstalledNumber, NewNumber) > 0) then
      Result := 'A newer version of NOID Vault is already installed.';
  end;
end;

function InitializeUninstall: Boolean;
begin
  Result := not AppIsRunning;
  if not Result then
    SuppressibleMsgBox('Close NOID Vault normally before uninstalling it. Your wallet data will be kept.', mbError, MB_OK, IDOK);
end;
