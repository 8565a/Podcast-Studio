#!/usr/bin/env bash
# Podcast Studio — installer / updater
#
# Self-hosted video chat for up to 5 people that records every person's mic
# on its own track. Runs happily on a 1 GB VPS (e.g. a Linode Nanode).
# Supported: Ubuntu 24.04+ or Debian 12+, on a fresh server with a domain
# (or subdomain) pointed at it.
#
# Interactive (asks you everything):
#   sudo bash deploy/setup.sh
#
# Or all at once:
#   sudo bash deploy/setup.sh --domain studio.example.com --name "My Studio" \
#        --password roompass --host-password hostpass --logo ~/logo.png --color "#8a9a4b"
#
# Later, to update the app or change one thing (everything else is kept):
#   sudo bash deploy/setup.sh                         # update app files
#   sudo bash deploy/setup.sh --logo new-logo.png     # new logo
#   sudo bash deploy/setup.sh --logo default          # back to the built-in logo
#   sudo bash deploy/setup.sh --password newpass      # new room password
#   sudo bash deploy/setup.sh --color "#3b82f6"       # new accent color
set -euo pipefail

APP_DIR=/opt/podcast-studio
DATA_DIR=/var/lib/podcast-studio
BRAND_DIR=$DATA_DIR/branding
ENV_FILE=/etc/podcast-studio.env

say()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m  %s\n' "$*"; }
die()  { printf '\033[1;31mxx\033[0m  %s\n' "$*"; exit 1; }

usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0; }

# ---------- arguments ----------
DOMAIN="" ROOM_NAME="" PASSWORD="" ADMIN_PASSWORD="" LOGO="" COLOR=""
SET_NAME=0 SET_PASSWORD=0 SET_ADMIN=0 ASSUME_YES=0
POSITIONAL=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)        DOMAIN="${2:-}"; shift 2 ;;
    --name)          ROOM_NAME="${2:-}"; SET_NAME=1; shift 2 ;;
    --password)      PASSWORD="${2:-}"; SET_PASSWORD=1; shift 2 ;;
    --host-password) ADMIN_PASSWORD="${2:-}"; SET_ADMIN=1; shift 2 ;;
    --logo)          LOGO="${2:-}"; shift 2 ;;
    --color)         COLOR="${2:-}"; shift 2 ;;
    -y|--yes)        ASSUME_YES=1; shift ;;
    -h|--help)       usage ;;
    --*)             die "Unknown option: $1 (see --help)" ;;
    *)               POSITIONAL+=("$1"); shift ;;
  esac
done
# Older style still works: setup.sh DOMAIN [room-password] [room-name] [host-password]
[[ ${#POSITIONAL[@]} -ge 1 && -z "$DOMAIN" ]] && DOMAIN="${POSITIONAL[0]}"
[[ ${#POSITIONAL[@]} -ge 2 ]] && { PASSWORD="${POSITIONAL[1]}"; SET_PASSWORD=1; }
[[ ${#POSITIONAL[@]} -ge 3 ]] && { ROOM_NAME="${POSITIONAL[2]}"; SET_NAME=1; }
[[ ${#POSITIONAL[@]} -ge 4 ]] && { ADMIN_PASSWORD="${POSITIONAL[3]}"; SET_ADMIN=1; }

[[ $EUID -eq 0 ]] || die "Run this with sudo:  sudo bash $0 $*"
command -v apt-get >/dev/null || die "This installer needs Ubuntu or Debian (apt-get not found)."

# ---------- find the app files ----------
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC_DIR=""
for d in "$HERE/.." "$HERE" "$PWD" "$PWD/podcast-studio" "$HERE/podcast-studio"; do
  if [[ -f "$d/server.js" && -d "$d/public" ]]; then SRC_DIR="$(cd "$d" && pwd)"; break; fi
done
[[ -n "$SRC_DIR" ]] || die "Can't find the app files. Unzip the package, then run:  cd podcast-studio && sudo bash deploy/setup.sh"

# ---------- settings file helpers ----------
# Values are written in double quotes with \ and " escaped, so any password characters are safe.
get_env() {
  [[ -f "$ENV_FILE" ]] || return 0
  local line; line=$(grep -m1 "^$1=" "$ENV_FILE" || true); line="${line#*=}"
  if [[ "$line" == \"*\" ]]; then line="${line:1:${#line}-2}"; line="${line//\\\"/\"}"; line="${line//\\\\/\\}"; fi
  printf '%s' "$line"
}
set_env() {
  local key="$1" val="$2" esc
  esc="${val//\\/\\\\}"; esc="${esc//\"/\\\"}"
  touch "$ENV_FILE"
  if grep -q "^$key=" "$ENV_FILE"; then
    local tmp; tmp=$(mktemp)
    K="$key" V="\"$esc\"" awk 'BEGIN{FS="="} $1==ENVIRON["K"]{print ENVIRON["K"] "=" ENVIRON["V"]; next} {print}' "$ENV_FILE" > "$tmp"
    cat "$tmp" > "$ENV_FILE"; rm -f "$tmp"
  else
    printf '%s="%s"\n' "$key" "$esc" >> "$ENV_FILE"
  fi
}

FRESH=1; [[ -f "$ENV_FILE" ]] && FRESH=0
INTERACTIVE=0; [[ -t 0 && $ASSUME_YES -eq 0 ]] && INTERACTIVE=1

ask() { # ask VAR "Question" "default" [secret]
  local __var="$1" q="$2" def="${3:-}" secret="${4:-}" ans
  if [[ -n "$secret" ]]; then read -r -s -p "$q: " ans; echo; else read -r -p "$q${def:+ [$def]}: " ans; fi
  printf -v "$__var" '%s' "${ans:-$def}"
}

# On updates, default to the domain that's already configured
[[ -z "$DOMAIN" ]] && DOMAIN="$(get_env TURN_HOST)"

if [[ $FRESH -eq 1 && $INTERACTIVE -eq 1 ]]; then
  echo
  echo "  Podcast Studio setup — press Enter to accept the [default]."
  echo
  [[ -z "$DOMAIN" ]] && ask DOMAIN "Web address for your studio (e.g. studio.example.com)"
  [[ $SET_NAME -eq 0 ]] && { ask ROOM_NAME "Studio name shown on the page" "Podcast Studio"; SET_NAME=1; }
  if [[ $SET_PASSWORD -eq 0 ]]; then
    ask PASSWORD "Room password (guests type this to join; blank = no password)" "" secret; SET_PASSWORD=1
  fi
  if [[ $SET_ADMIN -eq 0 ]]; then
    ask ADMIN_PASSWORD "Host password (lets you remove people; blank = everyone can)" "" secret; SET_ADMIN=1
  fi
  if [[ -z "$LOGO" ]]; then
    ask LOGO "Path to your logo (PNG, JPG, WebP or SVG on this server; blank = built-in)" ""
  fi
  [[ -z "$COLOR" ]] && ask COLOR "Accent color as hex" "#8a9a4b"
  echo
fi

[[ -n "$DOMAIN" ]] || die "No web address given. Use:  sudo bash deploy/setup.sh --domain studio.example.com   (or run it without options to be asked)"
DOMAIN="$(printf '%s' "$DOMAIN" | tr 'A-Z' 'a-z' | sed -E 's#^https?://##; s#/.*$##')"
[[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] || die "'$DOMAIN' doesn't look like a web address (example: studio.example.com)."

if [[ -n "$COLOR" ]]; then
  [[ "$COLOR" == \#* ]] || COLOR="#$COLOR"
  [[ "$COLOR" =~ ^#[0-9a-fA-F]{6}$ ]] || die "Color must be a 6-digit hex code like #8a9a4b (got '$COLOR')."
fi
if [[ -n "$LOGO" && "$LOGO" != "default" ]]; then
  LOGO="${LOGO/#\~/$HOME}"
  [[ -f "$LOGO" ]] || die "Logo file not found: $LOGO  (copy it to the server first, e.g. with scp)"
fi
[[ $SET_PASSWORD -eq 1 && -n "$PASSWORD" && ${#PASSWORD} -lt 6 ]] && warn "The room password is short — anyone who guesses it can join and download recordings."
[[ $SET_ADMIN -eq 1 && -n "$ADMIN_PASSWORD" && ${#ADMIN_PASSWORD} -lt 8 ]] && warn "The host password is short — anyone who guesses it can remove people."
[[ $SET_ADMIN -eq 1 && -n "$ADMIN_PASSWORD" && "$ADMIN_PASSWORD" == "$PASSWORD" ]] && die "Host password must be different from the room password."

# ---------- DNS check (warn only) ----------
DNS_IP="$( (getent ahostsv4 "$DOMAIN" 2>/dev/null || true) | awk 'NR==1{print $1}')"
MY_IPS="$(hostname -I 2>/dev/null || true) $(curl -fsS -4 --max-time 5 https://api.ipify.org 2>/dev/null || true)"
if [[ -z "$DNS_IP" ]]; then
  warn "$DOMAIN doesn't resolve yet. Add a DNS A record pointing it at this server, or the HTTPS certificate will fail."
elif ! grep -qw "$DNS_IP" <<<"$MY_IPS"; then
  warn "$DOMAIN points to $DNS_IP, which doesn't look like this server ($MY_IPS)."
  warn "If you use Cloudflare, set the record to 'DNS only' (grey cloud)."
fi
if [[ ( -z "$DNS_IP" || ! "$MY_IPS" =~ $DNS_IP ) && $INTERACTIVE -eq 1 ]]; then
  read -r -p "Continue anyway? [y/N] " yn; [[ "$yn" =~ ^[Yy] ]] || exit 1
fi

# ---------- system ----------
say "Swap file (keeps a 1 GB server comfortable)"
if ! swapon --show | grep -q '/swapfile'; then
  fallocate -l 1G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
  chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

say "Installing packages (Node.js, ffmpeg, Caddy, coturn, zip)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y -qq
apt-get install -y -qq nodejs ffmpeg coturn caddy ufw openssl curl zip >/dev/null
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
(( NODE_MAJOR >= 18 )) || die "Node 18+ is required (found $(node -v))."

# ---------- app files ----------
say "Installing app files"
id -u studio >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin studio
mkdir -p "$APP_DIR" "$DATA_DIR" "$BRAND_DIR"
# Older versions kept a custom logo inside the app folder — move it to branding so it survives
if [[ -z "$LOGO" && -f "$APP_DIR/public/logo.png" && ! -e "$BRAND_DIR/logo.png" && ! -e "$BRAND_DIR/logo.svg" ]] \
   && ! cmp -s "$APP_DIR/public/logo.png" "$SRC_DIR/public/logo.png"; then
  say "Keeping your existing custom logo"
  for f in logo.png favicon.png apple-touch-icon.png; do [[ -f "$APP_DIR/public/$f" ]] && cp "$APP_DIR/public/$f" "$BRAND_DIR/$f"; done
fi
cp "$SRC_DIR/server.js" "$APP_DIR/"
rm -rf "$APP_DIR/public" && cp -r "$SRC_DIR/public" "$APP_DIR/public"

# ---------- logo ----------
if [[ "$LOGO" == "default" ]]; then
  say "Switching back to the built-in logo"
  rm -f "$BRAND_DIR"/logo.png "$BRAND_DIR"/logo.svg "$BRAND_DIR"/favicon.png "$BRAND_DIR"/apple-touch-icon.png
elif [[ -n "$LOGO" ]]; then
  say "Installing your logo"
  rm -f "$BRAND_DIR"/logo.png "$BRAND_DIR"/logo.svg "$BRAND_DIR"/favicon.png "$BRAND_DIR"/apple-touch-icon.png
  case "${LOGO,,}" in
    *.svg)
      cp "$LOGO" "$BRAND_DIR/logo.svg"
      warn "SVG logos are shown on the page; the browser-tab icon stays the built-in one (use a PNG to change that too)." ;;
    *)
      # Page logo: up to 400 px tall, transparency kept
      ffmpeg -v error -y -i "$LOGO" -vf "format=rgba,scale=-2:'min(400,ih)':flags=lanczos" -frames:v 1 -update 1 "$BRAND_DIR/logo.png" \
        || die "Couldn't read the logo image. Use a PNG, JPG or WebP file."
      # Browser-tab and phone icons: logo centred on a dark tile so light logos stay visible
      for spec in "favicon.png:64:54" "apple-touch-icon.png:180:152"; do
        IFS=: read -r name size inner <<<"$spec"
        ffmpeg -v error -y -f lavfi -i "color=c=0x1b1c19:s=${size}x${size},format=rgba" -i "$LOGO" \
          -filter_complex "[1]format=rgba,scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos[l];[0][l]overlay=(W-w)/2:(H-h)/2:format=auto" \
          -frames:v 1 -update 1 "$BRAND_DIR/$name"
      done ;;
  esac
fi
chown -R studio:studio "$DATA_DIR"

# ---------- settings ----------
say "Saving settings ($ENV_FILE)"
if [[ $FRESH -eq 1 ]]; then
  : > "$ENV_FILE"
  set_env PORT 3000
  set_env HOST 127.0.0.1
  set_env ROOM_NAME "${ROOM_NAME:-Podcast Studio}"
  set_env ROOM_PASSWORD "$PASSWORD"
  set_env ADMIN_PASSWORD "$ADMIN_PASSWORD"
  set_env BAN_MINUTES 15
  set_env MAX_PEERS 5
  set_env DATA_DIR "$DATA_DIR"
  set_env TURN_SECRET "$(openssl rand -hex 24)"
  set_env MAX_MP3_MB 150
  set_env ACCENT_COLOR "${COLOR:-#8a9a4b}"
else
  [[ $SET_NAME -eq 1 ]]     && set_env ROOM_NAME "$ROOM_NAME"
  [[ $SET_PASSWORD -eq 1 ]] && set_env ROOM_PASSWORD "$PASSWORD"
  [[ $SET_ADMIN -eq 1 ]]    && set_env ADMIN_PASSWORD "$ADMIN_PASSWORD"
  [[ -n "$COLOR" ]]         && set_env ACCENT_COLOR "$COLOR"
fi
set_env TURN_HOST "$DOMAIN"
chmod 640 "$ENV_FILE"; chown root:studio "$ENV_FILE"

# Settings changed in the admin panel live in $DATA_DIR/settings.json and normally win.
# Anything set with an option just now should win instead, so drop it from there.
OVERRIDES="$DATA_DIR/settings.json"
if [[ -f "$OVERRIDES" ]]; then
  DROP=()
  [[ $SET_NAME -eq 1 ]]     && DROP+=(ROOM_NAME)
  [[ $SET_PASSWORD -eq 1 ]] && DROP+=(ROOM_PASSWORD)
  [[ $SET_ADMIN -eq 1 ]]    && DROP+=(ADMIN_PASSWORD)
  [[ -n "$COLOR" ]]         && DROP+=(ACCENT_COLOR)
  if [[ ${#DROP[@]} -gt 0 ]]; then
    node -e 'const f=process.argv[1];const o=JSON.parse(require("fs").readFileSync(f,"utf8"));for(const k of process.argv.slice(2))delete o[k];require("fs").writeFileSync(f,JSON.stringify(o,null,2))' "$OVERRIDES" "${DROP[@]}"
  fi
  chown studio:studio "$OVERRIDES"; chmod 600 "$OVERRIDES"
fi
# effective value = admin panel's, if set there, otherwise the settings file's
eff() {
  local js='const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const k=process.argv[2];if(!(k in o))process.exit(3);process.stdout.write(String(o[k]))'
  if [[ -f "$OVERRIDES" ]]; then local v; v="$(node -e "$js" "$OVERRIDES" "$1" 2>/dev/null)" && { printf '%s' "$v"; return; }; fi
  get_env "$1"
}
TURN_SECRET="$(get_env TURN_SECRET)"

# ---------- services ----------
say "App service"
cat > /etc/systemd/system/podcast-studio.service <<EOF
[Unit]
Description=Podcast Studio
After=network-online.target
Wants=network-online.target

[Service]
User=studio
Group=studio
Environment=CONFIG_FILE=$ENV_FILE
WorkingDirectory=$APP_DIR
ExecStart=/usr/bin/env node $APP_DIR/server.js
Restart=always
RestartSec=2
MemoryMax=400M
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

say "TURN relay (helps people behind strict routers connect)"
cat > /etc/turnserver.conf <<EOF
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=$TURN_SECRET
realm=$DOMAIN
min-port=49160
max-port=49200
total-quota=60
no-cli
no-tls
no-dtls
no-multicast-peers
no-loopback-peers
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
log-file=syslog
simple-log
EOF
[[ -f /etc/default/coturn ]] && sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn

say "HTTPS (Caddy, free automatic certificate)"
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	# no "encode gzip" here: compression holds back the live event stream
	reverse_proxy 127.0.0.1:3000 {
		flush_interval -1
	}
}
EOF

say "Firewall"
for rule in OpenSSH 80/tcp 443/tcp 3478/tcp 3478/udp 49160:49200/udp; do ufw allow "$rule" >/dev/null; done
ufw --force enable >/dev/null

systemctl daemon-reload
systemctl enable podcast-studio coturn caddy >/dev/null 2>&1 || true
# Always restart (not reload): some Caddy builds crash on reload
systemctl restart podcast-studio coturn caddy

sleep 2
curl -fsS http://127.0.0.1:3000/api/config >/dev/null || die "The app didn't start — check:  journalctl -u podcast-studio -n 50"

NAME_NOW="$(eff ROOM_NAME)"; PW_NOW="$(eff ROOM_PASSWORD)"; ADMIN_NOW="$(eff ADMIN_PASSWORD)"
echo
echo "  ✅ $NAME_NOW is running:  https://$DOMAIN"
echo
if [[ -n "$PW_NOW" ]]; then echo "     Room password:  $PW_NOW"; else echo "     Room password:  (none — anyone with the link can join)"; fi
if [[ -n "$ADMIN_NOW" ]]; then echo "     Host password:  $ADMIN_NOW   (type this instead of the room password to get Remove buttons)"; else echo "     Host password:  (none — everyone in the room can remove people)"; fi
echo
echo "     Recordings:     $DATA_DIR/recordings"
echo "     Change things:  sudo bash deploy/setup.sh --logo file.png | --color \"#hex\" | --password ... | --host-password ... | --name \"...\""
echo "     If the page doesn't load in a minute, check DNS points here and see:  journalctl -u caddy -n 30"
echo
