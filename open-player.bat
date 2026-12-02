@echo off
REM Opens the music player full-screen in Microsoft Edge with autoplay allowed,
REM so no click is needed to start the music.
REM
REM On the SERVER PC leave this as localhost.
REM On the OTHER PC change localhost to the server PC's IP address
REM (shown in the server window), e.g.  set SERVER=192.168.1.50
set SERVER=localhost
set PORT=8080

start "" msedge --user-data-dir="%LOCALAPPDATA%\SyncedMusicPlayer" --no-first-run ^
  --autoplay-policy=no-user-gesture-required --kiosk "http://%SERVER%:%PORT%/" --edge-kiosk-type=fullscreen
