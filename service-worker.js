/* =========================================================
   HAPART SERVICE WORKER
   Cache-first, offline-first strategy with auto-updating cache
========================================================= */

const CACHE_VERSION = "hapart-v1.0.0";
const CACHE_NAME = `hapart-cache-${CACHE_VERSION}`;

const APP_SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./script.js",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png"
];

/* ---------------------------------------------------------
   INSTALL — pre-cache the app shell
--------------------------------------------------------- */
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
      .catch((err) => console.error("[SW] Precache failed:", err))
  );
});

/* ---------------------------------------------------------
   ACTIVATE — clean up old cache versions
--------------------------------------------------------- */
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("hapart-cache-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

/* ---------------------------------------------------------
   FETCH — cache-first with network fallback, and
   network-first update-in-background for the app shell
--------------------------------------------------------- */
self.addEventListener("fetch", (event) => {
  const request = event.request;

  if (request.method !== "GET") return;

  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      const networkFetch = fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const clone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
          }
          return networkResponse;
        })
        .catch(() => cachedResponse || caches.match("./index.html"));

      // Serve cache immediately if available, refresh in background
      return cachedResponse || networkFetch;
    })
  );
});

/* ---------------------------------------------------------
   MESSAGE — allow the page to trigger skipWaiting for updates
--------------------------------------------------------- */
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});
