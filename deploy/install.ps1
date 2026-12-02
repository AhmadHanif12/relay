# Relay installer for Windows 10/11. Installs what's missing (Git, Node.js, Tailscale, Claude Code),
# downloads Relay, runs it as a "Relay" scheduled task and puts it on your tailnet. Relay then keeps itself up to date.
#
#   irm https://github.com/AhmadHanif12/relay/releases/latest/download/install.ps1 | iex
#   powershell -ExecutionPolicy Bypass -File deploy\install.ps1      (from a checkout)
#
# Options (env vars): RELAY_REF (release tag, e.g. v0.1.37; default newest release), PORT, CLAUDE_BIN,
#                     RELAY_UNINSTALL=1 (remove the task and the tailscale serve mappings),
#                     RELAY_MOD=yes|no (add the Relay mod to Claude Code without asking).
# Run it as your normal user. Only registering the start-at-boot task asks for administrator rights (one prompt).

# Everything runs inside a script block so `irm | iex` doesn't leak variables or preferences into the
# user's session, and errors print a message instead of closing their window.
& {
$ErrorActionPreference = 'Stop'

function Say($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Note($m) { Write-Host "    $m" }
function Die($m) { throw $m }
function Has($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }

$TsExe = 'C:\Program Files\Tailscale\tailscale.exe'
$Data = Join-Path $HOME '.local\share\relay'
$PortFile = Join-Path $Data 'port'
$PreviewPortFile = Join-Path $Data 'preview-port'
$Claude = if ($env:CLAUDE_BIN) { $env:CLAUDE_BIN } else { Join-Path $HOME '.local\bin\claude.exe' }
$Releases = 'https://github.com/AhmadHanif12/relay/releases'
$Elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# Pick up tools installed by winget in this same window.
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') +
    ";C:\Program Files\Tailscale;$(Split-Path $Claude)"
}

function Winget-Install($id, $name) {
  Note "Installing $name (a Windows permission prompt may appear; click Yes)..."
  winget install --id $id -e --source winget --silent --accept-package-agreements --accept-source-agreements
  # Exit codes vary (already installed, reboot needed...); callers check the tool itself instead.
  Refresh-Path
}

# Runs a native command without PowerShell 5.1 turning its stderr into a terminating error.
function Quiet([scriptblock]$cmd) { $ErrorActionPreference = 'Continue'; & $cmd 2>$null }

function Ts-State {
  try { (Quiet { & $TsExe status --json } | Out-String | ConvertFrom-Json).BackendState } catch { '' }
}

# Stop the running Relay (our own task and node process) so files can be replaced/removed.
function Stop-Relay {
  if (Get-ScheduledTask -TaskName Relay -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName Relay -ErrorAction SilentlyContinue }
  # ponytail: matches any node running "server\dist\index.js" (before 0.1.37) or Relay's launcher; only Relay runs those.
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server\dist\index.js*' -or $_.CommandLine -like '*relay\launcher.mjs*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
}

# Updating stops Relay (Windows locks its files while it runs), which would end replies, workflows and background
# agents in progress. Relay 0.1.34+ reports what is running in state.json; wait until that is nothing.
function Wait-Idle {
  $f = Join-Path $Data 'state.json'
  $shown = $false
  while ($true) {
    try { $st = Get-Content $f -Raw -ErrorAction Stop | ConvertFrom-Json } catch { return }
    $fresh = ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $st.at) -lt 60000
    if (-not $st.busy -or -not $fresh -or -not (Get-Process -Id $st.pid -ErrorAction SilentlyContinue)) { return }
    if (-not $shown) {
      Note "Relay is running $($st.busy) session(s). Waiting for them to finish so nothing is interrupted."
      Note 'Leave this window open (Ctrl+C cancels the update).'
      $shown = $true
    }
    Start-Sleep -Seconds 15
  }
}

# The tailnet HTTPS port `tailscale serve` maps to $target; with -Free, else the first free one of 8443..8450.
function Serve-Port($target, [switch]$Free) {
  $st = $null
  try { $st = Quiet { & $TsExe serve status --json } | Out-String | ConvertFrom-Json } catch { }
  if ($st -and $st.Web) {
    foreach ($w in $st.Web.PSObject.Properties) {
      foreach ($h in $w.Value.Handlers.PSObject.Properties) { if ($h.Value.Proxy -eq $target) { return [int](($w.Name -split ':')[-1]) } }
    }
  }
  if ($Free) { foreach ($n in 8443..8450) { if (-not ($st -and $st.TCP -and $st.TCP.PSObject.Properties[[string]$n])) { return $n } } }
  $null
}

function Port-Free($p) {
  # Check both loopback and any-address: on Windows a 127.0.0.1 bind can succeed next to a 0.0.0.0 listener.
  foreach ($ip in @([Net.IPAddress]::Loopback, [Net.IPAddress]::Any)) {
    $l = New-Object Net.Sockets.TcpListener($ip, $p)
    try { $l.Start() } catch { return $false } finally { $l.Stop() }
  }
  $true
}

try {
  Refresh-Path

  if ($env:RELAY_UNINSTALL -eq '1') {
    Say 'Uninstalling Relay'
    Stop-Relay
    if (Get-ScheduledTask -TaskName Relay -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName Relay -Confirm:$false }
    if (Test-Path $TsExe) {
      Quiet { & $TsExe serve --https=443 off } | Out-Null
      if (Test-Path $PreviewPortFile) {
        $hp = Serve-Port "http://127.0.0.1:$((Get-Content $PreviewPortFile -Raw).Trim())"
        if ($hp) { Quiet { & $TsExe serve --https=$hp off } | Out-Null }
      }
    }
    Note 'Removed the "Relay" scheduled task and the tailscale serve mapping.'
    Note "Left in place (delete by hand if you want): $Data"
    return
  }

  # ---------------------------------------------------------------------------------------------
  Say 'Step 1/7: Git and Node.js'
  if (-not (Has winget)) {
    Die 'winget is missing. Open the Microsoft Store, install "App Installer", then run this installer again.'
  }
  if (-not (Has git)) { Winget-Install 'Git.Git' 'Git' }
  if (-not (Has git)) { Die 'Git did not install. Close this window, open a new PowerShell and run the installer again.' }

  $nodeMajor = 0
  if (Has node) { $nodeMajor = [int]((node -v).TrimStart('v').Split('.')[0]) }
  # 22.13+: Relay uses Node's built-in SQLite.
  function Node-Ok { if (-not (Has node)) { return $false }; $v = [version](node -v).TrimStart('v'); $v -ge [version]'22.13.0' }
  if (-not (Node-Ok)) {
    Winget-Install 'OpenJS.NodeJS.LTS' 'Node.js LTS'
    if ($nodeMajor -gt 0) { winget upgrade --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements; Refresh-Path }
    if (-not (Has node)) { Die 'Node.js did not install. Close this window, open a new PowerShell and run the installer again.' }
    if (-not (Node-Ok)) { Die "Relay needs Node.js 22.13 or newer but found $(node -v). Uninstall the old Node.js in Settings > Apps, then run this again." }
  }
  $Node = (Get-Command node).Source

  # Claude Code on Windows runs its tools through Git Bash.
  $GitExe = (Get-Command git).Source
  $GitRoot = Split-Path (Split-Path $GitExe)   # ...\Git\cmd\git.exe -> ...\Git
  $Bash = Join-Path $GitRoot 'bin\bash.exe'
  if (-not (Test-Path $Bash)) { $Bash = 'C:\Program Files\Git\bin\bash.exe' }
  if (-not (Test-Path $Bash)) { Die "Could not find Git Bash (bash.exe) next to $GitExe. Reinstall Git for Windows: winget install Git.Git" }
  $env:CLAUDE_CODE_GIT_BASH_PATH = $Bash
  Note "Git: $GitExe"
  Note "Node.js: $Node ($(node -v))"

  # ---------------------------------------------------------------------------------------------
  Say 'Step 2/7: Tailscale'
  if (-not (Test-Path $TsExe)) { Winget-Install 'Tailscale.Tailscale' 'Tailscale' }
  if (-not (Test-Path $TsExe)) { Die 'Tailscale did not install. Install it from https://tailscale.com/download/windows and run this again.' }

  if ((Ts-State) -ne 'Running') {
    Note 'Log in to Tailscale. A browser window should open; if not, open the link printed below.'
    Note 'Use the same Tailscale account as on your phone.'
    # --unattended keeps Tailscale connected when you're logged out, so Relay works right after a reboot.
    if ($Elevated) { & $TsExe up --unattended } else { & $TsExe up }
    $deadline = (Get-Date).AddMinutes(10)
    while ((Ts-State) -ne 'Running') {
      if ((Get-Date) -gt $deadline) { Die 'Tailscale is still not logged in. Open Tailscale from the Start menu, log in, then run this again.' }
      Start-Sleep -Seconds 3
    }
  } elseif ($Elevated) {
    Quiet { & $TsExe set --unattended } | Out-Null
  }
  Note 'Tailscale is connected.'

  # ---------------------------------------------------------------------------------------------
  Say 'Step 3/7: Claude Code'
  if (-not (Test-Path $Claude)) {
    Note 'Installing Claude Code...'
    # Separate process: the official installer may call `exit`, which would end this script too.
    powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = 'Tls12'; irm https://claude.ai/install.ps1 | iex"
    if (-not (Test-Path $Claude)) { Die "Claude Code did not install (expected $Claude). Try by hand: irm https://claude.ai/install.ps1 | iex" }
  }
  # `claude auth status` is the source of truth: catches missing, expired and revoked logins.
  function ClaudeLoggedIn {
    $out = Quiet { & $Claude auth status }
    try { return [bool](($out | Out-String | ConvertFrom-Json).loggedIn) } catch { return $false }
  }
  Note 'Checking that Claude Code is logged in...'
  $tries = 0
  while (-not (ClaudeLoggedIn)) {
    $tries++
    if ($tries -gt 3) { Die 'Claude Code is not logged in. Open PowerShell, run: claude auth login   then run this installer again.' }
    Write-Host ''
    Write-Host '    Claude Code is not logged in.' -ForegroundColor Yellow
    Write-Host '    A new window will open and your browser will ask you to log in with your Claude account.' -ForegroundColor Yellow
    Write-Host '    When it says you are logged in, that window closes and setup continues.' -ForegroundColor Yellow
    Read-Host '    Press Enter to start the login' | Out-Null
    Start-Process -FilePath $Claude -ArgumentList 'auth', 'login' -Wait
  }
  Note 'Claude Code is logged in.'
  Note "Claude Code: $Claude"

  # The Relay mod for Claude Code (mod/relay-bridge): a message sent from the phone to a session that's open on this
  # computer, in a terminal or the desktop app, runs in that session. Optional; once added, a re-run updates it.
  Push-Location $HOME
  try {
    $want = $env:RELAY_MOD
    if ((Quiet { & $Claude plugin list }) -match 'relay-bridge@relay') { $want = 'yes' }
    elseif (-not $want) {
      Note 'Optional: the Relay mod for Claude Code. With it, a message you send from your phone to a session'
      Note "that's open on this computer (in a terminal or the Claude desktop app) runs right there, live on both."
      $a = Read-Host '    Add the Relay mod to Claude Code? [Y/n]'
      $want = if ($a -match '^[nN]') { 'no' } else { 'yes' }
    }
    if ($want -ne 'yes') { Note 'Skipped the Relay mod. Add it later by running this installer again.' }
    else {
      $ok = $true
      foreach ($argv in @(@('marketplace', 'add', 'AhmadHanif12/relay'), @('marketplace', 'update', 'relay'),
                         @('install', 'relay-bridge@relay', '--scope', 'user'), @('update', 'relay-bridge@relay', '--scope', 'user'))) {
        if ($ok) { Quiet { & $Claude plugin @argv } | Out-Null; $ok = $LASTEXITCODE -eq 0 }
      }
      if ($ok) { Note 'The Relay mod is on in Claude Code (sessions started from now on load it).' }
      else { Write-Host "    ! Couldn't add the Relay mod. To add it by hand:  claude plugin install relay-bridge --marketplace AhmadHanif12/relay" -ForegroundColor Yellow }
    }
  } finally { Pop-Location }

  # ---------------------------------------------------------------------------------------------
  Say 'Step 4/7: Download Relay'
  # A ready-to-run release (no build step). Each version gets its own folder; launcher.mjs starts the one named in
  # current.json, and Relay updates itself the same way (see server/src/update.ts).
  $url = if ($env:RELAY_REF) { "$Releases/download/$($env:RELAY_REF)/relay-server.tgz" } else { "$Releases/latest/download/relay-server.tgz" }
  $Versions = Join-Path $Data 'versions'
  $tmp = Join-Path $Versions ".download-$PID"
  New-Item -ItemType Directory -Force $tmp | Out-Null
  try { Invoke-WebRequest -UseBasicParsing $url -OutFile (Join-Path $tmp 'relay-server.tgz') } catch { Die "Could not download Relay ($url). Check your internet connection." }
  & (Join-Path $env:SystemRoot 'System32\tar.exe') -xzf (Join-Path $tmp 'relay-server.tgz') -C $tmp
  if ($LASTEXITCODE) { Die 'The Relay download is damaged. Run this again.' }
  $V = (Get-Content (Join-Path $tmp 'relay-server\version.json') -Raw | ConvertFrom-Json).version
  $dest = Join-Path $Versions $V
  if (-not (Test-Path (Join-Path $dest 'server.mjs'))) { Remove-Item -Recurse -Force $dest -ErrorAction SilentlyContinue; Move-Item (Join-Path $tmp 'relay-server') $dest }
  Remove-Item -Recurse -Force $tmp
  Copy-Item -Force (Join-Path $dest 'launcher.mjs') (Join-Path $Data 'launcher.mjs')
  node -e @'
const fs = require('fs'), [f, v] = process.argv.slice(1);
let c = {}; try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
if (c.version !== v) c = { ...c, previous: c.version, version: v, tries: 0, bad: (c.bad || []).filter((b) => b !== v) };
fs.writeFileSync(f, JSON.stringify(c, null, 2));
'@ (Join-Path $Data 'current.json') $V
  Note "Relay version: $V"
  if (Test-Path (Join-Path $HOME 'relay\.git')) { Note "The old Relay folder $HOME\relay is no longer used; you can delete it." }
  Wait-Idle
  Stop-Relay

  # ---------------------------------------------------------------------------------------------
  Say 'Step 5/7: Choosing a port'
  New-Item -ItemType Directory -Force $Data | Out-Null
  if ($env:PORT) { $Port = [int]$env:PORT }
  elseif (Test-Path $PortFile) { $Port = [int](Get-Content $PortFile -Raw).Trim() }   # keep the port from last install
  else {
    $Port = 8787
    while (-not (Port-Free $Port)) { $Port++ }
  }
  Set-Content -Encoding ASCII $PortFile $Port
  Note "Relay will listen on 127.0.0.1:$Port"
  # Previews of dev servers get a listener of their own on the next free port.
  if (Test-Path $PreviewPortFile) { $PreviewPort = [int](Get-Content $PreviewPortFile -Raw).Trim() }
  else {
    $PreviewPort = $Port + 1
    while (-not (Port-Free $PreviewPort)) { $PreviewPort++ }
  }
  Set-Content -Encoding ASCII $PreviewPortFile $PreviewPort

  # ---------------------------------------------------------------------------------------------
  Say 'Step 6/7: Registering the "Relay" background task'
  # Restart loop lives in cmd: Task Scheduler's own restart only covers launch failures, not crashes.
  # ponytail: ASCII file; a non-ASCII user folder name would break it. Switch to OEM encoding if that bites.
  $Run = Join-Path $Data 'run.cmd'
  @"
@echo off
cd /d "$Data"
set NODE_ENV=production
set RELAY_SUPERVISED=1
set PORT=$Port
set RELAY_PREVIEW_PORT=$PreviewPort
set CLAUDE_BIN=$Claude
set CLAUDE_CODE_GIT_BASH_PATH=$Bash
set PATH=$(Split-Path $Claude);$(Split-Path $Node);$(Split-Path $GitExe);C:\Program Files\Tailscale;%PATH%
:loop
"$Node" "$Data\launcher.mjs" >> "$Data\relay.log" 2>&1
ping -n 4 127.0.0.1 > nul
goto loop
"@ | Set-Content -Encoding ASCII $Run

  $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$Run`""
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  $user = "$env:USERDOMAIN\$env:USERNAME"
  # S4U = run as this user at boot whether or not they're logged in, no stored password. Registering it needs admin,
  # so only that one command is elevated (a single prompt); everything else runs as you. Declined -> "at logon".
  $boot = "`$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c `"$Run`"'; " +
    "`$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable; " +
    "`$p = New-ScheduledTaskPrincipal -UserId '$user' -LogonType S4U -RunLevel Limited; " +
    "Register-ScheduledTask -TaskName Relay -Action `$a -Trigger (New-ScheduledTaskTrigger -AtStartup) -Settings `$s -Principal `$p -Force | Out-Null"
  try {
    if ($Elevated) { Invoke-Expression $boot }
    else {
      Note 'Windows will ask for administrator permission once, so Relay can start when the PC boots. Click Yes.'
      $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("`$ErrorActionPreference='Stop'; $boot"))
      $proc = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-EncodedCommand', $enc
      if ($proc.ExitCode) { throw 'not registered' }
    }
    if (-not (Get-ScheduledTask -TaskName Relay -ErrorAction SilentlyContinue)) { throw 'not registered' }
    Note 'Relay will start automatically when this PC boots.'
  } catch {
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName Relay -Action $action -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Settings $settings -Principal $principal -Force | Out-Null
    Note 'Relay will start when you log in to Windows. (Run this installer as administrator to start it at boot instead.)'
  }
  Start-ScheduledTask -TaskName Relay

  # ---------------------------------------------------------------------------------------------
  Say 'Step 7/7: Putting Relay on your tailnet'
  for ($try = 1; $true; $try++) {
    # If Serve/HTTPS isn't enabled for the tailnet, this prints an admin link to enable it.
    & $TsExe serve --bg $Port
    if (-not $LASTEXITCODE) { break }
    if ($try -ge 3) { Die "tailscale serve failed. Enable Serve and HTTPS in the Tailscale admin console, then run this again." }
    Write-Host '    Tailscale needs Serve (and HTTPS certificates) enabled for your tailnet.' -ForegroundColor Yellow
    Write-Host '    Open the link printed above, click Enable, then come back here.' -ForegroundColor Yellow
    Read-Host '    Press Enter to try again'
  }

  # Previews: one fixed tailnet HTTPS port (8443, or the next free up to 8450) for Relay's preview listener. Optional.
  $PreviewTarget = "http://127.0.0.1:$PreviewPort"
  $hp = Serve-Port $PreviewTarget -Free
  if (-not $hp) { Write-Host '    Previews stay off: no free Tailscale Serve port in 8443-8450.' -ForegroundColor Yellow }
  else {
    Quiet { & $TsExe serve --bg --https=$hp $PreviewTarget } | Out-Null
    if ($LASTEXITCODE) { Write-Host "    Previews stay off. To turn them on later: tailscale serve --bg --https=$hp $PreviewTarget" -ForegroundColor Yellow }
    else { Note "Previews of your dev servers are on port $hp (only you, only on your tailnet)." }
  }

  $up = $false
  foreach ($i in 1..60) {
    try { Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/" -TimeoutSec 2 | Out-Null; $up = $true; break } catch {
      if ($_.Exception.Response) { $up = $true; break }   # 403 = up (local requests carry no tailnet identity)
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $up) {
    Write-Host "    Relay did not answer on port $Port yet. Last lines of $Data\relay.log:" -ForegroundColor Yellow
    if (Test-Path "$Data\relay.log") { Get-Content "$Data\relay.log" -Tail 15 | ForEach-Object { Write-Host "      $_" } }
  }

  $Url = 'https://' + (Quiet { & $TsExe status --json } | Out-String | ConvertFrom-Json).Self.DNSName.TrimEnd('.')
  $lines = @(
    'Relay is installed.',
    '',
    "Machine URL:  $Url",
    'Android app:  https://github.com/AhmadHanif12/relay/releases/latest/download/relay.apk',
    'In the app:   Machines > Add machine > paste the Machine URL',
    '',
    "Logs:         $Data\relay.log",
    'Restart:      Stop-ScheduledTask Relay; Start-ScheduledTask Relay',
    'Updates:      install themselves (or run this installer again)'
  )
  $w = ($lines | Measure-Object -Property Length -Maximum).Maximum + 2
  Write-Host ''
  Write-Host ('+' + ('-' * $w) + '+') -ForegroundColor Green
  foreach ($l in $lines) { Write-Host ('| ' + $l.PadRight($w - 1) + '|') -ForegroundColor Green }
  Write-Host ('+' + ('-' * $w) + '+') -ForegroundColor Green
} catch {
  Write-Host ''
  Write-Host "Relay install stopped: $($_.Exception.Message)" -ForegroundColor Red
  # Non-zero exit for `-File` runs; under `irm | iex` this would close the user's window, so don't.
  if ($PSCommandPath) { exit 1 }
}
}
