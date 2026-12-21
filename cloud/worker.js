// Baby Cam relay (v15): a Cloudflare Worker that lets the phone app talk to the camera
// through Tuya's cloud, with no computer at home.
//
// It holds the Tuya cloud-project secret (which must never be in the public web page),
// signs Tuya Open API calls, and passes the WebRTC handshake to the camera over Tuya's
// MQTT broker. The video itself then flows camera -> phone directly (or via Tuya's TURN
// relay), not through this Worker.
//
// Settings (Cloudflare dashboard > Worker > Settings > Variables and Secrets):
//   TUYA_CLIENT_ID      Access ID of the Tuya cloud project            (secret)
//   TUYA_CLIENT_SECRET  Access Secret of the Tuya cloud project        (secret)
//   TUYA_DEVICE_ID      the camera's device ID                         (secret)
//   APP_KEY             passcode the phones type once                  (secret)
//   TUYA_REGION         eu | us | cn | in | weu | eus  (default eu = Central Europe)
//   ALLOWED_ORIGIN      the web app's origin, e.g. https://djgraver.github.io
//
// Endpoints (all need the header  X-Key: <APP_KEY>):
//   GET  /api/ice       -> { iceServers }                 Tuya's STUN/TURN servers
//   POST /api/offer     { sdp, candidates[], session }   -> { sdp, candidates[] }
//   POST /api/hangup    { session }
//   GET  /api/state     -> { night, light, temp, humidity, online }
//   POST /api/night     { on }
//   POST /api/light     { on }                         front status light
//   POST /api/ptz       { dir: up|down|left|right|stop }
//   GET  /api/diag      -> what the Tuya cloud reports for the camera (for setup checks)

import { connect } from "cloudflare:sockets";

const HOSTS = {
  eu: "openapi.tuyaeu.com",    // Central Europe
  weu: "openapi-weaz.tuyaeu.com", // Western Europe
  us: "openapi.tuyaus.com",    // Western America
  eus: "openapi-ueaz.tuyaus.com", // Eastern America
  cn: "openapi.tuyacn.com",
  in: "openapi.tuyain.com",
};

// Camera datapoints (same as the home-PC helper used). Looked up by number in the cloud's
// thing model, so the code names Tuya uses for this camera don't matter.
const DP = { light: 101, night: 108, ptz: 119, ptzStop: 116, temp: 142, humidity: 143 };
const NIGHT_ON = "2";   // IR forced on
const NIGHT_OFF = "0";  // auto
const PTZ_DIRS = { up: "0", right: "2", down: "4", left: "6" };
// Standard Tuya camera codes, used only if the thing model doesn't list a datapoint.
const FALLBACK_CODES = { 101: "basic_indicator", 108: "nightvision", 119: "ptz_control", 116: "ptz_stop", 142: "temperature", 143: "humidity" };

// ---------------------------------------------------------------------------------------
// HTTP entry point

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });

    if (url.pathname === "/" ) return new Response("Baby Cam relay is running.", { headers: cors });
    if (!env.APP_KEY || !(await sameSecret(request.headers.get("X-Key") || "", env.APP_KEY)))
      return json({ error: "wrong passcode" }, 401);

    try {
      const tuya = new Tuya(env);
      const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
      switch (`${request.method} ${url.pathname}`) {
        case "GET /api/ice":     return json({ iceServers: await tuya.iceServers() });
        case "POST /api/offer":  return json(await tuya.offer(body));
        case "POST /api/hangup": ctx.waitUntil(tuya.hangup(body).catch(() => {})); return json({ ok: true });
        case "GET /api/state":   return json(await tuya.state());
        case "POST /api/light":  await tuya.setDp(DP.light, !!body.on); return json({ light: !!body.on });
        case "POST /api/night":  await tuya.setDp(DP.night, body.on ? NIGHT_ON : NIGHT_OFF); return json({ night: !!body.on });
        case "POST /api/ptz": {
          if (body.dir === "stop") await tuya.setDp(DP.ptzStop, true);
          else if (PTZ_DIRS[body.dir]) await tuya.setDp(DP.ptz, PTZ_DIRS[body.dir]);
          else return json({ error: "bad dir" }, 400);
          return json({ ok: true });
        }
        case "GET /api/diag":    return json(await tuya.diag());
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 502);
    }
  },
};

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGIN || "*").split(",").map(s => s.trim());
  const ok = allowed.includes("*") || allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? (origin || "*") : allowed[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

async function sameSecret(a, b) {  // constant-time compare via hashes
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest("SHA-256", enc.encode(s))));
  const p = new Uint8Array(x), q = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < p.length; i++) d |= p[i] ^ q[i];
  return d === 0;
}

// ---------------------------------------------------------------------------------------
// Tuya Open API (HMAC-SHA256 request signing)

// Kept between requests while this Worker instance stays warm.
const cache = { token: null, tokenExp: 0, uid: null, codes: null, codesAt: 0 };

class Tuya {
  constructor(env) {
    for (const k of ["TUYA_CLIENT_ID", "TUYA_CLIENT_SECRET", "TUYA_DEVICE_ID"])
      if (!env[k]) throw new Error(`${k} is not set on the Worker`);
    this.env = env;
    this.host = HOSTS[(env.TUYA_REGION || "eu").toLowerCase()] || env.TUYA_REGION;
    this.dev = env.TUYA_DEVICE_ID;
  }

  async call(method, path, body, { noToken = false } = {}) {
    const token = noToken ? "" : await this.token();
    const bodyText = body === undefined ? "" : JSON.stringify(body);
    const t = Date.now().toString();
    const nonce = crypto.randomUUID();
    const stringToSign = [method, await sha256Hex(bodyText), "", sortedPath(path)].join("\n");
    const sign = await hmacHex(this.env.TUYA_CLIENT_SECRET, this.env.TUYA_CLIENT_ID + token + t + nonce + stringToSign);
    const headers = {
      client_id: this.env.TUYA_CLIENT_ID, sign, t, nonce, sign_method: "HMAC-SHA256",
      "Content-Type": "application/json",
    };
    if (token) headers.access_token = token;
    const r = await fetch(`https://${this.host}${path}`, { method, headers, body: bodyText || undefined });
    const j = await r.json().catch(() => ({ success: false, msg: `HTTP ${r.status}` }));
    if (!j.success) {
      if (!noToken && (j.code === 1010 || j.code === 1011)) cache.token = null;  // token expired/invalid
      throw new Error(`Tuya ${path.split("?")[0]}: ${j.msg || "failed"} (${j.code || r.status})`);
    }
    return j.result;
  }

  async token() {
    if (cache.token && Date.now() < cache.tokenExp) return cache.token;
    const r = await this.call("GET", "/v1.0/token?grant_type=1", undefined, { noToken: true });
    cache.token = r.access_token;
    cache.tokenExp = Date.now() + (r.expire_time - 120) * 1000;
    return cache.token;
  }

  // The Tuya Smart app user who owns the camera (needed for the video calls).
  async uid() {
    if (!cache.uid) cache.uid = (await this.call("GET", `/v1.0/devices/${this.dev}`)).uid;
    return cache.uid;
  }

  async webrtcConfig() {
    const r = await this.call("GET", `/v1.0/users/${await this.uid()}/devices/${this.dev}/webrtc-configs`);
    let skill = {};
    try { skill = JSON.parse(r.skill || "{}"); } catch (e) {}
    return { ...r, skillObj: skill };
  }

  async iceServers() {
    const cfg = await this.webrtcConfig();
    return toIce(cfg.p2p_config && cfg.p2p_config.ices);
  }

  // Send the phone's WebRTC offer to the camera and bring back its answer and candidates.
  async offer({ sdp, candidates = [], session, hd = true }) {
    if (!sdp || !session) throw new Error("missing sdp or session");
    const [cfg, uid] = await Promise.all([this.webrtcConfig(), this.uid()]);
    const hub = await this.hubConfig(uid);
    const mq = await this.mqtt(hub, cfg, uid, session);
    try {
      const answer = mq.waitFor("answer", 12000);
      // Tuya devices only accept an 8 KB message: drop the header-extension lines.
      const shortSdp = sdp.replace(/\r\na=extmap[^\r\n]*/g, "");
      // 0 = main stream (HD), 1 = sub stream (SD)
      await mq.send("offer", 302, {
        mode: "webrtc", sdp: shortSdp, stream_type: hd ? 0 : 1, auth: cfg.auth,
        datachannel_enable: false, token: cfg.p2p_config && cfg.p2p_config.ices || [],
      });
      for (const c of candidates) await mq.send("candidate", 302, { mode: "webrtc", candidate: "a=" + c });
      await mq.send("candidate", 302, { mode: "webrtc", candidate: "" });
      const a = await answer;
      await sleep(1200);  // the camera's candidates follow the answer
      return { sdp: a.sdp, candidates: mq.candidates };
    } finally {
      mq.close();
    }
  }

  async hangup({ session }) {
    if (!session) return;
    const [cfg, uid] = await Promise.all([this.webrtcConfig(), this.uid()]);
    const mq = await this.mqtt(await this.hubConfig(uid), cfg, uid, session);
    try { await mq.send("disconnect", 302, { mode: "webrtc" }); } finally { mq.close(); }
  }

  async hubConfig(uid) {
    return this.call("POST", "/v2.0/open-iot-hub/access/config", {
      uid, unique_id: crypto.randomUUID(), link_type: "mqtt", topics: "ipc",
    });
  }

  async mqtt(hub, cfg, uid, session) {
    const pub = hub.sink_topic.ipc.replace("moto_id", cfg.moto_id).replace("{device_id}", this.dev);
    const sub = hub.source_topic.ipc;
    const from = sub.split("/")[3] || uid;
    const client = await Mqtt.open(hub.url, hub.client_id, hub.username, hub.password);
    await client.subscribe(sub);
    const waiters = {}, candidates = [];
    client.onMessage = (topic, payload) => {
      let m;
      try { m = JSON.parse(new TextDecoder().decode(payload)); } catch (e) { return; }
      const h = m && m.data && m.data.header;
      if (!h || h.sessionid !== session) return;
      const msg = m.data.msg || {};
      if (h.type === "candidate" && msg.candidate)
        candidates.push(msg.candidate.replace(/^a=/, "").replace(/\r\n$/, ""));
      if (waiters[h.type]) waiters[h.type](msg);
    };
    return {
      candidates,
      waitFor: (type, ms) => new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error(`camera didn't send ${type} (is it online?)`)), ms);
        waiters[type] = msg => { clearTimeout(t); res(msg); };
      }),
      send: (type, protocol, msg) => client.publish(pub, JSON.stringify({
        protocol, pv: "2.2", t: Math.floor(Date.now() / 1000),
        data: { header: { type, from, to: this.dev, sub_dev_id: "", sessionid: session, moto_id: cfg.moto_id, tid: "" }, msg },
      })),
      close: () => client.close(),
    };
  }

  // ---- device datapoints (night mode, pan/tilt, temperature, humidity) ----

  async properties() {
    const r = await this.call("GET", `/v2.0/cloud/thing/${this.dev}/shadow/properties`);
    return r.properties || [];
  }

  async codes() {
    if (cache.codes && Date.now() - cache.codesAt < 3600e3) return cache.codes;
    const map = { ...FALLBACK_CODES };
    try { for (const p of await this.properties()) if (p.dp_id) map[p.dp_id] = p.code; } catch (e) {}
    cache.codes = map; cache.codesAt = Date.now();
    return map;
  }

  async setDp(dp, value) {
    const code = (await this.codes())[dp];
    await this.call("POST", `/v2.0/cloud/thing/${this.dev}/shadow/properties/issue`,
      { properties: JSON.stringify({ [code]: value }) });
  }

  async state() {
    const [props, dev] = await Promise.all([this.properties(), this.call("GET", `/v1.0/devices/${this.dev}`)]);
    const byDp = {};
    for (const p of props) byDp[p.dp_id] = p.value;
    const num = v => (typeof v === "number" ? v : null);
    const night = byDp[DP.night];
    return {
      night: night === undefined ? null : String(night) === NIGHT_ON,
      light: typeof byDp[DP.light] === "boolean" ? byDp[DP.light] : null,
      temp: num(byDp[DP.temp]), humidity: num(byDp[DP.humidity]), online: !!dev.online,
    };
  }

  async diag() {
    const out = { region: this.host };
    const step = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = { error: e.message }; } };
    await step("device", async () => { const d = await this.call("GET", `/v1.0/devices/${this.dev}`); return { name: d.name, online: d.online, product: d.product_name, uid: d.uid }; });
    await step("datapoints", async () => (await this.properties()).map(p => ({ dp: p.dp_id, code: p.code, value: p.value })));
    await step("webrtc", async () => { const c = await this.webrtcConfig(); return { supports_webrtc: c.supports_webrtc, skill: c.skillObj, ices: (c.p2p_config && c.p2p_config.ices || []).length }; });
    return out;
  }
}

function toIce(ices) {
  return (ices || []).map(s => ({ urls: s.urls, ...(s.username ? { username: s.username, credential: s.credential } : {}) }));
}

function sortedPath(path) {
  const [p, q] = path.split("?");
  if (!q) return p;
  return p + "?" + q.split("&").sort().join("&");
}

async function sha256Hex(text) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text))).toUpperCase();
}
function hex(buf) { return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join(""); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------
// Minimal MQTT 3.1.1 client over a TLS socket (just enough for Tuya's signalling)

export class Mqtt {
  static async open(url, clientId, username, password, socketFactory = defaultSocket) {
    const m = /^(?:ssl|mqtts|tls|tcp|mqtt):\/\/([^:/]+):?(\d+)?/.exec(url);
    if (!m) throw new Error("unexpected MQTT address " + url);
    const tls = !/^(tcp|mqtt):/.test(url);
    const c = new Mqtt(socketFactory(m[1], +(m[2] || (tls ? 8883 : 1883)), tls));
    const connack = c.expect(0x20, 10000);
    await c.write(packet(0x10, concat(str("MQTT"), [4, 0xC2, 0, 60], str(clientId), str(username), str(password))));
    const ack = await connack;
    if (ack[1] !== 0) throw new Error("MQTT login refused (" + ack[1] + ")");
    return c;
  }

  constructor(socket) {
    this.socket = socket;
    this.writer = socket.writable.getWriter();
    this.buf = new Uint8Array(0);
    this.nextId = 1;
    this.pending = new Map();  // packet type/id -> resolver
    this.onMessage = () => {};
    this.closed = false;
    this.reading = this.readLoop();
  }

  write(bytes) { return this.writer.write(bytes); }

  expect(key, ms) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(key); rej(new Error("MQTT timeout")); }, ms);
      this.pending.set(key, body => { clearTimeout(t); res(body); });
    });
  }

  async subscribe(topic) {
    const id = this.nextId++;
    const ack = this.expect("sub" + id, 10000);
    await this.write(packet(0x82, concat(u16(id), str(topic), [1])));
    const body = await ack;
    if (body[2] === 0x80) throw new Error("MQTT subscribe refused");
  }

  async publish(topic, text) {  // QoS 1, waits for PUBACK
    const id = this.nextId++;
    const ack = this.expect("pub" + id, 10000);
    await this.write(packet(0x32, concat(str(topic), u16(id), new TextEncoder().encode(text))));
    await ack;
  }

  async readLoop() {
    const reader = this.socket.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf = concat(this.buf, value);
        for (let p; (p = takePacket(this.buf)); ) { this.buf = p.rest; this.handle(p.type, p.flags, p.body); }
      }
    } catch (e) { /* socket closed */ }
  }

  handle(type, flags, body) {
    const resolve = key => { const f = this.pending.get(key); if (f) { this.pending.delete(key); f(body); } };
    if (type === 0x20) resolve(0x20);                                   // CONNACK
    else if (type === 0x90) resolve("sub" + ((body[0] << 8) | body[1])); // SUBACK
    else if (type === 0x40) resolve("pub" + ((body[0] << 8) | body[1])); // PUBACK
    else if (type === 0x30) {                                           // PUBLISH
      const qos = (flags >> 1) & 3;
      const tl = (body[0] << 8) | body[1];
      const topic = new TextDecoder().decode(body.subarray(2, 2 + tl));
      let i = 2 + tl;
      if (qos > 0) { this.write(packet(0x40, body.subarray(i, i + 2))).catch(() => {}); i += 2; }
      try { this.onMessage(topic, body.subarray(i)); } catch (e) {}
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.write(new Uint8Array([0xE0, 0])).catch(() => {}).finally(() => { try { this.socket.close(); } catch (e) {} });
  }
}

function defaultSocket(hostname, port, tls) {
  return connect({ hostname, port }, { secureTransport: tls ? "on" : "off" });
}

function takePacket(buf) {
  if (buf.length < 2) return null;
  let len = 0, mul = 1, i = 1, b;
  do {
    if (i >= buf.length) return null;
    b = buf[i++]; len += (b & 127) * mul; mul *= 128;
  } while (b & 128);
  if (buf.length < i + len) return null;
  return { type: buf[0] & 0xF0, flags: buf[0] & 0x0F, body: buf.slice(i, i + len), rest: buf.slice(i + len) };
}
function packet(header, body) {
  const len = [];
  let n = body.length;
  do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 128; len.push(b); } while (n);
  return concat([header], len, body);
}
function str(s) { const b = new TextEncoder().encode(s || ""); return concat(u16(b.length), b); }
function u16(n) { return [(n >> 8) & 255, n & 255]; }
function concat(...parts) {
  const arrs = parts.map(p => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
