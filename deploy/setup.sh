#!/usr/bin/env bash
# Podcast Studio — one-shot installer for a 1 GB Linode Nanode
# Tested target: Ubuntu 24.04 LTS or Debian 12.
#
#   sudo bash deploy/setup.sh studio.yourdomain.com [room-password] [room-name] [host-password]
#
# Before running: point an A record for the domain at this Nanode's IP,
# otherwise the HTTPS certificate can't be issued.
# Safe to re-run later to update the app code (settings are kept).
set -euo pipefail

DOMAIN="${1:-}"
PASSWORD="${2:-}"
ROOM_NAME="${3:-Podcast Studio}"
ADMIN_PASSWORD="${4:-}"
if [[ -z "$DOMAIN" ]]; then
  echo "usage: sudo bash deploy/setup.sh studio.yourdomain.com [room-password] [room-name]"; exit 1
fi
if [[ $EUID -ne 0 ]]; then echo "Run with sudo."; exit 1; fi

# Find the app files: normally one level up from deploy/, but also accept
# setup.sh sitting next to server.js, or being run from the app folder.
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC_DIR=""
for d in "$HERE/.." "$HERE" "$PWD" "$PWD/podcast-studio" "$HERE/podcast-studio"; do
  if [[ -f "$d/server.js" && -d "$d/public" ]]; then SRC_DIR="$(cd "$d" && pwd)"; break; fi
done
if [[ -z "$SRC_DIR" ]]; then
  echo "Can't find the app files (server.js and the public folder)."
  echo "Unzip podcast-studio.zip and run:  cd podcast-studio && sudo bash deploy/setup.sh $DOMAIN ..."
  exit 1
fi
APP_DIR=/opt/podcast-studio
DATA_DIR=/var/lib/podcast-studio
ENV_FILE=/etc/podcast-studio.env

echo "==> Swap (keeps a 1 GB box happy during installs and ffmpeg conversions)"
if ! swapon --show | grep -q '/swapfile'; then
  fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "==> Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y nodejs ffmpeg coturn caddy ufw openssl
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if (( NODE_MAJOR < 18 )); then echo "Node 18+ is required (found $(node -v))."; exit 1; fi

echo "==> App files"
id -u studio >/dev/null 2>&1 || useradd --system --home "$DATA_DIR" --shell /usr/sbin/nologin studio
mkdir -p "$APP_DIR" "$DATA_DIR"
cp "$SRC_DIR/server.js" "$APP_DIR/"
rm -rf "$APP_DIR/public" && cp -r "$SRC_DIR/public" "$APP_DIR/public"
chown -R studio:studio "$DATA_DIR"

echo "==> Settings ($ENV_FILE)"
if [[ ! -f "$ENV_FILE" ]]; then
  TURN_SECRET=$(openssl rand -hex 24)
  cat > "$ENV_FILE" <<EOF
PORT=3000
HOST=127.0.0.1
ROOM_NAME=$ROOM_NAME
ROOM_PASSWORD=$PASSWORD
ADMIN_PASSWORD=$ADMIN_PASSWORD
BAN_MINUTES=15
MAX_PEERS=5
DATA_DIR=$DATA_DIR
TURN_HOST=$DOMAIN
TURN_SECRET=$TURN_SECRET
MAX_MP3_MB=150
EOF
  chmod 640 "$ENV_FILE"; chown root:studio "$ENV_FILE"
else
  echo "    keeping existing settings"
fi
TURN_SECRET=$(grep '^TURN_SECRET=' "$ENV_FILE" | cut -d= -f2-)

echo "==> systemd service"
cat > /etc/systemd/system/podcast-studio.service <<EOF
[Unit]
Description=Podcast Studio
After=network-online.target
Wants=network-online.target

[Service]
User=studio
Group=studio
EnvironmentFile=$ENV_FILE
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

echo "==> TURN relay (coturn) — lets people behind strict routers connect"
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

echo "==> HTTPS (Caddy, automatic Let's Encrypt certificate)"
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	# no "encode gzip" here: compression holds back the live event stream
	reverse_proxy 127.0.0.1:3000 {
		flush_interval -1
	}
}
EOF

echo "==> Firewall"
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 3478/tcp >/dev/null
ufw allow 3478/udp >/dev/null
ufw allow 49160:49200/udp >/dev/null
ufw --force enable >/dev/null

systemctl daemon-reload
systemctl enable --now podcast-studio
systemctl restart podcast-studio
systemctl enable coturn >/dev/null 2>&1 || true
systemctl restart coturn
systemctl enable caddy >/dev/null 2>&1 || true
systemctl restart caddy

sleep 2
if curl -fsS http://127.0.0.1:3000/api/config >/dev/null; then
  echo
  echo "Done. Open https://$DOMAIN"
  [[ -n "$PASSWORD" ]] && echo "Room password: $PASSWORD"
  [[ -n "$ADMIN_PASSWORD" ]] && echo "Host password (can remove people): $ADMIN_PASSWORD"
  echo "Settings: $ENV_FILE  (then: sudo systemctl restart podcast-studio)"
  echo "Recordings are stored in $DATA_DIR/recordings"
else
  echo "The app didn't start — check: journalctl -u podcast-studio -n 50"; exit 1
fi
