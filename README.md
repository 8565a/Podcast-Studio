# Podcast Studio

A self-hosted podcast studio: a video chat for up to 5 people that records **every person's mic on its own lossless audio track**, ready to drop into your editor. It can also **stream the show live** (for example to RSS.com), and listeners can **chat with you and be brought on air**.

It runs on a $5/month 1 GB server (for example a Linode Nanode). It needs no extra software packages and no media server: the video goes directly between the people in the call, and the server only connects them, stores the recordings and hosts the page.

You can set the web address, studio name, logo, accent color and passwords when you install it, or later from the **admin panel**.

### What's included

- 🎙 **Recording**
  - every voice on its own track, lossless 48 kHz / 24-bit by default
  - tracks line up from 0:00 in any editor
  - pause and resume for everyone
  - noise reduction for fans and AC
  - **automatic volume leveling:** every voice comes out at the same, podcast-standard loudness
  - **Download all** gets every track of a session in one zip
  - survives dropped internet, crashes and power cuts
- 🎛 **Sound board**
  - big buttons at `/sound`, locked with the host password, for stingers, rimshots and laugh tracks
  - presses play for everyone in the studio, into the live stream, and onto their own recorded track
- 🎵 **Shared media**
  - play YouTube videos or MP3s for everyone, in sync
  - every MP3 also gets its own stereo track in the recording
- 📡 **Live streaming**
  - one click streams the show as an audio stream that RSS.com Live Episodes and other Podcasting 2.0 apps can play
  - public listen page with a listener count
- 🎧 **Listeners**
  - listeners give a name, can message the hosts while you're live, and can be **invited on air** with one click
  - hosts can block spammers
- 🛡 **Hosts and admin**
  - a host password unlocks Remove and Block buttons, Go live, and a password-locked **admin panel** at `/admin`
  - the panel covers people, settings, logo, recordings, disk space and live status
  - repeated wrong passwords get locked out
- 🎨 **Your brand:** your own name, logo and accent color
- 🧰 **Easy to run**
  - one installer sets up HTTPS, a relay for strict networks, the firewall and auto-restart
  - fits on a 1 GB server, with no extra software packages

![A live session: four people, one with their camera off, shared music playing, and recording running](docs/02-live-session.png)

<table>
<tr>
<td width="50%"><img src="docs/03-recordings.png" alt="Recordings list: one track per person, plus the shared audio track and the YouTube timing"><br><sub><b>Recordings:</b> a track for every voice, the shared music track, and where YouTube played</sub></td>
<td width="50%"><img src="docs/01-join-screen.png" alt="Join screen with camera preview, mic meter and recording options"><br><sub><b>Join screen:</b> camera preview, mic level, noise and quality options</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/04-host-remove.png" alt="Host removing a guest, with Remove or Remove and block options"><br><sub><b>Host controls:</b> remove a guest who's done, or block someone</sub></td>
<td width="50%" align="center"><img src="docs/05-phone.png" alt="The studio on a phone" width="60%"><br><sub><b>Works on phones too</b></sub></td>
</tr>
</table>

<table>
<tr>
<td width="50%"><img src="docs/07-listener-chat.png" alt="Studio during a live show: listener count, a listener's message with Invite on air and Block buttons"><br><sub><b>Live show:</b> listener count, listener messages, and <b>Invite on air</b></sub></td>
<td width="50%" align="center"><img src="docs/08-on-air-invite.png" alt="The listen page on a phone showing an invitation to join the show" width="60%"><br><sub><b>Listen page:</b> a listener being invited on the show</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/09-sound-board.png" alt="Sound board with big colored buttons: rimshot, airhorn, crowd laugh"><br><sub><b>Sound board</b> at <code>/sound</code>: tap a button and it plays in the studio, the live stream and the recording</sub></td>
</tr>
<tr>
<td colspan="2"><img src="docs/06-admin-panel.png" alt="Admin panel with status, people, logo, settings and recordings"><br><sub><b>Admin panel</b> at <code>/admin</code>: status, people, logo, settings and recordings</sub></td>
</tr>
</table>

<sub>Screenshots use the built-in logo and colors; yours will show your own. The colored video tiles stand in for real cameras.</sub>

---

## What you need

1. **A small Linux server** running **Ubuntu 24.04 or newer** (or Debian 12+). 1 GB of RAM is plenty. Use a fresh server dedicated to this, because the installer sets up its own web server and firewall.
2. **A domain or subdomain** you control, such as `studio.yourpodcast.com`. If you don't have one, a free [DuckDNS](https://www.duckdns.org) name works.
3. About 10 minutes.

## Install

**1. Point your domain at the server.** In your DNS settings, add an **A record**:

| Type | Name | Value |
|---|---|---|
| A | `studio` (or whatever subdomain you want) | your server's IP address |

If your DNS is on Cloudflare, set the record to **DNS only** (grey cloud), not proxied.

**2. Copy the files to the server.** From your computer, run this. If you want your own logo, include that file too:

```bash
scp podcast-studio.zip my-logo.png root@YOUR_SERVER_IP:/root/
```

**3. Run the installer.** Log in and run:

```bash
ssh root@YOUR_SERVER_IP
apt-get install -y unzip
unzip podcast-studio.zip && cd podcast-studio
sudo bash deploy/setup.sh
```

**Or skip the zip and download straight from GitHub on the server:**

```bash
ssh root@YOUR_SERVER_IP
apt-get install -y git
git clone https://github.com/8565a/Podcast-Studio.git podcast-studio && cd podcast-studio
sudo bash deploy/setup.sh
```

(If you want your own logo, copy it to the server first with `scp my-logo.png root@YOUR_SERVER_IP:/root/`.)

It asks you for:

| Question | Example | Notes |
|---|---|---|
| Web address | `studio.yourpodcast.com` | The domain from step 1 |
| Studio name | `Trail Talk Studio` | Shown on the page and browser tab |
| Room password | | Guests type this to join. Leave blank to let anyone with the link in. |
| Host password | | Type this instead of the room password to get **Remove** buttons for kicking people out. It must be different from the room password. |
| Logo | `/root/my-logo.png` | PNG, JPG, WebP or SVG. A transparent PNG looks best. Leave blank for the built-in mic logo. |
| Accent color | `#8a9a4b` | Any hex color for buttons and highlights |

When it finishes, open `https://your-address` and you're live. The HTTPS certificate is set up automatically, which can take up to a minute the first time.

**If you'd rather not answer questions**, give everything on one line:

```bash
sudo bash deploy/setup.sh --domain studio.yourpodcast.com --name "Trail Talk Studio" \
  --password "guest-pass" --host-password "host-pass" --logo /root/my-logo.png --color "#8a9a4b"
```

## Admin panel

Open `https://your-address/admin` and sign in with the **host password**. Hosts also see an **Admin ↗** link at the top of the studio. From there you can:

- see who's in the room, whether you're recording or live, and how much disk space is left
- **remove** or **block** anyone, and **unblock** people
- change the **studio name, accent color, room password, host password**, people limit, block length, MP3 size limit and live delay. Changes take effect immediately, with no restart.
- **upload a new logo** straight from your browser, or go back to the built-in one
- download or **delete recordings** to free up space
- end the live stream or stop recording

The panel needs a host password to be set. After 5 wrong tries from one internet address it locks that address out for 15 minutes, and the room password locks out after 20 wrong tries. Sign-ins last 12 hours.

## Sound board

Open `https://your-address/sound` on any device (a tablet works great) and sign in with the **host password**. Hosts also see a **🎛 Sound board ↗** link at the top of the studio.

1. Click **✏️ Edit buttons**, then **＋ Add sound**. Pick a sound file (MP3, WAV, OGG, M4A, AAC or FLAC, up to 25 MB), then give it a label, an emoji, a color and a volume. **▶ Preview here** plays it only on your device.
2. Click **✓ Done editing**, then tap a button to play it.

- **Everyone in the studio hears it**, through their own speakers or headphones.
- **While recording,** each press goes onto a separate **🎛 Sound board** track in the Recordings tab, placed exactly when it was pressed and lined up with the voices from 0:00. Presses during a recording pause aren't recorded.
- **While live,** presses go into the stream too.
- **Stop all sounds** (or Space) cuts off anything still playing, in the room, the stream and the recording.
- Pressing a button again while it's still playing layers a second copy on top.
- A volume above 100% makes the sound louder in the recording and stream, but in the studio it plays at 100% at most.
- Leave **Also play on this device** off if the sound board device is in the same room as a studio mic, or you'll hear it twice.
- Deleting a button never breaks older recordings, because each recording keeps its own copy of the sounds it used.

## Changing things later

The easiest way is the admin panel above. You can also run the installer again with only what you want to change. A change made either way replaces the one before it. Everything else, including your recordings, is kept:

```bash
sudo bash deploy/setup.sh --logo /root/new-logo.png     # new logo
sudo bash deploy/setup.sh --logo default                # back to the built-in logo
sudo bash deploy/setup.sh --color "#3b82f6"             # new accent color
sudo bash deploy/setup.sh --name "New Studio Name"
sudo bash deploy/setup.sh --password "new-room-pass"
sudo bash deploy/setup.sh --host-password "new-host-pass"
sudo bash deploy/setup.sh --domain new.yourpodcast.com  # moved to a new address (update DNS first)
```

**Updating to a new version:** upload the new zip, then run:

```bash
cd ~ && unzip -o podcast-studio.zip && cd podcast-studio && sudo bash deploy/setup.sh
```

If you installed with `git clone`, run this instead: `cd ~/podcast-studio && git pull && sudo bash deploy/setup.sh`

After any change, do a hard refresh in your browser (Ctrl+F5, or Cmd+Shift+R on a Mac) so it doesn't show an old saved copy.

---

## Features

| | |
|---|---|
| **Video chat for up to 5** | 30 fps video. When bandwidth is tight it gets a little softer instead of choppy, and each video stream gets more bandwidth when fewer people are in the room. |
| **A track for every voice** | Each person's own browser records their mic and uploads it every 2 seconds, so a dropout in the live call doesn't show up in the recording. |
| **Survives crashes and power cuts** | Each 2-second piece of audio is saved to the person's own computer before it's uploaded. If their internet drops, recording carries on and catches up when it's back. If their browser, computer or power dies first, whatever was saved uploads automatically the next time they open the studio page. |
| **Lossless audio** | 48 kHz / 24-bit by default, stored as FLAC. People on slow connections can choose **Compressed** (Opus at 256 kbps) on the join screen. |
| **Tracks that line up** | WAV/FLAC downloads are padded so every track starts at the same moment. Put them all at 0:00 in Audacity, Reaper, Premiere or any other editor. |
| **Pause / Resume** | Pauses recording for everyone while the call keeps going. Nothing said while paused is recorded, and paused parts are cut from the downloads. |
| **Shared MP3s and YouTube** | Anyone can play something for the whole room in sync, with each person setting their own volume. |
| **Shared audio track** | Every MP3 played during a recording is rebuilt as its own stereo track, placed exactly where it played. YouTube can't be captured, so the Recordings tab lists when each video played, with links. |
| **Volume leveling** | On by default for downloads ("Even out volume" in the Recordings tab). Each voice is smoothed so leaning back or getting loud evens out over a few seconds, then set to −19 LUFS, which mixes to about −16 LUFS, the podcast standard. Music and the sound board are set 2 dB lower. Gaps between sentences aren't boosted, so room noise isn't pumped up. The live stream gets a gentle leveler on the whole mix. Your originals are never changed; untick the box to download tracks at their recorded levels. |
| **Noise reduction** | Live: the "Reduce background noise" option filters fans and AC. On downloads: Off / Light / Strong, tuned to each track's own noise level. Originals are never changed. |
| **Live streaming** | A host clicks **📡 Go live**, and the server mixes every voice plus any MP3 you play into one public stream at `https://your-address/live/stream.m3u8`. That's the **Playback URL** that RSS.com Live Episodes and other Podcasting 2.0 apps ask for. Listeners can also tune in at `https://your-address/listen`. |
| **Sound board** | `/sound`, locked with the host password. Big square buttons you can add, name, color, give an emoji and a volume, reorder, and upload sounds to. A press plays the sound for everyone in the studio and in the live stream, and puts it on a separate **🎛 Sound board** track in the recording, lined up with the voices. Keys 1–9 press the first nine buttons, and **Stop all** (or Space) cuts everything off. |
| **Listener chat and on-air invites** | Listeners on `/listen` enter a name and can message the hosts while you're live. Hosts can **Invite on air** any listener: they join the studio with one tap, no password needed, and their voice goes into the stream and the recording. |
| **Host controls** | Hosts can **Remove** a guest who's done, or **Remove & block** someone for 15 minutes. Removed guests' audio is kept. |
| **Admin panel** | `/admin`, locked with the host password. See who's in the room, remove, block and unblock people, change the name, color, passwords and limits live, upload a logo, manage recordings and disk space, and end the stream. |
| **Downloads** | Recordings tab in the room, or **Browse recordings** on the join screen, with the same password. Download tracks one at a time, or use **⬇ Download all** (WAV or FLAC zip): every voice, the shared music and the sound board, all lined up from 0:00, plus a "How to use these tracks" note. |

## Tips for good recordings

- **Wear headphones and tick "Wearing headphones".** It gives a more natural voice. Without headphones, leave it off, or other people's voices will leak into your track.
- **A real USB or XLR mic matters far more than any setting here.**
- **Lossless needs about 1.2 Mbps of upload** on top of the video. On weak rural or cellular connections, choose **Compressed**; for voice it sounds nearly the same.
- **After stopping, wait for "All audio saved ✓"** before closing the tab.
- **After a crash or power cut,** reopen the studio page on the same computer and browser, and leave it open until it says the saved audio has been uploaded. The person doesn't need to join the room for that. Their recording picks up as a new track when they rejoin, already lined up with the others.
- Muting keeps your track running silently, so everything stays lined up.

## Going live on RSS.com

1. In the studio, join with the **host password** and click **📡 Go live**. Recording starts automatically if it isn't already running.
2. Copy the **Playback URL** from the **Live stream** box in the Share tab. It looks like `https://your-address/live/stream.m3u8`.
3. In your RSS.com dashboard, create a **Live Episode**, paste that into **Playback URL**, and click **Go On Air**.
4. When you're done, click **■ End live** in the studio, then stop the live episode on RSS.com.

Good to know:
- Listeners hear you about **20–30 seconds behind**. That delay is normal for podcast live streams.
- The stream is **audio only** (128 kbps stereo). **YouTube isn't included** in the stream, but MP3s are, so only play music you have the rights to broadcast.
- **Pausing the recording** makes the voices go silent on the stream too, and stopping the recording ends the live stream.
- Someone on a very slow connection may drop out of the live mix for a moment, but their recorded track is still complete.
- To check the stream yourself, open `https://your-address/listen` on your phone.

### Listeners: chat and bringing them on air

Share `https://your-address/listen` with your audience. Listeners enter a name, press **Listen**, and can **message the hosts** while you're live. Their messages appear in the studio's **Chat** tab with a 🎧, and the top of the studio shows how many people are listening.

- **Bring a listener on air:** in the Chat tab, hosts click **Invite on air** next to a listener's name or message. The listener sees "Alex invited you on the show!" and taps **Join the show**. They land in the studio without needing the room password, like a regular guest. Their voice goes into the live stream and gets its own recorded track.
- **Send them back:** use **Remove** on their video. Their audio is kept, and they're taken back to the listen page. Their invite only works once, so they can't rejoin on their own.
- **Problem listeners:** hosts can click **Block** on a listener message. That blocks their address from chat for at least an hour.
- Listener chat only works while you're live. It's limited to one message every 3 seconds, up to 300 characters, and only the hosts see listener messages.
- The public stream is **audio only**, so a listener you bring on air is heard by everyone but only seen by people in the studio.

## Good to know

- **Storage:** a 1-hour episode with 5 people takes about 1.5 GB, so a 25 GB server holds roughly 12 to 15 episodes. Download each one, then delete it from the Recordings tab.
- **Ports:** the installer opens 22, 80, 443, 3478 and 49160–49200/udp in the server's firewall. If your host has its own cloud firewall (Linode, DigitalOcean, AWS…), open the same ports there.
- **Blocks** are by internet address, so they aren't perfect, and a server restart clears them. To keep someone out for good, change the room password.
- **Browsers:** Chrome, Edge, Firefox and current Safari. Some YouTube videos don't allow embedding.

## Troubleshooting

| Problem | Fix |
|---|---|
| Page won't load | Check the DNS record points at the server (`ping your-address`), then look at `sudo journalctl -u caddy -n 30`. |
| "Still connecting to the room" / recording won't start | Run `sudo systemctl restart caddy`. Use **restart**, not reload: some Caddy versions crash on reload. |
| Someone can't see or hear others | They're probably behind a strict network. Check that UDP 3478 and 49160–49200 are open in any cloud firewall. |
| App problems | `sudo journalctl -u podcast-studio -n 50` |
| Where are the settings? | `/etc/podcast-studio.env`. Change them with the installer options above, or edit the file and run `sudo systemctl restart podcast-studio`. |

Recordings are stored in `/var/lib/podcast-studio/recordings/`, and your custom logo in `/var/lib/podcast-studio/branding/`.

## Run it on your own computer (for testing)

```bash
node server.js     # then open http://127.0.0.1:3000
```

You need Node 18+. Install `ffmpeg` too if you want WAV/FLAC downloads.

## License

MIT. See [LICENSE](LICENSE). You're free to use, change, share and sell this, as long as you keep the copyright notice and license text with it. It comes with no warranty.
