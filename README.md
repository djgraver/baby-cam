# Baby Cam (v1)

A one-screen phone app for the Maxi-Cosi CS09S: live video, sound on/off, night mode on/off, and pan/tilt (hold an arrow to move). Nothing else.

```
phone: PWA from GitHub Pages (https://djgraver.github.io/baby-cam/)
   │  HTTPS over Tailscale                     WebRTC video over Tailscale
   ▼                                              ▼
home PC: helper/app.py (port 8080) ──────▶ go2rtc (8555) ◀── RTSP ── camera 192.168.1.39
                └──── Tuya LAN: night mode, pan/tilt ───────────────▶ camera
```

A phone browser can't talk to the camera directly, so a helper runs on the always-on PC at home. **go2rtc** turns the camera feed into WebRTC, and **helper/app.py** sends night mode and pan/tilt commands and proxies the WebRTC handshake. The app itself is static files in `docs/`, served by GitHub Pages. The helper also serves the same app at its own address, as a backup.

## Repo layout

- `docs/`: the PWA (GitHub Pages source: branch `main`, folder `/docs`)
- `helper/app.py`: helper web server, WebRTC proxy, camera commands, plus `dps` and `onvif-on` tools
- `go2rtc.yaml`: video source and WebRTC settings
- `.env.example`: settings template. Copy it to `.env`, which is git-ignored and holds the camera key.
- `install-linux.sh`: one-time install as systemd services, running from this checkout
- `update.sh`: `git pull` and restart

## Setup on the home PC

```
git clone https://github.com/djgraver/baby-cam && cd baby-cam
cp .env.example .env
python3 -m venv .venv && .venv/bin/pip install -r helper/requirements.txt
```

### 1. Device ID and local key

The camera is a rebadged Tuya device. Get its `devId` and `localKey` with the community login tool from [NicolaiVdS/maxicosi](https://github.com/NicolaiVdS/maxicosi) (`tools/login_test.py`). It logs in the way the Maxi-Cosi app does. It's unofficial code that takes your Maxi-Cosi password, so read it first.

```
.venv/bin/pip install requests cryptography
.venv/bin/python login_test.py      # email, password, country calling code
```

Put the values in `.env` as `TUYA_DEVICE_ID` and `TUYA_LOCAL_KEY`. The key changes if the camera is re-paired or reset.

### 2. Turn on the camera's local RTSP stream

On this camera, datapoint 253 is the ONVIF password and 255 switches ONVIF on:

```
set -a; . ./.env; set +a
.venv/bin/python helper/app.py onvif-on 'SomePassword123'
.venv/bin/python helper/app.py dps      # lists every datapoint
```

Put the password in `.env` as `ONVIF_PASS`. The defaults are standard Tuya values: night vision on 108 (`"1"` off, `"2"` on), pan/tilt on 119 (`"0"` up, `"2"` right, `"4"` down, `"6"` left) and stop on 116. If `dps` shows different ones, override them in `.env`.

### 3. Install and start

```
sudo ./install-linux.sh
```

Open http://localhost:1984 (go2rtc) and click **baby** to check the video. If ONVIF isn't on port 80, use **Add > ONVIF** there to find it and set `ONVIF_PORT` (e.g. `:8000`) in `.env`. The PC must never sleep.

**If ONVIF won't turn on:** pair the camera in the Tuya Smart app, add it in go2rtc under **Add > Tuya**, use that URL as the `baby` source (Option B in `go2rtc.yaml`), and remove the `preload` lines. This route goes through Tuya's cloud and is slower to start.

### 4. Remote access

1. Install [Tailscale](https://tailscale.com) on the PC and on every phone, all signed in to the same account.
2. On the PC: `sudo tailscale serve --bg 8080`. It prints an HTTPS address, for example `https://games.tail1234.ts.net`.

## Phones (iPhone and Android)

1. Turn on Tailscale on the phone. Its "VPN On Demand" or "Always-on VPN" setting keeps it on.
2. Open https://djgraver.github.io/baby-cam/ and add it to the home screen:
   - **iPhone (Safari):** Share > Add to Home Screen
   - **Android (Chrome):** menu > Install app
3. Open it from the home screen and enter the Tailscale address from step 4 the first time. On Android, Chrome may also ask once to allow access to devices on your network. Allow it.

To change the address later, tap the "Can't reach the helper" message.

## Using it

- Tap the picture to hide or show the buttons.
- Speaker: sound on/off. The video starts muted because phones block autoplay with sound.
- Moon: night vision (IR) on/off.
- Hold an arrow to move the camera. Release to stop. It also stops on its own after 4 s.
- It reconnects by itself after a drop, or when you switch back to it.

## Updating

Push to `main`. GitHub Pages updates the app, and phones get it on their next open. Bump `CACHE` in `docs/sw.js` with each release. On the PC, run `./update.sh`.
