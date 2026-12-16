# dsh-whale-overlay - install/restart helper
#
# Rules for this file:
#  1. ASCII only. Windows PowerShell 5.1 reads .ps1 as ANSI (GBK) unless the
#     file carries a UTF-8 BOM; non-ASCII text here would break parsing.
#  2. Do not assume where the script was started from. The project folder is
#     located by searching (see Resolve-ProjectRoot below).
#
# Usage:
#   pwsh -File install-and-restart.ps1 [-DshRoot <dir>] [-NoRestart] [-NoPause]
#   (or double-click install-and-restart.cmd)

[CmdletBinding()]
param(
  [switch]$NoRestart,
  [switch]$NoPause,
  [string]$DshRoot = ''
)

Set-StrictMode -Off
$ErrorActionPreference = 'Stop'

# ---- locate the project folder ----------------------------------------------
function Test-ProjectRoot ([string]$dir) {
  if (-not $dir) { return $false }
  return (Test-Path (Join-Path $dir 'tools\patch.mjs')) -and (Test-Path (Join-Path $dir 'patch\overlay-bootstrap.mjs'))
}
function Resolve-ProjectRoot {
  $candidates = New-Object System.Collections.ArrayList
  $scriptDir = $PSScriptRoot
  if ($scriptDir) {
    [void]$candidates.Add($scriptDir)
    $parent = Split-Path -Parent $scriptDir
    if ($parent) { [void]$candidates.Add($parent) }
  }
  if ($PWD) { [void]$candidates.Add($PWD.Path) }
  foreach ($candidate in $candidates) {
    try { if (Test-ProjectRoot $candidate) { return (Resolve-Path $candidate).Path } } catch { }
  }
  return $null
}

# ---- locate the DSH desktop install folder (contains DeepSeek Harness.exe + resources\app.asar)
function Test-DshRoot ([string]$dir) {
  if (-not $dir) { return $false }
  return (Test-Path (Join-Path $dir 'resources\app.asar'))
}
function Resolve-DshRoot {
  $candidates = New-Object System.Collections.ArrayList
  if ($DshRoot) { [void]$candidates.Add($DshRoot) }
  if ($env:DSH_RESOURCES) {
    $fromEnv = Split-Path -Parent $env:DSH_RESOURCES
    if ($fromEnv) { [void]$candidates.Add($fromEnv) }
  }
  # Running DSH process (if any) reveals the real install folder, even through symlinks.
  try {
    $procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $_.Path -and ($_.ProcessName -like '*DeepSeek*' -or $_.ProcessName -like '*Harness*')
    })
    foreach ($p in $procs) {
      $dir = Split-Path -Parent $p.Path
      if ($dir) { [void]$candidates.Add($dir) }
    }
  } catch { }
  if ($env:LOCALAPPDATA) {
    [void]$candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'))
    [void]$candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\deepseek-harness'))
  }
  if ($env:ProgramFiles) {
    [void]$candidates.Add((Join-Path $env:ProgramFiles 'DeepSeek Harness'))
  }
  if (${env:ProgramFiles(x86)}) {
    [void]$candidates.Add((Join-Path ${env:ProgramFiles(x86)} 'DeepSeek Harness'))
  }
  [void]$candidates.Add('D:\AIbenti\DSH')
  [void]$candidates.Add('D:\AI\DeepSeekHarness')
  [void]$candidates.Add('D:\AI')
  [void]$candidates.Add('D:\DeepSeekHarness')
  [void]$candidates.Add('C:\DeepSeekHarness')
  foreach ($candidate in $candidates) {
    try { if (Test-DshRoot $candidate) { return (Resolve-Path $candidate).Path } } catch { }
  }
  return $null
}

function Find-Node ([string]$DshRootDir) {
  $candidates = New-Object System.Collections.ArrayList
  if ($env:ProgramFiles) { [void]$candidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe')) }
  if ($DshRootDir) { [void]$candidates.Add((Join-Path $DshRootDir 'resources\runtime\bin\node.exe')) }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  $found = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($found) { return $found.Source }
  return $null
}

$ProjectRoot = Resolve-ProjectRoot
if ($ProjectRoot) {
  $LogFile = Join-Path $ProjectRoot 'install-log.txt'
} elseif ($PSScriptRoot) {
  $LogFile = Join-Path $PSScriptRoot 'install-log.txt'
} else {
  $LogFile = Join-Path $env:TEMP 'dsh-whale-overlay-install-log.txt'
}
try { Start-Transcript -Path $LogFile -Force | Out-Null } catch { }

$PatchScript = if ($ProjectRoot) { Join-Path $ProjectRoot 'tools\patch.mjs' } else { $null }

function Say  ($t) { Write-Host $t }
function Step ($t) { Write-Host ''; Write-Host "==> $t" -ForegroundColor Cyan }
function Good ($t) { Write-Host "    OK  $t" -ForegroundColor Green }
function Warn ($t) { Write-Host "    !!  $t" -ForegroundColor Yellow }

function Pause-End {
  if ($NoPause) { return }
  Write-Host ''
  Write-Host 'Press Enter to close this window...'
  try { Read-Host | Out-Null } catch { }
}

$DshRootDir = $null
$Asar = $null

try {
  Say ''
  Say '=========================================================='
  Say '  dsh-whale-overlay : float the whale on top of the desktop'
  Say '=========================================================='

  # ---- 1. locate files ----
  Step '1/5  Locating files'
  Say "    script dir   : $PSScriptRoot"
  Say "    started from : $($PWD.Path)"
  if ($ProjectRoot) {
    Say "    project dir  : $ProjectRoot"
  } else {
    Say '    project dir  : NOT FOUND'
  }

  if (-not $ProjectRoot) {
    Warn 'Could not find the dsh-whale-overlay folder.'
    Warn 'Make sure these two files exist next to this script:'
    Warn '  tools\patch.mjs'
    Warn '  patch\overlay-bootstrap.mjs'
    Pause-End; exit 1
  }

  $DshRootDir = Resolve-DshRoot
  if (-not $DshRootDir) {
    Warn 'Could not find the DSH desktop install folder (the one with DeepSeek Harness.exe and resources\app.asar).'
    Warn 'Re-run with an explicit path:'
    Warn '  powershell -NoProfile -ExecutionPolicy Bypass -File install-and-restart.ps1 -DshRoot "C:\path\to\DSH"'
    Pause-End; exit 1
  }
  $env:DSH_RESOURCES = Join-Path $DshRootDir 'resources'
  $Asar = Join-Path $DshRootDir 'resources\app.asar'
  $DshExe = Join-Path $DshRootDir 'DeepSeek Harness.exe'
  Good "DSH root   = $DshRootDir"
  Good "app.asar   = $Asar"

  $node = Find-Node $DshRootDir
  if (-not $node) {
    Warn 'node.exe not found. Install Node.js 22+ or add it to PATH, then retry.'
    Pause-End; exit 1
  }
  Good "node = $node"
  Good "patch script = $PatchScript"

  # ---- 2. read-only precheck ----
  Step '2/5  Precheck (read-only, writes nothing)'
  & $node --experimental-vm-modules $PatchScript installed 2>$null
  $already = ($LASTEXITCODE -eq 0)
  if ($already) {
    Say '    patch is already installed in app.asar -> will re-apply in place (reinstall)'
  } else {
    & $node --experimental-vm-modules $PatchScript verify
    if ($LASTEXITCODE -ne 0) {
      Warn 'Precheck failed, so nothing was changed.'
      Warn "log = $LogFile"
      Pause-End; exit 1
    }
    Good 'precheck passed'
  }

  # ---- 3. quit DSH ----
  Step '3/5  Closing the running DSH'
  $procs = @(Get-Process -ErrorAction SilentlyContinue |
             Where-Object { $_.ProcessName -like '*DeepSeek*' -or $_.ProcessName -like '*Harness*' })
  if ($procs.Count -gt 0) {
    foreach ($p in $procs) { Warn "stopping $($p.ProcessName) (PID $($p.Id))" }
    $procs | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  } else {
    Good 'no running DSH process found'
  }

  # Some processes (e.g. a daemon holding a shared read handle) may block rename
  # while still allowing in-place writes; patch.mjs probes writability itself and
  # reports a clear error if app.asar is still locked. Just give the OS a moment.
  Start-Sleep -Milliseconds 800
  Good 'proceeding to write app.asar (writability is checked by patch.mjs)'

  # ---- 4. install / reinstall ----
  Step '4/5  Installing the patch'
  if ($already) {
    & $node --experimental-vm-modules $PatchScript reinstall
  } else {
    & $node --experimental-vm-modules $PatchScript install
    if ($LASTEXITCODE -ne 0) {
      Warn 'install did not apply; trying reinstall (patch already present?)'
      & $node --experimental-vm-modules $PatchScript reinstall
    }
  }
  if ($LASTEXITCODE -ne 0) {
    Warn 'Install failed. Run node tools\patch.mjs status for details.'
    Warn "log = $LogFile"
    Pause-End; exit 1
  }

  # ---- 4b. verify what actually landed in app.asar ----
  & $node --experimental-vm-modules $PatchScript installed
  if ($LASTEXITCODE -ne 0) {
    Warn 'Verification failed: the overlay patch is not visible inside app.asar.'
    Warn 'Do not start DSH yet - send the log file to the AI instead.'
    Warn "log = $LogFile"
    Pause-End; exit 1
  }
  Good 'verified: overlay patch is inside app.asar'

  # ---- 5. restart DSH ----
  if ($NoRestart) {
    Step '5/5  -NoRestart given, DSH was not started'
    Say ''
    Say '  Start DSH (DeepSeek Harness.exe) yourself to see the floating whale.'
  } else {
    Step '5/5  Starting DSH'
    $started = $false
    if (Test-Path $DshExe) {
      try {
        Start-Process -FilePath $DshExe -WorkingDirectory $DshRootDir -ErrorAction Stop
        $started = $true
      } catch {
        Warn "could not auto-start DSH: $($_.Exception.Message)"
      }
    } else {
      Warn "not found: $DshExe"
    }
    if ($started) {
      Good "started $DshExe"
    } else {
      Say ''
      Say '  No problem: the patch is already installed.'
      Say '  Just start DSH (DeepSeek Harness.exe) yourself.'
    }
  }

  Say ''
  Say '----------------------------------------------------------'
  Say '  DONE. Look for the whale floating on top of the desktop.'
  Say ''
  Say '  To undo: double-click uninstall-and-restart.cmd'
  Say '----------------------------------------------------------'
  Say ''
  Pause-End
  exit 0
}
catch {
  Write-Host ''
  Warn "UNEXPECTED ERROR: $($_.Exception.Message)"
  Warn "line $($_.InvocationInfo.ScriptLineNumber): $($_.InvocationInfo.Line)"
  Warn "log = $LogFile"
  Pause-End
  exit 1
}
finally {
  try { Stop-Transcript | Out-Null } catch { }
}
