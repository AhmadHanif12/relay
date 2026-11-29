# Install Relay on native Windows: build, run as a Scheduled Task at boot, expose on the tailnet.
# Usage (from a checkout, e.g. over `ssh you@windows-box`):
#   powershell -ExecutionPolicy Bypass -File deploy\install.ps1
# Env: RELAY_DIR (clone target if not run from a checkout), RELAY_REPO, PORT, CLAUDE_BIN.
$ErrorActionPreference = 'Stop'
$Repo = if ($env:RELAY_REPO) { $env:RELAY_REPO } else { 'https://github.com/AhmadHanif12/relay.git' }
$Dir = if ($env:RELAY_DIR) { $env:RELAY_DIR } else { Split-Path -Parent $PSScriptRoot }
$Port = if ($env:PORT) { $env:PORT } else { '8787' }

function Say($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Die($m) { Write-Host "error: $m" -ForegroundColor Red; exit 1 }
function Has($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }

if (-not (Has node)) { Die 'need Node.js 20+ (winget install OpenJS.NodeJS.LTS)' }
if ([int](node -p 'process.versions.node.split(".")[0]') -lt 20) { Die "need Node.js 20+, have $(node -v)" }
if (-not (Has git)) { Die 'need Git for Windows; Claude Code uses its bash (winget install Git.Git)' }
if (-not (Has tailscale)) { Die 'need Tailscale installed and logged in (winget install Tailscale.Tailscale)' }
tailscale status *> $null; if ($LASTEXITCODE) { Die 'tailscale is not up; open Tailscale and log in' }
$Claude = if ($env:CLAUDE_BIN) { $env:CLAUDE_BIN } else { Join-Path $HOME '.local\bin\claude.exe' }
if (-not (Test-Path $Claude)) { Die "need Claude Code at $Claude, logged in (irm https://claude.ai/install.ps1 | iex, then run claude once)" }

if (-not (Test-Path (Join-Path $Dir 'package.json'))) {
  Say "Cloning $Repo into $Dir"
  if (Has gh) { gh repo clone $Repo $Dir } else { git clone $Repo $Dir }
  if ($LASTEXITCODE) { Die 'clone failed' }
}
Set-Location $Dir

Say 'Installing and building (server + web)'
npm ci --no-audit --no-fund; if ($LASTEXITCODE) { Die 'npm ci failed (better-sqlite3 may need: winget install Microsoft.VisualStudio.2022.BuildTools)' }
npm run build; if ($LASTEXITCODE) { Die 'build failed' }

Say 'Installing scheduled task "Relay" (starts at boot, no login needed)'
$Data = Join-Path $HOME '.local\share\relay'
New-Item -ItemType Directory -Force $Data | Out-Null
$Node = (Get-Command node).Source
# Restart loop lives in cmd: Task Scheduler's own restart only covers launch failures, not crashes.
$Run = Join-Path $Data 'run.cmd'
@"
@echo off
cd /d "$Dir"
set NODE_ENV=production
set PORT=$Port
set CLAUDE_BIN=$Claude
set PATH=$(Split-Path $Claude);$(Split-Path $Node);%PATH%
:loop
"$Node" server\dist\index.js >> "$Data\relay.log" 2>&1
ping -n 4 127.0.0.1 > nul
goto loop
"@ | Set-Content -Encoding ASCII $Run

$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$Run`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$user = "$env:USERDOMAIN\$env:USERNAME"
# S4U = run as this user whether or not they're logged in, no stored password. Needs an elevated shell;
# fall back to "at logon" (runs only while the user is logged in) if we can't get it.
try {
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
  Register-ScheduledTask -TaskName Relay -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
} catch {
  Write-Host "note: couldn't register a boot task ($($_.Exception.Message)); using at-logon instead. Re-run from an elevated shell for boot start."
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName Relay -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
}
Stop-ScheduledTask -TaskName Relay -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName Relay

Say 'Exposing on the tailnet'
tailscale serve --bg $Port
if ($LASTEXITCODE) { Write-Host "Tailscale may ask you to enable Serve in the admin console; then run: tailscale serve --bg $Port" }

foreach ($i in 1..30) {
  try { Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/" -TimeoutSec 2 | Out-Null; break } catch {
    if ($_.Exception.Response) { break } # 403 = up (no tailnet header locally)
    Start-Sleep -Milliseconds 500
  }
}
$Url = 'https://' + ((tailscale status --json | ConvertFrom-Json).Self.DNSName.TrimEnd('.'))
Say "Relay is up: $Url"
Write-Host "In the Relay app: Machines > Add machine > paste $Url"
Write-Host "Logs: $Data\relay.log   Restart: Stop-ScheduledTask Relay; Start-ScheduledTask Relay"
