# Synced Background Music Player

Plays `audio/track.wav` on a seamless loop on any number of PCs, all in sync
to within a millisecond or two.

## How it works

Instead of a heartbeat, every player syncs its clock to the server the way NTP does:

- One PC runs `server.js`. It serves the page, the audio, and a high-precision clock.
- Each browser pings the server clock about 3 times a second. It keeps the fastest
  round trips, so it knows server time to within about 1 ms on a local network.
- The track position is a pure function of server time (`position = server time mod 1:00:48`).
  Every player works out the same position for the same instant, so no "go" message is needed.
- Audio is played with the Web Audio API at exact sound-card times, compensating
  for each PC's output latency. Sound-card clock drift is corrected by changing the
  playback speed by at most 0.2%, which you can't hear.
  If something big happens (the PC sleeps, a network hiccup), the player re-syncs within a second.

The loop restarts from 0:00 whenever the server is started.

## Setup (Windows)

1. Install **Node.js LTS** from https://nodejs.org on the **server PC only**.
2. Copy this whole folder to the server PC. `audio/track.wav` is about 700 MB.
3. Double-click **`start-server.bat`**. If Windows Firewall asks, allow **Private networks**.
   The window shows the address to use, e.g. `http://192.168.1.50:8080`.
4. On the server PC, double-click **`open-player.bat`**. It opens full-screen and starts playing.
5. On the second PC, copy `open-player.bat`, edit it, and change `SERVER=localhost` to the
   server PC's IP address. Double-click it.
   (Or just open `http://<server-ip>:8080` in any browser and click once to start.)

Press `Alt+F4` to exit the full-screen player.

### Recommended

- Give the server PC a fixed IP address (a DHCP reservation in the router), so the second PC's link keeps working.
- Run both launchers at login: press `Win+R`, type `shell:startup`, and put shortcuts to
  `start-server.bat` (server PC) and `open-player.bat` (both PCs) in that folder.
- Set Windows power settings so neither PC goes to sleep.
- Use wired Ethernet if possible. Wi-Fi works, but sync is tighter on a cable.
- Turn off Windows "audio enhancements" and spatial sound on both PCs. These add latency that isn't reported.

## Fine-tuning

The **Speaker delay trim** slider on each PC handles delays the browser can't see,
such as Bluetooth speakers, AV receivers, or one PC's speakers being farther from you.
Sound travels about 1 ft per ms. If one room sounds late, raise the trim on the *other* PC.
The setting is saved per PC.

**Sync details** shows the live sync error, network round trip, and output latency.

## Changing the track

Convert the new file to 16-bit PCM WAV and replace `audio/track.wav`, then restart the server.
- On a Mac: `afconvert -f WAVE -d LEI16@48000 input.m4a audio/track.wav`
- With ffmpeg: `ffmpeg -i input.m4a -c:a pcm_s16le -ar 48000 audio/track.wav`

Use WAV rather than MP3 or M4A: compressed formats add silence at the start and end, which makes the loop click.
