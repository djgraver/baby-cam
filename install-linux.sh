#!/usr/bin/env bash
# Installs the baby cam helper on this Linux PC as two systemd services, running
# straight from this git checkout. Run once:  sudo ./install-linux.sh
# Update later with:  ./update.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
RUN_USER="${SUDO_USER:-$USER}"

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }
[ -f "$DIR/.env" ] || { echo "Create $DIR/.env first (cp .env.example .env and fill it in)"; exit 1; }
chmod 600 "$DIR/.env"

case "$(uname -m)" in
  x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; armv7l) ARCH=armv7 ;;
  *) echo "Unsupported CPU $(uname -m)"; exit 1 ;;
esac

mkdir -p "$DIR/bin"
if [ ! -x "$DIR/bin/go2rtc" ]; then
  echo "Downloading go2rtc ($ARCH)..."
  curl -fsSL -o "$DIR/bin/go2rtc" "https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_$ARCH"
  chmod +x "$DIR/bin/go2rtc"
fi

echo "Setting up Python..."
[ -d "$DIR/.venv" ] || python3 -m venv "$DIR/.venv"
"$DIR/.venv/bin/pip" install -q -r "$DIR/helper/requirements.txt"
chown -R "$RUN_USER" "$DIR/bin" "$DIR/.venv"

cat > /etc/systemd/system/babycam-go2rtc.service <<UNIT
[Unit]
Description=Baby cam video (go2rtc)
After=network-online.target
Wants=network-online.target

[Service]
User=$RUN_USER
EnvironmentFile=$DIR/.env
ExecStart=$DIR/bin/go2rtc -c $DIR/go2rtc.yaml
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/babycam.service <<UNIT
[Unit]
Description=Baby cam helper
After=network-online.target babycam-go2rtc.service
Wants=network-online.target

[Service]
User=$RUN_USER
EnvironmentFile=$DIR/.env
Environment=QUIET=1
ExecStart=$DIR/.venv/bin/python3 -u $DIR/helper/app.py
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT

# Let update.sh restart the services without a password prompt.
cat > /etc/sudoers.d/babycam <<SUDO
$RUN_USER ALL=(root) NOPASSWD: $(command -v systemctl) restart babycam babycam-go2rtc
SUDO
chmod 440 /etc/sudoers.d/babycam

# Open the app (8080) and video (8555) ports to the home network if a firewall is on.
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  NET=$(ip -4 route | awk '/proto kernel/ && /src/ {print $1; exit}')
  ufw allow from "${NET:-192.168.0.0/16}" to any port 8080 proto tcp >/dev/null
  ufw allow from "${NET:-192.168.0.0/16}" to any port 8555 >/dev/null
  echo "Firewall: opened 8080 and 8555 to ${NET:-192.168.0.0/16}"
elif command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
  firewall-cmd -q --permanent --add-port=8080/tcp --add-port=8555/tcp --add-port=8555/udp && firewall-cmd -q --reload
  echo "Firewall: opened 8080 and 8555"
fi

systemctl daemon-reload
systemctl enable babycam-go2rtc babycam >/dev/null
systemctl restart babycam-go2rtc babycam
echo
IP=$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')
echo "Running.  On your phones (home Wi-Fi): http://$IP:8080   go2rtc: http://localhost:1984"
echo "Logs:     journalctl -u babycam -u babycam-go2rtc -f"
