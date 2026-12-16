# dsh-whale-overlay - uninstall/restart helper
#
# Rules for this file:
#  1. ASCII only. Windows PowerShell 5.1 reads .ps1 as ANSI (GBK) unless the
#     file carries a UTF-8 BOM; non-ASCII text here would break parsing.
#  2. Do not assume where the script was started from. The project folder is
#     located by searching (see Resolve-ProjectRoot below).
#
# Usage:
#   pwsh -File uninstall-and-restart.ps1 [-DshRoot <dir>] [-NoRestart] [-NoPause]
#   (or double-click uninstall-and-restart.cmd)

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
  $LogFile = Join-Path $ProjectRoot 'uninstall-log.txt'
} elseif ($PSScriptRoot) {
  $LogFile = Join-Path $PSScriptRoot 'uninstall-log.txt'
} else {
  $LogFile = Join-Path $env:TEMP 'dsh-whale-overlay-uninstall-log.txt'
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

try {
  Say ''
  Say '=========================================================='
  Say '  dsh-whale-overlay : undo (whale goes back into the app)'
  Say '=========================================================='

  # ---- 1. locate files ----
  Step '1/4  Locating files'
  Say "    script dir   : $PSScriptRoot"
  Say "    started from : $($PWD.Path)"
  if ($ProjectRoot) {
    Say "    project dir  : $ProjectRoot"
  } else {
    Say '    project dir  : NOT FOUND'
  }

  if (-not $ProjectRoot) {
    Warn 'Could not find the dsh-whale-overlay folder.'
    Warn 'Make sure tools\patch.mjs exists next to this script.'
    Pause-End; exit 1
  }

  $DshRootDir = Resolve-DshRoot
  if (-not $DshRootDir) {
    Warn 'Could not find the DSH desktop install folder (the one with DeepSeek Harness.exe and resources\app.asar).'
    Warn 'Re-run with an explicit path:'
    Warn '  powershell -NoProfile -ExecutionPolicy Bypass -File uninstall-and-restart.ps1 -DshRoot "C:\path\to\DSH"'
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

  # ---- 2. quit DSH ----
  Step '2/4  Closing the running DSH'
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

  # ---- 3. uninstall ----
  Step '3/4  Removing the patch'
  & $node --experimental-vm-modules $PatchScript uninstall
  if ($LASTEXITCODE -ne 0) {
    Warn 'Uninstall failed. The full backup is still at backup\app.asar.orig'
    Warn "log = $LogFile"
    Pause-End; exit 1
  }
  Good 'patch removed'

  # ---- 4. restart DSH ----
  if ($NoRestart) {
    Step '4/4  -NoRestart given, DSH was not started'
    Say ''
    Say '  Start DSH (DeepSeek Harness.exe) yourself.'
  } else {
    Step '4/4  Starting DSH'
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
      Say '  No problem: the patch is already removed.'
      Say '  Just start DSH (DeepSeek Harness.exe) yourself.'
    }
  }

  Say ''
  Say '  DONE. The whale is back inside the DSH window.'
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
