@echo off
REM Starts the synced music server. Run this on ONE PC only (the "server PC").
REM Requires Node.js LTS from https://nodejs.org
cd /d "%~dp0"
title Synced Music Server
:loop
node server.js
echo Server stopped. Restarting in 3 seconds... (close this window to quit)
timeout /t 3 >nul
goto loop
