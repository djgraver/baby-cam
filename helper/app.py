#!/usr/bin/env python3
"""Baby cam helper (v14): serves the PWA, proxies WebRTC signalling to go2rtc,
and sends night-mode / pan-tilt commands to the camera over the Tuya LAN protocol.

Run:            python3 app.py
Inspect DPs:    python3 app.py dps
"""
import json
import os
import select
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

def env(name, default=None):
    v = os.environ.get(name)
    return v if v not in (None, "") else default

PORT = int(env("PORT", "8080"))
GO2RTC = env("GO2RTC_URL", "http://127.0.0.1:1984").rstrip("/")
STREAM = env("STREAM", "baby")
WEB_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web")

CAM_IP = env("CAM_IP", "192.168.1.39")
DEV_ID = env("TUYA_DEVICE_ID")
LOCAL_KEY = env("TUYA_LOCAL_KEY")
TUYA_VERSION = float(env("TUYA_VERSION", "3.3"))  # the CS09S speaks 3.3

# Standard Tuya camera datapoints. Verify with `python3 app.py dps` and override in .env if needed.
DP_NIGHT = env("DP_NIGHT", "108")
NIGHT_ON = env("NIGHT_ON", "2")    # "2" = IR forced on
NIGHT_OFF = env("NIGHT_OFF", "0")  # "0" = auto (IR comes on when dark); "1" would force IR off
DP_PTZ = env("DP_PTZ", "119")
DP_PTZ_STOP = env("DP_PTZ_STOP", "116")
PTZ_DIRS = {
    "up": env("PTZ_UP", "0"),
    "right": env("PTZ_RIGHT", "2"),
    "down": env("PTZ_DOWN", "4"),
    "left": env("PTZ_LEFT", "6"),
}
DP_LIGHT = env("DP_LIGHT", "101")        # front status light, bool
DP_TEMP = env("DP_TEMP", "142")          # °C, plain integer
DP_HUMIDITY = env("DP_HUMIDITY", "143")  # %, plain integer
ROOM_FILE = os.path.join(os.path.dirname(WEB_DIR), ".room.json")  # last reading, kept across restarts
PTZ_MAX_SECONDS = float(env("PTZ_MAX_SECONDS", "4"))  # safety stop if the release is lost


class Camera:
    """Single persistent Tuya LAN connection, serialised with a lock, reconnects on error."""

    def __init__(self):
        self.lock = threading.Lock()
        self.dev = None
        self.stop_timer = None
        self.last_dps = {}

    def _device(self):
        if self.dev is None:
            if not (DEV_ID and LOCAL_KEY):
                raise RuntimeError("TUYA_DEVICE_ID / TUYA_LOCAL_KEY not set")
            import tinytuya
            d = tinytuya.Device(DEV_ID, CAM_IP, LOCAL_KEY, version=TUYA_VERSION,
                                persist=True, connection_timeout=3, connection_retry_limit=1)
            self.dev = d
        return self.dev

    def _call(self, fn):
        with self.lock:
            for attempt in (1, 2):
                try:
                    res = fn(self._device())
                    if isinstance(res, dict) and res.get("Error"):
                        raise RuntimeError(res.get("Error"))
                    return res
                except Exception:
                    try:
                        if self.dev:
                            self.dev.close()
                    except Exception:
                        pass
                    self.dev = None
                    if attempt == 2:
                        raise
                    # The camera allows one connection and refuses new ones for a few seconds after a drop.
                    time.sleep(2)

    def set(self, dp, value):
        res = self._call(lambda d: d.set_value(dp, value, nowait=True))
        self.last_dps[str(dp)] = value
        return res

    @staticmethod
    def _receive(d):
        # Keep-alive replies are empty. Without this, tinytuya waits 3 s for another message
        # after each one, holding the lock and delaying a pan/tilt stop.
        d.set_retry(False)
        try:
            return d.receive()
        finally:
            d.set_retry(True)

    def _merge(self, r):
        if isinstance(r, dict):
            self.last_dps.update(r.get("dps") or {})

    def status(self):
        # This camera returns an empty status(); it reports night mode and the light when asked with updatedps,
        # one DP per message. Temperature and humidity can't be asked for: see listen().
        # (Don't updatedps a wide range of DPs: that can make the camera restart.)
        def get(d):
            want = (DP_NIGHT, DP_LIGHT)
            got = set()
            r = d.updatedps([int(k) for k in want], nowait=True)
            if isinstance(r, dict) and r.get("Error"):
                return r
            end = time.time() + 1
            while d.socket and select.select([d.socket], [], [], max(0, end - time.time()))[0]:
                r = self._receive(d)
                if isinstance(r, dict) and r.get("Error"):
                    return r
                self._merge(r)
                got.update(k for k in want if k in ((r or {}).get("dps") or {}))
                if len(got) == len(want) or time.time() >= end:
                    break
            return {"dps": dict(self.last_dps)}
        return self._call(get) or {}

    def listen(self):
        """Background thread: the camera sends temperature and humidity only when it chooses to
        (e.g. when they change), so stay connected and keep the latest values."""
        try:
            if time.time() - os.path.getmtime(ROOM_FILE) < 3600:
                with open(ROOM_FILE) as f:
                    self._merge({"dps": json.load(f)})
        except (OSError, ValueError):
            pass
        beat = saved = 0
        while True:
            try:
                with self.lock:
                    d = self._device()
                    if d.socket is None or time.time() - beat > 9:
                        r = d.heartbeat(nowait=True)
                        if isinstance(r, dict) and r.get("Error"):
                            raise RuntimeError(r["Error"])
                        beat = time.time()
                    sock = d.socket
                # Wait without the lock so button presses are never held up.
                if sock and select.select([sock], [], [], 1)[0]:
                    with self.lock:
                        if self.dev is d and d.socket is sock and select.select([sock], [], [], 0)[0]:
                            r = self._receive(d)
                            if isinstance(r, dict) and r.get("Error"):
                                raise RuntimeError(r["Error"])
                            self._merge(r)
                room = {k: self.last_dps[k] for k in (DP_TEMP, DP_HUMIDITY) if k in self.last_dps}
                if room and time.time() - saved > 60:
                    with open(ROOM_FILE, "w") as f:
                        json.dump(room, f)
                    saved = time.time()
            except Exception:
                with self.lock:
                    try:
                        if self.dev:
                            self.dev.close()
                    except Exception:
                        pass
                    self.dev = None
                time.sleep(5)

    def night(self, on):
        self.set_confirmed(DP_NIGHT, NIGHT_ON if on else NIGHT_OFF)

    def light(self, on):
        self.set_confirmed(DP_LIGHT, bool(on))

    def set_confirmed(self, dp, value):
        # Wait for the camera's acknowledgement so the app knows the change took effect.
        def send(d):
            r = d.set_value(dp, value, nowait=False)
            self._merge(r)
            # A timeout waiting for the reply (tinytuya error 902) still means the command was sent.
            if isinstance(r, dict) and str(r.get("Err")) == "902":
                return None
            return r
        self._call(send)
        self.last_dps[str(dp)] = value

    def ptz(self, direction):
        if self.stop_timer:
            self.stop_timer.cancel()
            self.stop_timer = None
        if direction == "stop":
            self.set(DP_PTZ_STOP, True)
            return
        self.set(DP_PTZ, PTZ_DIRS[direction])
        self.stop_timer = threading.Timer(PTZ_MAX_SECONDS, lambda: self._safe_stop())
        self.stop_timer.daemon = True
        self.stop_timer.start()

    def _safe_stop(self):
        try:
            self.set(DP_PTZ_STOP, True)
        except Exception:
            pass


cam = Camera()


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB_DIR, **kw)

    def log_message(self, fmt, *args):
        if env("QUIET") is None:
            super().log_message(fmt, *args)

    def end_headers(self):
        path = urlparse(self.path).path
        if path.startswith(("/api/", "/ctl/")) or path in ("/", "/index.html", "/sw.js"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/ctl/state":
            try:
                dps = cam.status().get("dps", {})
                night = dps.get(DP_NIGHT)
                num = lambda k: dps.get(k) if isinstance(dps.get(k), (int, float)) else None
                light = dps.get(DP_LIGHT)
                return self._json(200, {"night": None if night is None else str(night) == NIGHT_ON,
                                        "light": light if isinstance(light, bool) else None,
                                        "temp": num(DP_TEMP), "humidity": num(DP_HUMIDITY)})
            except Exception as e:
                return self._json(503, {"error": str(e)})
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            if path == "/api/webrtc":
                return self._proxy_webrtc()
            if path == "/ctl/night":
                on = bool(json.loads(self._body() or b"{}").get("on"))
                cam.night(on)
                return self._json(200, {"night": on})
            if path == "/ctl/light":
                on = bool(json.loads(self._body() or b"{}").get("on"))
                cam.light(on)
                return self._json(200, {"light": on})
            if path == "/ctl/ptz":
                d = json.loads(self._body() or b"{}").get("dir")
                if d not in (*PTZ_DIRS, "stop"):
                    return self._json(400, {"error": "bad dir"})
                cam.ptz(d)
                return self._json(200, {"ok": True})
        except Exception as e:
            return self._json(502, {"error": str(e)})
        self._json(404, {"error": "not found"})

    def _proxy_webrtc(self):
        # Always the configured stream, whatever the client asks for.
        req = urllib.request.Request(
            f"{GO2RTC}/api/webrtc?src={STREAM}", data=self._body(), method="POST",
            headers={"Content-Type": self.headers.get("Content-Type", "application/sdp")})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                body, code, ctype = r.read(), r.status, r.headers.get("Content-Type", "application/sdp")
        except urllib.error.HTTPError as e:
            body, code, ctype = e.read(), e.code, "text/plain"
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "dps":
        print(json.dumps(cam.status(), indent=2))
        return
    threading.Thread(target=cam.listen, daemon=True).start()
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"baby cam on http://0.0.0.0:{PORT}  (go2rtc {GO2RTC}, stream '{STREAM}', camera {CAM_IP})")
    srv.serve_forever()


if __name__ == "__main__":
    main()
