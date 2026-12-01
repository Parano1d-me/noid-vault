param([Parameter(Mandatory=$true)][int]$AppProcessId,
      [Parameter(Mandatory=$true)][string]$ExpectedVersion,
      [Parameter(Mandatory=$true)][string]$ExpectedBuild)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$deadline = [DateTime]::UtcNow.AddSeconds(35)
$window = $null
$names = @()
$lastWindowTitle = ''
$lastWindowHandle = 0
$condition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $AppProcessId)
do {
    $process = Get-Process -Id $AppProcessId -ErrorAction Stop
    $process.Refresh()
    $lastWindowHandle = $process.MainWindowHandle.ToInt64()
    $lastWindowTitle = $process.MainWindowTitle
    if ($process.MainWindowHandle -ne [IntPtr]::Zero) {
        $window = [System.Windows.Automation.AutomationElement]::FromHandle($process.MainWindowHandle)
    } else {
        # Inspect only a top-level window belonging to this exact disposable child.
        $window = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
    }
    if ($null -ne $window) {
        $children = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        $names = @($children | ForEach-Object { $_.Current.Name } | Where-Object { $_ })
        if ($names -contains 'Enter your recovery code' -and $names -contains 'Create a new wallet') { break }
    }
    Start-Sleep -Milliseconds 250
} while ([DateTime]::UtcNow -lt $deadline)
if ($null -eq $window -or $names -notcontains 'Enter your recovery code' -or $names -notcontains 'Create a new wallet') {
    throw "Packaged setup UI did not appear. PID=$AppProcessId HWND=$lastWindowHandle title=$lastWindowTitle. Accessible labels: $($names -join ' | ')"
}
if ($window.Current.Name -ne "NOID Vault $ExpectedVersion") { throw 'Unexpected packaged window title' }
$versionText = "Version $ExpectedVersion " + [char]0x00B7 + " Build $ExpectedBuild"
if ($names -notcontains $versionText) { throw 'Packaged version/build footer is absent or incorrect' }
foreach ($forbidden in @('Unlock test vault', 'Test fork RPC', 'Choose a password for this app', 'Open the wallet screen')) {
    if ($names -contains $forbidden) { throw "Development control visible: $forbidden" }
}
# Read-only accessibility inspection of this exact child process. No debugger, wallet
# bridge, keyboard input, recovery material or change to the application is involved.
Write-Output 'PASS hardened EXE accessible setup screen, creation control and release-only UI'
