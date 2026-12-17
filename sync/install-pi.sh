#!/usr/bin/env bash
# AB LIVE DHCP sync — Raspberry Pi (or any Debian/Ubuntu box) installer.
#   curl -fsSL https://raw.githubusercontent.com/TheTex141/AB-Live-DHCP/main/sync/install-pi.sh | sudo bash
# Run it again any time to update. Settings live in /etc/ablive-dhcp-sync.env (only root can read it).
set -euo pipefail
REPO="TheTex141/AB-Live-DHCP"
DIR=/opt/ablive-dhcp-sync
ENVF=/etc/ablive-dhcp-sync.env
SVC=ablive-dhcp-sync
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }

echo "== AB LIVE DHCP sync =="
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  echo "Installing Node.js…"
  apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
fi
node -v

echo "Downloading the latest version…"
TMP=$(mktemp -d)
curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/main" | tar -xz -C "$TMP"
SRC=$(find "$TMP" -maxdepth 1 -mindepth 1 -type d | head -1)
mkdir -p "$DIR" "$DIR/state"
cp "$SRC/sync/sync.js" "$SRC/sync/plan.js" "$SRC/public/dhcp-core.js" "$DIR/"
rm -rf "$TMP"
id -u ablive-dhcp >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin ablive-dhcp
chown -R ablive-dhcp:ablive-dhcp "$DIR/state"

if [ ! -f "$ENVF" ]; then
  echo
  echo "First-time settings (you can change them later in $ENVF):"
  exec 3</dev/tty
  read -r -p "Dream Machine address [https://10.70.1.1]: " URL <&3; URL=${URL:-https://10.70.1.1}
  read -r -s -p "UniFi API key (Settings → Control Plane → Integrations): " UKEY <&3; echo
  read -r -s -p "Sync key (dhcp.ablive.tech → UniFi sync → Make a new sync key): " SKEY <&3; echo
  umask 077
  cat > "$ENVF" <<CONF
DHCP_SYNC_KEY=$SKEY
UNIFI_URL=$URL
UNIFI_API_KEY=$UKEY
UNIFI_SITE=default
FIREBASE_API_KEY=AIzaSyBIfRxJfpr4t9gziz6XtfeW1hjMf_xwSHo
FIREBASE_DATABASE_URL=https://ab-live-dhcp-default-rtdb.europe-west1.firebasedatabase.app
SYNC_INTERVAL_SECONDS=30
UNIFI_VERIFY_TLS=0
STATE_DIR=$DIR/state
CONF
  chmod 600 "$ENVF"
fi

cat > /etc/systemd/system/$SVC.service <<UNIT
[Unit]
Description=AB LIVE DHCP sync (dhcp.ablive.tech → UniFi Dream Machine)
After=network-online.target
Wants=network-online.target

[Service]
User=ablive-dhcp
EnvironmentFile=$ENVF
Environment=DHCP_ENV_FILE=/nonexistent
ExecStart=$(command -v node) $DIR/sync.js
Restart=always
RestartSec=15
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DIR/state
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

echo
echo "Checking the connections…"
set -a; . "$ENVF"; set +a
sudo -u ablive-dhcp -E env DHCP_ENV_FILE=/nonexistent node "$DIR/sync.js" --check || true

# helper so you can run it by hand: sudo ablive-dhcp-sync --check | --dry-run | --once
cat > /usr/local/bin/ablive-dhcp-sync <<HELPER
#!/usr/bin/env bash
set -a; . $ENVF; set +a
exec sudo -u ablive-dhcp -E env DHCP_ENV_FILE=/nonexistent $(command -v node) $DIR/sync.js "\$@"
HELPER
chmod 755 /usr/local/bin/ablive-dhcp-sync

systemctl daemon-reload
systemctl enable --now $SVC >/dev/null
echo "Checking the connections…"
/usr/local/bin/ablive-dhcp-sync --check || true
systemctl restart $SVC
echo
echo "Done. The sync box is running and starts by itself after a reboot."
echo "  Watch it:     journalctl -u $SVC -f"
echo "  Settings:     sudo nano $ENVF   then   sudo systemctl restart $SVC"
echo "  Test:         sudo ablive-dhcp-sync --check      (or --dry-run to see what it would change)"
