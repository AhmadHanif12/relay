@echo off
rem Double-click to install or update Relay. Asks for admin so Relay can start at boot;
rem if you say No it still installs, but Relay then starts only when you log in.
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "try { Start-Process -Verb RunAs -FilePath '%~f0' -ErrorAction Stop; exit 0 } catch { exit 1 }" && exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = 'Tls12'; irm https://raw.githubusercontent.com/AhmadHanif12/relay/main/deploy/install.ps1 | iex"
pause
