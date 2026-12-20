#!/usr/bin/env bash
# Pull the latest version and restart the helper.
set -euo pipefail
cd "$(dirname "$0")"
git pull --ff-only
.venv/bin/pip install -q -r helper/requirements.txt
sudo systemctl restart babycam babycam-go2rtc
echo "Updated to $(git log -1 --format='%h %s')"
