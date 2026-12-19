// service-worker.js — RashAI app shell caching (hardened)
//
// - Never touches /api/* or /health, so chat answers are never cached or
//   served to anyone else.
// - Never touches other origins (CDNs, fonts).
// - The page (/ and /index.html) is fetched from the network first, so each
//   visit gets fresh HTML and a fresh CSP nonce. The last online copy is
//   used only when the device is offline.
// - Only the page and the four shell files below are cached.
//
// Change CACHE_VERSION whenever you change this file or the shell files,
// so old caches are removed.

const CACHE_VERSION = "rashai-v2.2.0";
const SHELL_CACHE = CACHE_VERSION;

// The page is stored under this one key, whether it came from "/" or "/index.html".
const PAGE_KEY = "/";
const PAGE_PATHS = new Set(["/", "/index.html"]);

const ASSET_PATHS = new Set([
  "/manifest.webmanifest",
  "/favicon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
]);

const OFFLINE_RESPONSE = () =>
  new Response("You are offline.", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });

// ---------- install ----------

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);

      // Each file is added on its own, so one failure can't stop the others.
      await Promise.all(
        [PAGE_KEY, ...ASSET_PATHS].map(async (key) => {
          try {
            const res = await fetch(key, { cache: "no-cache" });
            if (res.ok) await cache.put(key, res);
          } catch (_) {
            // Offline during install. The page is cached on the next online visit.
          }
        })
      );

      await self.skipWaiting();
    })()
  );
});

// ---------- activate ----------

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== SHELL_CACHE)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

// ---------- fetch ----------

self.addEventListener("fetch", (event) => {
  const req = event.request;

  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Only handle requests to our own origin.
  if (url.origin !== self.location.origin) return;

  // Never cache or intercept the API or the health check.
  if (url.pathname.startsWith("/api/") || url.pathname === "/health") return;

  if (req.mode === "navigate" || PAGE_PATHS.has(url.pathname)) {
    event.respondWith(networkFirstPage(req, url));
    return;
  }

  if (ASSET_PATHS.has(url.pathname)) {
    event.respondWith(staleWhileRevalidate(event, url.pathname));
  }
  // Anything else passes straight through to the network.
});

// ---------- strategies ----------

async function networkFirstPage(req, url) {
  const isPage = PAGE_PATHS.has(url.pathname) && url.search === "";

  try {
    const res = await fetch(req);

    if (isPage && res.ok) {
      caches
        .open(SHELL_CACHE)
        .then((cache) => cache.put(PAGE_KEY, res.clone()))
        .catch(() => {});
    }

    return res;
  } catch (_) {
    // Offline: show the last page that loaded while online.
    return (await caches.match(PAGE_KEY)) || OFFLINE_RESPONSE();
  }
}

function staleWhileRevalidate(event, key) {
  return (async () => {
    const cache = await caches.open(SHELL_CACHE);
    const cached = await cache.match(key);

    const refresh = fetch(key, { cache: "no-cache" })
      .then(async (res) => {
        if (res.ok) await cache.put(key, res.clone());
        return res;
      })
      .catch(() => null);

    event.waitUntil(refresh);

    return cached || (await refresh) || OFFLINE_RESPONSE();
  })();
}
