# StudyTrack clean-machine acceptance orchestrator (Windows PowerShell 5.1 compatible, pure ASCII on purpose).
# Why pure ASCII: Windows PowerShell 5.1 reads BOM-less .ps1 files using the system ANSI code page.
# Keeping this file ASCII guarantees identical parsing on English and Chinese Windows without a BOM.
#
# No Node.js / npm / Playwright is required on the target machine:
# - Probe, Setup --silent, root-stub double-click window check and uninstall run in native PowerShell 5.1.
# - Business / restore / offline steps run driver.cjs via the installed app-<ver>\study-track.exe with
#   ELECTRON_RUN_AS_NODE=1 (Electron's embedded Node 22), which exits before the next lifecycle phase.
#
# Anti-pollution rules:
# - cleanEnvironment is computed ONLY from machine probe facts. There is NO parameter to force it to true.
# - On non-clean machines, clean-vm-report.json is NEVER written by this tool; output is redirected to
#   clean-environment-selftest-report.json (and exit code 4 signals the refused output filename).

[CmdletBinding()]
param(
  [string]$SetupPath = '',
  [string]$ExpectedSha256 = '',
  [string]$ExpectedVersion = '',
  [string]$Out = '',
  [string]$WorkDir = '',
  [switch]$KeepInstalled,
  [switch]$ProbeOnly,
  [string]$TraceFile = ''
)

$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$scriptStartedAt = [DateTime]::UtcNow.ToString('o')
if (-not $TraceFile -or -not $TraceFile.Trim()) {
  $TraceFile = Join-Path $env:TEMP ('studytrack-clean-check-trace-' + $PID + '.log')
}
$script:TracePath = $TraceFile

function Write-Trace {
  param([string]$Msg)
  try {
    $line = [DateTime]::UtcNow.ToString('HH:mm:ss.fff') + ' [' + $PID + '] ' + $Msg + "`r`n"
    [System.IO.File]::AppendAllText($script:TracePath, $line, $utf8NoBom)
  } catch { }
}
Write-Trace 'script start'

function Write-Utf8Json {
  param([string]$Path, $Object)
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
  }
  $json = ConvertTo-Json -InputObject $Object -Depth 25
  [System.IO.File]::WriteAllText($Path, $json + "`n", $utf8NoBom)
}

function Get-Sha256HexOfText {
  param([string]$Text)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
    return ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Get-MachineGuidHash {
  try {
    $mg = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid -ErrorAction Stop).MachineGuid
    if ($mg) { return (Get-Sha256HexOfText -Text ([string]$mg)) }
  } catch { }
  return $null
}

function Invoke-EnvironmentProbe {
  $devCliNames = @('node', 'npm', 'npx', 'git', 'python', 'python3', 'py', 'pip', 'pip3', 'docker', 'code', 'devenv', 'msbuild', 'javac', 'java', 'cargo', 'rustc', 'go', 'dotnet', 'yarn', 'pnpm', 'bun', 'deno')
  $devCommandsOnPath = New-Object System.Collections.ArrayList
  $ignoredStoreAliases = New-Object System.Collections.ArrayList
  foreach ($name in $devCliNames) {
    $cmds = @(Get-Command -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.CommandType -in @('Application', 'ExternalScript') })
    foreach ($c in $cmds) {
      $src = [string]$c.Source
      if (-not $src) { continue }
      $isStoreStub = $false
      try {
        if ($src -like '*\Microsoft\WindowsApps\*' -and (Test-Path -LiteralPath $src)) {
          $len = (Get-Item -LiteralPath $src -Force).Length
          if ($len -eq 0) { $isStoreStub = $true }
        }
      } catch { }
      if ($isStoreStub) {
        [void]$ignoredStoreAliases.Add([ordered]@{ name = $name; source = $src; reason = 'zero-byte Microsoft Store app execution alias' })
      } else {
        [void]$devCommandsOnPath.Add([ordered]@{ name = $name; source = $src })
      }
    }
  }

  $candidatePaths = @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:ProgramFiles 'Git\cmd\git.exe'),
    (Join-Path $env:ProgramFiles 'Git\bin\git.exe'),
    (Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\Code.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft VS Code\Code.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Python'),
    (Join-Path $env:ProgramFiles 'Python311'),
    (Join-Path $env:ProgramFiles 'Python312'),
    (Join-Path $env:APPDATA 'nvm'),
    (Join-Path $env:USERPROFILE '.nvm'),
    (Join-Path $env:USERPROFILE '.cargo\bin\cargo.exe'),
    (Join-Path $env:LOCALAPPDATA 'JetBrains\Toolbox\apps')
  ) | Where-Object { $_ -and $_ -notmatch '^$' }
  $devInstallPaths = New-Object System.Collections.ArrayList
  foreach ($p in $candidatePaths) {
    if ($p -and (Test-Path -LiteralPath $p)) {
      # Ignore empty Python install parent dir.
      if ((Split-Path $p -Leaf) -eq 'Python') {
        $subs = @(Get-ChildItem -LiteralPath $p -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path (Join-Path $_.FullName 'python.exe') })
        if ($subs.Count -gt 0) { [void]$devInstallPaths.Add($p) }
      } else {
        [void]$devInstallPaths.Add($p)
      }
    }
  }
  # Visual Studio MSBuild/devenv presence check (bounded).
  foreach ($root in @((Join-Path $env:ProgramFiles 'Microsoft Visual Studio'), (Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio'))) {
    if ($root -and (Test-Path -LiteralPath $root)) {
      $foundVs = @(Get-ChildItem -LiteralPath $root -Recurse -Filter 'MSBuild.exe' -ErrorAction SilentlyContinue | Select-Object -First 3)
      foreach ($f in $foundVs) { [void]$devInstallPaths.Add([string]$f.FullName) }
    }
  }

  $uninstallRoots = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  $namePattern = '(?i)(Node\.js|^Git(\s|$)|Git for Windows|Visual Studio Code|Visual Studio\s|\bDocker Desktop\b|^Python\s[0-9]+\.[0-9]+|^Python Launcher|PyCharm|IntelliJ|WebStorm|Rider|CLion|GoLand|Android Studio|Eclipse IDE|NetBeans|\bMSYS2\b|MinGW|Cygwin|Anaconda|Miniconda|Rustup|Rust programming)'
  $devRegistryEntries = New-Object System.Collections.ArrayList
  foreach ($r in $uninstallRoots) {
    $items = @(Get-ItemProperty -Path $r -ErrorAction SilentlyContinue)
    foreach ($it in $items) {
      $dn = [string]$it.DisplayName
      if ($dn -and $dn -match $namePattern) {
        [void]$devRegistryEntries.Add([ordered]@{ displayName = $dn; displayVersion = $(if ($it.DisplayVersion) { [string]$it.DisplayVersion } else { $null }) })
      }
    }
  }

  $pwCaches = @((Join-Path $env:LOCALAPPDATA 'ms-playwright'), (Join-Path $env:USERPROFILE '.cache\ms-playwright'))
  $playwrightCaches = New-Object System.Collections.ArrayList
  foreach ($pc in $pwCaches) {
    if ($pc -and (Test-Path -LiteralPath $pc)) {
      $bins = @(Get-ChildItem -LiteralPath $pc -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'chromium*' -or $_.Name -like 'firefox*' -or $_.Name -like 'webkit*' })
      if ($bins.Count -gt 0) { [void]$playwrightCaches.Add($pc) }
    }
  }

  $runningDevProcessesInfo = New-Object System.Collections.ArrayList
  try {
    $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -in @('node.exe', 'git.exe', 'python.exe', 'Code.exe', 'devenv.exe') -and $_.ExecutablePath })
    foreach ($pr in $procs) {
      $isStub = ($pr.ExecutablePath -like '*\Microsoft\WindowsApps\*')
      if (-not $isStub) {
        [void]$runningDevProcessesInfo.Add([ordered]@{ name = [string]$pr.Name; path = [string]$pr.ExecutablePath })
      }
    }
  } catch { }

  $os = Get-CimInstance Win32_OperatingSystem
  $cs = Get-CimInstance Win32_ComputerSystem
  $buildNum = 0
  [void][int]::TryParse([string]$os.BuildNumber, [ref]$buildNum)
  $cleanFormula = 'devCommandsOnPath.Count==0 && devInstallPaths.Count==0 && devRegistryEntries.Count==0 && playwrightCaches.Count==0 && osBuildNumber>=10240 && is64BitOS==true'
  $cleanEnv = (
    $devCommandsOnPath.Count -eq 0 -and
    $devInstallPaths.Count -eq 0 -and
    $devRegistryEntries.Count -eq 0 -and
    $playwrightCaches.Count -eq 0 -and
    $buildNum -ge 10240 -and
    ([string]$os.OSArchitecture -eq '64-bit')
  )

  $probe = [ordered]@{
    checkedAt = [DateTime]::UtcNow.ToString('o')
    devCommandsOnPath = @($devCommandsOnPath)
    ignoredStoreAliases = @($ignoredStoreAliases)
    devInstallPaths = @($devInstallPaths)
    devRegistryEntries = @($devRegistryEntries)
    playwrightCaches = @($playwrightCaches)
    runningDevProcessesInfo = @($runningDevProcessesInfo)
    runningDevProcessesNote = 'Informational only (bundled third-party runtimes may exist); cleanEnvironment is decided by installed dev toolchain commands, install dirs, uninstall registry entries and Playwright browser caches.'
    osCaption = [string]$os.Caption
    osVersion = [string]$os.Version
    osBuildNumber = $buildNum
    osArchitecture = [string]$os.OSArchitecture
    is64BitOS = ([string]$os.OSArchitecture -eq '64-bit')
    psVersion = [string]$PSVersionTable.PSVersion.ToString()
    machineGuidSha256 = Get-MachineGuidHash
    computerManufacturer = [string]$cs.Manufacturer
    computerModel = [string]$cs.Model
    cleanEnvironmentFormula = $cleanFormula
    cleanEnvironment = [bool]$cleanEnv
  }
  return $probe
}

function Kill-InstallProcesses {
  param([string]$InstallDir)
  Write-Trace "Kill-InstallProcesses begin: $InstallDir"
  $prefix = $InstallDir.Replace("'", "''")
  $rows = @(Get-CimInstance Win32_Process -Filter "Name='study-track.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
  })
  foreach ($r in $rows) {
    Stop-Process -Id $r.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Write-Trace "Kill-InstallProcesses end (killed $($rows.Count))"
}

function Invoke-ExeWait {
  param([string]$FilePath, [string]$Arguments, [int]$TimeoutMs, [string]$WorkingDirectory, [hashtable]$ExtraEnv = @{})
  Write-Trace "Invoke-ExeWait start: $FilePath $Arguments (timeout=$TimeoutMs)"
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = $Arguments
  $psi.WorkingDirectory = $WorkingDirectory
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $false
  $psi.RedirectStandardError = $false
  foreach ($k in $ExtraEnv.Keys) { $psi.EnvironmentVariables[[string]$k] = [string]$ExtraEnv[$k] }
  $p = [System.Diagnostics.Process]::Start($psi)
  Write-Trace "Invoke-ExeWait started pid=$($p.Id); waiting..."
  $done = $p.WaitForExit($TimeoutMs)
  Write-Trace "Invoke-ExeWait WaitForExit returned done=$done"
  if (-not $done) {
    try { $p.Kill() } catch { }
    try { $null = Start-Process -FilePath 'taskkill.exe' -ArgumentList "/PID $($p.Id) /T /F" -WindowStyle Hidden -PassThru } catch { }
    return [pscustomobject]@{ exitCode = $null; timedOut = $true }
  }
  $code = $p.ExitCode
  $p.Dispose()
  Write-Trace "Invoke-ExeWait exitCode=$code"
  return [pscustomobject]@{ exitCode = $code; timedOut = $false }
}

function Write-ProbeOnlyReport {
  param($Probe, [string]$TargetOut, [bool]$RefusedCleanVmName, [string]$RefusedPath)
  $isClean = [bool]$Probe.cleanEnvironment
  $report = [ordered]@{
    reportKind = $(if ($isClean) { 'clean-vm-acceptance' } else { 'dev-machine-selftest' })
    tool = 'studytrack-clean-machine-check'
    toolVersion = '1.0.0'
    probeOnly = $true
    generatedAt = [DateTime]::UtcNow.ToString('o')
    startedAt = $scriptStartedAt
    finishedAt = [DateTime]::UtcNow.ToString('o')
    os = [string]$Probe.osCaption
    osVersion = [string]$Probe.osVersion
    machineGuidSha256 = $Probe.machineGuidSha256
    cleanEnvironment = $isClean
    cleanVmEligible = $false
    cleanEnvironmentFormula = $Probe.cleanEnvironmentFormula
    environmentProbe = $Probe
    artifactSha256 = $null
    checks = [ordered]@{ install = $false; business = $false; offline = $false; restore = $false }
    success = $false
    antiPollution = [ordered]@{
      refusedCleanVmFileName = $RefusedCleanVmName
      refusedRequestedOutPath = $(if ($RefusedCleanVmName) { $RefusedPath } else { $null })
      rule = 'clean-vm-report.json may never be written when cleanEnvironment != true; probeOnly reports always have success=false and all checks=false.'
    }
    note = $(if ($isClean) { 'ProbeOnly on a clean machine. Run without -ProbeOnly for full acceptance.' } else { 'ProbeOnly on a machine WITH development toolchains. Not a clean target machine; never eligible as cleanVmReport.' })
  }
  Write-Utf8Json -Path $TargetOut -Object $report
  return $report
}

# ---------------- Main orchestration ----------------

# 1. Locate Setup.exe and verify SHA-256 before executing anything.
$resolvedSetup = ''
if ($SetupPath -and $SetupPath.Trim()) {
  if (-not (Test-Path -LiteralPath $SetupPath)) { throw "Setup.exe not found at -SetupPath: $SetupPath" }
  $resolvedSetup = (Resolve-Path -LiteralPath $SetupPath).Path
} else {
  $parentDir = Split-Path -Parent $PSScriptRoot
  $searchDirs = @(
    $PSScriptRoot,
    $parentDir,
    (Join-Path $parentDir 'out\make\squirrel.windows\x64'),
    (Join-Path $PSScriptRoot '..\..\out\make\squirrel.windows\x64')
  ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
  $candidates = @()
  foreach ($d in $searchDirs) {
    $candidates += @(Get-ChildItem -LiteralPath $d -Filter 'StudyTrack-*-Setup.exe' -File -ErrorAction SilentlyContinue)
  }
  $candidates = @($candidates | Sort-Object LastWriteTime -Descending -Unique)
  if ($candidates.Count -eq 0) {
    throw 'No StudyTrack-*-Setup.exe found next to this script. Place the tool folder next to Setup.exe or pass -SetupPath "C:\path\to\StudyTrack-x.y.z-Setup.exe".'
  }
  $resolvedSetup = $candidates[0].FullName
}

$setupSha = (Get-FileHash -LiteralPath $resolvedSetup -Algorithm SHA256).Hash.ToLowerInvariant()
$setupSize = (Get-Item -LiteralPath $resolvedSetup).Length
if (-not $ExpectedVersion -and ([System.IO.Path]::GetFileName($resolvedSetup) -match '^StudyTrack-(\d+\.\d+\.\d+)-Setup\.exe$')) {
  $ExpectedVersion = $Matches[1]
}
$shaMatchesExpected = $true
if ($ExpectedSha256 -and $ExpectedSha256.Trim()) {
  $shaMatchesExpected = ($setupSha -eq $ExpectedSha256.Trim().ToLowerInvariant())
}

# 2. Environment probe and anti-pollution output decision.
Write-Trace ("Setup resolved sha=" + $setupSha + " version=" + $ExpectedVersion)
$probe = Invoke-EnvironmentProbe
$cleanEnv = [bool]$probe.cleanEnvironment
Write-Trace ("Probe finished cleanEnvironment=" + $cleanEnv)

$refusedOut = $false
$originalRequestedOut = $Out
if ($Out -and (Split-Path $Out -Leaf) -ieq 'clean-vm-report.json' -and -not $cleanEnv) {
  $refusedOut = $true
  $Out = Join-Path (Split-Path -Parent $Out) 'clean-environment-selftest-report.json'
} elseif (-not $Out) {
  $Out = Join-Path $PSScriptRoot $(if ($cleanEnv) { 'clean-vm-report.json' } else { 'clean-environment-selftest-report.json' })
}
$Out = [System.IO.Path]::GetFullPath($Out)

if ($ProbeOnly) {
  $rep = Write-ProbeOnlyReport -Probe $probe -TargetOut $Out -RefusedCleanVmName $refusedOut -RefusedPath $originalRequestedOut
  Write-Host ("ProbeOnly result: cleanEnvironment=" + $cleanEnv + " reportKind=" + $rep.reportKind + " out=" + $Out)
  if ($refusedOut) {
    Write-Host ("REFUSED: cleanEnvironment=false so requested clean-vm-report.json was NOT written. Selftest probe written to " + $Out)
    exit 4
  }
  exit 0
}

if ($WorkDir -and $WorkDir.Trim()) {
  $work = [System.IO.Path]::GetFullPath($WorkDir)
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
  New-Item -ItemType Directory -Force -Path $work | Out-Null
} else {
  $work = Join-Path $env:TEMP ('studytrack-clean-check-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $work | Out-Null
}
$userDataDir = Join-Path $work 'user-data'
New-Item -ItemType Directory -Force -Path $userDataDir | Out-Null
# Isolate userData for ALL app processes launched by this session (never touches real user profile data).
$env:STUDYTRACK_USER_DATA = $userDataDir
Write-Trace ("WorkDir ready: " + $work)

$installDir = Join-Path $env:LOCALAPPDATA 'study-track'
$installDetail = [ordered]@{ ok = $false; setupPath = $resolvedSetup; setupSha256 = $setupSha; setupSizeBytes = $setupSize; installDir = $installDir }

# 3. Clean pre-existing Squirrel install (install directory only; userData untouched).
$installDirExistedBefore = Test-Path -LiteralPath $installDir
$preCleanOk = $true
if ($installDirExistedBefore) {
  $upd0 = Join-Path $installDir 'Update.exe'
  if (Test-Path -LiteralPath $upd0) {
    [void](Invoke-ExeWait -FilePath $upd0 -Arguments '--uninstall' -TimeoutMs 90000 -WorkingDirectory $installDir)
    Start-Sleep -Seconds 2
  }
  Kill-InstallProcesses -InstallDir $installDir
  Start-Sleep -Seconds 1
  for ($t = 0; $t -lt 5 -and (Test-Path -LiteralPath $installDir); $t++) {
    Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $installDir) { Start-Sleep -Seconds 2 }
  }
  $preCleanOk = -not (Test-Path -LiteralPath $installDir)
}
$installDetail.installDirExistedBefore = [bool]$installDirExistedBefore
$installDetail.installDirCleanedBefore = [bool]$preCleanOk

$bizObj = $null
$resObj = $null
$offObj = $null
$uninstallDetail = [ordered]@{ ran = $false; ok = $true; skipped = $true }
$testedVersion = $ExpectedVersion

try {
  if (-not $shaMatchesExpected) {
    throw "Setup.exe SHA-256 mismatch: computed $setupSha but expected $ExpectedSha256. Refusing to install."
  }

  # 4. Run Setup --silent.
  $s = Invoke-ExeWait -FilePath $resolvedSetup -Arguments '--silent' -TimeoutMs 180000 -WorkingDirectory $work
  $installDetail.setupExitCode = $s.exitCode
  $installDetail.setupTimedOut = $s.timedOut
  Start-Sleep -Seconds 3
  Kill-InstallProcesses -InstallDir $installDir
  Start-Sleep -Seconds 1

  $rootStub = Join-Path $installDir 'study-track.exe'
  $updateExe = Join-Path $installDir 'Update.exe'
  if (-not (Test-Path -LiteralPath $rootStub) -or -not (Test-Path -LiteralPath $updateExe)) {
    throw "Squirrel install incomplete (root stub or Update.exe missing), exitCode=$($s.exitCode)"
  }
  if ($ExpectedVersion) {
    $versionDirName = 'app-' + $ExpectedVersion
    $versionDir = Join-Path $installDir $versionDirName
    if (-not (Test-Path -LiteralPath $versionDir)) {
      $foundDirs = @(Get-ChildItem -LiteralPath $installDir -Directory -Filter 'app-*' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
      throw "Expected version folder $versionDirName missing; found: $($foundDirs -join ', ')"
    }
  } else {
    $vDirObj = @(Get-ChildItem -LiteralPath $installDir -Directory -Filter 'app-*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1)
    if ($vDirObj.Count -eq 0) { throw 'No app-* version directory created by Setup' }
    $versionDirName = $vDirObj[0].Name
    $testedVersion = $versionDirName.Substring(4)
  }
  $versionDir = Join-Path $installDir $versionDirName
  $versionedExe = Join-Path $versionDir 'study-track.exe'
  if (-not (Test-Path -LiteralPath $versionedExe)) { throw "Versioned executable missing: $versionedExe" }
  $appAsarFile = Join-Path $versionDir 'resources\app.asar'
  $installDetail.appVersionFolder = $versionDirName
  $installDetail.versionedExe = $versionedExe
  $installDetail.appAsarSha256 = $(if (Test-Path -LiteralPath $appAsarFile) { (Get-FileHash -LiteralPath $appAsarFile -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null })

  # 5. Root stub double-click simulation (ShellExecute, NO command-line args, real visible window check).
  Write-Trace 'setup phase done; starting stub double-click'
  Kill-InstallProcesses -InstallDir $installDir
  Start-Sleep -Milliseconds 800
  $tStub = [DateTime]::UtcNow
  Write-Trace ("Start-Process root stub: " + $rootStub)
  $stubProc = Start-Process -FilePath $rootStub -WorkingDirectory $installDir -PassThru
  Write-Trace ("Start-Process root stub returned pid=" + $stubProc.Id)
  $installDetail.rootStubPid = $stubProc.Id
  $foundWin = $false
  $winInfo = $null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 1
    $prows = @(Get-CimInstance Win32_Process -Filter "Name='study-track.exe'" -ErrorAction SilentlyContinue | Where-Object {
      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($installDir, [System.StringComparison]::OrdinalIgnoreCase)
    })
    foreach ($r in $prows) {
      $gp = Get-Process -Id $r.ProcessId -ErrorAction SilentlyContinue
      if ($gp -and $gp.MainWindowHandle -ne 0 -and $gp.MainWindowTitle -and $gp.MainWindowTitle.Length -gt 0) {
        $foundWin = $true
        $winInfo = [ordered]@{ pid = $r.ProcessId; title = [string]$gp.MainWindowTitle; exePath = [string]$r.ExecutablePath }
        break
      }
    }
    if ($foundWin) { break }
  }
  $stubLaunchMs = [int]([DateTime]::UtcNow - $tStub).TotalMilliseconds
  Kill-InstallProcesses -InstallDir $installDir
  try { if ($stubProc -and -not $stubProc.HasExited) { Stop-Process -Id $stubProc.Id -Force -ErrorAction SilentlyContinue } } catch { }
  Start-Sleep -Seconds 1
  $installDetail.stubDoubleClick = [ordered]@{
    doubleClickVisibleWindow = [bool]$foundWin
    launchMs = $stubLaunchMs
    window = $winInfo
    commandLineArgs = 'none (Start-Process ShellExecute equivalent to double-click)'
  }

  $installOk = [bool](
    $s.exitCode -eq 0 -and -not $s.timedOut -and $preCleanOk -and $shaMatchesExpected -and $foundWin -and
    (Test-Path -LiteralPath $versionedExe) -and (Test-Path -LiteralPath $appAsarFile)
  )
  $installDetail.ok = $installOk

  # Copy driver.cjs into WorkDir so relative/Unicode script-dir paths never affect argument quoting.
  $driverSrc = Join-Path $PSScriptRoot 'driver.cjs'
  if (-not (Test-Path -LiteralPath $driverSrc)) { throw "driver.cjs missing next to run-clean-check.ps1: $driverSrc" }
  $driverCopy = Join-Path $work 'driver.cjs'
  Write-Trace 'copying driver.cjs'
  Copy-Item -LiteralPath $driverSrc -Destination $driverCopy -Force
  Write-Trace 'driver.cjs copied; running business step next'

  # 6. Sequential driver steps (each spawns short-lived ELECTRON_RUN_AS_NODE process and exits).
  $runStep = {
    param([string]$StepName)
    $resultPath = Join-Path $work ($StepName + '-result.json')
    if (Test-Path -LiteralPath $resultPath) { Remove-Item -LiteralPath $resultPath -Force }
    $cfgPath = Join-Path $work ($StepName + '-config.json')
    $cfgObj = [ordered]@{
      step = $StepName
      userDataDir = $userDataDir
      installDir = $installDir
      versionedExePath = $versionedExe
      expectedVersion = $testedVersion
      resultPath = $resultPath
      hardTimeoutMs = 360000
    }
    Write-Utf8Json -Path $cfgPath -Object $cfgObj
    $r = Invoke-ExeWait -FilePath $versionedExe -Arguments ('"' + $driverCopy + '" "' + $cfgPath + '"') -TimeoutMs 390000 -WorkingDirectory $work -ExtraEnv @{ ELECTRON_RUN_AS_NODE = '1' }
    $parsed = $null
    if (Test-Path -LiteralPath $resultPath) {
      $raw = [System.IO.File]::ReadAllText($resultPath, [System.Text.Encoding]::UTF8)
      $parsed = $raw | ConvertFrom-Json
    }
    return [ordered]@{
      exitCode = $r.exitCode
      timedOut = $r.timedOut
      driverOk = [bool]($parsed -and $parsed.ok -eq $true -and -not $r.timedOut)
      result = $parsed
    }
  }

  Write-Trace 'business step begin'
  $bizRun = & $runStep 'business'
  Write-Trace 'business step end'
  $bizObj = $bizRun.result
  $bizOk = [bool]($bizRun.driverOk -and $bizObj -and $bizObj.uiShellRendered -eq $true -and $bizObj.restartPersistencePassed -eq $true)

  Write-Trace 'restore step begin'
  $resRun = & $runStep 'restore'
  Write-Trace 'restore step end'
  $resObj = $resRun.result
  $resOk = [bool]($resRun.driverOk -and $resObj -and $resObj.passed -eq $true)

  Write-Trace 'offline step begin'
  $offRun = & $runStep 'offline'
  Write-Trace 'offline step end'
  $offObj = $offRun.result
  $offOk = [bool]($offRun.driverOk -and $offObj -and $offObj.passed -eq $true -and $offObj.nonLoopbackEstablishedTotal -eq 0 -and $offObj.nonLoopbackListeningTotal -eq 0)

  # 7. Uninstall and verify SQLite database preserved byte-for-byte (unless -KeepInstalled).
  if (-not $KeepInstalled) {
    Kill-InstallProcesses -InstallDir $installDir
    Start-Sleep -Seconds 1
    $settingsPath = Join-Path $userDataDir 'app-settings.json'
    $curWs = $null
    if (Test-Path -LiteralPath $settingsPath) {
      $curWs = (Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json).currentWorkspaceId
    }
    $dbFile = $(if ($curWs) { Join-Path $userDataDir ("workspaces\" + $curWs + "\academic.sqlite") } else { $null })
    $dbExistsBefore = [bool]($dbFile -and (Test-Path -LiteralPath $dbFile))
    $dbShaBefore = $(if ($dbExistsBefore) { (Get-FileHash -LiteralPath $dbFile -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null })

    $u = Invoke-ExeWait -FilePath $updateExe -Arguments '--uninstall' -TimeoutMs 90000 -WorkingDirectory $installDir
    Kill-InstallProcesses -InstallDir $installDir
    Start-Sleep -Seconds 4

    $userDataPreserved = Test-Path -LiteralPath $userDataDir
    $dbPreserved = [bool]($dbFile -and (Test-Path -LiteralPath $dbFile))
    $dbShaAfter = $(if ($dbPreserved) { (Get-FileHash -LiteralPath $dbFile -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null })
    $dbUnchanged = [bool]($dbShaBefore -and $dbShaAfter -and $dbShaBefore -eq $dbShaAfter)
    $rootStubGone = -not (Test-Path -LiteralPath $rootStub)
    $uOk = [bool]($u.exitCode -eq 0 -and -not $u.timedOut -and $userDataPreserved -and $dbPreserved -and $dbUnchanged -and $rootStubGone)
    $uninstallDetail = [ordered]@{
      ran = $true
      skipped = $false
      exitCode = $u.exitCode
      timedOut = $u.timedOut
      userDataDirectoryPreserved = [bool]$userDataPreserved
      databaseFilePreserved = [bool]$dbPreserved
      databaseSha256BeforeUninstall = $dbShaBefore
      databaseSha256AfterUninstall = $dbShaAfter
      databaseByteIdenticalAfterUninstall = $dbUnchanged
      rootStubRemoved = [bool]$rootStubGone
      ok = $uOk
      note = 'Database verified byte-identical (SHA-256) after Update.exe --uninstall; no external Node or sqlite3 package needed on clean machine.'
    }
  } else {
    Kill-InstallProcesses -InstallDir $installDir
    $uninstallDetail = [ordered]@{ ran = $false; skipped = $true; ok = $true; note = '-KeepInstalled specified; app left installed on target machine for manual use.' }
  }
} catch {
  Write-Trace ('CAUGHT ERROR: ' + [string]$_.Exception.Message + ' at ' + [string]$_.InvocationInfo.ScriptLineNumber)
  $installDetail.error = [string]$_.Exception.Message
  $installDetail.ok = $false
  try { Kill-InstallProcesses -InstallDir $installDir } catch { }
  $bizOk = $false
  $resOk = $false
  $offOk = $false
}

if (-not $bizOk) { $bizOk = $false }
if (-not $resOk) { $resOk = $false }
if (-not $offOk) { $offOk = $false }
$installOkFinal = [bool]($installDetail.ok -eq $true)

$success = [bool](
  $installOkFinal -and $bizOk -and $resOk -and $offOk -and
  ($uninstallDetail.ok -eq $true) -and $shaMatchesExpected
)

$report = [ordered]@{
  reportKind = $(if ($cleanEnv) { 'clean-vm-acceptance' } else { 'dev-machine-selftest' })
  tool = 'studytrack-clean-machine-check'
  toolVersion = '1.0.0'
  probeOnly = $false
  startedAt = $scriptStartedAt
  finishedAt = [DateTime]::UtcNow.ToString('o')
  generatedAt = [DateTime]::UtcNow.ToString('o')
  os = [string]$probe.osCaption
  osVersion = [string]$probe.osVersion
  arch = [string]$probe.osArchitecture
  machineGuidSha256 = $probe.machineGuidSha256
  cleanEnvironment = $cleanEnv
  cleanVmEligible = $cleanEnv
  cleanEnvironmentFormula = $probe.cleanEnvironmentFormula
  environmentProbe = $probe
  artifactPath = $resolvedSetup
  artifactSha256 = $setupSha
  artifactSizeBytes = $setupSize
  expectedSha256 = $(if ($ExpectedSha256) { $ExpectedSha256 } else { $null })
  setupShaMatchesExpected = [bool]$shaMatchesExpected
  testedVersion = $testedVersion
  installDir = $installDir
  userDataIsolated = $true
  checks = [ordered]@{
    install = $installOkFinal
    business = [bool]$bizOk
    offline = [bool]$offOk
    restore = [bool]$resOk
  }
  details = [ordered]@{
    install = $installDetail
    business = $bizObj
    restore = $resObj
    offline = $offObj
    uninstall = $uninstallDetail
  }
  success = $success
  antiPollution = [ordered]@{
    refusedCleanVmFileName = [bool]$refusedOut
    refusedRequestedOutPath = $(if ($refusedOut) { $originalRequestedOut } else { $null })
    rule = 'clean-vm-report.json is written only when machine probe proves cleanEnvironment=true. Dev machine runs write clean-environment-selftest-report.json which never satisfies cleanVmTested.'
  }
  note = $(if ($cleanEnv) {
    'Executed on a machine probed as clean (no dev toolchain commands/dirs/registry entries/Playwright caches). Copy this JSON to docs/execution/evidence/installer/clean-vm-report.json in the repo and run npm run release:manifest to re-evaluate gates.'
  } else {
    'SELF-TEST ON A DEVELOPMENT MACHINE: functional checks may pass (success=true) but cleanEnvironment=false. This report is intentionally NOT eligible for cleanVmTested and clean-vm-report.json was not written.'
  })
}

Write-Utf8Json -Path $Out -Object $report

Write-Host '================================================================'
Write-Host ("Report written: " + $Out)
Write-Host ("reportKind=" + $report.reportKind + " cleanEnvironment=" + $cleanEnv + " success=" + $success)
Write-Host ("checks: install=" + $report.checks.install + " business=" + $report.checks.business + " offline=" + $report.checks.offline + " restore=" + $report.checks.restore)
if (-not $cleanEnv) {
  Write-Host 'NOTICE: This machine HAS development tools installed. Report is a dev-machine self-test ONLY and CANNOT satisfy cleanVmTested / AT-01 clean OS requirement.'
}
Write-Host '================================================================'

if ($refusedOut) { exit 4 }
if ($success) { exit 0 }
exit 1
