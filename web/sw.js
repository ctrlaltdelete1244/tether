// Tether service worker: caches the app shell for offline launch and handles notification taps.
// Message contents are never cached here.
const CACHE = "tether-shell-v6";
const SHELL = ["./", "index.html", "app.css", "app.js", "protocol.js", "store.js", "transport.js", "demo.js", "media.js", "imaging.js", "reactions.js",
  "vendor/gifenc.esm.js", "vendor/omggif.js",
  "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Network first (so updates land right away), cache as fallback for offline launch. Same-origin GETs only.
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(fetch(req).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match("index.html"))));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const threadId = e.notification.data && e.notification.data.threadId;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { await c.focus(); if (threadId) c.postMessage({ openThread: threadId }); return; }
    await self.clients.openWindow("./#/t/" + encodeURIComponent(threadId || ""));
  })());
});
