# Podcast Studio

This is a AI Assisted program

A self-hosted video chat for up to 5 people that records **every person's mic on its own audio track**, ready to drop into your editor. Anyone in the room can also play a **YouTube video or MP3 for everyone in sync**, and all the recordings download from the same web address.

It runs on a $5/month 1 GB server (for example a Linode Nanode). It needs no extra software packages and no media server: the video goes directly between the people in the call, and the server only connects them, stores the recordings and hosts the page.

You can set the web address, studio name, logo, accent color and passwords when you install it.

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

## Changing things later

Run the installer again with only what you want to change. Everything else, including your recordings, is kept:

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
| **Lossless audio** | 48 kHz / 24-bit by default, stored as FLAC. People on slow connections can choose **Compressed** (Opus at 256 kbps) on the join screen. |
| **Tracks that line up** | WAV/FLAC downloads are padded so every track starts at the same moment. Put them all at 0:00 in Audacity, Reaper, Premiere or any other editor. |
| **Pause / Resume** | Pauses recording for everyone while the call keeps going. Nothing said while paused is recorded, and paused parts are cut from the downloads. |
| **Shared MP3s and YouTube** | Anyone can play something for the whole room in sync, with each person setting their own volume. |
| **Shared audio track** | Every MP3 played during a recording is rebuilt as its own stereo track, placed exactly where it played. YouTube can't be captured, so the Recordings tab lists when each video played, with links. |
| **Noise reduction** | Live: the "Reduce background noise" option filters fans and AC. On downloads: Off / Light / Strong, tuned to each track's own noise level. Originals are never changed. |
| **Host controls** | Hosts can **Remove** a guest who's done, or **Remove & block** someone for 15 minutes. Removed guests' audio is kept. |
| **Downloads** | Recordings tab in the room, or **Browse recordings** on the join screen, with the same password. |

## Tips for good recordings

- **Wear headphones and tick "Wearing headphones".** It gives a more natural voice. Without headphones, leave it off, or other people's voices will leak into your track.
- **A real USB or XLR mic matters far more than any setting here.**
- **Lossless needs about 1.2 Mbps of upload** on top of the video. On weak rural or cellular connections, choose **Compressed**; for voice it sounds nearly the same.
- **After stopping, wait for "All audio saved ✓"** before closing the tab.
- Muting keeps your track running silently, so everything stays lined up.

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
