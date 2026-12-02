# Relay

Relay lets you use Claude Code on your computers from your phone. You start, watch and reply to
Claude Code sessions from an Android app (or a web app on any phone), while the work runs on your
own computer.

Each computer runs a small Relay server. Your phone reaches it privately through
[Tailscale](https://tailscale.com), a free app that links your devices into a private network.
Nothing is exposed to the public internet, and only your own Tailscale account is let in.

**What you need**

- A Claude subscription, so you can log in to Claude Code
- A free Tailscale account (sign up with Google, Microsoft, GitHub or Apple)
- An Android phone, or any phone with a web browser (iPhone works too)
- A Windows, macOS or Linux computer that stays on while you use Relay

## Quick start

### Step 1: Set up your phone

1. Install the **Tailscale** app from the Play Store or App Store and log in.
   Remember which account you used: you must use the **same account** on your computer.
2. **Android:** download the Relay app:
   https://github.com/AhmadHanif12/relay/releases/latest/download/relay.apk
   Open the downloaded file. If Android asks, allow installing apps from this source, then tap Install.

   **iPhone:** there is no app to install. You'll open Relay in Safari in Step 3.

### Step 2: Set up your computer

The installer does everything for you. It will:

1. Install the tools Relay needs (git and Node.js)
2. Install Tailscale and ask you to log in (a browser opens, or a link is shown)
3. Install Claude Code and check that it's logged in. If it isn't, a browser opens so you can log in with your Claude account; setup waits until the login works.
   It then offers the Relay mod for Claude Code (see [Continue a computer session from your phone](#continue-a-computer-session-from-your-phone)).
4. Download Relay into a `relay` folder in your home folder and build it
5. Set where Relay listens: on Linux a private socket only your account can open; on macOS and Windows
   a free local port (8787, or the next free one)
6. Set Relay to start automatically when the computer starts
7. Share Relay on your private Tailscale network. The first time, Tailscale may open a browser page
   asking you to **Enable** Serve. Click Enable, then return to the installer.

At the end it prints your machine's address, something like `https://my-laptop.tail1234.ts.net`.
**Copy it**, you need it in Step 3. The whole thing can take several minutes.

#### Windows

1. Download [Install-Relay.cmd](https://github.com/AhmadHanif12/relay/releases/latest/download/Install-Relay.cmd)
   (if your browser opens it as text, right-click the link and choose "Save link as").
2. Double-click the downloaded file. If Windows shows "Windows protected your PC", click
   **More info**, then **Run anyway**.
3. Near the end, Windows asks for administrator permission once so Relay can start when the PC boots.
   Click **Yes** (if you click No, Relay still works but starts only when you log in).

Or, if you prefer PowerShell:

```powershell
irm https://github.com/AhmadHanif12/relay/releases/latest/download/install.ps1 | iex
```

#### macOS

Open **Terminal** (press Cmd+Space, type "Terminal", press Enter), paste this line and press Enter:

```bash
curl -fsSL https://github.com/AhmadHanif12/relay/releases/latest/download/install.sh | bash
```

Or, without typing commands: download
[Install-Relay.command](https://github.com/AhmadHanif12/relay/releases/latest/download/Install-Relay.command)
and double-click it. The first time, macOS will block it because it came from the internet:
right-click (or Control-click) the file, choose **Open**, then click **Open** again.
If macOS says it can't be opened because you don't have permission, use the Terminal line above instead.

You may be asked for your Mac password. Nothing appears on screen while you type it; that's normal.

#### Linux

Open a terminal, paste this line and press Enter:

```bash
curl -fsSL https://github.com/AhmadHanif12/relay/releases/latest/download/install.sh | bash
```

Works on Debian/Ubuntu, Fedora, Arch and openSUSE. You may be asked for your password.

### Step 3: Add the computer in the app

**Android:** open Relay, go to **Machines > Add machine**, and paste the address from Step 2.

**iPhone (or any other phone):** make sure Tailscale is connected, open the address from Step 2
in Safari, then tap the Share button and choose **Add to Home Screen**. Relay now opens like an app.

That's it. Start a session and Claude Code runs on your computer.

## Continue a computer session from your phone

With the Relay mod in Claude Code, a session you have open on the computer, in a terminal or the Claude
desktop app's Code tab, shows in the app as **Live in a terminal** (or **the desktop app**). A message you
send from the phone runs in that session itself, and both show it live. Approvals for turns you started
from the phone come to the phone; type `/relay away` on the computer to send all of them there, `/relay back`
to answer on the computer again.

The installer offers the mod (say yes, or set `RELAY_MOD=yes`). To add it yourself:

```bash
claude plugin install relay-bridge --marketplace AhmadHanif12/relay
```

Claude Code sessions started after that load it. Without the mod, a message sent from the phone to a
session open on the computer runs in a separate copy, and the computer's window won't show it.

## Add more computers

Run the installer from Step 2 on each computer, logged in to the same Tailscale account.
Then add each printed address in the app under **Machines > Add machine**.

### Optional: set up a Windows computer over SSH

If you'd rather set up a Windows computer remotely, enable its SSH server once
(in PowerShell, run as administrator):

```powershell
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Set-Service sshd -StartupType Automatic; Start-Service sshd
```

Then from another computer on your tailnet, run `ssh you@windows-box` and, in that session,
the PowerShell one-liner from the Windows section above.

## Update / uninstall

**Update:** Relay updates itself. Each computer checks for a new release every hour, downloads it, checks its
signature and switches over once nothing is running, so replies, workflows and background agents are never cut off.
In the app, open Machines and tap a machine to see its version, update right away, or turn automatic updates off.
If a new version fails to start, Relay goes back to the previous one. Running the install command again also
updates. Your sessions are kept.

**Uninstall:**

- macOS / Linux:
  ```bash
  curl -fsSL https://github.com/AhmadHanif12/relay/releases/latest/download/install.sh | bash -s -- --uninstall
  ```
- Windows (PowerShell):
  ```powershell
  $env:RELAY_UNINSTALL=1; irm https://github.com/AhmadHanif12/relay/releases/latest/download/install.ps1 | iex
  ```

## Troubleshooting

| Problem | What to do |
|---|---|
| Installer says Serve is not enabled | Open the link it shows (or the Tailscale admin console), click **Enable** for Serve, then run the installer again. |
| App or browser shows **403 / forbidden** | Your phone is logged in to a different Tailscale account than the computer. Log the phone in to the same account. |
| App can't reach the machine | Make sure Tailscale is connected on the phone and the computer is on and awake. |
| "Port 8787 is in use" | Nothing to do. The installer picks the next free port automatically (macOS and Windows; Linux uses a socket). |
| Sessions fail with a login error | Claude Code isn't logged in (or the login expired). Open a terminal, run `claude auth login`, log in. Then restart Relay (below). |
| Windows: "Windows protected your PC" | Click **More info**, then **Run anyway**. |
| macOS: "cannot be opened because it is from an unidentified developer" | Right-click the file, choose **Open**, then **Open** again. |
| Android won't install the APK | Allow "Install unknown apps" for your browser or file manager in Android settings. |
| Build fails mentioning `better-sqlite3` | Your computer needs build tools. Windows: `winget install Microsoft.VisualStudio.2022.BuildTools`. macOS: `xcode-select --install`. Debian/Ubuntu: `sudo apt install build-essential python3`. Then run the installer again. |

**Logs and restart**

| | See logs | Restart Relay |
|---|---|---|
| Linux | `journalctl --user -u relay -f` | `systemctl --user restart relay` |
| macOS | `~/.local/share/relay/relay.log` | `launchctl kickstart -k gui/$(id -u)/com.relay.server` |
| Windows | `%USERPROFILE%\.local\share\relay\relay.log` | `Stop-ScheduledTask Relay; Start-ScheduledTask Relay` (PowerShell) |

## Security

Relay can run commands on your computer, so it is locked down to you:

- It is reachable only inside your Tailscale network (never the public internet), and only requests from
  **your** Tailscale login are accepted.
- Web pages can't use your phone or laptop to reach it: requests from other websites (including other
  people's Tailscale sites) are refused, WebSockets included.
- On Linux it listens on a private socket, so other user accounts on the same computer can't connect.
- Sessions can only steer their own sub-sessions or sessions you tagged, and never one with looser permissions.
- **Preview** opens a dev server running on this computer (e.g. `localhost:5173`) from your phone at `https://<machine>.<tailnet>.ts.net:8443/`: one fixed port the installer sets up with `tailscale serve`, tailnet only and only for your login.
- The Android app hides approval details on the lock screen and asks you to unlock before **Allow**.

Found a problem? See [SECURITY.md](SECURITY.md).

## For developers

One Node process (Fastify + Claude Agent SDK + SQLite) listens on a private Unix socket (`RELAY_SOCKET`, Linux) or `127.0.0.1:<port>` and is exposed
only through `tailscale serve`. Requests whose `Tailscale-User-Login` header isn't the machine
owner's login get 403. Sessions run the installed, logged-in `claude` binary (no API key) with
`settingSources: ['user', 'project']`, so skills, memory and plugins load.

```bash
npm install
npm run build
npm test -w server
npm run dev -w web      # Vite on :5173, proxies to :8787 and adds your Tailscale login as the owner header
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layout of the code, running a second test server, and releases.

Service names: systemd user unit `relay` (Linux), LaunchAgent `com.relay.server` (macOS),
scheduled task `Relay` (Windows).

Data: `~/.local/share/relay/relay.db` (`sessions`, append-only `events`).

### Android app

Native Kotlin + Jetpack Compose client in `android/` (same API as the web app).

```bash
cd android && ./gradlew :app:assembleRelease   # needs JDK 17+, ANDROID_HOME=~/Android/Sdk
```

Each server also serves the latest release APK at `https://<machine>.<tailnet>.ts.net/relay.apk`,
so a phone on the tailnet can download and sideload it directly.

## License

[MIT](LICENSE)
