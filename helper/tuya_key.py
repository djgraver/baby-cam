#!/usr/bin/env python3
"""Print the device ID and local key of each camera on a *Tuya Smart* app account.

Uses the same web login that go2rtc uses (protect-*.ismartlife.me), so no Tuya
developer account is needed. Tries every region until the login works.

    .venv/bin/python helper/tuya_key.py            # asks for email and password
"""
import getpass
import hashlib
import json
import random
import sys

import requests
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import padding

REGIONS = [  # host, continent code (same list as go2rtc)
    ("protect-eu.ismartlife.me", "EU"), ("protect-we.ismartlife.me", "EU"),
    ("protect-us.ismartlife.me", "AZ"), ("protect-ue.ismartlife.me", "AZ"),
    ("protect-sg.ismartlife.me", "SG"), ("protect-in.ismartlife.me", "IN"),
    ("protect.ismartlife.me", "AY"),
]


def login(host, cc, email, password):
    s = requests.Session()
    s.headers.update({"Content-Type": "application/json; charset=utf-8", "Origin": f"https://{host}"})
    post = lambda path, body=None: s.post(f"https://{host}{path}", data=json.dumps(body) if body is not None else None, timeout=20).json()
    tok = post("/api/login/token", {"countryCode": cc, "username": email, "isUid": False})
    if not tok.get("success"):
        return None, tok.get("errorMsg")
    key = serialization.load_pem_public_key(
        f"-----BEGIN PUBLIC KEY-----\n{tok['result']['pbKey']}\n-----END PUBLIC KEY-----".encode())
    pw = key.encrypt(hashlib.md5(password.encode()).hexdigest().encode(), padding.PKCS1v15()).hex()
    path, field = ("/api/private/email/login", "email") if "@" in email else ("/api/private/phone/login", "mobile")
    r = post(path, {"countryCode": cc, field: email, "passwd": pw, "token": tok["result"]["token"],
                    "ifencrypt": 1, "options": '{"group":1}'})
    if not r.get("success"):
        return None, r.get("errorMsg")
    return post, None


def main():
    email = input("Tuya Smart email: ").strip()
    password = getpass.getpass("Password: ")
    for host, cc in REGIONS:
        post, err = login(host, cc, email, password)
        if not post:
            print(f"  {host}: {err}", file=sys.stderr)
            continue
        print(f"Logged in via {host}\n")
        devices = []
        for home in post("/api/new/common/homeList").get("result") or []:
            for room in post("/api/new/common/roomList", {"homeId": str(home["gid"])}).get("result") or []:
                devices += room.get("deviceList") or []
        for d in devices:
            cfg = post("/api/jarvis/config", {"devId": d["deviceId"], "clientTraceId": "%x" % random.getrandbits(63)})
            lk = (cfg.get("result") or {}).get("localKey")
            print(f"{d.get('deviceName')}: TUYA_DEVICE_ID={d['deviceId']} TUYA_LOCAL_KEY={lk} TUYA_HOST={host}")
        if not devices:
            print("No devices found on this account.")
        return
    sys.exit("Login failed in every region.")


if __name__ == "__main__":
    main()
