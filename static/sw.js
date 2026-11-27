// Notespice service worker.
const SHELL_CACHE = "notespice-shell-v25";
const SHELL_FILES = [
  "/",
  "/app.js",
  "/style.css",
  "/look.js",
  "/manifest.json",
  "/icons/mark-192.png",
  "/icons/mark-512.png",
  "/fonts/TrindleSans-Variable.woff2",
  "/fonts/TrindleSans-Italic-Variable.woff2",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_FILES))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const copy = response.clone();
        caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, copy));
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
