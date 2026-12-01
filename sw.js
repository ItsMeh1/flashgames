/* Flash Games service worker — minimal offline shell, no HTML rewriting.
 * A cache-name bump is the release. When a new worker installs, it streams
 * real download progress to open pages, takes over, and reports ready so the
 * app can show its forced update screen and reload. */
const RELEASE = { version: '5.4.4', build: '5' };
const CACHE_NAME = 'flashgames-v58';
const APP_SHELL = [
  './', './index.html', './assets/css/styles.css', './assets/css/quickq.css', './assets/css/chat.css', './assets/css/shell.css', './assets/css/experience.css', './assets/css/arcade.css',
  './assets/fonts/anton-400.woff2', './assets/fonts/archivo-400.woff2', './assets/fonts/ibm-plex-mono-400.woff2', './assets/fonts/ibm-plex-mono-500.woff2', './assets/fonts/ibm-plex-mono-600.woff2',
  './assets/js/eagler-gpu.js', './assets/js/core.js', './assets/js/app.js', './assets/js/admin.js', './assets/js/auth.js', './assets/js/extras.js', './assets/js/quickq.js', './assets/js/social.js', './assets/js/island.js', './assets/js/heavy-core.js', './assets/js/heavy-worker.js',
  './assets/vendor/lucide.min.js',
  './assets/data/legal.json', './manifest.json', './assets/data/update.json', './assets/data/offline.json',
  './eagler/clients.json',
  './offline/logo.png'
];

async function broadcast(message) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) client.postMessage(message);
  } catch (_) {}
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE_NAME);
    let done = 0;
    await broadcast({ type: 'FLASH_UPDATE_PROGRESS', pct: 1, total: APP_SHELL.length });
    // Sequential so the percentage means something on a slow connection.
    for (const asset of APP_SHELL) {
      try {
        const url = new URL(asset, self.registration.scope).href;
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) await c.put(url, res.clone());
      } catch (_) {}
      done += 1;
      await broadcast({ type: 'FLASH_UPDATE_PROGRESS', pct: Math.round((done / APP_SHELL.length) * 100), done, total: APP_SHELL.length });
    }
    await broadcast({ type: 'FLASH_UPDATE_INSTALLED', version: RELEASE.version, build: RELEASE.build });
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    // NOTE: game-library caches are never deleted here (only old app shells).
    await Promise.all(keys
      .filter((k) => k.startsWith('flashgames-') && k !== CACHE_NAME)
      .map((k) => caches.delete(k)));
    await self.clients.claim();
    await broadcast({ type: 'FLASH_UPDATE_READY', version: RELEASE.version, build: RELEASE.build, label: `v${RELEASE.version} #${RELEASE.build}` });
  })());
});

self.addEventListener('message', (e) => {
  const data = e.data || {};
  if (data.type === 'FLASH_SKIP_WAITING') { e.waitUntil(self.skipWaiting()); return; }
  if (data.type !== 'FLASHGAMES_CACHE_SYNC') return;
  const assets = Array.isArray(data.assets) ? data.assets : APP_SHELL;
  e.waitUntil((async () => {
    const c = await caches.open(CACHE_NAME);
    await Promise.allSettled(assets.map(async (a) => {
      try {
        const u = new URL(a, self.registration.scope).href;
        const r = await fetch(u, { cache: 'no-store' });
        if (r.ok) await c.put(u, r.clone());
      } catch (_) {}
    }));
  })());
});

self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE_NAME);
    // Navigations: network first, fall back to cached shell.
    if (r.mode === 'navigate') {
      try {
        const n = await fetch(r);
        if (n.ok) { c.put(r.url, n.clone()).catch(() => {}); return n; }
      } catch (_) {}
      return (await c.match('./index.html')) || (await c.match(r, { ignoreSearch: true })) || Response.error();
    }
    // Shell assets: app code always goes network-first so users never run
    // stale JS; the cache is only the offline fallback.
    const staleShell = /\.(js|mjs|css|json)$/i.test(u.pathname) && u.origin === self.location.origin;
    if (staleShell) {
      let fresh = null;
      try {
        const n = await fetch(r, { cache: 'no-store' });
        if (n.ok) { c.put(r.url, n.clone()).catch(() => {}); fresh = n; }
      } catch (_) {}
      if (fresh) return fresh;
      const cached = await c.match(r, { ignoreSearch: true });
      if (cached) return cached;
      return new Response('Offline', { status: 503 });
    }
    const hit = await c.match(r, { ignoreSearch: false });
    if (hit) return hit;
    try {
      const n = await fetch(r);
      if (n.ok) c.put(r.url, n.clone()).catch(() => {});
      return n;
    } catch (_) {
      return (await c.match(r, { ignoreSearch: true })) || new Response('Offline', { status: 503 });
    }
  })());
});
