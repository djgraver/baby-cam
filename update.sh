#!/usr/bin/env bash
# Pull the latest version and restart the helper.
set -euo pipefail
[ "$(id -u)" -ne 0 ] || { echo "Run ./update.sh without sudo (it asks for sudo itself only to restart)."; exit 1; }
cd "$(dirname "$0")"
git pull --ff-only
.venv/bin/pip install -q -r helper/requirements.txt
sudo systemctl restart babycam babycam-go2rtc
echo "Updated to $(git log -1 --format='%h %s')"
