# Baby Cam (v28, cloud)

A one-screen phone app for the Maxi-Cosi CS09S. It shows live video and has sound on/off, hold-to-talk, the front light on/off, night mode on/off, pan/tilt, pinch zoom and the room temperature and humidity. It works at home and away, and needs **no computer at home**.

```
phone app (GitHub Pages, https) ──handshake, buttons──▶ relay (Cloudflare Worker, free) ──signed calls──▶ Tuya cloud ──▶ camera
phone ◀═══════════════════ live video (WebRTC, straight from the camera or via Tuya's relay) ═══════════════════ camera
```

The app can't call Tuya directly: Tuya blocks requests from web pages, and every call must be signed with a secret that can't sit in a public page. The relay holds that secret, signs the calls, and passes the video handshake to the camera. The video itself doesn't go through the relay.

## Repo layout

- `index.html`, `manifest.webmanifest`, `sw.js`, `icon-*.png`: the app, served by GitHub Pages
- `cloud/worker.js`: the relay
- `cloud/wrangler.toml`: settings for deploying the relay from the command line (optional)

## One-time setup

The camera must be in the **Tuya Smart** app (it already is).

### 1. Tuya developer account (free)

1. Sign up at https://platform.tuya.com and log in.
2. **Cloud > Development > Create Cloud Project.** Any name, industry **Smart Home**, development method **Smart Home**, data center **Central Europe** (the camera's account is on Tuya's EU servers). If Tuya offers a list of services, keep the defaults and add **IoT Video Live Stream**.
3. In the project, open **Service API** and check that **IoT Core**, **Authorization Token Management** and **IoT Video Live Stream** are listed. Add any that are missing with **Go to Authorize**.
4. Open **Devices > Link App Account > Add App Account**. A QR code appears. In the Tuya Smart app, tap **Me**, then the scan icon at the top right, and scan it. Choose automatic linking. The camera should now be listed under **Devices**.
5. Write down three things:
   - **Access ID** and **Access Secret**, from the project's **Overview** tab
   - the camera's **Device ID**, from the **Devices** tab

IoT Core is free but runs as a trial that must be extended every 6 months: **Cloud > Development > your project > Service API > IoT Core > Extend Trial Period**. If it lapses, the app shows "Camera unavailable" until you extend it.

### 2. The relay (free Cloudflare account)

1. Sign up at https://dash.cloudflare.com.
2. **Workers & Pages > Create > Create Worker.** Name it `baby-cam` and click **Deploy**.
3. Click **Edit code**, delete everything in `worker.js`, paste in the whole of [`cloud/worker.js`](cloud/worker.js), and click **Deploy**.
4. Go to the worker's **Settings > Variables and Secrets** and add:

   | Name | Type | Value |
   |---|---|---|
   | `TUYA_CLIENT_ID` | Secret | Access ID |
   | `TUYA_CLIENT_SECRET` | Secret | Access Secret |
   | `TUYA_DEVICE_ID` | Secret | Device ID |
   | `APP_KEY` | Secret | a passcode you make up; each phone types it once |
   | `TUYA_REGION` | Text | `eu` |
   | `ALLOWED_ORIGIN` | Text | `https://djgraver.github.io` |

5. Note the worker's address, like `https://baby-cam.<your-name>.workers.dev`. Opening it in a browser should say "Baby Cam relay is running."

Check that the relay can see the camera (works in fish and bash; put in your passcode and address):

```
curl -H "X-Key: YOUR-PASSCODE" https://baby-cam.YOUR-NAME.workers.dev/api/diag
```

It shows the camera's name and online state, its datapoints (front light is 101, night mode 108, pan/tilt 119 and 116, temperature 142, humidity 143) and whether Tuya offers WebRTC video for it. An error there names the step that failed.

**Command-line alternative** (instead of steps 2 to 4), on CachyOS:

```
sudo pacman -S --needed nodejs npm
cd ~/baby-cam/cloud
npx wrangler login
npx wrangler deploy
npx wrangler secret put TUYA_CLIENT_ID
npx wrangler secret put TUYA_CLIENT_SECRET
npx wrangler secret put TUYA_DEVICE_ID
npx wrangler secret put APP_KEY
```

Then add `TUYA_REGION` and `ALLOWED_ORIGIN` in the dashboard as in step 4.

**Updating the relay** after a change to `cloud/`:

```
cd ~/baby-cam && git pull && cd cloud && npx wrangler deploy
```

This keeps your variables and secrets. It's better than pasting the code into the dashboard, because it also applies the `[placement]` setting in `wrangler.toml`, which runs the relay next to Tuya's servers in Frankfurt. The dashboard has no field for that, and video starts noticeably slower without it.

### 3. Point the app at the relay

Set `RELAY` near the top of the script in `index.html` to the worker's address and push to main. GitHub Pages then serves the app at https://djgraver.github.io/baby-cam/.

## Phones (iPhone and Android, anywhere)

Open https://djgraver.github.io/baby-cam/ and add it to the home screen:
- **iPhone (Safari):** Share > Add to Home Screen.
- **Android (Chrome):** menu > Install app (or Add to Home screen).

On first open the app asks for the passcode (`APP_KEY`) once. A link like `https://djgraver.github.io/baby-cam/#key=PASSCODE` fills it in for you. A phone that already has the old home-screen icon keeps it: the icon opens the new app (you may need to open it twice the first time, or tap "Update ready").

## Using it

The app always shows in landscape: hold the phone sideways. If your phone is upright, the whole console rotates.

- **Day / Night switch:** Day leaves night vision on auto; Night forces infrared on.
- **Mute:** sound is always on when the app opens (it starts with your first tap, as browsers require); Mute lights up while muted.
- **Light:** turns the camera's front status light on or off; it lights up when on.
- **Talk:** hold to speak through the camera.
- **D-pad:** press an arrow to move the camera one short step (`PTZ_STEP_MS` in `index.html`). Keep holding to keep moving until you release; it stops by itself after 4 seconds.
- **Zoom:** pinch the picture to zoom in up to 5×, drag to look around, and double-tap (or tap the zoom label) to go back. This enlarges the picture on the phone; the camera has no zoom of its own.
- **Palette button** (next to the LCD): cycles through four colour skins, Classic, Midnight, Lagoon and Sweetheart. Each phone remembers its choice.
- **Version** (top right of the picture): tap it to see how long each step of the last video start took.
- **LCD:** room temperature and humidity, as last reported by the camera. The backlight turns teal below 16 °C and orange at 26 °C and up (`TOO_COLD` and `TOO_HOT` in `index.html`).

## Limits

- Everything goes through Tuya's cloud, so the app needs internet at both ends. The Tuya Smart app still works as a backup viewer.
- Cloudflare's free plan allows 100,000 relay calls a day; the app uses a few per minute while open.
