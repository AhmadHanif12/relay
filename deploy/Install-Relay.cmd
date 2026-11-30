@echo off
rem Double-click to install or update Relay. Runs as you; Windows asks for administrator permission
rem only once, to let Relay start at boot. If you say No it still installs and starts when you log in.
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = 'Tls12'; irm https://github.com/AhmadHanif12/relay/releases/latest/download/install.ps1 | iex"
pause
