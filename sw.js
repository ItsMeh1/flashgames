/* Flash Games service worker — minimal offline shell, no HTML rewriting.
 * A cache-name bump is the release. When a new worker installs, it streams
 * real download progress to open pages, takes over, and reports ready so the
 * app can show its forced update screen and reload. */
const RELEASE = { version: '5.5.3', build: '1' };
const CACHE_NAME = 'flashgames-v87';
const APP_SHELL = [
  './', './index.html', './assets/css/styles.css', './assets/css/quickq.css', './assets/css/chat.css', './assets/css/shell.css', './assets/css/experience.css',
  './assets/js/eagler-gpu.js', './assets/js/core.js', './assets/js/app.js', './assets/js/admin.js', './assets/js/auth.js', './assets/js/extras.js', './assets/js/quickq.js', './assets/js/social.js', './assets/js/island.js', './assets/js/heavy-core.js', './assets/js/heavy-worker.js',
  './assets/vendor/lucide.min.js',
  './assets/data/legal.json', './manifest.json', './assets/data/update.json', './assets/data/offline.json',
  './eagler/clients.json',
  './offline/logo.png'
];

// The shell is cross-origin isolated: Bedrock's pack needs shared memory, and
// a blank window inherits this document's policy container, so the player
// frame runs it like every other build and its own window can too.
// credentialless keeps ordinary third-party images working without CORP.
const SHELL_ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless'
};

function isolateShell(res) {
  if (!res || res.type === 'opaqueredirect') return res;
  try {
    const headers = new Headers(res.headers);
    // The body fetch() handed us is already decoded; keeping the original
    // encoding headers would make the browser decode it a second time.
    ['content-encoding', 'content-length', 'transfer-encoding'].forEach((name) => headers.delete(name));
    for (const name of Object.keys(SHELL_ISOLATION)) headers.set(name, SHELL_ISOLATION[name]);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  } catch (_) { return res; }
}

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
    // `eg-player` held documents for the retired staged-delivery path.
    await Promise.all(keys
      .filter((k) => (k.startsWith('flashgames-') && k !== CACHE_NAME) || k === 'eg-player')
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

/* Eaglercraft Bedrock ships a loader + two data packs (not one HTML file like
 * the other clients). Its page must be cross-origin isolated — only a
 * top-level document can be — and its loader reads the packs with HTTP range
 * requests, which the dev server and some static hosts do not answer. Serve
 * the page with COOP/COEP and the packs with ranges sliced from a cached
 * copy, so Bedrock works from any plain static host, including a sub-path
 * deployment (everything below is derived from the worker scope). */
// Speed Edition builds stream their payloads from a sibling `*-parts/`
// folder. Those files are the game, not the shell: they live in their own
// cache so a shell release does not throw away a 50 MB part, and a second
// launch reads them from disk instead of the network.
const PARTS_CACHE = 'flash-parts';
const PARTS_PATH = /\/offline\/[^/]+-parts\//;
// Horizon ships its 68 MB WebAssembly gzipped, because the host has no way to
// compress it. The worker expands the gzip stream, so the browser sees a
// normal application/wasm response. Its boot archive and manifest are
// content-hashed and live in the same cache.
const HORIZON_WASM = /\/offline\/horizon\/pkg\/horizon-client_bg\.wasm$/;
// Only the big, content-hashed payload. The page, build.json and main.js
// keep the normal rules, so a rebuild is picked up and the page is isolated.
const HORIZON_PATH = /\/offline\/horizon\/(?:pkg|fs)\//;

const BEDROCK_CACHE = 'bedrock-paks';
const BEDROCK_BASE = new URL('offline/bedrock/', self.registration.scope).pathname;
const BEDROCK_ENTRY = `${BEDROCK_BASE}cronus.html`;
const BEDROCK_PAKS = new RegExp(`^${BEDROCK_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}cronus(?:-extra)?\\.pak$`);

// fetch() hands back a decoded body, so a copied Content-Encoding would make
// the browser decode it a second time. The isolation headers only matter on
// the page, but sending them on everything keeps the policy uniform.
function bedrockHeaders(headers) {
  const out = new Headers(headers);
  ['content-encoding', 'content-length', 'transfer-encoding'].forEach((name) => out.delete(name));
  out.set('Cross-Origin-Opener-Policy', 'same-origin');
  out.set('Cross-Origin-Embedder-Policy', 'require-corp');
  out.set('Cross-Origin-Resource-Policy', 'same-origin');
  out.set('Cache-Control', 'no-store');
  return out;
}

// The loader caches the base pack itself; this cache only holds the page and
// the extra pack, whose range reads need a byte-sliceable local copy.
async function bedrockPage(request) {
  const cache = await caches.open(BEDROCK_CACHE);
  let fresh = null;
  try { fresh = await fetch(request, { cache: 'no-store' }); } catch (_) {}
  if (fresh && fresh.ok) {
    const bytes = await fresh.arrayBuffer();
    await cache.put(BEDROCK_ENTRY, new Response(bytes.slice(0), { headers: bedrockHeaders(fresh.headers) })).catch(() => {});
    return new Response(bytes, { headers: bedrockHeaders(fresh.headers) });
  }
  const hit = await cache.match(BEDROCK_ENTRY).catch(() => null);
  if (!hit) return new Response('Offline', { status: 503 });
  return new Response(await hit.arrayBuffer(), { headers: bedrockHeaders(hit.headers) });
}

async function bedrockPak(request, url) {
  const cache = await caches.open(BEDROCK_CACHE);
  let full = await cache.match(url.pathname);
  if (!full) {
    const net = await fetch(url.href).catch(() => null);
    if (!net || !net.ok) return net || new Response('Offline', { status: 503 });
    full = net.clone();
    cache.put(url.pathname, net.clone()).catch(() => {});
  }
  const blob = await full.blob();
  const range = String(request.headers.get('range') || '').trim();
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m) {
    return new Response(blob, { headers: { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' } });
  }
  const start = m[1] === '' ? Math.max(0, blob.size - (Number(m[2]) || 0)) : Number(m[1]);
  const end = m[1] !== '' && m[2] !== '' ? Math.min(Number(m[2]), blob.size - 1) : blob.size - 1;
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${blob.size}`,
      'Content-Length': String(end - start + 1)
    }
  });
}

self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE_NAME);
    if (HORIZON_WASM.test(u.pathname)) {
      const parts = await caches.open(PARTS_CACHE);
      // The wasm's ?v= is its content hash. Keep it in the gzip's cache key,
      // so a rebuilt wasm is not paired with the older gzip.
      const gz = new URL(u.pathname + '.gz', u.origin);
      gz.search = u.search;
      const key = gz.href;
      let hit = await parts.match(key).catch(() => null);
      if (!hit) {
        const net = await fetch(key, { cache: 'no-store' }).catch(() => null);
        if (!net || !net.ok) return new Response('Offline', { status: 503 });
        hit = net;
        parts.put(key, net.clone()).catch(() => {});
        // Drop the older gzip of the same wasm instead of keeping every build.
        parts.keys().then((keys) => keys.forEach((k) => {
          try { if (k.url !== key && new URL(k.url).pathname === gz.pathname) parts.delete(k); } catch {}
        })).catch(() => {});
      }
      const headers = new Headers(hit.headers);
      headers.set('Content-Type', 'application/wasm');
      // A Response built here is not decoded by the browser, so the gzip
      // stream has to be expanded before it is handed over. The header is
      // dropped for the same reason: the body below is plain wasm.
      headers.delete('Content-Encoding');
      headers.delete('Content-Length');
      const bytes = new Uint8Array(await hit.arrayBuffer());
      const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
      const body = gzipped
        ? new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
        : new Blob([bytes]).stream();
      return new Response(body, { status: 200, headers });
    }
    if (HORIZON_PATH.test(u.pathname)) {
      const parts = await caches.open(PARTS_CACHE);
      const hit = await parts.match(u.href).catch(() => null);
      if (hit) return hit;
      try {
        const net = await fetch(r, { cache: 'no-store' });
        if (net.ok) {
          parts.put(u.href, net.clone()).catch(() => {});
          // A rebuild changes ?v=, so drop the older copy of the same file.
          parts.keys().then((keys) => keys.forEach((k) => {
            try { if (k.url !== u.href && new URL(k.url).pathname === u.pathname) parts.delete(k); } catch {}
          })).catch(() => {});
        }
        return net;
      } catch (_) {
        return new Response('Offline', { status: 503 });
      }
    }
    if (PARTS_PATH.test(u.pathname)) {
      const parts = await caches.open(PARTS_CACHE);
      const hit = await parts.match(u.href).catch(() => null);
      if (hit) return hit;
      try {
        const net = await fetch(r, { cache: 'no-store' });
        if (net.ok) {
          parts.put(u.href, net.clone()).catch(() => {});
          // A rebuild changes ?v=, so drop the older copy of the same part
          // instead of keeping every version on the device.
          parts.keys().then((keys) => keys.forEach((key) => {
            try { if (key.url !== u.href && new URL(key.url).pathname === u.pathname) parts.delete(key); } catch {}
          })).catch(() => {});
        }
        return net;
      } catch (_) {
        return new Response('Offline', { status: 503 });
      }
    }
    if (u.pathname === BEDROCK_ENTRY) return bedrockPage(r);
    if (BEDROCK_PAKS.test(u.pathname)) {
      if (r.headers.has('range')) return bedrockPak(r, u);
      const net = await fetch(r, { cache: 'no-store' }).catch(() => null);
      if (net && net.ok) return net;
      const hit = await (await caches.open(BEDROCK_CACHE)).match(u.pathname).catch(() => null);
      return hit || new Response('Offline', { status: 503 });
    }
    // Navigations: network first, fall back to cached shell.
    // Installed game files belong to the library cache (flash-games-cache),
    // which is what offline play reads. Mirroring a 100 MB client here too
    // doubled its footprint and left the copy behind when it was removed.
    const storeFile = /^\/offline\/[^/]+\.html?$/i.test(u.pathname);
    if (r.mode === 'navigate') {
      try {
        const n = await fetch(r);
        if (n.ok) { if (!storeFile) c.put(r.url, n.clone()).catch(() => {}); return isolateShell(n); }
        if (n) return isolateShell(n);
      } catch (_) {}
      // Prefer the requested document when it was cached (the framed apps and
      // the shell itself); only unknown routes fall back to the shell.
      return isolateShell((await c.match(r, { ignoreSearch: true })) || (await c.match('./index.html'))) || Response.error();
    }
    if (storeFile) {
      try { return await fetch(r); }
      catch (_) { return new Response('Offline', { status: 503 }); }
    }
    // Shell assets: app code always goes network-first so users never run
    // stale JS; the cache is only the offline fallback.
    const staleShell = /\.(js|mjs|css|json)$/i.test(u.pathname) && u.origin === self.location.origin;
    if (staleShell) {
      let fresh = null;
      let answered = null;
      try {
        const n = await fetch(r, { cache: 'no-store' });
        if (n.ok) { c.put(r.url, n.clone()).catch(() => {}); fresh = n; }
        else answered = n;
      } catch (_) {}
      if (fresh) return fresh;
      const cached = await c.match(r, { ignoreSearch: true });
      if (cached) return cached;
      // The server answered with a real status (404/410/500). Passing that on
      // instead of inventing a 503 is what makes a missing file debuggable:
      // "Offline" sent everyone chasing the network for a file that 404s.
      if (answered) return answered;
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
