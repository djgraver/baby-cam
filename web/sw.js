// Offline-first app shell. Bump VERSION on every release; the app then shows "Update ready · tap".
const VERSION = "app-v14";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icon-180.png", "icon-192.png", "icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)));
  // No skipWaiting here: the page asks for it when you tap the update prompt.
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("message", e => { if (e.data === "skipWaiting") self.skipWaiting(); });

self.addEventListener("fetch", e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== "GET" || u.origin !== location.origin) return;
  if (u.pathname.includes("/api/") || u.pathname.includes("/ctl/")) return;  // live camera calls: network only
  if (r.mode === "navigate") {  // always the cached shell, instantly
    e.respondWith(caches.match("index.html").then(hit => hit || fetch(r)));
    return;
  }
  e.respondWith(caches.match(r, { ignoreSearch: true }).then(hit => hit || fetch(r)));  // cache-first
});
