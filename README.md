# Baby Cam (v14)

A one-screen phone app for the Maxi-Cosi CS09S, for use on home Wi-Fi. It shows live video and has sound on/off, night mode on/off, and pan/tilt (hold an arrow to move). Nothing else.

```
phone (home Wi-Fi) ──http://PC:8080──▶ helper/app.py ──Tuya LAN: night mode, pan/tilt──▶ camera 192.168.1.39
                   ◀──WebRTC video──── go2rtc ◀──── Tuya cloud (WebRTC) ◀─────────────── camera
```

A phone browser can't talk to the camera directly, so a small helper runs on the home PC. **go2rtc** turns the camera feed into WebRTC, and **helper/app.py** serves the app, sends the camera commands, and proxies the WebRTC handshake.

## Repo layout

- `web/`: the app (one HTML file, manifest, icons)
- `helper/app.py`: helper server, plus the `dps` tool
- `helper/tuya_key.py`: prints the camera's device ID and local key from your Tuya Smart account
- `go2rtc.yaml`: video source and WebRTC settings
- `.env.example`: copy it to `.env` (git-ignored; holds the camera key)
- `install-linux.sh`: one-time install as systemd services, running from this checkout
- `update.sh`: `git pull` and restart

## Setup on the home PC

```
git clone https://github.com/djgraver/baby-cam && cd baby-cam
cp .env.example .env
python3 -m venv .venv && .venv/bin/pip install -r helper/requirements.txt
```

The CS09S has no local video stream (no RTSP/ONVIF; only port 6668 for control), so the video comes through Tuya's cloud. go2rtc can only log in with a **Tuya Smart** app account, not a Maxi-Cosi one.

### 1. Move the camera to the Tuya Smart app

1. In the Maxi-Cosi app, remove the camera.
2. Install **Tuya Smart** (not Smart Life) and create an account with email and password.
3. Reset the camera (hold its reset button until it beeps or the light flashes), then in Tuya Smart choose **Add device > Cameras > Smart Camera** and follow the QR-code pairing.

The camera disappears from the Maxi-Cosi app. Tuya Smart works as a backup viewer.

### 2. Device ID, local key and login

```
.venv/bin/pip install requests cryptography
.venv/bin/python helper/tuya_key.py
```

It logs in the same way go2rtc does and prints `TUYA_DEVICE_ID`, `TUYA_LOCAL_KEY` and `TUYA_HOST`. Put those values in `.env`, along with your Tuya Smart `TUYA_EMAIL` and `TUYA_PASSWORD`, which go2rtc uses for the video. Then check the controls:

```
bash -c 'set -a; . ./.env; set +a; .venv/bin/python helper/app.py dps'
```

The camera speaks Tuya protocol 3.3, allows one local connection at a time, and only reports datapoints when asked. Night vision is on 108 (`"0"` auto, `"1"` off, `"2"` on), pan/tilt on 119 (`"0"` up, `"2"` right, `"4"` down, `"6"` left) and stop on 116. Override them in `.env` if needed.

### 3. Install and start

```
sudo ./install-linux.sh
```

It prints the address for the phones. To check the video, open http://localhost:1984 (go2rtc) on the PC and click **baby**.

Give the PC a fixed IP in your router (a DHCP reservation) so the phone shortcut keeps working. The PC must also stay awake.

## Phones (iPhone and Android, on home Wi-Fi)

Open `http://<PC-IP>:8080` and add it to the home screen:
- **iPhone (Safari):** Share > Add to Home Screen. It opens fullscreen.
- **Android (Chrome):** menu > Add to Home screen. It opens in a Chrome tab, and the first tap makes it fullscreen.

## Using it

The app always shows in landscape: hold the phone sideways. If your phone is upright, the whole console rotates.

- **Screen:** live video. The LED top-left turns green when it's live.
- **LCD readout:** room temperature and humidity. The camera won't answer when asked for these; it sends them on its own (on start-up and when they change), so the helper listens and keeps the latest reading, even across restarts (up to an hour old).
- **Day/Night switch:** Night forces infrared on (black and white). Day sets the camera back to auto, so IR still comes on when it's dark.
- **Light** (lights up when on): the camera's front status light on/off (DP 101).
- **Mute** (lights up when muted): sound is on by default. Browsers may block sound until your first touch, and it switches on then.
- **Talk** (hold): sends your voice to the camera's speaker. It only appears when the app runs on https, because browsers only allow the microphone there. On the plain http setup it's hidden.
- **D-pad:** hold to move the camera, release to stop. It also stops on its own after 4 s.
- On Android the first tap hides Chrome's address bar (fullscreen). Browsers need that tap; they won't go fullscreen on their own.
- It reconnects by itself after a drop, or when you switch back to it.
- The app shell is cached by a service worker (https only), so it opens instantly even with no network. When a new version is out, tap "Update ready".

## Updating

Push to `main`, then run `./update.sh` on the PC.
