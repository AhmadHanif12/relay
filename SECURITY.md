# Security

Relay drives Claude Code on your computer, so a hole in Relay can mean someone else running commands
as you. Please report problems privately.

## Reporting

Open a [private security advisory](https://github.com/AhmadHanif12/relay/security/advisories/new) on GitHub.
Please include what you found, how to reproduce it, and which version (`Relay vX.Y.Z` on the releases
page, or the git tag your install is on). You'll get a reply within a few days. Please don't open a
public issue until a fix is released.

## How Relay is protected

| Threat | Protection |
|---|---|
| Someone on the internet | Relay listens only on loopback or a private socket and is published with `tailscale serve` (tailnet only, not Funnel). |
| Another person's device on your tailnet, or a shared node | Every request must carry **your** `Tailscale-User-Login`, which `tailscale serve` sets and clients can't forge. |
| A malicious web page open on your phone or laptop | `Origin` must be one of your own machines (`https://*.<your-tailnet>.ts.net`); cross-site requests are refused, WebSocket upgrades included. `Host` must be this machine, which stops DNS rebinding. |
| Another user account on the same computer | Linux: a Unix socket with mode `0600`. macOS and Windows use a loopback port: don't run Relay on a computer shared with people you don't trust. |
| A session tricked by something it read (prompt injection) | Session tools can reach only that session's own sub-sessions and sessions you tagged in it, and can't message a session with looser permissions. Sub-sessions never get bypass mode. At most 20 Claude Code processes run at once. |
| Your phone left unlocked on a table / on the lock screen | Approval notifications hide details on the lock screen, and **Allow** needs the phone unlocked. App data is excluded from backups. |

Things to keep in mind:

- **Bypass permissions** lets Claude run anything without asking. Use it only in folders you trust.
- Anyone logged in to your Tailscale account can use Relay. Protect that account (2FA on the login provider).
- **Previews** of your dev servers are published at one fixed tailnet port (8443, or the next free up to 8450) to a second Relay listener (a `0600` socket on Linux). It checks your `Tailscale-User-Login` on every request and only forwards to local ports from 1024 up, never Relay's own; it has no other routes. All dev servers share that one origin, so treat a preview like any page you open from your own machine.
- The installers run with administrator rights only for the parts that need them (installing Tailscale,
  registering the start-at-boot task, publishing the socket). They install the newest tagged release.
