// Lets the app open offline. Cache-first for the app's own files only.
// CACHE is a hash of every file below: `npm test` fails until it matches, and
// prints the value to paste. A new name makes installed phones fetch the new
// set (after the app is fully closed and reopened).
// Requests to any other origin (the backup Worker) are never touched: no
// respondWith, no caching; they go straight to the network.

const CACHE = "quick-623939aee885";
const FILES = [
  "./", "index.html", "app.css", "main.js", "store.js", "sync.js", "crypto.js", "config.js",
  "history.html", "history.js", "check.html", "check.js", "page.css",
  "manifest.webmanifest", "icons/apple-touch-icon.png", "icons/icon-192.png", "icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) =>
    cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(
    names.filter((n) => n.startsWith("quick-") && n !== CACHE).map((n) => caches.delete(n)))));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return;
  event.respondWith(caches.open(CACHE).then(async (cache) =>
    (await cache.match(request, { ignoreSearch: true })) ?? fetch(request)));
});
