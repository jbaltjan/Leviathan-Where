// Service Worker: App offline verfügbar machen und Kartenkacheln cachen.
const BUILD = '__BUILD__'; // wird beim Deployment durch die Commit-ID ersetzt
const SHELL_CACHE = `lw-shell-${BUILD}`;
const TILE_CACHE = 'lw-tiles-v1';

const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/app.css',
  './js/app.js',
  './js/api.js',
  './js/colors.js',
  './js/db.js',
  './js/geo.js',
  './js/map.js',
  './js/photos.js',
  './js/settings.js',
  './js/sync.js',
  './js/tiles.js',
  './js/util.js',
  './js/version.js',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/leaflet.css',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    await cache.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
    // Beim allerersten Installieren sofort aktiv werden; Updates warten auf Bestätigung.
    if (!self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('lw-shell-') && k !== SHELL_CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

const TILE_RE = /\/\d+\/\d+\/\d+(@2x)?\.(png|jpe?g|webp)(\?.*)?$|\/tile\/\d+\/\d+\/\d+/i;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    event.respondWith(shellResponse(req));
    return;
  }
  if (TILE_RE.test(url.pathname + url.search)) {
    event.respondWith(tileResponse(req));
  }
  // alles andere (z. B. Apps Script) geht unverändert ans Netz
});

async function shellResponse(req) {
  const cache = await caches.open(SHELL_CACHE);
  if (req.mode === 'navigate') {
    const cached = await cache.match('./index.html');
    if (cached) return cached;
    return fetch(req);
  }
  const cached = await cache.match(req, { ignoreSearch: true });
  if (cached) return cached;
  return fetch(req);
}

async function tileResponse(req) {
  const cache = await caches.open(TILE_CACHE);
  const cached = await cache.match(req.url);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res.ok && res.type !== 'opaque') cache.put(req.url, res.clone());
    return res;
  } catch {
    return Response.error();
  }
}
