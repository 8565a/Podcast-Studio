# Podcast Studio

A small, self-hosted video chat for up to 5 people that records **every person's mic as its own audio track**, lets anyone play a **YouTube video or MP3 for the whole room in sync**, and serves all the recordings for download from the same URL.

Built to run comfortably on a 1 GB Linode Nanode: no npm packages, no media server. The video/audio goes directly between the people in the call; the Nanode only passes connection messages, stores the uploaded tracks, and hosts the page. It uses about 50 MB of RAM.

## How it works

| Feature | How |
|---|---|
| Video chat (up to 5) | WebRTC "mesh": each browser connects straight to every other one. Video is up to 960×540 at 30 fps. When bandwidth gets tight, it lowers sharpness instead of dropping frames, so motion stays smooth. Each video stream gets more bandwidth when fewer people are in the room: about 1.8 Mbps with two people, falling to about 700 kbps with five. |
| Separate tracks | Each browser records **its own** mic locally and uploads a 2-second chunk at a time. Dropouts in the live call don't show up in the recording, and nobody loses more than a couple of seconds if their browser crashes. |
| Recording quality | **Lossless** (default): raw 48 kHz / 24-bit mic audio, stored on the server as FLAC, with no compression artifacts. **Compressed**: Opus at 256 kbps, for people with slow upload speeds. Each person picks one on the join screen. |
| Aligned tracks | The server notes when each track started relative to when recording began. **WAV/FLAC downloads are padded with silence**, so in Audacity, Reaper, Premiere or any other editor you put every track at 0:00 and they line up. |
| Shared YouTube / MP3 | One shared play/pause/seek state, timed against the server clock. Every browser checks it once a second and corrects itself if it drifts more than about 1 second. Volume is set separately for each person. |
| Downloads | **Recordings** tab in the room, or **Browse recordings** on the join screen: the original file, WAV (24-bit for lossless tracks), or FLAC for each person, plus an info file listing track names and start offsets. |
| Privacy | Optional room password (needed to join, upload, and download). |

## Install on a Nanode

1. Create a Nanode with **Ubuntu 24.04** (or Debian 12).
2. Add a DNS **A record** for your subdomain (for example `studio.yourdomain.com`) that points to the Nanode's IP. No domain? A free DuckDNS name works.
3. Copy this folder up and run the installer:

```bash
scp -r podcast-studio root@YOUR_NANODE_IP:/root/
ssh root@YOUR_NANODE_IP
cd /root/podcast-studio
sudo bash deploy/setup.sh studio.yourdomain.com "your-room-password" "Botches Studio"
```

Then open `https://studio.yourdomain.com`.

The installer sets up:
- **Caddy**: HTTPS with a free, auto-renewing certificate (browsers only allow camera and mic access over HTTPS)
- **coturn**: a TURN relay for people behind strict routers or cellular networks that block direct connections
- **systemd** service `podcast-studio` that restarts automatically
- a 1 GB swap file and a `ufw` firewall (22, 80, 443, 3478, 49160–49200/udp)

If you also use a **Linode Cloud Firewall**, open the same ports there.

### Updating
Copy the new folder up and run the same `setup.sh` command again. Your settings and recordings are kept.

### Settings
Edit `/etc/podcast-studio.env`, then run `sudo systemctl restart podcast-studio`.

| Variable | Default | |
|---|---|---|
| `ROOM_NAME` | Podcast Studio | Title shown on the page |
| `ROOM_PASSWORD` | *(blank)* | Leave blank for no password |
| `ADMIN_PASSWORD` | *(blank)* | Host password. Type it in the password box instead of the room password to become a host, who can remove people. If blank, everyone can remove people. |
| `BAN_MINUTES` | 15 | How long a removed person is blocked from rejoining. Set it to 0 to only disconnect them. |
| `MAX_PEERS` | 5 | Mesh video gets heavy above 5 |
| `MAX_MP3_MB` | 150 | Upload size limit for shared audio |
| `TURN_HOST` / `TURN_SECRET` | set by installer | TURN relay credentials |

Recordings are stored in `/var/lib/podcast-studio/recordings/<date_time>/`. Lossless tracks are uploaded raw (about 520 MB per person per hour) and turned into FLAC as soon as each person's upload finishes, which roughly halves the size. A 1-hour, 5-person episode takes about 1.5 GB, so a 25 GB Nanode holds around 12 to 15 episodes. Download each one, then delete it from the Recordings tab. Compressed tracks use about 115 MB per person per hour.

Logs: `journalctl -u podcast-studio -f`

## Tips for recording
- **Wear headphones and tick "Wearing headphones" before joining.** This turns off echo cancellation and auto gain, which gives a more natural voice. Without headphones, leave it unticked, or everyone else's voices and the shared media will leak into your mic.
- **Fan or AC noise:** keep "Reduce background noise" ticked. It's on by default, and it filters steady noise both in the live call and in your recorded track. Untick it only if you're in a quiet room and want a completely raw recording to clean up yourself later.
- **More cleanup on downloads:** the Recordings tab has a noise reduction setting (Off / Light / Strong) for WAV and FLAC downloads. The server measures each track's own noise level before filtering it. In testing, Light took about 8 dB off steady fan noise without changing the voice, and Strong took about 13 dB off with a slight effect on the voice. Your originals are never changed.
- **Lossless needs about 1.2 Mbps of upload on top of the video call.** If someone's connection can't keep up, the audio waits in their browser and they see a warning. It isn't lost, but they have to keep the tab open until it says "All audio saved ✓". People on slow rural connections or cellular should choose **Compressed**, which sounds nearly identical for voice.
- A real USB or XLR mic matters far more than any of these settings. A laptop's built-in mic is still a laptop mic at 24-bit.
- **After you stop recording, wait for "All audio saved ✓"** at the top before closing the tab. The page also warns you if you try to close it too early.
- Muting keeps your track running (silent), so it stays in sync.
- **Removing someone:** if you joined with the host password, hover over their video and click **Remove**. They're disconnected right away and blocked from rejoining for 15 minutes, even though they know the room password. The block is by internet address, so it isn't perfect, and restarting the app clears it. To keep someone out for good, change the room password. Anything they recorded before being removed is kept.
- **Pause / Resume:** pauses recording for everyone at once. The call keeps going, but every track records silence, so nothing said during a pause is captured. In WAV/FLAC downloads the paused parts are cut out of every track at the same points, so tracks stay lined up with no gaps. The original files keep the silent stretch.
- **Shared audio track:** any MP3 played during a recording gets its own **🎵 Shared audio** track in the Recordings tab. Each song is placed exactly where it played, at full quality straight from the file, in stereo, including every pause, skip and song change. It's the same length as the voice tracks, with recording pauses cut out the same way, so you put it at 0:00 with the rest. A copy of each song is kept with the session, so deleting it from the library later doesn't break the track.
- **YouTube** audio can't be captured. Instead, the Recordings tab lists when each video played (its time in the edit, how long it played, and the point in the video), with a link straight to that moment, so you can add it while editing.
- Anyone can start, pause, or stop recording. Someone who joins in the middle gets a track that starts when they joined, and the WAV/FLAC padding still lines it up.
- Shared YouTube/MP3 audio is **not** part of the voice tracks. Add it to your edit afterwards if you need it.
- Chrome, Edge, Firefox and current Safari all work. Some YouTube videos block embedding; the player shows an error for those.

## Troubleshooting
- **"Recording: not joined" or "Still connecting to the room"**: the live connection is being held up between the server and your browser. Make sure `/etc/caddy/Caddyfile` has no `encode gzip` line, then run `sudo systemctl restart caddy` (use restart, not reload: the Caddy version Ubuntu ships can crash on a reload). To check, run `curl -N "https://studio.yourdomain.com/api/events?name=test&key=YOURPASSWORD"`. It should print `event: hello` right away. Press Ctrl+C to stop it.
- **The installer can't find `setup.sh`**: run `find / -path '*podcast-studio*/deploy/setup.sh' 2>/dev/null` to see where it is.

## Run locally (for testing)
```bash
node server.js          # http://127.0.0.1:3000 (localhost counts as secure, so the camera works)
```
Optional: install `ffmpeg` to enable WAV/FLAC downloads.
