(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const esc = (value) => window.FlashData.esc(value);
  const icon = (name) => `<i data-lucide="${name}"></i>`;

  // A copy of this document exactly as the browser parsed it, taken before
  // init() paints anything into it. The about:blank cloak injects this
  // in-memory markup instead of loading the page a second time.
  let shellHtml = '';
  // Captured in init() before the popup shield replaces window.open; the
  // the about:blank window launch is the one place allowed to use it.
  let nativeWindowOpen = null;
  try { shellHtml = document.documentElement.outerHTML; } catch {}

  // One place for the shipped build. The metas are the source of truth so the
  // version can be bumped in markup, and sw.js carries the same pair.
  const RELEASE = (() => {
    const meta = (name, fallback) => document.querySelector(`meta[name="${name}"]`)?.content || fallback;
    const version = meta('flash-version', '5.4.4');
    const build = meta('flash-build', '1');
    return Object.freeze({ version, build, label: `v${version} #${build}` });
  })();
  window.FlashRelease = RELEASE;

  // Caches the Bedrock loader fills: the base pack (the loader owns it), the
  // entry page + extra pack served by the worker, and its unpacked warm files.
  const BEDROCK_STORES = ['cronus-package', 'bedrock-paks', 'cronus-warm', 'flashgames-bedrock-v1'];
  const state = {
    route: location.hash.replace('#', '') || 'home', games: [], installed: [], favourites: new Set(), onlineGames: [], flashExclusiveGames: Array.isArray(window.FlashExclusiveGames) ? window.FlashExclusiveGames : [], eaglerClients: [], downloads: new Map(), gamesSection: localStorage.getItem('flashgames.section') === 'mine' ? 'mine' : 'store', storeSection: 'all', storeView: 'games',
    user: null, profile: {}, socialProfile: {}, updates: { version: '0.0.0', releases: [] }, articles: [], notifications: [], announcements: [],
    query: '', category: 'All', sort: localStorage.getItem('flashgames.sort') || 'featured', searchIndex: 0, stats: loadStats(),
    theme: localStorage.getItem('flashgames.theme') || 'dark', ui: localStorage.getItem('flashgames.ui') === 'classic' ? 'classic' : 'v2', accent: (() => { const saved = localStorage.getItem('flashgames.accent'); return !saved || saved.toLowerCase() === '#8b5cf6' ? '#ff5c35' : saved; })(),
    opacity: Number(localStorage.getItem('flashgames.opacity') || 66), blur: Number(localStorage.getItem('flashgames.blur') || 20),
    motion: localStorage.getItem('flashgames.motion') !== '0', performance: localStorage.getItem('flashgames.performance') === '1',
    design: (() => { const saved = localStorage.getItem('flashgames.design'); if (['legacy', 'flash', 'latest'].includes(saved)) return saved; return localStorage.getItem('flashgames.ui') === 'classic' ? 'legacy' : 'latest'; })(),
    customBg: /^#[0-9a-f]{6}$/i.test(localStorage.getItem('flashgames.bg') || '') ? localStorage.getItem('flashgames.bg') : '',
    settingsSection: 'appearance',
    updatesView: 'whatsnew', socialView: 'messages',
    objectUrl: null, reloadTimer: 0, gameStartedAt: 0, searchTimer: null, playerGame: null, playerUrl: '', playerBlob: null, playerSrc: '', playerPrep: null, playerSeVersion: '', playerCanRebuild: false, playerReloadSeq: 0, pendingPlus: [], ghGameId: '', ghBaseline: null, ghExpanded: new Set(), ghIdbCache: null,
    searchList: [], searchListKey: '', searchToken: 0
  };

  /* ---------- on-demand feature loader ---------- */

  // Optional pages and helpers are fetched only when a route or action asks
  // for them. Reloadable modules (QuickQ, Social, Admin) are also removed
  // from the DOM and global scope when their page is left.
  const FEATURE_SCRIPTS = {
    plus: { src: './assets/js/plus.js?v=20261218-tools1', global: 'FlashPlus', styles: ['./assets/css/plus.css?v=20261217-p6'] },
    auth: { src: './assets/js/auth.js?v=20261216-lazy1', global: 'FlashAuth', reloadable: true },
    extras: { src: './assets/js/extras.js?v=20261216-lazy1', global: 'FlashExtras', reloadable: true },
    quickq: { src: './assets/js/quickq.js?v=20261216-lazy1', global: 'QuickQ', reloadable: true, styles: ['./assets/css/quickq.css?v=20261216-lazy1', './assets/css/chat.css?v=20261216-lazy1'] },
    social: { src: './assets/js/social.js?v=20261216-lazy1', global: 'FlashSocial', reloadable: true },
    admin: { src: './assets/js/admin.js?v=20261217-lazy3', global: 'FlashAdmin', reloadable: true }
  };
  const featurePromises = new Map();
  const stylePromises = new Map();

  function ensureStyleLink(href) {
    const present = [...document.querySelectorAll('link[data-flash-style]')].some((link) => link.dataset.flashStyle === href);
    if (present) return Promise.resolve();
    if (stylePromises.has(href)) return stylePromises.get(href);
    const task = new Promise((resolve) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.dataset.flashStyle = href;
      let settled = false;
      const done = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(done, 3000);
      link.onload = done;
      link.onerror = () => { try { link.remove(); } catch {} done(); };
      document.head.appendChild(link);
    }).finally(() => stylePromises.delete(href));
    stylePromises.set(href, task);
    return task;
  }

  function removeStyleLink(href) {
    document.querySelectorAll('link[data-flash-style]').forEach((link) => {
      if (link.dataset.flashStyle === href) link.remove();
    });
    stylePromises.delete(href);
  }

  function ensureFeature(name) {
    const def = FEATURE_SCRIPTS[name];
    if (!def) return Promise.reject(new Error(`Unknown feature: ${name}`));
    if (window[def.global]) return Promise.resolve(window[def.global]);
    if (featurePromises.has(name)) return featurePromises.get(name);
    const task = (async () => {
      await Promise.all((def.styles || []).map(ensureStyleLink));
      await new Promise((resolve, reject) => {
        const old = document.querySelector(`script[data-flash-feature="${name}"]`);
        if (old) old.remove();
        const script = document.createElement('script');
        script.src = def.src;
        script.async = true;
        script.dataset.flashFeature = name;
        script.onload = () => {
          if (window[def.global]) resolve();
          else { script.remove(); reject(new Error(`${name} did not initialize`)); }
        };
        script.onerror = () => { script.remove(); reject(new Error(`${name} could not load`)); };
        document.head.appendChild(script);
      });
      return window[def.global] || null;
    })();
    const tracked = task.catch((error) => { featurePromises.delete(name); throw error; });
    featurePromises.set(name, tracked);
    return tracked;
  }

  // Warm the next page's code while the browser is idle. It only downloads
  // and caches the files (through the service worker); the module still runs
  // when its route opens, so the first Leaderboard or Profile visit is quick.
  function prefetchFeature(name) {
    const def = FEATURE_SCRIPTS[name];
    if (!def || window[def.global]) return;
    try {
      for (const href of [def.src, ...(def.styles || [])]) {
        if (document.querySelector(`link[rel="prefetch"][href="${href}"]`)) continue;
        const link = document.createElement('link');
        link.rel = 'prefetch';
        link.as = /\.css(?:$|[?#])/.test(href) ? 'style' : 'script';
        link.href = href;
        document.head.appendChild(link);
      }
    } catch {}
  }

  function unloadFeature(name) {
    const def = FEATURE_SCRIPTS[name];
    if (!def) return;
    featurePromises.delete(name);
    document.querySelectorAll(`script[data-flash-feature="${name}"]`).forEach((script) => script.remove());
    if (!def.reloadable) return;
    (def.styles || []).forEach(removeStyleLink);
    try { delete window[def.global]; } catch { try { window[def.global] = undefined; } catch {} }
  }

  async function ensureFirebase() {
    const firebase = await (window.FlashData?.ensureFirebase?.() || Promise.resolve(window.__flashFirebase || null));
    wireAuth();
    return firebase;
  }
  const FIREBASE_ROUTES = new Set(['profile', 'leaderboard', 'social', 'cloud', 'admin']);
  const AUTH_ROUTES = new Set(['profile', 'cloud', 'admin']);

  function unloadAuthIfIdle() {
    if (AUTH_ROUTES.has(state.route)) return;
    if (!window.FlashAuth && !document.querySelector('script[data-flash-feature="auth"]')) return;
    try { window.FlashAuth?.unmount?.(); } catch {}
    unloadFeature('auth');
  }

  function unloadFirebase() {
    if (window.__flashFirebase) {
      try {
        const pending = window.__flashFirebase.app?.delete?.();
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch {}
    }
    try { authUnsub?.(); } catch {}
    authUnsub = null;
    authWired = false;
    authFirstDone = false;
    authFirstResolve = null;
    authFirst = new Promise((resolve) => { authFirstResolve = resolve; });
    window.__flashFirebase = null;
    try { delete window.firebase; } catch { try { window.firebase = undefined; } catch {} }
    document.querySelectorAll('script[data-flash-firebase]').forEach((script) => script.remove());
  }

  function unloadFirebaseIfIdle() {
    if (FIREBASE_ROUTES.has(state.route)) return;
    if (document.getElementById('socialWindow') || document.getElementById('modmailBackdrop')) return;
    if (!window.__flashFirebase && !document.querySelector('script[data-flash-firebase]')) return;
    unloadFirebase();
  }

  function flushPendingPlus(plus = window.FlashPlus) {
    if (!plus || !Array.isArray(state.pendingPlus) || !state.pendingPlus.length) return;
    for (const game of state.pendingPlus.splice(0)) { try { plus.awardGame?.(game); } catch {} }
  }
  function ensureExtras() { return ensureFeature('extras'); }
  function ensurePlus() { return ensureFeature('plus').then((plus) => { flushPendingPlus(plus); return plus; }); }
  function ensureAuth() {
    return (async () => {
      await ensureFirebase();
      return ensureFeature('auth');
    })();
  }
  function ensureSocial() {
    return (async () => {
      await ensureFirebase();
      return ensureFeature('social');
    })();
  }
  window.FlashFeatures = {
    ensure: ensureFeature,
    unload: unloadFeature,
    ensureFirebase,
    releaseFirebase: () => unloadFirebaseIfIdle(),
    ensureExtras,
    ensurePlus,
    ensureAuth,
    ensureSocial
  };

  /* ---------- background work ---------- */

  // Heavy, pure jobs (catalogue scoring, save-data decoding) run in a worker
  // so typing, scrolling and streamed output never wait behind them. Callers
  // fall back to the same functions inline if the worker cannot start.
  const backgroundWork = (() => {
    let worker = null;
    let starting = null;
    let broken = false;
    let seq = 0;
    let generation = 0;
    let releaseAfterJobs = false;
    const jobs = new Map();
    function terminate() {
      if (worker) { try { worker.terminate(); } catch {} worker = null; }
      starting = null;
    }
    function attach(w) {
      w.onmessage = (event) => {
        const job = jobs.get(event.data?.id);
        if (!job) return;
        jobs.delete(event.data.id);
        if (event.data.ok) job.resolve(event.data.result);
        else job.reject(new Error(event.data.error || 'Background task failed'));
        if (!jobs.size && releaseAfterJobs) { releaseAfterJobs = false; generation += 1; terminate(); }
      };
      w.onerror = () => {
        broken = true;
        releaseAfterJobs = false;
        worker = null;
        starting = null;
        jobs.forEach((job) => job.reject(new Error('Background worker unavailable')));
        jobs.clear();
      };
      return w;
    }
    function start() {
      if (worker) return Promise.resolve(worker);
      if (broken) return Promise.reject(new Error('Background worker unavailable'));
      if (starting) return starting;
      // document.baseURI, not location.href: the cloak runs this code with
      // eval in an about:blank window, where currentScript is null and
      // location.href cannot resolve a relative URL.
      const here = document.currentScript?.src || new URL('./assets/js/app.js', document.baseURI || location.href).href;
      const workerUrl = new URL('heavy-worker.js', here);
      const coreUrl = new URL('heavy-core.js', here);
      const gen = generation;
      starting = (async () => {
        try {
          // A worker script that comes back through the service worker is
          // refused on a cross-origin isolated page. Combining the two files
          // into a blob worker keeps the same code and starts everywhere.
          const [core, body] = await Promise.all([
            fetch(coreUrl, { cache: 'force-cache' }).then((r) => r.ok ? r.text() : Promise.reject(new Error('core'))),
            fetch(workerUrl, { cache: 'force-cache' }).then((r) => r.ok ? r.text() : Promise.reject(new Error('worker')))
          ]);
          const source = `${core}\n${body.replace(/^importScripts\(['"]heavy-core\.js['"]\);?\s*$/m, '')}`;
          const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
          if (gen !== generation) { URL.revokeObjectURL(blobUrl); starting = null; return null; }
          const next = attach(new Worker(blobUrl));
          setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
          if (gen !== generation) { next.terminate(); starting = null; return null; }
          worker = next;
        } catch {
          if (gen !== generation) { starting = null; return null; }
          const next = attach(new Worker(workerUrl));
          if (gen !== generation) { next.terminate(); starting = null; return null; }
          worker = next;
        }
        return worker;
      })().catch((error) => {
        broken = true;
        starting = null;
        throw error;
      });
      return starting;
    }
    return {
      // Called when a page is unloaded. An idle worker costs nothing to keep
      // alive, but terminating it returns its memory and stops its thread.
      release() {
        // A job in flight finishes, then the worker is stopped. That way a
        // route change never leaks an idle worker just because a decode or
        // score was still running at that moment.
        if (jobs.size) { releaseAfterJobs = true; return false; }
        releaseAfterJobs = false;
        generation += 1;
        terminate();
        return true;
      },
      async run(task, payload, transfer) {
        const w = await start();
        const id = ++seq;
        return new Promise((resolve, reject) => {
          // The worker can fail between start() and this line; reject instead
          // of waiting for a reply that will never come.
          if (broken || !worker || !w) { reject(new Error('Background worker unavailable')); return; }
          jobs.set(id, { resolve, reject });
          try { w.postMessage({ id, task, payload }, transfer || []); }
          catch (error) { jobs.delete(id); reject(error); }
        });
      }
    };
  })();

  // The tunnel and the file readers use this for their large decodes.
  window.FlashBackgroundWork = backgroundWork;

  function loadStats() {
    try { const v = JSON.parse(localStorage.getItem('flashgames.stats') || '{}'); return { played: Number(v.played || 0), time: Number(v.time || 0), installs: Number(v.installs || 0), cloud: Number(v.cloud || 0) }; }
    catch { return { played: 0, time: 0, installs: 0, cloud: 0 }; }
  }
  function saveStats() { localStorage.setItem('flashgames.stats', JSON.stringify(state.stats)); }
  function refreshIcons(root = document) { const run=()=>{ try{window.lucide?.createIcons?.({root,attrs:{'stroke-width':1.5,width:18,height:18}})}catch(e){console.warn('Lucide refresh skipped',e)} }; requestAnimationFrame(run); }
  function refreshIconsNow(root) { try{window.lucide?.createIcons?.({root,attrs:{'stroke-width':1.5,width:18,height:18}})}catch(e){} }
  // Lucide is 350 KB. Load it after the first screen paints so its download
  // and parse never sit in front of the home page on a low-end device. Any
  // icon markup rendered before then is swapped in one pass when it arrives.
  let lucideLoader = null;
  function loadLucide() {
    if (window.lucide && !window.lucide.__flashFallback) return;
    if (lucideLoader) return;
    lucideLoader = new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = './assets/vendor/lucide.min.js';
      script.async = true;
      script.dataset.lucideSrc = '1';
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        lucideLoader = null;
        if (window.lucide && !window.lucide.__flashFallback) refreshIconsNow(document);
        resolve();
      };
      script.onload = finish;
      script.onerror = () => { try { script.remove(); } catch {} finish(); };
      document.head.appendChild(script);
    });
  }
  function scheduleLucide() {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => loadLucide(), { timeout: 600 });
    else setTimeout(loadLucide, 200);
  }

  function toast(title, message, type = 'info') {
    const alert = type === 'error' || type === 'warn';
    const tone = type === 'success' ? 'good' : alert ? 'bad' : '';
    const glyph = type === 'error' ? 'circle-alert' : type === 'success' ? 'circle-check' : type === 'warn' ? 'triangle-alert' : 'info';
    // Every transient message is an island item now. There is no second
    // toast layer parked at the bottom of the screen.
    try {
      window.FlashIsland?.notify({ title, text: message, icon: glyph, tone, timeout: alert ? 6500 : 4400 });
    } catch (error) { console.warn('Island toast failed', error); }
  }
  window.FlashUI = { toast };

  /* ---------- download queue & progress ---------- */

  const dlBytes = (n) => !Number.isFinite(n) || n <= 0 ? '' : n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;
  function gameSizeText(game) {
    const size = Number(game?.size) || 0;
    const cached = installedSet().has(game?.id);
    if (!size) return cached ? 'Saved locally' : '';
    return `${dlBytes(size)}${cached ? ' saved' : ' to download'}`;
  }
  function packSizeText(resolved) {
    const known = (resolved || []).filter((g) => Number(g.size) > 0);
    const sum = known.reduce((a, g) => a + (Number(g.size) || 0), 0);
    const missing = resolved.filter((g) => !(Number(g.size) > 0));
    const cachedCount = resolved.filter((g) => installedSet().has(g.id)).length;
    if (!known.length) return cachedCount ? 'All cached locally' : 'Size is measured as it downloads';
    return `${dlBytes(sum)} storage${missing.length ? ` · ${missing.length} unknown` : ''}${cachedCount ? ` · ${cachedCount} already cached` : ''}`;
  }
  const dlKey = (game) => String(game?.id || game?.rawUrl || game?.url || '').trim() || `dl-${Date.now()}`;

  function dlRowHtml(entry) {
    const active = entry.status === 'active';
    const indeterminate = active && entry.pct == null;
    const pct = indeterminate ? null : Math.max(4, Math.min(100, entry.pct));
    const note = entry.status === 'error' ? 'Failed'
      : entry.status === 'done' ? 'Done'
      : indeterminate ? `${dlBytes(entry.loaded) || 'Downloading'}…${entry.speed ? ` · ${dlBytes(entry.speed)}/s` : ''}`
      : `${entry.pct}% · ${dlBytes(entry.loaded)}${entry.total ? ` of ${dlBytes(entry.total)}` : ''}${entry.speed ? ` · ${dlBytes(entry.speed)}/s` : ''}`;
    return `<div class="dl-row ${entry.status}" data-dl-id="${esc(entry.id)}">` +
      `<div class="dl-row-top"><span class="dl-name">${active || entry.status === 'error' ? icon(entry.status === 'error' ? 'triangle-alert' : 'loader-circle') : icon('circle-check')}<b>${esc(entry.name)}</b></span><span class="dl-note">${esc(note)}</span></div>` +
      (entry.status === 'error' ? `<div class="dl-error">${esc(entry.error || 'Download failed on all mirrors.')}</div>` : `<div class="dl-bar ${indeterminate ? 'indeterminate' : ''}">${indeterminate ? '<i></i>' : `<i style="width:${pct}%"></i>`}</div>`) +
      `</div>`;
  }

  function dlOrder(entry) { return entry.status === 'active' ? 0 : entry.status === 'error' ? 1 : 2; }

  const dlPaintCache = { dock: '', list: '' };
  function paintDownloads() {
    const entries = [...state.downloads.values()].sort((a, b) => dlOrder(a) - dlOrder(b) || a.startedAt - b.startedAt);
    const rowsHtml = entries.length ? entries.map((entry) => `${entry.id}|${entry.name}|${entry.status}|${entry.error}|${entry.pct}|${entry.speed}|${Math.round(entry.loaded)}|${Math.round(entry.total)}`).join('') : '';
    // DOM + icon refresh only when content actually changed (this runs on
    // every progress tick — repainting and re-scanning lucide icons 12x/s
    // across the shell was a major lag source).
    const dock = $('#dlDock');
    if (dock) {
      const fresh = entries.filter((e) => e.status !== 'done' || Date.now() - (e.doneAt || 0) < 2600);
      dock.hidden = !fresh.length;
      if (fresh.length) {
        const activeCount = fresh.filter((e) => e.status === 'active').length;
        const html = `<div class="dl-dock-head">${icon('download')}<span>Downloads</span><b>${activeCount ? `${activeCount} active` : 'Done'}</b></div>${fresh.map(dlRowHtml).join('')}`;
        if (html !== dlPaintCache.dock) { dlPaintCache.dock = html; dock.innerHTML = html; refreshIcons(dock); }
      } else dlPaintCache.dock = '';
    }
    const dlList = $('#downloadsList');
    if (dlList) {
      dlList.hidden = !entries.length;
      if (rowsHtml !== dlPaintCache.list) { dlPaintCache.list = rowsHtml; dlList.innerHTML = entries.length ? entries.map(dlRowHtml).join('') : ''; refreshIcons(dlList); }
    }
  }

  function trackDownload(game, run) {
    const key = dlKey(game);
    const prev = state.downloads.get(key);
    if (prev && prev.status === 'active') { toast('Already downloading', `${game.name} is in your download queue.`); return Promise.reject(new Error('busy')); }
    const entry = { id: key, name: game.name || 'Game', pct: null, loaded: 0, total: 0, status: 'active', startedAt: Date.now(), doneAt: 0, error: '', speed: 0, lastLoaded: 0, lastTick: Date.now() };
    state.downloads.set(key, entry);
    paintDownloads();
    const finish = (ok, err) => {
      entry.status = ok ? 'done' : 'error';
      entry.doneAt = Date.now();
      if (!ok) entry.error = err || 'Download failed.';
      if (ok) { entry.pct = 100; entry.loaded = entry.total || entry.loaded; }
      paintDownloads();
      try {
        window.FlashIsland?.dismiss(key);
        window.FlashIsland?.notify(ok
          ? { id: `dl-${key}-done`, title: 'Installed', text: `${entry.name} is ready to play.`, icon: 'check', tone: 'good', timeout: 4200 }
          : { id: `dl-${key}-fail`, title: 'Install failed', text: entry.error || entry.name, icon: 'triangle-alert', tone: 'bad', timeout: 6000 });
      } catch {}
      setTimeout(() => { if (state.downloads.get(key) === entry) { state.downloads.delete(key); paintDownloads(); } }, ok ? 2600 : 8000);
    };
    return (async () => {
      try {
        const result = await run({ onProgress: (p) => {
          entry.pct = p?.pct ?? null;
          entry.loaded = p?.loaded ?? 0;
          entry.total = p?.total ?? 0;
          const now = Date.now();
          if (entry.loaded > entry.lastLoaded && now > entry.lastTick + 120) {
            entry.speed = Math.max(101, Math.round(((entry.loaded - entry.lastLoaded) / (now - entry.lastTick)) * 1000));
            entry.lastLoaded = entry.loaded;
            entry.lastTick = now;
          }
          paintDownloads();
          try {
            window.FlashIsland?.progress(key, {
              title: `Installing ${entry.name}`,
              text: entry.total ? `${dlBytes(entry.loaded)} of ${dlBytes(entry.total)}` : 'Downloading…',
              percent: Number.isFinite(entry.pct) ? entry.pct : 0
            });
          } catch {}
        } });
        finish(true);
        return result;
      } catch (error) {
        if ((error?.message || error) === 'busy') throw error;
        finish(false, error?.message);
        throw error;
      }
    })();
  }


  function confirmDialog(title, text, action, danger = false, onCancel = null) {
    const backdrop = $('#dialogBackdrop'), titleNode = $('#dialogTitle'), textNode = $('#dialogText'), iconNode = $('#dialogIcon'), confirm = $('#dialogConfirm'), cancel = $('#dialogCancel');
    if (!backdrop || !titleNode || !textNode || !iconNode || !confirm || !cancel) return false;
    titleNode.textContent = title; textNode.textContent = text; iconNode.innerHTML = icon(danger ? 'triangle-alert' : 'circle-help');
    confirm.className = `btn ${danger ? 'danger' : 'primary'}`; backdrop.hidden = false;
    const close = () => { backdrop.hidden = true; confirm.onclick = null; cancel.onclick = null; };
    cancel.onclick = () => { close(); if (typeof onCancel === 'function') { try { onCancel(); } catch {} } };
    confirm.onclick = async () => { try { await action(); } catch (error) { toast('Something went wrong', error.message || 'The action failed.', 'error'); } close(); };
    refreshIcons(backdrop);
    return true;
  }

  function setTheme(theme) {
    state.theme = theme; localStorage.setItem('flashgames.theme', theme);
    document.documentElement.dataset.theme = theme === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : theme;
    $$('.theme-choices button').forEach((button) => button.classList.toggle('active', button.dataset.theme === theme));
  }

  function setUi(ui) {
    state.ui = ui === 'classic' ? 'classic' : 'v2';
    document.documentElement.dataset.ui = state.ui;
    localStorage.setItem('flashgames.ui', state.ui);
    $$('.ui-choices button').forEach((button) => button.classList.toggle('active', button.dataset.ui === state.ui));
    if (state.route === 'eagler') paintView(renderEagler);
  }

  function setDesign(design) {
    state.design = ['legacy', 'flash', 'latest'].includes(design) ? design : 'latest';
    localStorage.setItem('flashgames.design', state.design);
    applyPreferences();
    syncNavCondense();
  }

  function applyPreferences() {
    const root = document.documentElement;
    root.dataset.ui = state.ui === 'classic' ? 'classic' : 'v2';
    root.dataset.design = ['legacy', 'flash', 'latest'].includes(state.design) ? state.design : 'latest';
    $$('.ui-choices button').forEach((button) => button.classList.toggle('active', button.dataset.ui === state.ui));
    $$('.design-choices button').forEach((button) => button.classList.toggle('active', button.dataset.design === state.design));
    const accent = /^#[0-9a-f]{6}$/i.test(String(state.accent || '')) ? state.accent : '#ff5c35';
    const accentRgb = [1, 3, 5].map((index) => parseInt(accent.slice(index, index + 2), 16)).join(', ');
    state.accent = accent;
    state.customBg = /^#[0-9a-f]{6}$/i.test(String(state.customBg || '')) ? state.customBg.toLowerCase() : '';
    root.style.setProperty('--accent', accent);
    root.style.setProperty('--accent-rgb', accentRgb);
    root.style.setProperty('--opacity', String(state.opacity / 100));
    root.style.setProperty('--blur', `${state.blur}px`);
    if (state.customBg) root.style.setProperty('--bg', state.customBg); else root.style.removeProperty('--bg');
    root.classList.toggle('has-custom-bg', !!state.customBg);
    document.body.classList.toggle('performance-boost', state.performance); document.body.classList.toggle('reduce-motion', !state.motion);
    $$('.opacity-range').forEach((el) => { el.value = String(state.opacity); }); $$('.blur-range').forEach((el) => { el.value = String(state.blur); });
    $$('.opacity-value').forEach((el) => { el.textContent = `${state.opacity}%`; }); $$('.blur-value').forEach((el) => { el.textContent = `${state.blur}px`; });
    $$('.accent-picker').forEach((el) => { el.value = state.accent; });
    $$('.toggle-motion .switch').forEach((el) => el.classList.toggle('on', state.motion));
    $$('.toggle-performance .switch').forEach((el) => el.classList.toggle('on', state.performance));
    document.body.classList.toggle('perf-plus', localStorage.getItem('flashgames.perfplus') === '1');
    setTheme(state.theme);
    const light = root.dataset.theme === 'light';
    root.style.setProperty('--accent-ink', `color-mix(in srgb, ${accent} ${light ? '76%' : '68%'}, ${light ? '#000' : '#fff'})`);
    const bgFallback = light ? '#fbfbfc' : '#050506';
    $$('.bg-picker').forEach((el) => { el.value = state.customBg || bgFallback; });
  }

  function avatarSource(value) {
    const source = String(value || '').trim();
    if (!source) return './offline/logo.png';
    if (/^data:image\//i.test(source) || /^https?:\/\//i.test(source) || /^blob:/i.test(source)) return source;
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(source) && source.length > 40) return `data:image/png;base64,${source}`;
    return './offline/logo.png';
  }
  function setAvatar(element, value) { const image = element && $('img', element); if (!image) return; image.onerror = () => { image.onerror = null; image.src = './offline/logo.png'; }; image.src = avatarSource(value); }
  function currentDisplayName() { return state.socialProfile?.name || state.profile.username || state.profile.displayName || state.user?.displayName || state.user?.email?.split('@')[0] || 'Sign in'; }
  function currentPfp() { return state.socialProfile?.photo || state.profile.pfp || state.profile.photoURL || state.profile.photo || state.profile.avatar || state.user?.photoURL || ''; }
  function gameCover(game) { return game.cover || './offline/logo.png'; }
  function luminImageToken(game) { return game?.__raw?.image_token || game?.__raw?.imageToken || game?.__raw?.thumbnail_token || game?.__raw?.thumbnailToken || game?.__raw?.image?.token || ''; }
  const luminImgCache = new Map();
  async function hydrateLuminImages(root=document) {
    if(!window.Lumin?.getImageUrl) return;
    const cards=[...root.querySelectorAll('[data-lumin-id]')];
    const pending=[];
    for (const card of cards) {
      const game=state.onlineGames.find(g=>String(g.id)===String(card.dataset.gameId));
      if(!game) continue;
      const raw=game.__raw || game;
      const token=raw.image_token || raw.imageToken || game.image_token || game.imageToken || luminImageToken(game);
      const img=card.querySelector('img[data-lumin-image]');
      if(!img || !token) continue;
      const cached=luminImgCache.get(token);
      if (cached) { img.src=cached; if (!game.cover) game.cover=cached; continue; }
      pending.push((async () => {
        try {
          const url=await window.Lumin.getImageUrl(token);
          if(typeof url==='string' && url) {
            luminImgCache.set(token, url);
            game.cover=url;
            img.src=url;
          }
        } catch { /* thumbnail optional */ }
      })());
    }
    if (pending.length) await Promise.allSettled(pending);
  }
  const absAsset = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return '';
    try { return new URL(raw, document.baseURI).href; } catch { return raw; }
  };
  // Cached records are keyed by file URL and named from the filename, so an
  // Eaglercraft client (eagler-*) would never look installed. One memoized
  // index carries ids, absolute URLs, and the eagler id for each cached URL,
  // so every surface (store, packs, search, details, size) agrees.
  let installedMemo = { games: null, clients: null, set: new Set() };
  function installedSet() {
    if (installedMemo.games === state.installed && installedMemo.clients === state.eaglerClients) return installedMemo.set;
    const byUrl = new Map();
    for (const client of state.eaglerClients) {
      const url = absAsset(client?.rawUrl || client?.url);
      if (!url) continue;
      if (!byUrl.has(url)) byUrl.set(url, new Set());
      byUrl.get(url).add(String(client.id));
    }
    const keys = new Set();
    for (const game of state.installed) {
      if (game?.id) keys.add(String(game.id));
      const url = absAsset(game?.rawUrl || game?.url);
      if (!url) continue;
      keys.add(url);
      const aliases = byUrl.get(url);
      if (aliases) for (const alias of aliases) keys.add(alias);
    }
    installedMemo = { games: state.installed, clients: state.eaglerClients, set: keys };
    return keys;
  }
  function clientInstalled(client) {
    const keys = installedSet();
    if (client?.id && keys.has(String(client.id))) return true;
    const url = absAsset(client?.rawUrl || client?.url);
    return !!url && keys.has(url);
  }

  function sortGames(list) {
    const copy = [...list];
    const installed = installedSet();
    const favourites = state.favourites;
    const compareName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' });
    if (state.sort === 'az') return copy.sort(compareName);
    if (state.sort === 'za') return copy.sort((a, b) => compareName(b, a));
    if (state.sort === 'rating') return copy.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0) || compareName(a, b));
    return copy.sort((a, b) => {
      const priorityA = (installed.has(a.id) ? 2 : 0) + (favourites.has(a.id) ? 1 : 0);
      const priorityB = (installed.has(b.id) ? 2 : 0) + (favourites.has(b.id) ? 1 : 0);
      return priorityB - priorityA || (Number(b.rating) || 0) - (Number(a.rating) || 0) || compareName(a, b);
    });
  }

  function filteredGames(list = state.games) {
    const query = state.query.trim().toLowerCase();
    return sortGames(list.filter((game) => {
      const haystack = `${game.name} ${game.category} ${game.zone} ${game.description} ${(game.tags || []).join(' ')}`.toLowerCase();
      return (!query || haystack.includes(query)) && (state.category === 'All' || game.category === state.category);
    }));
  }

  function gameCardActions(game, installed) {
    const favourite = state.favourites.has(game.id);
    return `<div class="card-overlay"><div class="card-actions">
      <button class="expand-action play" data-game-action="play" aria-label="Play ${esc(game.name)}">${icon('play')}<span>Play</span></button>
      <button class="expand-action" data-game-action="details" aria-label="More details for ${esc(game.name)}">${icon('info')}<span>Details</span></button>
      ${installed || game.standalone ? '' : `<button class="expand-action" data-game-action="install" aria-label="Install ${esc(game.name)}">${icon('download')}<span>Install</span></button>`}
      <button class="expand-action" data-game-action="favorite" aria-label="${favourite ? 'Remove favorite' : 'Favorite'} ${esc(game.name)}">${icon(favourite ? 'heart-off' : 'heart')}<span>${favourite ? 'Unfavorite' : 'Favorite'}</span></button>
      ${installed ? `<button class="expand-action close" data-game-action="remove" aria-label="Remove ${esc(game.name)}">${icon('trash-2')}<span>Remove</span></button>` : ''}
    </div></div>`;
  }

  function gameCard(game, installed = false) {
    return `<article class="game-card" data-game-id="${esc(game.id)}"${game.zone === 'LUMIN' ? ` data-lumin-id="${esc(game.luminId || game.id)}"` : ''}>
      <div class="cover">
        <img loading="lazy" decoding="async" src="${esc(gameCover(game))}" alt="${esc(game.name)}"${game.zone === 'LUMIN' ? ' data-lumin-image' : ''} onerror="this.onerror=null;this.src='./offline/logo.png'">
        <span class="card-name" title="${esc(game.name)}">${esc(game.name)}</span>
        ${gameCardActions(game, installed)}
      </div>
    </article>`;
  }

  function openGameDetails(game, options = {}) {
    if (!game) return;
    document.getElementById('gameDetailsBackdrop')?.remove();
    const installed = installedSet().has(game.id);
    const size = gameSizeText(game) || (Number(game.size) ? dlBytes(Number(game.size)) : '');
    const facts = [
      ['Category', game.category],
      ['Platform', game.zone],
      ['Source', game.source],
      ['Download', size],
      ['Status', installed ? 'Installed locally' : game.standalone ? 'Streams its pack on demand' : 'Available to install']
    ].filter(([, value]) => value);
    const tags = (Array.isArray(game.tags) ? game.tags : String(game.tags || '').split(',')).map((tag) => String(tag || '').trim()).filter(Boolean).slice(0, 8);
    const description = String(game.description || game.desc || '').trim() || 'No description has been added for this title yet.';
    const playAction = options.cloud
      ? `<button class="btn primary" type="button" data-cloud-url="${esc(game.url || '')}" data-detail-close>${icon('play')} Play now</button>`
      : `<button class="btn primary" type="button" data-detail-play>${icon('play')} Play now</button>`;
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop game-details-backdrop';
    backdrop.id = 'gameDetailsBackdrop';
    backdrop.innerHTML = `<section class="game-details-window" role="dialog" aria-modal="true" aria-labelledby="gameDetailsTitle">
      <button class="icon-btn game-details-close" type="button" data-detail-close aria-label="Close details">${icon('x')}</button>
      <div class="game-details-art">
        <img src="${esc(gameCover(game))}" alt="${esc(game.name)}" onerror="this.onerror=null;this.src='./offline/logo.png'">
        <span class="game-details-badge">${esc(installed ? 'Installed' : (game.zone || 'Game'))}</span>
      </div>
      <div class="game-details-copy">
        <span class="eyebrow">${esc(game.category || game.zone || 'Flash title')}</span>
        <h2 id="gameDetailsTitle">${esc(game.name || 'Game')}</h2>
        <p class="game-details-desc">${esc(description)}</p>
        <dl class="game-facts">${facts.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
        ${tags.length ? `<div class="game-details-tags">${tags.map((tag) => `<span class="tag">${esc(tag)}</span>`).join('')}</div>` : ''}
        <div class="game-details-actions"><button class="btn" type="button" data-detail-close>Close</button>${playAction}</div>
      </div>
    </section>`;
    document.body.appendChild(backdrop);
    refreshIcons(backdrop);
    const onKey = (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } };
    const close = () => { document.removeEventListener('keydown', onKey); backdrop.remove(); };
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop || event.target.closest('[data-detail-close]')) close();
    });
    document.addEventListener('keydown', onKey);
    if (!options.cloud) backdrop.querySelector('[data-detail-play]')?.addEventListener('click', () => { close(); playGame(game); });
    requestAnimationFrame(() => backdrop.querySelector('[data-detail-close]')?.focus({ preventScroll: true }));
  }
  function emptyState(title, text, glyph = 'gamepad-2') { return `<div class="empty glass">${icon(glyph)}<h3>${esc(title)}</h3><p>${esc(text)}</p></div>`; }


  async function ensureOnlineGames() {
    if (state.onlineGames.length) return state.onlineGames;
    if (window.__flashLuminLoadPromise) return window.__flashLuminLoadPromise;
    window.__flashLuminLoadPromise = (async () => {
      if (!window.Lumin) {
        await new Promise((resolve, reject) => {
          const existing = document.querySelector('script[data-flash-lumin]');
          if (existing) {
            if (window.Lumin) return resolve();
            existing.addEventListener('load', resolve, { once: true });
            existing.addEventListener('error', reject, { once: true });
            return;
          }
          const script = document.createElement('script');
          script.dataset.flashLumin = '1';
          script.src = 'https://cdn.jsdelivr.net/gh/luminsdk/script@latest/lumin.min.js';
          script.async = true;
          script.onload = resolve;
          script.onerror = () => reject(new Error('Lumin SDK could not be loaded.'));
          document.head.appendChild(script);
        });
      }
      if (!window.Lumin?.init) throw new Error('Lumin SDK is unavailable.');
      if (!window.__flashLuminReady) {
        window.__flashLuminReady = window.Lumin.init({ headless: true });
      }
      await window.__flashLuminReady;
      const listToGames = (g) => ({
        id: 'lumin:' + String(g.id || g.game_id || g.slug || g.name),
        luminId: String(g.id || g.game_id || g.slug || g.name),
        name: g.title || g.name || 'Online Game',
        description: g.description || 'Play instantly online.',
        category: g.category || g.genre || 'Online',
        zone: 'LUMIN',
        source: 'Lumin',
        cover: g.image_url || g.thumbnail_url || g.image || g.thumbnail || './offline/logo.png',
        rating: g.rating || '',
        __raw: g
      });
      // Walk every page Lumin serves so "Every Online Game" truly means all
      // of them — pages continue until a fetch repeats or comes back empty.
      const games = [];
      const seenIds = new Set();
      for (let page = 1; page <= 12; page++) {
        let batch = [];
        try {
          const response = await window.Lumin.getGames({ page, limit: 100 });
          batch = Array.isArray(response?.games) ? response.games : Array.isArray(response) ? response : [];
        } catch (e) {
          if (page > 1) break;
          throw e;
        }
        if (!batch.length) break;
        let fresh = 0;
        for (const g of batch) {
          const mapped = listToGames(g);
          if (seenIds.has(mapped.id)) continue;
          seenIds.add(mapped.id);
          games.push(mapped);
          fresh += 1;
        }
        if (fresh === 0) break;
      }
      state.onlineGames = games;
      return state.onlineGames;
    })().catch((error) => {
      window.__flashLuminLoadPromise = null;
      window.__flashLuminReady = null;
      throw error;
    });
    return window.__flashLuminLoadPromise;
  }

  function flashExclusiveGames() {
    return (state.flashExclusiveGames || []).map((g) => ({ ...g, zone: 'FLASH EXCLUSIVE', source: 'Flash Exclusive' }));
  }

  let universeMemo = { sources: null, list: [] };
  function gamesUniverse() {
    // One entry per file: the offline manifest and the built-in exclusives
    // describe the same local games, so collapse them by source URL.
    // Eaglercraft clients join the universe so search/library/install
    // pipelines work on them too (unique eagler/files URLs always surface).
    // The source arrays are replaced, never edited in place, so matching by
    // reference lets every card and search reuse the same universe.
    const sources = [state.games, state.onlineGames, state.flashExclusiveGames, state.eaglerClients];
    if (universeMemo.sources && universeMemo.sources.every((s, i) => s === sources[i])) return universeMemo.list;
    const seen = new Set();
    const out = [];
    for (const g of [...state.games, ...state.onlineGames, ...flashExclusiveGames(), ...state.eaglerClients]) {
      if (!g) continue;
      const key = String(g.rawUrl || g.url || '').trim() || String(g.id || '');
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push(g);
    }
    universeMemo = { sources, list: out };
    return out;
  }

  /* ---------- eaglercraft launcher ---------- */

  async function ensureEaglerClients() {
    if (state.eaglerClients.length) return state.eaglerClients;
    const list = (window.FlashEagler?.load && await window.FlashEagler.load().catch(() => []))
      || window.FlashEagler?.defaults?.()
      || [];
    state.eaglerClients = list.filter((client) => client && !isHiddenEaglerRuntime(client));
    return state.eaglerClients;
  }

  // Incremental grid rendering: the shell (inputs included) is built once,
  // only cards stream in. This keeps focus/scroll stable while typing.
  const GRID_BATCH = 48;
  const gridState = {
    store: { items: [], shown: 0, observer: null }
  };

  function matchesStoreSection(game) {
    if (state.storeSection === 'all') return true;
    if (state.storeSection === 'offline') return game.zone !== 'LUMIN' && game.source !== 'Flash Exclusive';
    if (state.storeSection === 'lumin') return game.zone === 'LUMIN';
    if (state.storeSection === 'exclusive') return game.source === 'Flash Exclusive' || game.zone === 'FLASH EXCLUSIVE';
    if (state.storeSection === 'eagler') return game.zone === 'EAGLECRAFT' || /eagler/i.test(`${game.name} ${game.category} ${(game.tags || []).join(' ')}`);
    return true;
  }

  function storeGames() {
    const query = state.query.trim().toLowerCase();
    return sortGames(gamesUniverse().filter((game) => matchesStoreSection(game)
      && (state.category === 'All' || game.category === state.category)
      && (!query || `${game.name} ${game.category} ${game.description} ${game.zone} ${(game.tags || []).join(' ')}`.toLowerCase().includes(query))));
  }

  function observeSentinel(key, renderMore) {
    const st = gridState[key];
    if (st.shown >= st.items.length) {
      if (st.observer) { st.observer.disconnect(); st.observer = null; }
      return;
    }
    if (st.observer) { st.observer.disconnect(); st.observer = null; }
    const sentinel = $('#storeSentinel');
    if (!sentinel) return;
    st.observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) renderMore();
    }, { rootMargin: '1000px' });
    st.observer.observe(sentinel);
  }

  function recentGames() {
    try {
      const ids = JSON.parse(localStorage.getItem('flashgames.recent') || '[]');
      const byId = new Map();
      for (const game of gamesUniverse()) byId.set(String(game.id), game);
      for (const game of state.installed) if (!isHiddenEaglerRuntime(game) && !byId.has(String(game.id))) byId.set(String(game.id), game);
      return ids.map((id) => byId.get(String(id))).filter(Boolean).slice(0, 8);
    } catch { return []; }
  }

  function renderHome() {
    const target = $('#homeView'); if (!target) return; const featured = filteredGames(state.games)[0]; const recent = recentGames();
    target.innerHTML = featured ? `<section class="hero glass"><div><h1>Play <em>anything.</em></h1><p>Explore the real Offline HTML Games Pack, install games when you want them, and play them from your local browser cache.</p><div class="hero-actions"><button class="btn primary" data-game-action="play" data-game-id="${esc(featured.id)}">${icon('play')} Play Now</button><button class="btn" data-route="store">${icon('store')} Browse Store</button></div></div><div class="hero-art"><img loading="eager" src="${esc(gameCover(featured))}" alt="${esc(featured.name)}" onerror="this.onerror=null;this.src='./offline/logo.png'"></div></section><section class="section"><div class="section-head"><div><h2>Jump back in</h2><p>Your recent games, right where they belong.</p></div><button class="link-btn" data-route="library">Open Library ${icon('arrow-right')}</button></div><div class="game-grid">${recent.map((game) => gameCard(game, installedSet().has(game.id))).join('') || emptyState('No recent games yet', 'Play a game and it will appear here.', 'history')}</div></section>` : `${emptyState('Loading games', 'Fetching the real catalogue from GitHub.', 'loader-circle')}`;
    refreshIcons(target);
  }

  // Library shows the catalogue entry when one exists, so an installed
  // game always carries its one true name, badge and cover. Build the lookup
  // once per batch instead of scanning the catalogue for every card.
  function libraryCards(games) {
    const byId = new Map();
    const byUrl = new Map();
    for (const g of gamesUniverse()) {
      if (g.id) byId.set(String(g.id), g);
      const url = g.rawUrl || g.url;
      if (url) byUrl.set(url, g);
    }
    return games.filter((game) => !isHiddenEaglerRuntime(game)).map((game) => {
      const url = game.rawUrl || game.url || '';
      const catalog = byId.get(String(game.id)) || (url ? byUrl.get(url) : null);
      return gameCard(catalog || game, true);
    }).join('');
  }
  function libraryCard(game) { return libraryCards([game]); }

  function renderLibrary() { state.gamesSection = 'mine'; renderGames(); }

  /* ---------- games: one unified section (installed + catalogue) ---------- */

  function gamesSwitchHtml() {
    const mine = state.gamesSection === 'mine';
    return `<div class="games-switch glass" role="tablist" aria-label="Games sections">` +
      `<button class="${mine ? 'active' : ''}" data-games-section="mine">${icon('library-big')} <span>My games</span></button>` +
      `<button class="${mine ? '' : 'active'}" data-games-section="store">${icon('compass')} <span>All games</span></button></div>`;
  }

  function renderGames() {
    const target = $('#gamesView'); if (!target) return;
    if (state.gamesSection === 'store') { renderStore(); return; }
    target.dataset.storeMode = 'mine';
    const installedVisible = state.installed.filter((game) => !isHiddenEaglerRuntime(game));
    const count = installedVisible.length;
    const games = sortGames(installedVisible);
    const shown = games.slice(0, GRID_BATCH);
    const rest = count - shown.length;
    target.innerHTML = `${gamesSwitchHtml()}<div class="page-head"><div><h1>Your games</h1><p>${count ? `${count} installed — every one cached locally and launched offline.` : 'Nothing installed yet — install once, play forever offline.'}</p></div><button class="btn" data-games-section="store">${icon('compass')} Browse all games</button></div><div class="game-grid">${libraryCards(shown) || emptyState('Your library is empty', 'Install any game from the collection and it stays available offline.', 'library')}</div>${rest > 0 ? `<div class="load-more-wrap"><button class="btn" id="loadAllInstalled">${icon('chevrons-down')} Show ${rest} more</button></div>` : ''}`;
    refreshIcons(target);
    $('#loadAllInstalled')?.addEventListener('click', () => {
      target.querySelector('#loadAllInstalled')?.remove();
      const grid = target.querySelector('.game-grid');
      const fragment = document.createDocumentFragment();
      const holder = document.createElement('div');
      holder.innerHTML = libraryCards(games.slice(GRID_BATCH));
      while (holder.firstChild) fragment.appendChild(holder.firstChild);
      refreshIconsNow(fragment);
      grid?.appendChild(fragment);
    });
  }

  const MEGA_PACK_IDS = ['pack-everything', 'pack-offline-all', 'pack-online-all'];

  function packCard(pack) {
    const games = gamesUniverse();
    const resolved = window.FlashPacks ? window.FlashPacks.resolve(pack.id, games) : [];
    if (MEGA_PACK_IDS.includes(pack.id)) return packHeroCard(pack, resolved);
    const installed = installedSet();
    const have = resolved.filter((g) => installed.has(g.id)).length;
    const done = resolved.length > 0 && have === resolved.length;
    const installing = state.packInstalling && state.packInstalling[pack.id];
    const pct = installing ? Math.round((installing.done / Math.max(1, installing.total)) * 100) : Math.round((have / Math.max(1, resolved.length)) * 100);
    const covers = resolved.slice(0, 5).map((g) => `<img loading="lazy" src="${esc(gameCover(g))}" alt="" onerror="this.onerror=null;this.src='./offline/logo.png'">`).join('');
    const label = installing ? `Installing ${installing.done}/${installing.total}…` : done ? 'Installed' : `Install ${resolved.length} games`;
    const sizeNote = packSizeText(resolved);
    return `<article class="pack-card" data-pack-id="${esc(pack.id)}"><div class="pack-top"><span class="pack-icon">${icon(pack.icon || 'package')}</span><div><h3>${esc(pack.name)}</h3><small>${resolved.length} games • ${have} installed</small></div></div><p>${esc(pack.description || '')}</p><div class="pack-covers">${covers}<span>+${Math.max(0, resolved.length - 5)} more</span></div><div class="pack-progress"${done && !installing ? ' hidden' : ''}><i style="width:${pct}%"></i></div><div class="pack-actions"><button class="btn" data-pack-action="view">${icon('layout-list')}<span>View all</span></button><button class="btn ${done && !installing ? '' : 'primary'}" data-pack-action="install" ${installing ? 'disabled' : ''}>${installing ? icon('loader-circle') : done && !installing ? icon('check') : icon('download')}<span>${label}</span></button></div><small class="pack-size">${icon('hard-drive')} ${sizeNote}</small></article>`;
  }

  function packHeroCard(pack, resolved) {
    const installed = installedSet();
    const have = resolved.filter((g) => installed.has(g.id)).length;
    const done = resolved.length > 0 && have >= resolved.length;
    const installing = state.packInstalling && state.packInstalling[pack.id];
    const pct = installing ? Math.round((installing.done / Math.max(1, installing.total)) * 100) : Math.round((have / Math.max(1, resolved.length)) * 100);
    const recommended = pack.recommended;
    const zones = [...new Set(resolved.map((g) => g.zone))].slice(0, 3).join(' · ');
    const label = installing ? `Installing ${installing.done}/${installing.total}…` : done ? 'Installed' : `Install all ${resolved.length} games`;
    const sizeNote = packSizeText(resolved);
    return `<article class="pack-card pack-hero${recommended ? ' recommended' : ''}" data-pack-id="${esc(pack.id)}">${recommended ? `<span class="hero-tag">${icon('sparkles')} RECOMMENDED</span>` : ''}<div class="pack-glyph">${icon(pack.icon || 'archive')}</div><h3>${esc(pack.name)}</h3><p>${esc(pack.description || '')}</p><div class="pack-meta"><span>${resolved.length} games</span><span>·</span><span>${zones || 'Every zone'}</span><span>·</span><span>${have} installed</span></div><div class="pack-progress"${done && !installing ? ' hidden' : ''}><i style="width:${pct}%"></i></div><div class="pack-cta"><button class="btn primary" data-pack-action="install" ${installing ? 'disabled' : ''}>${installing ? icon('loader-circle') : icon('download')}<span>${label}</span></button><button class="btn" data-pack-action="view">${icon('layout-list')}<span>View</span></button></div><small class="pack-size">${icon('hard-drive')} ${esc(sizeNote)}</small></article>`;
  }

  function renderPacks() {
    const box = $('#packsGrid'); if (!box || !window.FlashPacks) return;
    const defs = window.FlashPacks.defs.filter((p) => !MEGA_PACK_IDS.includes(p.id));
    box.innerHTML = defs.map((p) => packCard(p)).join('');
    refreshIcons(box);
    const heroBox = $('#packHeroGrid');
    if (heroBox) {
      const order = MEGA_PACK_IDS.map((id) => window.FlashPacks.defs.find((p) => p.id === id)).filter(Boolean);
      heroBox.innerHTML = order.map((p) => packHeroCard(p, window.FlashPacks.resolve(p.id, gamesUniverse()))).join('');
      refreshIcons(heroBox);
    }
  }

  function paintPackProgress(packId) {
    const card = document.querySelector(`[data-pack-id="${packId}"]`);
    const prog = state.packInstalling && state.packInstalling[packId];
    if (!card || !prog) return;
    const bar = card.querySelector('.pack-progress > i');
    if (bar) bar.style.width = `${Math.round((prog.done / Math.max(1, prog.total)) * 100)}%`;
    const btn = card.querySelector('[data-pack-action="install"]');
    if (btn) { btn.innerHTML = `${icon('loader-circle')}<span>Installing ${prog.done}/${prog.total}…</span>`; refreshIcons(btn); }
  }

  function openPackDetail(packId) {
    if (!window.FlashPacks) return;
    const pack = window.FlashPacks.defs.find((p) => p.id === packId);
    if (!pack) return;
    document.getElementById('packDetailBackdrop')?.remove();
    const resolved = window.FlashPacks.resolve(pack.id, gamesUniverse());
    const installed = installedSet();
    const rows = resolved.map((g) => {
      const isIn = installed.has(g.id);
      const online = g.zone === 'LUMIN';
      const exclusive = g.source === 'Flash Exclusive' || g.zone === 'FLASH EXCLUSIVE';
      const canInstall = !online && !exclusive && !isIn && !g.standalone;
      return `<div class="pack-detail-row" data-game-id="${esc(g.id)}"><img loading="lazy" src="${esc(gameCover(g))}" alt="" onerror="this.onerror=null;this.src='./offline/logo.png'"><span><strong>${esc(g.name)}</strong><small>${esc(g.category || 'Game')} • ${isIn ? 'Installed' : online ? 'Online' : exclusive ? 'Exclusive' : 'Not downloaded'}• ${esc(gameSizeText(g) || (Number(g.size) ? dlBytes(Number(g.size)) : ''))}</small></span><span class="pack-detail-actions"><button class="expand-action play" data-game-action="play">${icon('play')}<span>Play</span></button>${canInstall ? `<button class="expand-action" data-game-action="install">${icon('download')}<span>Get</span></button>` : ''}</span></div>`;
    }).join('');
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.id = 'packDetailBackdrop';
    backdrop.innerHTML = `<section class="modal-card pack-detail-modal" role="dialog" aria-modal="true" data-pack-id="${esc(pack.id)}"><div class="panel-head"><div><h2>${esc(pack.name)}</h2></div><button class="icon-btn" data-pack-close aria-label="Close">${icon('x')}</button></div><p class="panel-note">${esc(pack.description || '')} Every title below, one tap away.</p><div class="pack-detail-list">${rows || emptyState('Empty pack', 'No games resolved for this bundle right now.', 'package')}</div><div class="dialog-actions"><button class="btn primary" data-pack-action="install">${icon('download')} Install all ${resolved.length}</button></div></section>`;
    document.body.appendChild(backdrop);
    refreshIcons(backdrop);
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop || event.target.closest('[data-pack-close]')) backdrop.remove();
    });
  }

  function refreshPackDetail() {
    const open = document.querySelector('#packDetailBackdrop [data-pack-id]');
    if (open && open.dataset.packId) openPackDetail(open.dataset.packId);
  }

  async function installPackFlow(packId) {
    if (!window.FlashPacks) return;
    state.packInstalling = state.packInstalling || {};
    if (state.packInstalling[packId]) return;
    state.packInstalling[packId] = { done: 0, total: 1 };
    renderPacks();
    try {
      toast('Installing pack', 'Downloading every game in the bundle…');
      const res = await window.FlashPacks.install(packId, gamesUniverse(), (done, total) => {
        state.packInstalling[packId] = { done, total };
        paintPackProgress(packId);
      });
      state.stats.installs += res.installed;
      saveStats();
      await loadInstalled();
      toast(res.failed ? 'Pack partially installed' : 'Pack installed', `${res.installed}/${res.total} games cached locally.` + (res.failed ? ` ${res.failed} failed.` : ''), res.failed ? 'info' : 'success');
    } catch (error) {
      toast('Pack failed', error.message || 'The bundle could not be installed.', 'error');
    }
    delete state.packInstalling[packId];
    updateStoreGrid(true);
  }

  function renderStore() {
    const target = $('#gamesView'); if (!target) return;
    if (state.gamesSection !== 'store') state.gamesSection = 'store';
    const categories = ['All', ...new Set(gamesUniverse().map((game) => game.category).filter(Boolean))];
    const key = `${categories.join('|')}#${state.storeSection}#${state.storeView}`;
    // The view's innerHTML may currently hold the "My games" section, so a
    // matching shell key alone is not enough — track what is on screen.
    if (target.dataset.shell !== key || target.dataset.storeMode !== 'store') {
      target.dataset.shell = key;
      target.dataset.storeMode = 'store';
      const collections = [['all', 'All games'], ['offline', 'Offline'], ['lumin', 'Online'], ['exclusive', 'Exclusives'], ['eagler', 'Eaglercraft']];
      const tools = `<div class="options-bar glass"><label class="search-bar">${icon('search')}<input id="storeSearch" value="${esc(state.query)}" placeholder="Search in this collection…"></label><span class="opt-label">${icon('sliders-horizontal')}</span><div class="opt-chips">${collections.map(([value, label]) => `<button class="opt-chip" data-collection="${value}">${esc(label)}</button>`).join('')}</div><label class="sort-control"><span>Sort</span><select id="storeSort"><option value="featured">Featured</option><option value="az">A–Z</option><option value="za">Z–A</option><option value="rating">Rating</option></select></label><span class="opt-actions"><button class="btn sm" id="toolsCustom">${icon('plus')}<span>From URL</span></button><button class="btn sm" id="toolsSync">${icon('refresh-cw')}<span>Sync games</span></button></span><div class="segmented" id="storeViewToggle"><button data-store-view="games">Games</button><button data-store-view="packs">Packs</button></div><span class="opt-count" id="storeCount"></span></div>${gamesSwitchHtml()}`;
      if (state.storeView === 'packs') {
        target.innerHTML = `<div class="page-head"><div><h1>Game packs</h1><p>Curated mega-bundles on top, theme packs below. Everything installs locally with mirrored downloads.</p></div>${tools}</div><section class="packs-section"><div class="pack-hero-grid" id="packHeroGrid"></div><div class="pack-grid" id="packsGrid"></div></section>`;
      } else {
        target.innerHTML = `<div class="page-head"><div><h1>Game collection</h1><p>${state.games.length.toLocaleString()} offline games, plus online, exclusives and clients.</p></div>${tools}</div><div class="filter-row">${categories.filter((c) => c !== 'All').map((category) => `<button class="filter" data-category="${esc(category)}">${esc(category)}</button>`).join('')}</div><div class="game-grid" id="storeGrid"></div><div id="storeSentinel" aria-hidden="true"></div>`;
      }
      $('#storeSearch').oninput = (event) => {
        state.query = event.target.value;
        clearTimeout(state.searchTimer);
        state.searchTimer = setTimeout(() => updateStoreGrid(true), 140);
      };
      $('#toolsCustom')?.addEventListener('click', () => ensureFeature('extras').then((extras) => extras?.openCustom?.()).catch(() => {}));
      $('#toolsSync')?.addEventListener('click', async () => {
        const btn = $('#toolsSync');
        if (!btn || btn.disabled) return;
        btn.disabled = true;
        const original = btn.innerHTML;
        btn.innerHTML = `${icon('loader-circle')}<span>Syncing…</span>`;
        refreshIcons(btn);
        try {
          const result = await FlashData.syncGames();
          state.games = result.games || state.games;
          paintView(renderGames);
          if (state.route !== 'games' && state.route !== 'home') rerenderRoute();
          toast('Catalogue synced', `${(result.games || []).length.toLocaleString()} games are up to date.`, 'success');
        } catch (error) {
          toast('Sync failed', error.message || 'The catalogue could not be refreshed.', 'error');
        } finally {
          btn.disabled = false;
          btn.innerHTML = original;
          refreshIcons(btn);
        }
      });
      $('#storeSort').addEventListener('change', (event) => { state.sort = event.target.value; localStorage.setItem('flashgames.sort', state.sort); updateStoreGrid(true); });
      $$('[data-collection]', target).forEach((b) => b.addEventListener('click', async () => {
        state.storeSection = b.dataset.collection;
        state.category = 'All';
        renderStore();
        if (state.storeSection === 'all' || state.storeSection === 'lumin') {
          try { await ensureOnlineGames(); } catch {}
          if (state.route === 'games') updateStoreGrid(true);
        }
      }));
      $$('#storeViewToggle button').forEach((b) => b.addEventListener('click', () => { state.storeView = b.dataset.storeView; renderStore(); }));
      $$('.filter', target).forEach((b) => b.addEventListener('click', () => { state.category = b.dataset.category; updateStoreGrid(true); }));
      refreshIcons(target);
    }
    const sortSel = $('#storeSort');
    if (sortSel) sortSel.value = state.sort;
    const searchBox = $('#storeSearch');
    if (searchBox) searchBox.value = state.query;
    $$('[data-collection]', target).forEach((b) => b.classList.toggle('active', b.dataset.collection === state.storeSection));
    $$('#storeViewToggle button').forEach((b) => b.classList.toggle('active', b.dataset.storeView === state.storeView));
    if ((state.storeSection === 'all' || state.storeSection === 'lumin') && !state.onlineGames.length) {
      ensureOnlineGames().then(() => { if (state.route === 'games') updateStoreGrid(true); }).catch(() => {});
    }
    updateStoreGrid(true);
  }

  function updateStoreGrid(reset) {
    const packsOnly = state.storeView === 'packs';
    if (packsOnly) { renderPacks(); return; }
    const grid = $('#storeGrid'); if (!grid) return;
    const installed = installedSet();
    const st = gridState.store;
    if (reset) {
      st.items = storeGames();
      st.shown = 0;
      grid.innerHTML = '';
      $$('#gamesView .filter').forEach((b) => b.classList.toggle('active', b.dataset.category === state.category));
    }
    const next = st.items.slice(st.shown, st.shown + GRID_BATCH);
    st.shown += next.length;
    if (!st.shown) grid.innerHTML = emptyState('No games found', 'Try a different search or collection.', 'search-x');
    else if (next.length) {
      const holder = document.createElement('div');
      holder.innerHTML = next.map((game) => gameCard(game, installed.has(game.id))).join('');
      const fragment = document.createDocumentFragment();
      while (holder.firstChild) fragment.appendChild(holder.firstChild);
      refreshIconsNow(fragment);
      grid.appendChild(fragment);
    }
    const count = $('#storeCount'); if (count) count.textContent = `${st.items.length.toLocaleString()} game${st.items.length === 1 ? '' : 's'}`;
    if (!st.shown) refreshIcons(grid);
    requestAnimationFrame(() => hydrateLuminImages(grid));
    observeSentinel('store', () => updateStoreGrid(false));
  }

  let mermaidLoad = null;
  // Mermaid is a ~1 MB library used only by article diagrams, so it loads the
  // first time a diagram is actually shown instead of on every page load.
  function ensureMermaid() {
    if (window.mermaid) return Promise.resolve(window.mermaid);
    if (!mermaidLoad) {
      mermaidLoad = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js';
        script.async = true;
        script.onload = () => resolve(window.mermaid || null);
        script.onerror = () => reject(new Error('Mermaid could not load'));
        document.head.appendChild(script);
      }).catch(() => null);
    }
    return mermaidLoad;
  }
  function renderMermaid(root = document) {
    const nodes = root.querySelectorAll('.mermaid');
    if (!nodes.length) return;
    ensureMermaid().then((mermaid) => {
      if (!mermaid) return;
      mermaid.run({ nodes, suppressErrors: true }).then(() => {
        nodes.forEach((node) => node.removeAttribute('data-mermaid-src'));
      }).catch(() => {
        nodes.forEach((node) => {
          if (node.dataset.mermaidSrc) {
            node.textContent = node.dataset.mermaidSrc;
            node.classList.add('mermaid-fallback');
          }
        });
      });
    });
  }

  const attrEscape = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  function renderSocial() {
    const target = $('#socialView'); if (!target) return;
    if (window.FlashSocial?.mount) { window.FlashSocial.mount(target); return; }
    target.innerHTML = emptyState('Social is offline', 'Reconnect to load friends, messages and calls.', 'users');
  }

  /* ---------- Tools hub ----------
   * AI and Browse now live beside the new tools under one Tools page. Each
   * tool is its own static page; the ones with a frame keep the app's slim
   * back bar so a tool never traps the user away from the hub. */
  const TOOL_FRAMES = {
    'tools-ide': { src: './tools/ide.html?v=20261219-tools5', title: 'Code IDE', glyph: 'code-2', allow: 'language-model' },
    'tools-ai': { src: './ai/index.html', title: 'AI', glyph: 'sparkles', allow: 'language-model' },
    'tools-browse': { src: './browse/flashnext.html', title: 'Browse', glyph: 'compass', allow: '' },
    'tools-calc': { src: './tools/calculator.html?v=20261219-tools5', title: 'Scientific Calculator', glyph: 'calculator', allow: '' },
    'tools-search': { src: './tools/credible.html?v=20261219-tools4', title: 'Credible Search', glyph: 'book-open-check', allow: 'language-model' }
  };
  const TOOL_CARDS = [
    { route: 'tools-ide', name: 'Code IDE', glyph: 'code-2', size: 'wide', blurb: 'VS Code in the browser on a small Wanix Linux machine. A real shell with node, npm, git and Python preinstalled.', tags: ['Wanix Linux', 'node + npm', 'VS Code'] },
    { route: 'tools-search', name: 'Credible Search', glyph: 'book-open-check', size: 'wide', blurb: 'Ask any question and get a report built from credible sources, with numbered citations you can open.', tags: ['Cited report', 'Expert mode'] },
    { route: 'tools-ai', name: 'AI', glyph: 'sparkles', size: 'third', blurb: 'Chat with the local AI, the same assistant as before.', tags: ['Prompt API'] },
    { route: 'tools-browse', name: 'Browse', glyph: 'compass', size: 'third', blurb: 'FlashNext, the built-in browser with its own tunnel and tabs.', tags: ['Built-in browser'] },
    { route: 'tools-calc', name: 'Scientific Calculator', glyph: 'calculator', size: 'third', blurb: 'A full scientific keypad with history and a graphing canvas you can zoom and drag.', tags: ['Graphing', 'History'] }
  ];
  function isToolRoute(route) { return route === 'tools' || Object.prototype.hasOwnProperty.call(TOOL_FRAMES, route); }
  // The sections that are a whole app in a frame rather than a painted page.
  const FRAME_ROUTES = new Set(['social', ...Object.keys(TOOL_FRAMES)]);
  function navKey(route) { return route === 'tools' || route.startsWith('tools-') ? 'tools' : route; }

  function renderTools() {
    const target = $('#toolsView'); if (!target) return;
    const frame = TOOL_FRAMES[state.route];
    if (frame) {
      const allowAttr = frame.allow ? ` allow="${frame.allow}"` : '';
      target.innerHTML = `<div class="tool-frame"><div class="tool-frame-bar"><button class="tool-back" type="button" data-route="tools">${icon('arrow-left')}<span>All tools</span></button><span class="tool-frame-title">${icon(frame.glyph)}<span>${esc(frame.title)}</span></span></div><div class="app-frame"><iframe src="${frame.src}" title="${esc(frame.title)}" loading="eager"${allowAttr} referrerpolicy="no-referrer"></iframe></div></div>`;
      return;
    }
    const cards = TOOL_CARDS.map((tool) => `<button class="tool-card tool-card--${tool.size}" type="button" data-route="${tool.route}"><span class="tool-card-top"><span class="tool-card-icon">${icon(tool.glyph)}</span><span class="tool-card-arrow">${icon('arrow-up-right')}</span></span><span class="tool-card-name">${esc(tool.name)}</span><span class="tool-card-blurb">${esc(tool.blurb)}</span><span class="tool-card-tags">${tool.tags.map((tag) => `<span>${esc(tag)}</span>`).join('')}</span></button>`).join('');
    target.innerHTML = `<div class="tools-page"><header class="tools-head"><div class="tools-kicker">${icon('wrench')} Tools</div><h1>Small apps, one place.</h1><p>Code, browse, calculate and research without leaving Flash Games. Every tool runs in this browser.</p></header><div class="tools-grid">${cards}</div></div>`;
    refreshIcons(target);
  }

  // A report in Credible Search can hand a source to the Browse tool. The
  // framed FlashNext page opens it in a new tab once its API is on the frame.
  function openBrowseUrl(url) {
    const clean = String(url || '');
    if (!/^https?:\/\//i.test(clean)) return;
    if (state.route !== 'tools-browse') setRoute('tools-browse');
    const send = (tries = 0) => {
      const win = $('#toolsView iframe')?.contentWindow;
      if (win && typeof win.__flashOpenNewTab === 'function') { try { win.__flashOpenNewTab(clean); } catch {} return; }
      if (tries < 80) setTimeout(() => send(tries + 1), 150);
    };
    send();
  }

  /* ---------- about:blank entry points ----------
   * The cloak is only useful if it can be reached. Three doors lead to it:
   * this startup prompt, the ghost button in the top bar, and Settings.
   * A cloaked window is the whole app in one about:blank document, the way
   * every Eaglercraft build opens in about:blank, so the address bar never
   * names the site.
   */
  // Returns true when the question is settled (shown, answered or not
  // applicable) and false when another dialog is in the way, so the caller
  // can try again instead of losing the prompt for the whole session.
  function noticeCloak() {
    if (window.__CLOAKED__ || !window.FlashCloak) return true;
    let answer = '';
    try { answer = localStorage.getItem('flashgames.cloak.auto') || ''; } catch {}
    if (answer === '0') return true;
    if (document.getElementById('cloakAskBackdrop')) return true;
    // Never stack this on the terms gate, a game or another dialog.
    const gate = document.getElementById('consentGate');
    if (gate && !gate.hidden) return false;
    if (document.body.classList.contains('player-open')) return false;
    if (document.querySelector('.modal-backdrop:not([hidden])')) return false;
    const backdrop = document.createElement('div');
    backdrop.id = 'cloakAskBackdrop';
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML =
      `<section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="cloakAskTitle">` +
      `<div class="panel-head"><div><h2 id="cloakAskTitle">Open this site in a blank window?</h2></div>` +
      `<button class="icon-btn" data-cloak-later aria-label="Close">${icon('x')}</button></div>` +
      `<p class="panel-note">The whole app moves into one about:blank document, the way every Eaglercraft build runs here: no site address in the window, and the library, games, AI and updates keep working. This tab stays open.</p>` +
      `<label class="cloak-ask-toggle"><input type="checkbox" id="cloakDontAsk"><span><strong>Don't ask again</strong><small>Stops this prompt at startup. The ghost button in the top bar still opens a blank window.</small></span></label>` +
      `<div class="dialog-actions"><button class="btn" id="cloakLater" type="button">Not now</button>` +
      `<button class="btn primary" id="cloakYes" type="button">${icon('ghost')} Open about:blank</button></div></section>`;
    document.body.appendChild(backdrop);
    refreshIcons(backdrop);
    const close = () => backdrop.remove();
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop || event.target.closest('[data-cloak-later]')) close(); });
    const decide = (launch) => {
      if (backdrop.querySelector('#cloakDontAsk')?.checked) {
        try { localStorage.setItem('flashgames.cloak.auto', '0'); } catch {}
      }
      close();
      if (launch) { try { window.FlashCloak.launch(); } catch {} }
    };
    backdrop.querySelector('#cloakLater')?.addEventListener('click', () => decide(false));
    backdrop.querySelector('#cloakYes')?.addEventListener('click', () => decide(true));
    return true;
  }
  window.noticeCloak = noticeCloak;

  function changeIcon(type) { if (type === 'add') return `<span class="change-icon log-add">${icon('plus')}</span>`; if (type === 'remove') return `<span class="change-icon log-remove">${icon('x')}</span>`; return `<span class="change-icon log-edit">${icon('hammer')}</span>`; }

  function updatesSwitchHtml() {
    const whatsnew = state.updatesView === 'whatsnew';
    return `<div class="games-switch updates-switch" role="tablist" aria-label="Updates sections">` +
      `<button class="${whatsnew ? 'active' : ''}" data-updates-view="whatsnew">${icon('history')} <span>What's New</span></button>` +
      `<button class="${whatsnew ? '' : 'active'}" data-updates-view="articles">${icon('newspaper')} <span>Articles</span></button></div>`;
  }

  function renderUpdates() {
    const target = $('#updatesView'); if (!target) return;
    if (state.updatesView === 'whatsnew') {
      target.innerHTML = `<div class="page-head"><div><h1>What's New</h1><p>Current version ${esc(RELEASE.label)}.</p></div></div>${updatesSwitchHtml()}<div class="timeline">${(state.updates.releases || []).map((release) => `<article class="release glass"><div class="release-head"><div><strong>${esc(release.build ? `v${release.version} #${release.build}` : (release.version || 'Update'))}</strong><span>${esc(release.date || release.published || '')}</span></div>${icon('sparkles')}</div><p>${esc(release.description || release.summary || '')}</p>${Array.isArray(release.changes) ? release.changes.map((change) => `<div class="log-item">${changeIcon(change.type || change.kind)}<span>${esc(change.text || change.description || change.title || change)}</span></div>`).join('') : ''}</article>`).join('') || emptyState('No changelog entries', 'Published releases will appear here.', 'history')}</div>`;
    } else {
      target.innerHTML = `<div class="page-head"><div><h1>Articles</h1><p>Guides, announcements, and deep dives.</p></div></div>${updatesSwitchHtml()}<div class="articles-grid">${(state.articles || []).map((article) => `<article class="article-card" data-article-id="${esc(article.id)}"><img class="article-cover" src="${esc(article.cover)}" alt="" loading="lazy"><span class="article-category">${esc(article.tags?.[0] || 'Article')}</span><div class="article-body"><div class="article-meta"><time class="article-date">${esc(article.date)}</time><span class="dot"></span><span class="article-author">${esc(article.author)}</span><span class="dot"></span><span class="article-read-time">${article.readTimeMinutes || 5} min read</span></div><h2 class="article-title">${esc(article.title)}</h2><div class="article-excerpt">${esc(article.subtitle || article.introduction?.slice(0, 180) || '')}…</div><div class="article-tags">${(article.tags || []).slice(1).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div></div></article>`).join('') || emptyState('No articles yet', 'Articles will appear here.', 'newspaper')}</div>`;
    }
    refreshIcons(target);
    $$('#updatesView .updates-switch button').forEach((b) => b.addEventListener('click', () => { state.updatesView = b.dataset.updatesView; renderUpdates(); }));
    $$('#updatesView .article-card').forEach((card) => card.addEventListener('click', () => openArticle(card.dataset.articleId)));
  }

  function renderArticleSections(sections) {
    if (!Array.isArray(sections)) return '';
    return sections.map(s => {
      switch (s.type) {
        case 'heading':
          return `<h${s.level || 2}>${esc(s.text)}</h${s.level || 2}>`;
        case 'paragraph':
          return `<p>${esc(s.text)}</p>`;
        case 'bulletList':
          return `<ul>${s.items.map(item => typeof item === 'string' ? `<li>${esc(item)}</li>` : `<li><strong>${esc(item.text)}</strong>${item.detail ? ` — ${esc(item.detail)}` : ''}</li>`).join('')}</ul>`;
        case 'numberedList':
          return `<ol>${s.items.map(item => `<li>${esc(item)}</li>`).join('')}</ol>`;
        case 'image':
          return `<figure><img src="${esc(s.src)}" alt="${esc(s.alt || '')}" loading="lazy"><figcaption>${esc(s.caption || '')}</figcaption></figure>`;
        case 'graph':
        case 'mermaid':
          return `<div class="article-graph"><h4>${esc(s.title)}</h4><pre class="mermaid" data-mermaid-src="${esc(s.data)}">${s.data}</pre></div>`;
        case 'quote':
          return `<blockquote><p>${esc(s.text)}</p><footer>— ${esc(s.author)}${s.role ? `, ${esc(s.role)}` : ''}</footer></blockquote>`;
        case 'code':
          return `<pre><code class="language-${esc(s.language || 'text')}">${esc(s.code)}</code></pre>`;
        case 'hr':
          return `<hr>`;
        case 'conclusion':
          let html = `<section class="article-conclusion"><p>${esc(s.text)}</p>`;
          if (s.cta) {
            html += `<button class="btn primary" data-cta="${esc(s.cta.action)}">${icon('arrow-right')} ${esc(s.cta.text)}</button>`;
          }
          html += `</section>`;
          return html;
        default:
          return '';
      }
    }).join('');
  }

  function openArticle(id) {
    const article = (state.articles || []).find(a => a.id === id);
    if (!article) return;
    const target = $('#updatesView'); if (!target) return;
    const readTime = article.readTimeMinutes || 5;
    const heroHtml = article.hero ? (article.hero.type === 'image' ? `<img class="article-cover-full" src="${esc(article.hero.src)}" alt="${esc(article.hero.alt || '')}" loading="eager">` : '') : `<img class="article-cover-full" src="${esc(article.cover)}" alt="" loading="eager">`;
    const sectionsHtml = renderArticleSections(article.sections);
    target.innerHTML = `<div class="page-head"><div><h1>${esc(article.title)}</h1><p>${esc(article.date)} • ${esc(article.author)} • ${readTime} min read</p></div><button class="btn" data-action="back-to-articles">${icon('arrow-left')} Back</button></div><div class="article-full"><div class="article-hero">${heroHtml}<div class="article-hero-meta"><div class="article-header-meta"><time>${esc(article.date)}</time><span class="dot"></span><span>${esc(article.author)}</span><span class="dot"></span><span>${readTime} min read</span></div><div class="article-header-tags">${(article.tags || []).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>${article.subtitle ? `<p class="article-subtitle">${esc(article.subtitle)}</p>` : ''}<h1 class="article-full-title">${esc(article.title)}</h1></div></div><div class="article-content">${sectionsHtml}</div></div>`;
    refreshIcons(target);
    target.querySelector('[data-action="back-to-articles"]')?.addEventListener('click', () => { state.updatesView = 'articles'; renderUpdates(); });
    target.querySelector('[data-cta]')?.addEventListener('click', (e) => {
      const action = e.currentTarget.dataset.cta;
      if (action.startsWith('route:')) {
        setRoute(action.slice(6));
      }
    });
    renderMermaid(target);

  }

  function settingsGroup(title, eyebrow, rows, hint) {
    return `<section class="settings-group glass"><div class="group-head"><div><h2>${esc(title)}</h2></div>${hint ? `<span class="ghost-hint">${esc(hint)}</span>` : ''}</div><div class="settings-list">${rows.join('')}</div></section>`;
  }

  function settingsToggleRow(cls, glyph, title, text) {
    return `<button class="setting-action ${cls}" type="button"><span>${icon(glyph)}<span><strong>${esc(title)}</strong><small>${esc(text)}</small></span></span><span class="switch"><i></i></span></button>`;
  }

  function settingsLinkRow(cls, glyph, title, text) {
    return `<button class="setting-action ${cls}" type="button"${cls === 'open-diagnostics' ? '' : ''}><span>${icon(glyph)}<span><strong>${esc(title)}</strong><small>${esc(text)}</small></span></span>${icon('chevron-right')}</button>`;
  }

  async function renderSettingsPage() {
    const target = $('#settingsView'); if (!target) return;
    const sections = [
      ['appearance', 'Appearance', 'palette'],
      ['behavior', 'Behavior', 'sliders-horizontal'],
      ['storage', 'Storage', 'hard-drive'],
      ['account', 'Account', 'user-round'],
      ['help', 'Help', 'life-buoy']
    ];
    const activeSection = sections.some(([id]) => id === state.settingsSection) ? state.settingsSection : 'appearance';
    state.settingsSection = activeSection;
    const accentPresets = ['#ff5c35', '#eab308', '#22c55e', '#06b6d4', '#6366f1', '#d946ef', '#f43f5e'];
    const bgFallback = document.documentElement.dataset.theme === 'light' ? '#fbfbfc' : '#050506';
    const appearance = settingsGroup('Appearance', 'LOOK & FEEL', [
      `<div class="setting setting-block"><div><strong>Interface age</strong><small>Go back to Legacy or Flash+, or keep the Latest shell.</small></div><div class="segmented design-choices" role="group" aria-label="Interface design"><button type="button" data-design="legacy">Legacy</button><button type="button" data-design="flash">Flash+</button><button type="button" data-design="latest">Latest</button></div></div>`,
      `<div class="setting setting-block"><div><strong>Theme</strong><small>Choose the light or dark foundation.</small></div><div class="segmented theme-choices"><button data-theme="dark">Dark</button><button data-theme="light">Light</button><button data-theme="system">Auto</button></div></div>`,
      `<div class="setting setting-block"><div><strong>Accent colour</strong><small>Used for primary actions, marks and focus states.</small></div><div class="appearance-controls"><div class="accent-presets" aria-label="Accent presets">${accentPresets.map((color) => `<button class="accent-swatch" type="button" data-accent="${color}" style="--swatch:${color}" aria-label="Use accent ${color}"></button>`).join('')}</div><input class="color-picker accent-picker" type="color" value="${state.accent}" aria-label="Custom accent colour"></div></div>`,
      `<div class="setting setting-block"><div><strong>Page background</strong><small>Paint the whole app with your own colour.</small></div><div class="appearance-controls"><input class="color-picker bg-picker" type="color" value="${state.customBg || bgFallback}" aria-label="Custom page background"><button class="btn bg-reset" type="button">Use theme</button></div></div>`,
      `<div class="setting setting-block"><div><strong>Reset personalization</strong><small>Return to the Latest shell, default accent and theme background.</small></div><button class="btn reset-look" type="button">Reset look</button></div>`
    ], 'Applied instantly and saved on this device.');
    const behavior = settingsGroup('Motion & Performance', 'INTERFACE', [
      settingsToggleRow('toggle-motion', 'sparkles', 'Motion', 'Enable smooth interface animations.'),
      settingsToggleRow('toggle-performance', 'gauge', 'Performance mode', 'Reduce interface effects while playing.'),
      `<button class="setting-action optimizer-open" type="button"><span>${icon('sliders-horizontal')}<span><strong>Setup Optimizer</strong><small>Run guided device tests, pick a target FPS, and auto-tune to reach it.</small></span></span>${icon('chevron-right')}</button>`,
      `<button class="setting-action cloak-open" type="button"><span>${icon('ghost')}<span><strong>Run in a blank window</strong><small>Opens the whole site as about:blank, like the Eaglercraft builds.</small></span></span>${icon('chevron-right')}</button>`,
      `<button class="setting-action gamemode-open" type="button"><span>${icon('gamepad-2')}<span><strong>Game mode</strong><small>Preview and build your own in-game HUD — custom widgets, placement, and a shortcut.</small></span></span>${icon('chevron-right')}</button>`
    ], 'Reduced effects help low-end machines.');
    const storage = settingsGroup('Storage', 'THIS DEVICE', [
      `<div class="setting"><div class="range-wrap"><div><strong>Storage used</strong><small id="storageUsedText">Measuring your device…</small></div><div class="storage-meter"><i id="storageUsedBar"></i></div></div></div>`,
      `<div class="setting"><div><strong>Installed games</strong><small id="settingsInstalledCount">0 locally cached.</small></div>${icon('library-big')}</div>`,
      settingsLinkRow('clear-library', 'trash-2', 'Clear library', 'Removes every locally installed game file.')
    ], 'Browser quota for this origin.');
    const account = settingsGroup('Account', 'IDENTITY', [
      state.user
        ? `<div class="setting"><div><strong>Signed in</strong><small>${esc(state.user.email || 'Flash account')}${window.FlashAccess?.isDeveloper?.() ? ' — developer access' : ''}</small></div>${icon('shield-check')}</div>`
        : `<div class="setting"><div><strong>Local mode</strong><small>Creations and settings stay on this device. Sign in from Profile to sync.</small></div>${icon('user-round')}</div>`,
      `<button class="setting-action" type="button" data-route="profile"><span>${icon('user-round')}<span><strong>Manage profile</strong><small>Name, handle, avatar and account actions.</small></span></span>${icon('chevron-right')}</button>`
    ], 'Your account is yours.');
    const help = settingsGroup('Help', 'SUPPORT', [
      settingsLinkRow('open-diagnostics', 'stethoscope', 'Diagnostics', 'System health and connectivity checks.'),
      settingsLinkRow('replay-shell-tour', 'sparkles', 'Replay shell tour', 'Compare Flash+ with Latest again, and sample the new shell live.'),
      settingsLinkRow('open-modmail', 'message-square', 'Mod mail', 'Message the moderation team without leaving Settings.'),
      settingsLinkRow('open-legal', 'file-text', 'Terms & privacy', 'Read the rules and how your data is handled.'),
      `<button class="setting-action" type="button" data-route="updates"><span>${icon('history')}<span><strong>Release notes</strong><small>What changed in each update.</small></span></span>${icon('chevron-right')}</button>`,
      `<button class="setting-action" type="button" data-route="games"><span>${icon('gamepad-2')}<span><strong>Browse Games</strong><small>Back to the library and store.</small></span></span>${icon('chevron-right')}</button>`
    ], 'Support now runs through Mod mail.');
    const panels = { appearance, behavior, storage, account, help };
    target.innerHTML = `<div class="page-head settings-head"><div><h1>Settings</h1><p>Make Flash feel like yours — layout, colour, motion and storage.</p></div><span class="settings-build">${esc(RELEASE.label)}</span></div>
      <div class="settings-shell">
        <aside class="settings-side glass">

          <nav class="settings-nav" role="tablist" aria-label="Settings sections" aria-orientation="vertical">${sections.map(([id, label, glyph]) => `<button type="button" role="tab" data-settings-section="${id}" aria-controls="settings-panel-${id}" aria-selected="${id === activeSection}" class="${id === activeSection ? 'active' : ''}">${icon(glyph)}<span>${label}</span></button>`).join('')}</nav>
          <p class="settings-side-note">${icon('shield-check')} Preferences stay on this device.</p>
        </aside>
        <div class="settings-panels">${sections.map(([id]) => `<section class="settings-panel${id === activeSection ? ' active' : ''}" id="settings-panel-${id}" data-settings-panel="${id}" role="tabpanel"${id === activeSection ? '' : ' hidden'}>${panels[id]}</section>`).join('')}</div>
      </div>`;
    applyPreferences();
    showSettingsSection(activeSection);
    paintStorageMeter(target);
    refreshIcons(target);
    handleSettings();
    try { window.FlashPlus?.renderSettingsPanel?.(); } catch {}
  }

  async function paintStorageMeter(target) {
    const bar = target?.querySelector('#storageUsedBar'); const text = target?.querySelector('#storageUsedText');
    const count = target?.querySelector('#settingsInstalledCount');
    if (count) count.textContent = `${state.installed?.length || 0} locally cached.`;
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (!estimate || !bar || !text) return;
      const used = estimate.usage || 0, quota = estimate.quota || 0;
      const pct = quota > 0 ? Math.min(100, Math.max(2, Math.round((used / quota) * 100))) : 0;
      const usedText = dlBytes(used) || '0 B';
      const quotaText = dlBytes(quota) ? ` of ${dlBytes(quota)}` : '';
      text.textContent = `${usedText}${quotaText} used`;
      bar.style.width = `${pct}%`;
    } catch {
      if (text) text.textContent = 'Storage info unavailable.';
      if (bar) bar.style.width = '0%';
    }
  }


  function eaglerCard(client) {
    const installed = clientInstalled(client);
    return `<article class="game-card eagler-card${client.featured ? ' featured' : ''}" data-game-id="${esc(client.id)}"><div class="cover${egLogoClass(client)}"><img loading="lazy" decoding="async" src="${esc(eaglerCover(client))}" alt="${esc(client.name)}" onerror="this.onerror=null;this.src='./offline/official/versions/mc-1.21.jpg'"><span class="card-name" title="${esc(client.name)}">${esc(client.name)}</span>${gameCardActions(client, installed)}</div></article>`;
  }

  /* ---------- Eaglercraft version library ---------- */
  // Official key art: the title screen Mojang ships with each release. A build
  // without a picture of its own falls back to the exact version's screen, so
  // every card is real game art and no illustrated stand-ins are used.
  const EG_ART = './offline/official/versions/';
  const EG_VERSIONS = ['26.3', '26.2', '1.21', '1.20', '1.19', '1.18', '1.17', '1.16', '1.15', '1.14', '1.13', '1.12', '1.11', '1.10', '1.9', '1.8', '1.7', '1.6', '1.5'];
  function egArtVersion(client) {
    const text = `${client.version || ''} ${client.name || ''}`;
    const found = text.match(/(\d+)\.(\d+)/);
    if (!found) return '1.21';
    const key = Number(found[1]) * 100 + Number(found[2]);
    let best = '1.21', diff = Infinity;
    for (const version of EG_VERSIONS) {
      const [major, minor] = version.split('.').map(Number);
      const distance = Math.abs(major * 100 + minor - key);
      if (distance < diff) { diff = distance; best = version; }
    }
    return best;
  }
  // The best builds sit at the top of the library: newest first, then the
  // custom clients, then the rest of the archive.
  const EG_PICKS = [
    'bedrock', '26.4', '26.3', '26.2', '26.3-stable', '26.2-se', '1.21', '1.21-se',
    '1.20-se', '1.19-se', 'horizon-26-3', 'up-1-21-11-17-wasm', 'incari',
    'chromium-26-2', 'schematica-18', 'lunar-26-2', 'dawn-26-2', 'oneclient-26-2',
    'pixelclient-112', 'pixelclient-18', 'astra-112', 'astra-18', 'resent-5',
    'tuffclient', 'shadownet', 'wurstx',
    'up-archmc-eaglercraft-26-3', 'up-archmc-eaglercraft-26-2'
  ];
  // The loader turns ids into slugs ("eagler-26-3" for "26.3"), so both the
  // curated list and the loaded ids go through the same normal form and
  // unknown builds rank last.
  function egPickKey(value) {
    return String(value || '').toLowerCase().replace(/^eagler-/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }
  const egPick = new Map(EG_PICKS.map((id, index) => [egPickKey(id), index]));
  const BAYSIDE_SERVER = 'bayside.mcsh.gg';
  const egNova = { query: '', sort: (() => {
    const saved = egPref('flashgames.eagler.sort', 'popular');
    return ['vanilla', 'modded', 'se'].includes(saved) ? saved : 'popular';
  })(), runtime: egPref('flashgames.eagler.runtime', 'player') === 'window' ? 'window' : 'player',
    music: egPref('flashgames.eagler.music', 'on') === 'off' ? 'off' : 'on',
    selected: '', picks: {}, clients: [] };
  let eg2SearchTimer = 0;
  function egPickRank(client) {
    const key = egPickKey(client.id);
    return egPick.has(key) ? egPick.get(key) : Number.MAX_SAFE_INTEGER;
  }

  function egKind(client) {
    return /wasm/i.test(`${client.version || ''} ${(client.tags || []).join(' ')} ${client.name || ''}`) ? 'WASM' : 'JS';
  }
  function egType(client) {
    const text = `${client.name || ''} ${client.category || ''} ${(client.tags || []).join(' ')}`;
    if (/modpack|explore|lite|magic|skyfactory|tech|ultimate|aether|modded|forge|create|jei|immersive/i.test(text)) return 'modpack';
    if (/alpha|beta|\bb1\b|\bc0\.|\ba1\.|legacy|\bIR\b/i.test(text)) return 'legacy';
    if (/client|astra|pixel|tuff|resent|shadow|wurst|liquid|raven|entropy|aura|auto|camo|coder|dragon|\bgx\b|justin|kerosene|lambda|mega|\bnit\b|nova|\bpi\b|prism|reborn|solar|uwu|zeta|death|eclipse|evil|3tern|actx|\beb\b|eagly|eclient|eaglerforge|eaglite/i.test(text)) return 'client';
    return 'vanilla';
  }
  // Modded means a custom client (PixelClient, AstraClient, …) or a modpack;
  // every other build, Bedrock and the legacy alphas included, is vanilla.
  // The sheet's category is not trusted on its own: a few plain builds are
  // filed under "Clients", so a name that is only a version stays vanilla.
  const EG_MODDED_TEXT = /modpack|modded|\bmods?\b|modules|forge|create|jei|immersive|skyfactory|aether|eaglerlite|\blite\b|\bmagic\b|\btech\b|\bultimate\b|\bexplore\b/i;
  const EG_MODDED_NAME = /client|astra|pixel|tuff|resent|shadow|wurst|liquid|raven|entropy|aura|autoclient|camo|coder|dragon|\bgx\b|justin|kerosene|lambda|mega|\bnit\b|nova|\bpi\b|prism|reborn|solar|uwu|zeta|death|eclipse|evil|3tern|actx|\beb\b|eagly|eclient|eaglerforge|eaglite|hacked|notmine|tung/i;
  // The pack series ships under both "Modpacks" and "Clients" upstream; these
  // names keep every pack in the one Modpacks card.
  const EG_PACK_NAME = /^(explore|lite|magic|tech|ultimate|vanilla|skyfactory|aether|create|eaglercreate)$/;
  function egModded(client) {
    const name = String(client.name || '').trim();
    const family = String(client.groupName || '');
    if (family === 'Clients' || family === 'Modpacks') return true;
    const tags = (client.tags || []).join(' ');
    if (/^(?:eaglercraftx?|eaglercraft)?\s*v?\d+(?:\.\d+)*[\s\w.+-]*$/i.test(name)
      && !/client|mod|forge|pack|lite|explore|magic|tech|aether|jei|immersive|create|evil|tung/i.test(name)
      && !/\bmods?\b|fabric/i.test(tags)) return false;
    return EG_MODDED_TEXT.test(`${name} ${(client.tags || []).join(' ')} ${family}`) || EG_MODDED_NAME.test(name);
  }
  // Official update key art, one 450x600 poster per Java version family —
  // eaglercraft.com's own art set for 1.5-1.21, plus the newer update art.
  const EG_UPDATE_ART = {
    '26.4': 'art-26-4.jpg',
    '26.3': 'art-26-3.jpg',
    '26.2': 'art-26.2.jpg',
    '1.21.11': 'art-1.21.11.jpg',
    '1.21': 'art-1_21.jpg',
    '1.20': 'art-1_20.jpg',
    '1.19': 'art-1_19.jpg',
    '1.18': 'art-1_18.jpg',
    '1.17': 'art-1_17.jpg',
    '1.16': 'art-1_16.jpg',
    '1.15': 'art-1_15.jpg',
    '1.14': 'art-1_14.jpg',
    '1.13': 'art-1_13.jpg',
    '1.12': 'art-1_12.jpg',
    '1.11': 'art-1_11.jpg',
    '1.10': 'art-1_10.jpg',
    '1.9': 'art-1_9.jpg',
    '1.8': 'art-1_8.jpg',
    '1.7': 'art-1_7.jpg',
    '1.6': 'art-1.6.jpg',
    '1.5': 'art-1_5.jpg',
  };
  function egRecordVersion(client) {
    const value = String(client.version || '').trim();
    if (/^(?:26\.\d|1\.\d+(?:\.\d+)?|[abc]\d[\w.]*)$/.test(value)) return value;
    const found = `${value} ${client.name || ''}`.match(/(26\.\d+|1\.\d+(?:\.\d+)?)/);
    return found ? found[1] : egVersionLabel(client);
  }
  function egUpdateArt(client) {
    const version = egRecordVersion(client);
    if (/^26\.3\b/.test(version)) return `${EG_ART}${EG_UPDATE_ART['26.3']}`;
    if (/^26\.2\b/.test(version)) return `${EG_ART}${EG_UPDATE_ART['26.2']}`;
    if (/^1\.21\.11\b/.test(version)) return `${EG_ART}${EG_UPDATE_ART['1.21.11']}`;
    const base = version.match(/^(?:26\.\d+|1\.\d+)/);
    const file = base && EG_UPDATE_ART[base[0]];
    return file ? `${EG_ART}${file}` : '';
  }
  function eaglerCover(client) {
    const raw = String(client.image || '').trim();
    const name = String(client.name || '');
    if (client.standalone || /^bedrock\b/i.test(name) || /^bedrock\b/i.test(String(client.version || ''))) {
      return `${EG_ART}art-bedrock.jpg`;
    }
    // Custom clients use their official logo. A client-specific picture
    // always wins over the shared version art: Lunar, Dawn and OneClient
    // each show their own logo on the logo tile.
    if (raw && /logos\//.test(raw)) return raw;
    const record = egRecordVersion(client);
    const base = record.match(/^(?:26\.\d+|1\.\d+)/);
    const plainShot = raw && base && raw === `${EG_ART}mc-${base[0]}.jpg`;
    if (raw && !plainShot) return raw;
    // Plain version builds get the official update key art; a pure Modpacks
    // entry (no Java version of its own) falls back to the pack key art.
    const update = egUpdateArt(client);
    if (update) return update;
    if (/modpack|forge/i.test(name)) return `${EG_ART}art-forge.jpg`;
    if (raw) return raw;
    // Last resort: the official menu shot of the nearest version, so every
    // build has a picture (older alphas and betas included).
    return `${EG_ART}mc-${egArtVersion(client)}.jpg`;
  }

  function egVersionLabel(client) {
    const version = String(client.version || '').trim();
    if (version) return version;
    const found = String(client.name || '').match(/(?:[abc])?\d+\.\d+(?:\.\d+)?/i);
    return found ? found[0] : egLabel(client);
  }
  function egVersionKey(client) {
    return (String(client.version || '').match(/\d+/g) || []).map(Number);
  }
  function egCompareVersions(a, b) {
    const left = egVersionKey(a), right = egVersionKey(b);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const diff = (right[i] || 0) - (left[i] || 0);
      if (diff) return diff;
    }
    return 0;
  }
  function egLabel(client) {
    const name = String(client.name || 'Eaglercraft').replace(/\s+/g, ' ').trim();
    const version = String(client.version || '').trim();
    if (egType(client) === 'client') {
      // A name that opens with a version ("v1.0.7 JS 1") is labelled by it.
      const leading = name.match(/^v?(\d+(?:\.\d+)+)/i);
      if (leading) return leading[1];
      const clean = name.replace(/\b(WASM|JS|JSPI)\b/gi, ' ').replace(/\s+Client\b/gi, ' ').replace(/\s+/g, ' ').trim();
      const words = clean.split(' ');
      const first = words[0] || clean;
      const generic = /^(best|the|new|old|my|no|any)$/i.test(first) && !!words[1];
      const trimmed = first.replace(/Client$/i, '');
      const brand = generic ? `${first} ${words[1]}` : (trimmed.length >= 3 ? trimmed : first);
      const build = words.slice(generic ? 2 : 1).find((word) => /^\d/.test(word));
      return build ? `${brand} ${build}` : first;
    }
    if (version) {
      const extra = name.split(/\s+/).find((word) => /^(stable|intl|en)$/i.test(word));
      if (!extra) return version;
      return `${version} ${/^en$/i.test(extra) ? 'EN' : `${extra[0].toUpperCase()}${extra.slice(1).toLowerCase()}`}`;
    }
    const number = name.match(/(?:[abc])?\d+\.\d+(?:\.\d+)?/i);
    if (number) return number[0];
    return name.replace(/^Eaglercraft[\wX]*\s*/i, '')
      .replace(/\b(WASM|JS|JSPI)\b/gi, ' ')
      .replace(/\bIR\b/gi, ' ')
      .replace(/\s+/g, ' ').trim() || name;
  }
  // Two builds can share a short label (26.3 and its stable twin, 1.8 EN and
  // 1.8 Intl). The first keeps the plain label; the next borrows one
  // distinguishing word from its full name, so the grid stays unambiguous.
  function egLabels(list) {
    const used = new Set();
    return list.map(({ client, label, raw }) => {
      // A brand name is already the card's name; only version labels get the
      // Eaglercraft/WASM/JS stripping.
      const base = (raw ? String(label || '').trim() : egStripLabel(label)) || egVersionLabel(client);
      let shown = base;
      if (used.has(shown)) {
        const version = egVersionLabel(client);
        if (version && version !== base && !base.toLowerCase().includes(version.toLowerCase())) shown = `${base} ${version}`;
      }
      if (used.has(shown)) {
        const full = egStripLabel(client.name);
        const extra = full.split(' ').find((word) => word && word.toLowerCase() !== base.toLowerCase() && !/^\d/.test(word) && !base.toLowerCase().includes(word.toLowerCase()));
        if (extra) shown = `${base} ${extra}`;
        else if (String(client.id || '').startsWith('up-')) shown = `${base} remote`;
      }
      let n = 2;
      while (used.has(shown)) shown = `${base} ${n++}`;
      used.add(shown);
      return { client, label: shown };
    });
  }

  // Chromium Client and OneClient use fast streaming pages, but they are
  // separate modded clients, not Speed Edition builds. The sheet marks them
  // `se: false`; this id guard also covers old cached manifests that still
  // carry the old flag or no flag at all.
  // Incari is packed the same way but is not an EaglercraftX SE build, so it
  // has no Fabric mod-picker flow.
  const EG_SE_EXCLUDED = new Set(['chromium-26-2', 'oneclient-26-2', 'incari']);
  // A Speed Edition build streams its payloads from a sibling parts folder,
  // so it opens fast and stays small on a low-end device. The sheet marks
  // one with `se`; the file name covers a build the sheet forgot to mark.
  function egSe(client) {
    if (client.se === false || EG_SE_EXCLUDED.has(egPickKey(client.id))) return false;
    if (client.se === true) return true;
    return /[-.]fast\.html?(?:$|[?#])/i.test(String(client.file || client.url || ''));
  }
  function egBucket(sort, list) {
    if (sort === 'se') return list.filter((client) => egSe(client));
    return sort === 'modded' ? list.filter((client) => egModded(client)) : list.filter((client) => !egModded(client));
  }
  // One search haystack for the panel, family title included, so a search can
  // reach a client by the family it came from ("modpacks" finds that card).
  function egMatchText(client) {
    return `${client.name || ''} ${client.version || ''} ${(client.tags || []).join(' ')} ${client.groupName || ''}`.toLowerCase();
  }
  // A search can miss the current bucket while matching another one: find the
  // bucket that does have the results, so the empty state is not a dead end.
  const EG_SORT_LABELS = { popular: 'Popular', vanilla: 'Vanilla', modded: 'Modded', se: 'SE Versions' };
  function egOtherBucket() {
    const query = egNova.query.trim().toLowerCase();
    if (!query) return '';
    const hits = egNova.clients.filter((client) => egMatchText(client).includes(query));
    if (!hits.length) return '';
    return ['se', 'modded', 'vanilla', 'popular'].find((sort) => sort !== egNova.sort && egBucket(sort, hits).length) || '';
  }
  function egBucketEmptyHtml() {
    const other = egOtherBucket();
    if (!other) {
      return `<div class="eg2-empty">${icon('search-x')}<strong>Nothing matches \u201c${esc(egNova.query)}\u201d</strong><span>Try a version number, a client name, or another sort.</span></div>`;
    }
    return `<div class="eg2-empty">${icon('search-x')}<strong>Nothing matches \u201c${esc(egNova.query)}\u201d here</strong>` +
      `<span>It is in ${EG_SORT_LABELS[other]}, not in ${EG_SORT_LABELS[egNova.sort] || 'this list'}.</span>` +
      `<button class="btn sm" type="button" data-eg-empty-sort="${other}">${icon('arrow-right')}Show ${EG_SORT_LABELS[other]}</button></div>`;
  }
  function egSorted() {
    const query = egNova.query.trim().toLowerCase();
    const list = egNova.clients.filter((client) => !query || egMatchText(client).includes(query));
    const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' });
    const byRank = (a, b) => egPickRank(a) - egPickRank(b);
    // Modded: the custom clients and modpacks, the curated ones first.
    if (egNova.sort === 'modded') return egBucket('modded', list).sort((a, b) => byRank(a, b) || byName(a, b));
    // SE Versions: only the Speed Edition builds, newest version first.
    if (egNova.sort === 'se') return egBucket('se', list).sort((a, b) => egCompareVersions(a, b) || byRank(a, b) || byName(a, b));
    const vanilla = egBucket('vanilla', list);
    // Vanilla: the whole plain archive, newest version first.
    if (egNova.sort === 'vanilla') return vanilla.sort((a, b) => egCompareVersions(a, b) || byRank(a, b) || byName(a, b));
    // Popular: the curated best vanilla builds first, then the newest of the
    // rest. Modded builds are listed under their own sort, never here.
    return vanilla.sort((a, b) => byRank(a, b) || egCompareVersions(a, b) || byName(a, b));
  }
  // A client logo is not cover art, so it sits centred on a dark backdrop
  // instead of being cropped like a picture.

  // A light logo (the Minecraft wordmark) is white artwork, so it sits on a
  // light tile instead of the dark backdrop every other logo uses.
  // 244 px cards only need a small copy of the key art; the panel keeps the
  // full-size file.
  function egCoverThumb(src) {
    if (!src || /logos\//.test(src)) return src;
    const file = String(src).split('/').pop();
    if (!file) return src;
    return `${EG_ART}thumbs/${file.replace(/\.(?:png|jpe?g)$/i, '.jpg')}`;
  }
  function egCoverFallback(img) {
    const full = img.dataset.full || '';
    if (full && img.getAttribute('src') !== full) { img.src = full; return; }
    img.onerror = null;
    img.src = './offline/official/versions/mc-1.21.jpg';
  }
  // Inline onerror handlers run in global scope, so the helper has to be there.
  window.egCoverFallback = egCoverFallback;
  function egLogoClass(client) {
    // The picture that actually renders decides the treatment, so a full update
    // key art never ends up inside the small logo tile.
    if (!/:?logos\/|\.svg(?:[?#]|$)/i.test(eaglerCover(client))) return '';
    return client.logoLight === true ? ' is-logo is-light' : ' is-logo';
  }
  /* Several builds of one client (PixelClient 1.8.8 and 1.12, AstraClient 1.8
   * and 1.12) are a single card with a version dropdown, not two cards. A
   * modded build groups by its own brand, so it never borrows a version card. */
  function egFamilyKey(client) {
    if (!egModded(client)) return String(client.group || client.id || '');
    // Modpacks stays one family, and a pack-series build the sheet files under
    // Clients stays with it too: the split is about clients, not packs.
    const family = String(client.groupName || '');
    if (family === 'Modpacks') return 'group-modpacks';
    const pack = String(client.name || '')
      .replace(/\b(WASM|JS|JSPI|EN|Intl)\b/gi, ' ')
      .replace(/\bEaglercraftX?\b/gi, ' ')
      .replace(/\bv?\d+(?:\.\d+)*\b/gi, ' ')
      .replace(/[^a-z]+/gi, ' ')
      .trim().toLowerCase();
    if (EG_PACK_NAME.test(pack)) return 'group-modpacks';
    const name = String(client.name || '').trim();
    const glued = /^(.*\S)Client$/i.exec(name);
    const brand = (glued && glued[1].length >= 3 ? glued[1] : name)
      .replace(/(\S{3,})Client\b/gi, '$1')
      .replace(/\b(WASM|JS|JSPI|EN|Intl)\b/gi, ' ')
      .replace(/\bClient\b/gi, ' ')
      .replace(/\bEaglercraftX?\b/gi, ' ')
      .replace(/\b(new|copy|fast|old)\b/gi, ' ')
      .replace(/\bv?\d+(?:\.\d+)*\b/gi, ' ')
      .replace(/[^a-z0-9]+/gi, ' ')
      .trim().toLowerCase();
    return `mod:${brand || client.id || 'build'}`;
  }
  // A modded card's name is the client's brand ("DeathClient", "Immersive
  // Engineering"), not the version of whichever build is selected.
  function egBrandLabel(client) {
    const name = String(client.name || '').replace(/\s+/g, ' ').trim();
    const cut = name
      .replace(/\s*\b(WASM|JS|JSPI|EN|Intl)\b/gi, ' ')
      .replace(/\bEaglercraftX?\s*/gi, ' ')
      .replace(/(^|\s)v?\d+(?:\.\d+)+(?=\s|$)/g, '$1')
      .replace(/\s+(?:new|copy|fast|old)\b/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (/^\d+$/.test(cut)) return name;
    if (/^(?:modded|vanilla|stable|classic)$/i.test(cut)) {
      const version = egVersionLabel(client);
      if (version && version.toLowerCase() !== cut.toLowerCase()) return `${version} ${cut}`;
    }
    return cut || name || egVersionLabel(client);
  }
  function egFamilyPick(family) {
    return family.clients.find((client) => client.id === egNova.selected)
      || family.clients.find((client) => client.id === egNova.picks[family.key])
      || family.clients.find((client) => client.featured)
      || family.base;
  }
  function egFamilies(sorted) {
    const families = new Map();
    for (const client of sorted) {
      const key = egFamilyKey(client);
      // A modded brand card is named after its client, not after a version, and
      // the name comes from the first build in the whole list so filtering the
      // grid never renames the card. The pack card keeps its own name.
      if (!families.has(key)) {
        const source = key.startsWith('mod:') ? (egNova.clients.find((item) => egFamilyKey(item) === key) || client) : null;
        const name = key.startsWith('mod:') ? egBrandLabel(source) : key === 'group-modpacks' ? 'Modpacks' : String(client.groupName || '');
        families.set(key, { key, name, clients: [] });
      }
      families.get(key).clients.push(client);
    }
    return [...families.values()].map((family) => {
      family.clients.sort((a, b) => egCompareVersions(a, b)
        || String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));
      family.base = family.clients[0];
      return family;
    });
  }
  // Panel picker label: the build's own short name, so two 26.3 builds read
  // as "26.3 SE" and "26.3 Stable" instead of twice "26.3".
  // Dropdown labels: build name where it is unique, otherwise the full name and
  // finally the runtime, so two identical builds stay tellable apart.
  function egVersionOptions(list) {
    const labels = list.map((item) => egOptionLabel(item));
    return list.map((item, index) => {
      const label = labels[index];
      if (labels.indexOf(label) === labels.lastIndexOf(label)) return { item, label };
      const full = String(item.name || label).replace(/\bEaglercraftX?\s*/gi, '').trim();
      if (list.filter((other) => String(other.name || '').trim() === full).length === 1) return { item, label: full };
      const id = String(item.id || '');
      const kind = /jspi/i.test(id) ? 'JSPI' : /wasm/i.test(id) ? 'WASM' : /\bjs\b|-js$/i.test(id) ? 'JS' : '';
      return { item, label: kind && !new RegExp(kind, 'i').test(full) ? `${full || label} \u00b7 ${kind}` : (full || label) };
    });
  }
  function egOptionLabel(client) {
    const name = String(client.name || '').trim().replace(/\bEaglercraftX?\s*/gi, '').replace(/\s+(WASM|JS|JSPI|EN)\b/gi, '').replace(/\s{2,}/g, ' ').trim();
    const version = egVersionLabel(client);
    if (!name) return version;
    const stripped = name.replace(/^Eaglercraft\s+/i, '');
    return stripped && /^\d/.test(stripped) ? stripped : name;
  }
  const EG_CREEPER = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect width="16" height="16" fill="#4f913f"/><g fill="#14300f"><rect x="2" y="4" width="4" height="4"/><rect x="10" y="4" width="4" height="4"/><rect x="6" y="6" width="4" height="2"/><rect x="4" y="8" width="8" height="4"/><rect x="4" y="12" width="2" height="2"/><rect x="10" y="12" width="2" height="2"/></g></svg>';
  function egPref(key, fallback) {
    try { const value = localStorage.getItem(key); return value == null ? fallback : value; } catch { return fallback; }
  }
  function egSavePref(key, value) { try { localStorage.setItem(key, value); } catch {} }
  function egCardLabel(family) {
    // One card per version family, so the card reads as the version, not as
    // whichever build happens to be selected inside it.
    const named = family.key && family.key.startsWith('mod:') ? String(family.name || '').trim() : egStripLabel(family.name);
    if (named) return named;
    return egTileLabel(egFamilyPick(family));
  }
  // Cards show the build's short name ("26.3 SE", "26.2", "Bedrock") instead of
  // a marketing headline, so the version reads at a glance.
  function egStripLabel(value) {
    return String(value || '').replace(/\s+/g, ' ').trim()
      .replace(/^Eaglercraft\w*\s+/i, '')
      .replace(/\s*\b(WASM(?:-GC)?|JS|JSPI|EN)\b\s*/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function egTileLabel(client) {
    const name = String(client.name || '').replace(/\s+/g, ' ').trim();
    if (client.standalone || /^bedrock\b/i.test(name)) return 'Bedrock';
    const short = egStripLabel(name.split(/\s*:\s*/)[0]);
    return short && short.length <= 20 ? short : egVersionLabel(client);
  }
  // Covers fill their tile with a blurred copy of the same official art, so the
  // whole title screen stays visible instead of being cropped to a square.
  function eg2ArtStyle(client, logo) {
    if (logo) return '';
    // Custom-property URLs resolve against the stylesheet, so the backdrop needs
    // an absolute URL or it would look under /assets/css/.
    const art = egCoverThumb(eaglerCover(client));
    let href = art;
    try { href = new URL(art, document.baseURI).href; } catch {}
    return ` style="--art:url('${href.replace(/'/g, '%27')}')"`;
  }
  function eg2RuntimeFor(client) {
    return egNova.runtime === 'window' ? 'window' : 'player';
  }
  // Every client has art: its own picture, the version key art, or the official
  // menu shot of its version. Never drop it back to a blank mark.
  function egCardArt(client) {
    return eaglerCover(client);
  }
  // One picture per family: the Modpacks tile keeps the Forge key art, every
  // other family shows the art of its selected build (Lunar, Dawn and
  // OneClient keep their own screens, older versions keep their menu shot).
  function egFamilyCover(family, pick) {
    if (family && family.name === 'Modpacks') return `${EG_ART}art-forge.jpg`;
    if (pick) {
      const art = egCardArt(pick);
      if (art) return art;
    }
    const named = family && family.name ? egUpdateArt({ version: family.name, name: family.name }) : '';
    return named || `${EG_ART}mc-${egArtVersion(pick || {})}.jpg`;
  }
  function eg2Card({ family, label }) {
    const pick = egFamilyPick(family);
    const cover = egFamilyCover(family, pick);
    const art = cover ? egCoverThumb(cover) : '';
    const logo = cover
      ? (/:?logos\/|\.svg(?:[?#]|$)/i.test(cover) ? (pick.logoLight === true ? ' is-logo is-light' : ' is-logo') : '')
      : ' is-mark';
    const picture = cover
      ? `<img loading="lazy" decoding="async" fetchpriority="low" src="${esc(art)}" data-full="${esc(cover)}" alt="" onerror="this.onerror=null;egCoverFallback(this)">`
      : `<i class="eg2-mark" aria-hidden="true" title="No official key art for this version">${icon('blocks')}</i>`;
    // The card's spoken and hover name is the name printed on it, so a family
    // card never announces one of its members instead.
    const familyNamed = family.key.startsWith('mod:') || family.name === 'Modpacks';
    const shown = esc(familyNamed ? label : (egStripLabel(label) || label));
    const cardName = familyNamed && family.name ? family.name : (pick.name || label);
    return `<article class="eg2-card" data-eg-id="${esc(pick.id)}" data-eg-family="${esc(family.key)}">` +
      `<span class="eg2-cover${logo}"${eg2ArtStyle(pick, logo)}>${picture}</span>` +
      `<span class="eg2-meta"><span class="eg2-name" title="${esc(cardName)}">${shown}</span><button class="eg2-play" type="button" data-game-action="play" data-game-id="${esc(pick.id)}" aria-label="Play ${esc(pick.name || label)}">${icon('play')}</button></span>` +
      `<button class="eg2-select" type="button" data-eg-select aria-pressed="false" aria-label="Show ${esc(cardName)}" title="${esc(cardName)}"></button>` +
      `</article>`;
  }
  /* Where each build came from. Keys are library ids without the eagler-
   * prefix (a dotted version becomes a hyphenated id there). The Speed Edition
   * pages are ours, so they carry no tag; a client we only package keeps its
   * maker's name. Plain upstream builds fall back to Eaglercraft. */
  const EG_CREDITS = {
    bedrock: ['Eaglercraft', 'https://eaglercraft.com/'],
    '26-2': ['Eaglercraft', 'https://eaglercraft.com/'],
    '1-21': ['Eaglercraft', 'https://eaglercraft.com/'],
    'chromium-26-2': ['Chromium Client', 'https://chromiumclient.com/'],
    'schematica-18': ['Schematica', 'https://github.com/DhyeyBG/SchematicaForEaglercraft'],
    'lunar-26-2': ['Chromium Client', 'https://chromiumclient.com/'],
    'dawn-26-2': ['Chromium Client', 'https://chromiumclient.com/'],
    'oneclient-26-2': ['Chromium Client', 'https://chromiumclient.com/'],
    'pixelclient-112': ['PixelClient', ''],
    'pixelclient-18': ['PixelClient', ''],
    'astra-112': ['Astra Client', ''],
    'astra-18': ['Astra Client', ''],
    'resent-5': ['eaglercraft.dev', 'https://eaglercraft.dev/'],
    shadownet: ['eaglercraft.dev', 'https://eaglercraft.dev/'],
    tuffclient: ['eaglercraft.dev', 'https://eaglercraft.dev/'],
    wurstx: ['WurstX', ''],
    'horizon-26-3': ['Horizon', ''],
    incari: ['Incari', 'https://incariclient.org/']
  };
  function egCreditTag(client) {
    if (!client) return '';
    const file = String(client.file || client.rawUrl || client.url || '');
    // Library rows carry an eagler- prefix; the table is keyed by the raw id.
    const key = String(client.id || '').replace(/^eagler-/, '');
    // A port packaged as a fast streaming page (OneClient) still credits its
    // maker: the table wins over the "ours" check below.
    const explicit = EG_CREDITS[client.id] || EG_CREDITS[key];
    const ours = client.se === true || /-fast\.html(?:$|[?#])/i.test(file)
      || /(?:^|\s)SE(?:\s|$)/.test(String(client.name || ''));
    if (!explicit && ours) return '';
    // Plain upstream builds are named "Eaglercraft [IR] <version>" or
    // "Alpha <version>". A build that only mentions Eaglercraft in its name or
    // path (ArchMC, PixelClient ports) keeps no tag rather than a wrong one.
    const official = !explicit && /^(?:eaglercraftx?\s+(?:ir\s+)?(?:[a-z]?\d|beta|alpha|classic)|alpha\s+v?\d)/i.test(String(client.name || ''))
      ? ['Eaglercraft', 'https://eaglercraft.com/'] : null;
    const entry = explicit || official;
    if (!entry || !entry[0]) return '';
    const body = `From <b>${esc(entry[0])}</b>`;
    return entry[1]
      ? `<a class="eg2-credit" href="${esc(entry[1])}" target="_blank" rel="noopener noreferrer" title="Opens the builder's site">${body}</a>`
      : `<span class="eg2-credit">${body}</span>`;
  }
  function eg2Feature(client) {
    if (!client) {
      return `<div class="eg2-hero-empty">${icon('blocks')}<strong>Pick a build</strong><span>Choose a version card and its launch controls appear here.</span></div>`;
    }
    const standalone = client.standalone === true;
    const kind = egKind(client);
    const genre = egNova.clients.length ? egFamilies(egNova.clients).find((family) => family.key === egFamilyKey(client)) : null;
    // The Modpacks family picks a pack, not a version.
    const pickerLabel = genre && genre.name === 'Modpacks' ? 'Pack' : 'Version';
    const versions = genre && genre.clients.length > 1
      ? `<div class="eg2-row"><span class="eg2-rowlabel">${pickerLabel}</span><label class="eg2-picker"><select data-eg-version aria-label="${pickerLabel === 'Version' ? 'Build version' : pickerLabel}">${egVersionOptions(genre.clients).map(({ item, label }) => `<option value="${esc(item.id)}"${item.id === client.id ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select><i class="eg2-caret" aria-hidden="true"></i></label></div>`
      : '';
    // A family with a non-version name (Modpacks, a client brand) keeps that
    // identity in the panel title; version families show the selected build.
    const familyName = genre && genre.name ? genre.name : '';
    const buildName = egOptionLabel(client);
    const edition = familyName && new RegExp(`^${familyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} [A-Za-z]`).test(buildName);
    const titleVersion = familyName ? (edition ? buildName : familyName) : egTileLabel(client);
    const runtime = eg2RuntimeFor(client);
    const runtimeRow =
      `<div class="eg2-row"><span class="eg2-rowlabel">Runtime</span><label class="eg2-picker"><span class="eg2-wa" aria-hidden="true">${kind === 'WASM' ? 'WA' : 'JS'}</span><select data-eg-runtime aria-label="Runtime">` +
      `<option value="player"${runtime === 'player' ? ' selected' : ''}>In this page</option>` +
      `<option value="window"${runtime === 'window' ? ' selected' : ''}>about:blank</option></select>` +
      `<em data-eg-runtime-hint>${runtime === 'window' ? 'Own window' : 'In page'}</em><i class="eg2-caret" aria-hidden="true"></i></label></div>`;
    const music = egNova.music !== 'off';
    const cover = egFamilyCover(genre, client);
    const logo = cover && /:?logos\/|\.svg(?:[?#]|$)/i.test(cover) ? ' is-logo' : '';
    const heroArt = cover
      ? `<div class="eg2-hero-art${logo}"${eg2ArtStyle(client, logo)}><img src="${esc(cover)}" alt="" loading="eager" decoding="async" onerror="this.onerror=null;this.src='./offline/official/versions/mc-1.21.jpg'"></div>`
      : `<div class="eg2-hero-art is-mark" aria-hidden="true"><i class="eg2-mark">${icon('blocks')}</i></div>`;
    const musicRow = standalone ? '' :
      `<div class="eg2-row"><span class="eg2-rowlabel">Enhanced Music/Sounds</span><button class="eg2-switch" type="button" data-eg-music role="switch" aria-checked="${music ? 'true' : 'false'}" aria-pressed="${music ? 'true' : 'false'}" aria-label="Enhanced Music/Sounds" title="Applies the next time this build launches"><span></span></button></div>`;
    return `<article class="eg2-hero">` +
      heroArt +
      `<div class="eg2-hero-body"><div class="eg2-title"><span class="eg2-mark">${EG_CREEPER}</span><span class="eg2-title-copy"><b>${esc(titleVersion)}</b></span></div>` +
      `<p class="eg2-desc">${esc(client.description || 'A community Eaglercraft client that runs right in this browser.')}</p>` +
      `<div class="eg2-sep"></div>${versions}${runtimeRow}` +
      musicRow +
      `<div class="eg2-actions"><button class="eg2-launch" type="button" data-game-action="play" data-game-id="${esc(client.id)}">${icon('play')}<span>Launch</span></button>` +
      (isSeClientGame(client) ? `<button class="eg2-mods" type="button" data-eg-mods data-game-id="${esc(client.id)}" aria-label="Mods and modpacks" title="Mods and modpacks">${icon('package')}<span>Mods</span></button>` : '') +
      `<button class="eg2-gear" type="button" data-eg-gear data-game-id="${esc(client.id)}" aria-label="Launch settings" title="Launch settings">${icon('settings-2')}</button></div>` +
      egCreditTag(client) +
      `<p class="eg2-note">${icon('play')}${runtime === 'window' ? 'Opens in its own about:blank window at full speed, outside this page\u2019s frame.' : standalone ? 'Runs inside this page. Bedrock is the heaviest build here, so give the first load a moment.' : 'Runs inside this page, with the build fetched only when you launch it.'}</p>` +
      `</div></article>`;
  }

  function eg2Paint() {
    const grid = document.querySelector('#egList');
    if (!grid) return;
    const families = egFamilies(egSorted());
    const labeled = egLabels(families.map((family) => {
      const brand = !!(family.key && family.key.startsWith('mod:'));
      return { client: family.base, raw: brand, label: brand ? String(family.name || '') : egStripLabel(egCardLabel(family)) };
    })).map((item, index) => ({ family: families[index], label: item.label }));
    // Never overwrite egNova.selected from a filtered list: filtering must not
    // discard the build the user picked, and clearing the search brings it back.
    const selected = labeled.find((item) => egFamilyPick(item.family).id === egNova.selected) || labeled[0] || null;
    grid.innerHTML = labeled.length ? labeled.map(eg2Card).join('') : egBucketEmptyHtml();
    eg2Press(selected ? egFamilyPick(selected.family).id : '');
    eg2ShowFeature(selected ? egFamilyPick(selected.family) : null);
    refreshIcons(grid);
  }
  function eg2Press(id) {
    document.querySelectorAll('.eg2-card').forEach((card) => {
      const active = card.dataset.egId === id;
      card.classList.toggle('selected', active);
      const pick = card.querySelector('[data-eg-select]');
      if (pick) pick.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }
  function eg2ShowFeature(client) {
    const detail = document.querySelector('#egDetail');
    if (!detail) return;
    detail.innerHTML = eg2Feature(client);
    refreshIcons(detail);
  }
  function eg2Select(id) {
    const client = egNova.clients.find((item) => item.id === id);
    if (!client) return;
    egNova.selected = id;
    eg2Press(id);
    eg2ShowFeature(client);
  }
  // The 1.21 build picks one of three Wisp relays with Math.random(), so a
  // launch could start on a relay that is down and the pick changed on every
  // load. Probe the three and drive the build to the fastest live one. A relay
  // that answers is not a promise for the whole session, but it removes the
  // random bad start.
  // core.js owns the list, in the same order as the build's launch options.
  const BAYSIDE_RELAYS = window.FlashEaglerRelays || [];

  function egRelayAlive(url, index, timeout = 2400) {
    return new Promise((resolve) => {
      const started = performance.now();
      let ws = null;
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        try { ws?.close(); } catch {}
        resolve(ok ? { index, ms: Math.round(performance.now() - started) } : null);
      };
      const timer = window.setTimeout(() => finish(false), timeout);
      try { ws = new WebSocket(url); } catch { finish(false); return; }
      ws.addEventListener('open', () => finish(true));
      ws.addEventListener('error', () => finish(false));
      ws.addEventListener('close', () => finish(false));
    });
  }

  async function egPickBaysideRelay() {
    const live = (await Promise.all(BAYSIDE_RELAYS.map((url, index) =>
      egRelayAlive(url, index)))).filter(Boolean);
    live.sort((a, b) => a.ms - b.ms);
    return live.length ? live[0].index : null;
  }

  // A version switch repaints the grid from the same data, so every card and the
  // panel follow the build that was picked.
  function eg2Switch(id) {
    const client = egNova.clients.find((item) => item.id === id);
    if (!client) return;
    egNova.picks[egFamilyKey(client)] = id;
    egNova.selected = id;
    eg2Paint();
  }
  function eg2Wire(target) {
    target.querySelector('#egSearch')?.addEventListener('input', (event) => {
      const value = event.target.value;
      clearTimeout(eg2SearchTimer);
      eg2SearchTimer = setTimeout(() => { egNova.query = value; eg2Paint(); }, 140);
    });
    target.querySelector('#egSort')?.addEventListener('change', (event) => { egNova.sort = event.target.value; egSavePref('flashgames.eagler.sort', egNova.sort); eg2Paint(); });
    target.querySelector('[data-bayside-join]')?.addEventListener('click', async (event) => {
      // Bayside is a Java 1.21.11 server and the 1.21 SE build is a 1.21.11
      // client, so the versions match. "End of stream" means the browser
      // tunnel closed; the server keeps the old session for about 20 s, so
      // wait, then reload the page to join again.
      const client = egNova.clients.find((item) => /\/offline\/1\.21-fast\.html(?:$|[?#])/i.test(item.url || item.file || ''));
      if (!client) { toast('Bayside build not found', 'The 1.21.11 browser build is not in the catalogue.', 'error'); return; }
      const button = event.currentTarget;
      if (button.disabled) return;
      button.disabled = true;
      try {
        const relayIndex = await egPickBaysideRelay();
        await playGame(client, { runtime: 'player', server: BAYSIDE_SERVER, relayIndex });
      } finally {
        button.disabled = false;
      }
    });
    const grid = target.querySelector('#egList');
    grid?.addEventListener('click', (event) => {
      const jump = event.target.closest('[data-eg-empty-sort]');
      if (jump) {
        egNova.sort = jump.dataset.egEmptySort;
        egSavePref('flashgames.eagler.sort', egNova.sort);
        const select = target.querySelector('#egSort');
        if (select) select.value = egNova.sort;
        eg2Paint();
        return;
      }
      const pick = event.target.closest('[data-eg-select]');
      const card = pick && pick.closest('[data-eg-id]');
      if (card) eg2Select(card.dataset.egId);
    });
    const detail = target.querySelector('#egDetail');
    if (!detail) return;
    detail.addEventListener('change', (event) => {
      if (event.target.matches('[data-eg-version]')) eg2Switch(event.target.value);
      if (event.target.matches('[data-eg-runtime]')) {
        egNova.runtime = event.target.value === 'window' ? 'window' : 'player';
        egSavePref('flashgames.eagler.runtime', egNova.runtime);
        const hint = detail.querySelector('[data-eg-runtime-hint]');
        if (hint) hint.textContent = egNova.runtime === 'window' ? 'Own window' : 'In page';
        // The launch note describes the chosen runtime, so repaint its text.
        const note = detail.querySelector('.eg2-note');
        if (note && note.lastChild) {
          note.lastChild.textContent = egNova.runtime === 'window'
            ? 'Opens in its own about:blank window at full speed, outside this page\u2019s frame.'
            : 'Runs inside this page, with the build fetched only when you launch it.';
        }
      }
    });
    detail.addEventListener('click', (event) => {
      const modsButton = event.target.closest('[data-eg-mods]');
      if (modsButton) {
        const game = egNova.clients.find((item) => item.id === modsButton.dataset.gameId);
        if (game && seModsAvailableFor(game)) openSeModsModal({ game, options: { runtime: egNova.runtime } });
        else if (game) toast('Mods need 26.2 SE', 'This SE version has no Fabric build here. Launch 26.2 SE to pick mods.', 'info');
        return;
      }
      const gear = event.target.closest('[data-eg-gear]');
      if (gear) {
        const game = egNova.clients.find((item) => item.id === gear.dataset.gameId);
        if (game) openGameDetails(game);
        return;
      }
      const music = event.target.closest('[data-eg-music]');
      if (!music) return;
      egNova.music = egNova.music === 'off' ? 'on' : 'off';
      egSavePref('flashgames.eagler.music', egNova.music);
      const on = egNova.music !== 'off';
      music.setAttribute('aria-checked', on ? 'true' : 'false');
      music.setAttribute('aria-pressed', on ? 'true' : 'false');
      toast(on ? 'Enhanced music/sounds on' : 'Enhanced music/sounds off', 'Applies the next time this build launches.', 'success');
    });
  }

  // ArchMC's server speaks 26.2; the 26.3 SE build is a 26.3 client that
  // still joins it. Resolve its normalized id from the loaded record so a
  // catalogue change cannot silently turn the shortcut into a no-op.
  function archmcClientId(clients) {
    const hit = clients.find((client) => /\/offline\/26\.3\.html(?:$|[?#])/i.test(client.url || ''))
      || clients.find((client) => client.id === 'eagler-26-3');
    return hit ? hit.id : 'eagler-26-3';
  }

  function renderEaglerNova(target, clients) {
    egNova.clients = clients;
    egNova.archmc = archmcClientId(clients);
    const selected = clients.find((client) => client.id === egNova.selected)
      || egFamilies(egSorted()).map(egFamilyPick).find(Boolean)
      || clients[0] || null;
    if (selected) egNova.selected = selected.id;
    target.innerHTML = `<div class="eg2">` +
      `<div class="eg2-body"><div class="eg2-main">` +
      `<div class="eg2-tools"><label class="eg2-search">${icon('search')}<input id="egSearch" type="search" placeholder="Search versions..." autocomplete="off" spellcheck="false" aria-label="Search versions" value="${esc(egNova.query)}"></label>` +
      `<label class="eg2-sort">${icon('arrow-up-down')}<select id="egSort" aria-label="Sort builds">${Object.entries(EG_SORT_LABELS).map(([value, label]) => `<option value="${value}"${egNova.sort === value ? ' selected' : ''}>${label}</option>`).join('')}</select><i class="eg2-caret" aria-hidden="true"></i></label></div>` +
      `<div class="eg2-bayside"><span class="eg2-bayside-icon">${icon('server')}</span><span class="eg2-bayside-copy"><b>Join the Bayside SMP!</b></span><button class="eg2-bayside-join" type="button" data-bayside-join>Join</button></div>` +
      `<div class="eg2-grid" id="egList" aria-label="Eaglercraft builds"></div></div>` +
      `<aside class="eg2-feature" id="egDetail"></aside></div></div>`;
    refreshIcons(target);
    eg2Wire(target);
    eg2Paint();
  }

  function renderEagler() {
    const target = $('#eaglerView'); if (!target) return;
    const clients = state.eaglerClients.length ? state.eaglerClients : (window.FlashEagler?.defaults?.() || []);
    if (document.documentElement.dataset.ui === 'classic') { renderEaglerClassic(target, clients); return; }
    renderEaglerNova(target, clients);
  }

  async function renderEaglerClassic(target, clients) {
    const cached = clients.filter(clientInstalled).length;
    const archmcId = archmcClientId(clients);
    const ordered = [...clients.filter((c) => c.featured), ...clients.filter((c) => !c.featured)];
    const featured = ordered[0] || null;
    target.innerHTML =
      `<div class="eagler-topbar"><button class="btn eagler-back" data-route="home">${icon('arrow-left')} <span>Back</span></button></div>` +
      `<div class="eagler-hero glass"><div class="eagler-hero-copy"><h1>Eagler<span>craft</span></h1>` +
      `<p>Every classic Eaglercraft client is right here — mods included, offline ready. Pick a client, press Play, and drop into a world.</p>` +
      `<div class="eagler-hero-stats"><span class="conn-status"><span class="conn-dot on"></span>${clients.length} clients installed</span><span class="conn-status">${cached ? `${cached} cached locally` : 'Nothing cached yet'}</span></div>` +
      `<div class="hero-actions"><button class="btn primary" type="button" data-game-action="play" data-game-id="${esc(archmcId)}">${icon('play')} Play on ArchMC (26.2)</button><button class="btn" data-route="library">${icon('library-big')} Manage in Library</button></div></div>` +
      `<div class="eagler-hero-art">${featured ? `<img loading="eager" src="${esc(eaglerCover(featured))}" alt="${esc(featured.name)}" onerror="this.onerror=null;this.src='./offline/official/versions/mc-1.21.jpg'">` : icon('blocks')}<div class="live-pill"><i></i>${featured ? `Featured · ${esc(featured.name)}` : 'Eaglercraft'}</div></div></div>` +
      `<div class="eagler-help glass">${icon('lightbulb')}<div><strong>First launch downloads the client, then it's offline forever.</strong><p>WASM builds are heavyweight — let the download finish once. After that each client launches instantly and runs without internet. You can manage cached clients in your Library.</p></div></div>` +
      `<div class="game-grid eagler-grid">${ordered.map((c) => eaglerCard(c)).join('') || emptyState('No clients yet', 'Add clients to eagler/files/ and list them in eagler/clients.json.', 'blocks')}</div>`;
    refreshIcons(target);
  }

  function isVerifiedUser(){return !!(state.profile?.verified||state.profile?.isVerified||state.profile?.verificationStatus==='verified');}
  function canUseCloud(){return isVerifiedUser()||!!(window.FlashAccess&&window.FlashAccess.isDeveloper&&window.FlashAccess.isDeveloper());}
  function renderCloud(){
    const target=$('#cloudView');if(!target)return;
    const dev=!!(window.FlashAccess&&window.FlashAccess.isDeveloper&&window.FlashAccess.isDeveloper());
    const link=window.FlashBridge?window.FlashBridge.status():{mode:'direct'};
    const flashReady=!!(window.Flash&&window.Flash.attach);
    const connBadge='<span class="conn-status" title="'+esc(link.engineError || 'Cloud titles render through the Flash API tunnel')+'"><span class="conn-dot'+(flashReady?' on':'')+'"></span>Flash API'+(flashReady?' · ready':' · loads on play')+'</span>';
    if(!state.user&&!dev){target.innerHTML='<div class="page-head"><div><h1>Restricted</h1><p>Sign in, or unlock with a developer code.</p></div>'+connBadge+'</div>'+emptyState('Sign in to use Cloud Gaming','Cloud gaming is available to verified accounts and developer codes.','cloud');refreshIcons(target);return;}
    if(!canUseCloud()){target.innerHTML='<div class="page-head"><div><h1>Verification required</h1><p>Cloud gaming is reserved for verified accounts and developer codes.</p></div>'+connBadge+'</div><div class="empty glass">'+icon('badge-check')+'<h3>Get verified</h3><p>Your account is signed in, but verification has not been granted yet.</p></div>';refreshIcons(target);return;}
    if (window.FlashBridge && window.FlashBridge.prewarm) { try { window.FlashBridge.prewarm().catch(() => {}); } catch {} }
    const cloudGames=Array.isArray(window.FlashCloudGames)?window.FlashCloudGames:[];
    const headBadges='<div class="cloud-badges">'+connBadge+'<span class="conn-status" title="Cloud titles render through fp.js inside the player">In-browser tunnel</span><span class="conn-status">'+esc(String(cloudGames.length))+' titles</span></div>';
    const cards=cloudGames.length? `<div class="game-grid cloud-grid">${cloudGames.map((game,index)=>{
      const title=game.name||'Cloud Game';
      return `<article class="game-card cloud-game-card" data-cloud-index="${index}"><div class="cover"><img loading="lazy" decoding="async" src="${esc(game.cover||'./offline/logo.png')}" alt="${esc(title)}" onerror="this.onerror=null;this.src='./offline/logo.png'"><span class="card-name" title="${esc(title)}">${esc(title)}</span><div class="card-overlay"><div class="card-actions"><button class="expand-action play" type="button" data-cloud-url="${esc(game.url||'')}" aria-label="Play ${esc(title)}">${icon('play')}<span>Play</span></button><button class="expand-action" type="button" data-cloud-details="${index}" aria-label="More details for ${esc(title)}">${icon('info')}<span>Details</span></button></div></div></div></article>`;
    }).join('')}</div>` : `<div class="empty glass">${icon('cloud-lightning')}<h3>No cloud games yet</h3><p>Cloud titles will appear here.</p></div>`;
    target.innerHTML=`<div class="page-head"><div><h1>Cloud arcade</h1><p>${dev?'Developer access active.':'Verified access active.'} Titles open through the Flash API tunnel inside the player.</p></div>${headBadges}</div>${cards}`;
    refreshIcons(target);
    target.querySelectorAll('[data-cloud-details]').forEach((button) => button.addEventListener('click', (event) => {
      event.preventDefault();
      const index=Number(button.dataset.cloudDetails);
      const game=cloudGames[index];
      if (!game) return;
      openGameDetails({
        ...game,
        id: `cloud-${index}`,
        name: game.name || 'Cloud Game',
        category: 'Cloud',
        zone: 'Cloud',
        source: 'Flash API tunnel',
        description: game.description || 'Streamed through the in-browser Flash API tunnel.'
      }, { cloud: true });
    }));
  }
  function profileHandleValue() {
    return String(state.socialProfile?.handle || state.profile.handle || state.profile.username || (state.user?.email || '').split('@')[0] || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  }
  function profileBioValue() { return String(state.socialProfile?.bio || state.profile.bio || '').trim(); }
  function profileJoinedLabel() {
    const raw = Number(state.profile.createdAt || state.socialProfile?.at || 0) || Date.parse(state.user?.metadata?.creationTime || '');
    if (!raw || Number.isNaN(raw)) return '—';
    try { return new Date(raw).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }); } catch { return '—'; }
  }

  function renderProfile() {
    const signedIn = !!state.user;
    const name = signedIn ? currentDisplayName() : 'Sign in';
    const handle = signedIn ? profileHandleValue() : '';
    const bio = signedIn ? profileBioValue() : '';
    if ($('#profileName')) $('#profileName').textContent = name;
    if ($('#headerName')) $('#headerName').textContent = name;
    if ($('#profileEmail')) $('#profileEmail').textContent = signedIn ? (state.user.email || '') : 'Sign in to sync your profile, friends and calls.';
    if ($('#profileHandle')) { $('#profileHandle').textContent = handle ? `@${handle}` : ''; $('#profileHandle').hidden = !handle; }
    if ($('#profileBio')) { $('#profileBio').textContent = bio; $('#profileBio').hidden = !bio; }
    setAvatar($('#profileAvatar'), currentPfp()); setAvatar($('#headerAvatar'), currentPfp());
    if ($('#profileGames')) $('#profileGames').textContent = String(state.installed.length);
    if ($('#profileFavs')) $('#profileFavs').textContent = String(state.favourites.size);
    if ($('#profileTotal')) $('#profileTotal').textContent = String(state.games.length);
    const joined = profileJoinedLabel();
    if ($('#profileJoined')) $('#profileJoined').textContent = joined;
    if ($('#profileJoinedWrap')) $('#profileJoinedWrap').hidden = !signedIn || joined === '—';
    if ($('#profileStats')) $('#profileStats').hidden = !signedIn;
    if (!signedIn && $('#profileEditForm')) $('#profileEditForm').hidden = true;
    if ($('#profileEditBtn')) $('#profileEditBtn').hidden = !signedIn;
    if ($('#profileAuthBox')) $('#profileAuthBox').classList.toggle('is-signed-in', signedIn);
    if ($('#signInBtn')) $('#signInBtn').hidden = signedIn;
    if ($('#signOutBtn')) $('#signOutBtn').hidden = !signedIn;
    if ($('#authStatus')) $('#authStatus').textContent = signedIn ? `Signed in as ${state.user.email || name}.` : 'Use your Flash Games account, or create one on the spot.';
  }

  function renderProfilePage() { renderProfile(); refreshIcons($('#profileView')); try { window.FlashPlus?.enhanceProfile?.(); } catch {} }

  function openProfileEditor() {
    if (!state.user) return;
    const photo = currentPfp();
    if ($('#profileEditName')) $('#profileEditName').value = currentDisplayName();
    if ($('#profileEditHandle')) $('#profileEditHandle').value = profileHandleValue();
    if ($('#profileEditBio')) $('#profileEditBio').value = profileBioValue();
    if ($('#profileEditPfp')) $('#profileEditPfp').value = /^https?:\/\//i.test(photo) ? photo : '';
    if ($('#profileEditForm')) $('#profileEditForm').hidden = false;
    if ($('#profileEditBtn')) $('#profileEditBtn').hidden = true;
    $('#profileEditName')?.focus({ preventScroll: true });
  }

  async function saveProfileEditor(event) {
    event.preventDefault();
    const user = state.user;
    const db = window.__flashFirebase?.db;
    if (!user || !db) { toast('Profile not saved', 'Sign in with a connection to save changes.', 'error'); return; }
    const name = String($('#profileEditName')?.value || '').trim().slice(0, 32);
    const handle = String($('#profileEditHandle')?.value || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
    const bio = String($('#profileEditBio')?.value || '').trim().slice(0, 160);
    const pfpInput = String($('#profileEditPfp')?.value || '').trim();
    if (!name) { toast('Name required', 'Your profile needs a display name.', 'info'); return; }
    if (!handle) { toast('Handle required', 'Pick a handle using letters, numbers, or underscores.', 'info'); return; }
    const storedHandle = String(state.socialProfile?.handle || state.profile.handle || '').toLowerCase();
    const photo = pfpInput || currentPfp();
    const saveBtn = $('#profileEditSave'); if (saveBtn) saveBtn.disabled = true;
    try {
      const handleRef = db.collection('fg_handles').doc(handle);
      const taken = await handleRef.get();
      if (taken.exists && taken.data()?.uid !== user.uid) throw new Error('That handle is already taken.');
      if (!taken.exists) await handleRef.set({ uid: user.uid, at: Date.now() });
      const patch = { displayName: name, username: name, bio, pfp: photo, photoURL: photo };
      await db.collection('users').doc(user.uid).set(patch, { merge: true });
      await db.collection('fg_profiles').doc(user.uid).set({ name, handle, bio, photo }, { merge: true });
      if (storedHandle && handle !== storedHandle) {
        const previous = db.collection('fg_handles').doc(storedHandle);
        const previousSnap = await previous.get().catch(() => null);
        if (previousSnap?.exists && previousSnap.data()?.uid === user.uid) await previous.delete().catch(() => {});
      }
      state.profile = { ...(state.profile || {}), ...patch };
      state.socialProfile = { ...(state.socialProfile || {}), name, handle, bio, photo };
      try { await user.updateProfile({ displayName: name, photoURL: photo || null }); } catch {}
      Promise.resolve(window.FlashSocial?.refreshProfile?.()).catch(() => {});
      if ($('#profileEditForm')) $('#profileEditForm').hidden = true;
      renderProfile();
      toast('Profile updated', 'Your changes are live.', 'success');
    } catch (error) {
      toast('Profile not saved', error?.message || 'Firebase rejected the update.', 'error');
    } finally { if (saveBtn) saveBtn.disabled = false; }
  }

  function bindProfileEditor() {
    $('#profileEditBtn')?.addEventListener('click', openProfileEditor);
    $('#profileEditCancel')?.addEventListener('click', () => {
      if ($('#profileEditForm')) $('#profileEditForm').hidden = true;
      if ($('#profileEditBtn')) $('#profileEditBtn').hidden = !state.user;
    });
    $('#profileEditForm')?.addEventListener('submit', saveProfileEditor);
  }

  async function renderAdmin() {
    const target = $('#adminView');
    if (!target || !isAdminUser(state.user, state.profile)) return;
    // Reconnect if the console is opened outside the admin route prep.
    if (!window.__flashFirebase?.db) await ensureAdminSession();
    if (state.route !== 'admin' || mountedRoute !== 'admin' || !isAdminUser(state.user, state.profile)) return;
    const admin = await ensureFeature('admin').catch(() => null);
    if (admin && state.route === 'admin' && mountedRoute === 'admin') await admin.render(target, state.user, state.profile, toast);
  }

  // Firebase is unloaded when no account page is open, while the signed-in
  // user stays cached in memory. A return to #admin must reconnect and wait
  // for the saved session before the console reads Firestore. The short
  // throttle stops a failed attempt from waiting twice for one navigation
  // when prepareRoute and renderAdmin both call this.
  let adminSessionAt = 0;
  async function ensureAdminSession(force = false) {
    if (window.__flashFirebase?.db && authFirstDone) return;
    if (!force && Date.now() - adminSessionAt < 5000) return;
    adminSessionAt = Date.now();
    await ensureAuth().catch(() => {});
    await waitForAuth(2500);
  }

  function paintView(render) {
    // One broken render must never wedge the router or swallow clicks.
    try { render(); }
    catch (error) {
      console.warn('[Flash Games] view render failure:', error);
      try { toast('Section hiccup', 'That view failed to render — pressing another section keeps working.', 'warn'); } catch {}
    }
  }
  function syncNavCondense() {
    const y = window.scrollY || document.documentElement.scrollTop || 0;
    // Social always keeps the full navigation. Older design modes keep the
    // classic full bar too; only the Latest shell folds into the mark pill.
    const canCondense = state.design === 'latest' && state.route !== 'social';
    document.body.classList.toggle('nav-condensed', canCondense && y > 24);
  }

  const ROUTE_VIEW_IDS = { home: 'homeView', eagler: 'eaglerView', games: 'gamesView', leaderboard: 'leaderboardView', quickq: 'quickqView', tools: 'toolsView', 'tools-ide': 'toolsView', 'tools-ai': 'toolsView', 'tools-browse': 'toolsView', 'tools-calc': 'toolsView', 'tools-search': 'toolsView', social: 'socialView', cloud: 'cloudView', updates: 'updatesView', profile: 'profileView', admin: 'adminView', settings: 'settingsView' };
  const ROUTE_PREP = new Set(['eagler', 'games', 'leaderboard', 'quickq', 'social', 'cloud', 'updates', 'profile', 'admin', 'settings']);
  let routeSeq = 0;
  let mountedRoute = '';
  let preparingRoute = '';

  function routeView(route) { return document.getElementById(ROUTE_VIEW_IDS[route] || ''); }
  function pageLoaderHtml() {
    return '<div class="empty glass" style="padding:44px 20px;text-align:center;opacity:.8"><h3 style="margin:0 0 6px">Loading…</h3><p style="margin:0">Preparing this page only.</p></div>';
  }

  function mountProfileTemplate() {
    const host = $('#profileView');
    const template = $('#profileTemplate');
    if (!host || !template) return;
    if (host.dataset.mounted === '1' && host.children.length) return;
    host.innerHTML = template.innerHTML;
    host.dataset.mounted = '1';
    bindProfileEditor();
  }

  // Everything from the previous page is removed before the next one loads:
  // live modules are unmounted, scripts/CSS for reloadable pages are dropped,
  // iframes and call media are cleared, and the idle worker is terminated.
  function releaseMountedView(next = '') {
    const prev = mountedRoute;
    if (!prev) return;
    const view = routeView(prev);
    if (prev === 'quickq') {
      try { window.QuickQ?.unmount?.(); } catch {}
      unloadFeature('quickq');
    } else if (prev === 'social') {
      try { window.FlashSocialWindow?.close?.(); } catch {}
      try { window.FlashSocial?.unmount?.(); } catch {}
      try { document.getElementById('modmailBackdrop')?.remove(); } catch {}
      unloadFeature('social');
    } else if (prev === 'admin') {
      try { document.getElementById('userManagementBackdrop')?.remove(); } catch {}
      unloadFeature('admin');
    } else if (prev === 'games') {
      if (gridState.store.observer) { try { gridState.store.observer.disconnect(); } catch {} gridState.store.observer = null; }
    } else if (prev.startsWith('tools')) {
      view?.querySelectorAll('iframe').forEach((frame) => {
        try { frame.src = 'about:blank'; frame.remove(); } catch {}
      });
    } else if (prev === 'cloud') {
      try { window.FlashBridge?.reset?.(); } catch {}
    }
    if (prev === 'leaderboard' || prev === 'profile' || prev === 'settings') {
      try { window.FlashPlus?.unmount?.(); } catch {}
    }
    if (view) {
      view.innerHTML = '';
      delete view.dataset.shell;
      delete view.dataset.storeMode;
      delete view.dataset.mounted;
    }
    try { backgroundWork.release?.(); } catch {}
    if (!FIREBASE_ROUTES.has(next)) unloadFirebaseIfIdle();
    if (!AUTH_ROUTES.has(next)) unloadAuthIfIdle();
    if (window.FlashExtras) {
      try { window.FlashExtras.unmount?.(); } catch {}
      unloadFeature('extras');
    }
    mountedRoute = '';
    preparingRoute = '';
  }

  async function prepareRoute(route) {
    if (route === 'eagler') {
      try { await window.FlashEagler?.migrate?.(); } catch {}
      await ensureEaglerClients();
      try { await loadInstalled(); } catch {}
      return;
    }
    if (route === 'games') {
      try { await window.FlashEagler?.migrate?.(); } catch {}
      try { await loadInstalled(); } catch {}
      if (state.route !== route) return;
      // Local and cached rows paint at once; the fresh listing replaces them
      // when the background request finishes, if the page is still open.
      FlashData.loadGames().then((catalogue) => {
        const loaded = catalogue?.games || [];
        if (!loaded.length) return;
        state.games = loaded;
        if (state.route === 'games' && mountedRoute === 'games') paintView(renderGames);
      }).catch(() => {});
      return;
    }
    if (route === 'quickq') {
      await ensureFeature('quickq');
      if (state.route !== route) { try { window.QuickQ?.unmount?.(); } catch {} unloadFeature('quickq'); return 'stale'; }
      return;
    }
    if (route === 'social') {
      await ensureSocial();
      if (state.route !== route) { try { window.FlashSocial?.unmount?.(); } catch {} unloadFeature('social'); unloadFirebaseIfIdle(); unloadAuthIfIdle(); return 'stale'; }
      return;
    }
    if (route === 'updates') {
      if (!state.updates?.releases?.length) {
        try {
          const updates = await FlashData.loadUpdates();
          state.updates = updates;
          state.articles = updates.articles || [];
        } catch {}
      }
      return;
    }
    if (route === 'profile') {
      mountProfileTemplate();
      try { await ensurePlus(); } catch {}
      if (state.route !== route) return 'stale';
      return;
    }
    if (route === 'leaderboard' || route === 'settings') {
      try { await ensurePlus(); } catch {}
      if (state.route !== route) return 'stale';
      return;
    }
    if (route === 'cloud') {
      await ensureAuth().catch(() => {});
      await waitForAuth(1800);
      if (state.route !== route) { unloadFirebaseIfIdle(); unloadAuthIfIdle(); return 'stale'; }
      return;
    }
    if (route === 'admin') {
      const denyAdmin = () => {
        const view = routeView('admin');
        if (view) { view.innerHTML = ''; delete view.dataset.mounted; }
        setRoute('home');
        unloadFirebaseIfIdle();
        unloadAuthIfIdle();
        return 'redirect';
      };
      // Always reconnect here: a cached admin state must not skip Firebase
      // init and leave the console on a dead database handle.
      await ensureAdminSession(true);
      if (state.route !== route) { unloadFirebaseIfIdle(); unloadAuthIfIdle(); return 'stale'; }
      if (!isAdminUser(state.user, state.profile)) return denyAdmin();
      await ensureFeature('admin').catch(() => {});
      if (state.route !== route) { unloadFeature('admin'); unloadFirebaseIfIdle(); unloadAuthIfIdle(); return 'stale'; }
    }
  }

  async function hydrateProfileAccount() {
    const auth = await ensureAuth().catch(() => null);
    if (!auth || state.route !== 'profile' || mountedRoute !== 'profile') {
      unloadFirebaseIfIdle();
      unloadAuthIfIdle();
      return;
    }
    try { window.FlashAuth?.mount?.(); } catch {}
    await waitForAuth(1500);
    if (state.route !== 'profile' || mountedRoute !== 'profile') return;
    renderProfilePage();
    try { window.FlashPlus?.mount?.('profile'); } catch {}
  }

  function finishRoute(route, seq) {
    if (seq !== routeSeq || state.route !== route) return;
    preparingRoute = '';
    mountedRoute = route;
    if (route === 'leaderboard') {
      paintView(() => window.FlashPlus?.renderLeaderboard?.());
      try { window.FlashPlus?.mount?.('leaderboard'); } catch {}
      if (!window.__flashFirebase) {
        ensureFirebase().then(() => {
          if (state.route === 'leaderboard' && mountedRoute === 'leaderboard') {
            try { window.FlashPlus?.mount?.('leaderboard'); } catch {}
          } else {
            unloadFirebaseIfIdle();
          }
        }).catch(() => unloadFirebaseIfIdle());
      }
    } else if (route === 'profile') {
      paintView(renderProfilePage);
      try { window.FlashPlus?.mount?.('profile'); } catch {}
      try { window.FlashAuth?.mount?.(); } catch {}
      hydrateProfileAccount();
    } else if (route === 'settings') {
      paintView(renderSettingsPage);
      try { window.FlashPlus?.mount?.('settings'); } catch {}
    } else if (route === 'quickq') paintView(() => window.QuickQ?.render?.());
    else if (route === 'social') paintView(renderSocial);
    else if (route === 'admin') paintView(renderAdmin);
    else if (route === 'games') paintView(renderGames);
    else if (route === 'eagler') paintView(renderEagler);
    else if (isToolRoute(route)) paintView(renderTools);
    else if (route === 'cloud') paintView(renderCloud);
    else if (route === 'updates') paintView(renderUpdates);
    else paintView(renderHome);
    requestAnimationFrame(() => renderMermaid());
  }

  function setRoute(route) {
    const legacy = { library: 'games', store: 'games', ai: 'tools-ai', browse: 'tools-browse' };
    if (legacy[route]) {
      if (route === 'library' || route === 'store') state.gamesSection = route === 'library' ? 'mine' : 'store';
      route = legacy[route];
    }
    const valid = ['home', 'eagler', 'games', 'leaderboard', 'quickq', 'tools', 'tools-ide', 'tools-ai', 'tools-browse', 'tools-calc', 'tools-search', 'social', 'cloud', 'updates', 'profile', 'admin', 'settings'];
    const next = valid.includes(route) ? route : 'home';
    const previous = mountedRoute;
    const sameRoute = previous === next && state.route === next;
    state.route = next;
    if (!FIREBASE_ROUTES.has(next)) unloadFirebaseIfIdle();
    if (!AUTH_ROUTES.has(next)) unloadAuthIfIdle();
    // A cloaked window is an about:blank document that inherited this origin.
    // replaceState there would rewrite its URL back to the site, which is the
    // one thing the cloak exists to avoid. Keep the route in memory instead.
    // Keep the query string intact: links like /?classlink.com must gain the
    // route hash without losing what they carried in.
    if (!window.__CLOAKED__ && location.hash !== `#${state.route}`) history.replaceState(null, '', `${location.pathname}${location.search}#${state.route}`);
    $$('.view').forEach((view) => view.classList.toggle('active', view.id === ROUTE_VIEW_IDS[state.route]));
    $$('.nav-item, .dock-item').forEach((button) => button.classList.toggle('active', button.dataset.route === navKey(state.route)));
    document.body.classList.toggle('frame-route', FRAME_ROUTES.has(state.route));
    syncNavCondense();
    if (!sameRoute) {
      if (document.body.classList.contains('player-open')) closePlayer();
      if (previous && previous !== next) releaseMountedView(next);
      else if (previous && previous === next) releaseMountedView(next);
      else if (!previous && preparingRoute && preparingRoute !== next) {
        // The previous page was still waiting on its on-demand scripts. Drop
        // its loading placeholder (and half-mounted template) so no stale DOM
        // is left behind in a hidden view.
        const oldView = routeView(preparingRoute);
        if (oldView) { oldView.innerHTML = ''; delete oldView.dataset.shell; delete oldView.dataset.mounted; }
        try { backgroundWork.release?.(); } catch {}
        if (!FIREBASE_ROUTES.has(next)) unloadFirebaseIfIdle();
        if (!AUTH_ROUTES.has(next)) unloadAuthIfIdle();
        if (window.FlashExtras) {
          try { window.FlashExtras.unmount?.(); } catch {}
          unloadFeature('extras');
        }
      }
    }
    const seq = ++routeSeq;
    if (sameRoute || !ROUTE_PREP.has(next)) { preparingRoute = ''; finishRoute(next, seq); return; }
    preparingRoute = next;
    const target = routeView(next);
    // The profile template is mounted by prepareRoute before the first await,
    // so its shell can appear at once without a second full redraw.
    if (target && next !== 'profile') target.innerHTML = pageLoaderHtml();
    prepareRoute(next).then((result) => {
      if (result === 'redirect' || result === 'stale' || seq !== routeSeq || state.route !== next) return;
      finishRoute(next, seq);
    }).catch((error) => {
      if (preparingRoute === next) preparingRoute = '';
      if (seq !== routeSeq || state.route !== next) return;
      console.warn('[Flash Games] page load failed:', next, error);
      if (target) {
        target.innerHTML = `<div class="empty glass" style="padding:40px 20px;text-align:center"><h3>This page could not load</h3><p>${esc(error?.message || 'Check your connection and try again.')}</p></div>`;
      }
    });
  }
  window.FlashRoutes = Object.freeze({ go: (route) => setRoute(route), current: () => state.route });
  function openPanel(id) { const panel = document.getElementById(id); if (panel) panel.hidden = false; refreshIcons(panel || document); }
  function closePanel(id) { const panel = document.getElementById(id); if (panel) panel.hidden = true; }
  /* ---------- required legal acceptance ---------- */

  const LEGAL_KEY = 'flashgames.consent.v1';
  const LEGAL_FALLBACK_VERSION = '2026-11-07.2';
  let legalData = null;
  let legalLoad = null;

  function legalVersion() { return legalData?.version || LEGAL_FALLBACK_VERSION; }

  function legalAccepted() {
    try {
      const saved = JSON.parse(localStorage.getItem(LEGAL_KEY) || 'null');
      return saved?.version === legalVersion() && !!saved.acceptedAt;
    } catch { return false; }
  }

  function legalElements() {
    return {
      gate: document.getElementById('consentGate'),
      scroll: document.getElementById('consentScroll'),
      check: document.getElementById('consentCheck'),
      checkWrap: document.getElementById('consentCheckWrap'),
      accept: document.getElementById('consentAccept'),
      close: document.getElementById('consentClose')
    };
  }

  function hideLegal() {
    const { gate } = legalElements();
    if (gate) gate.hidden = true;
    document.body.classList.remove('consent-open');
  }

  function setLegalTab(name) {
    const gate = document.getElementById('consentGate');
    if (!gate) return;
    const key = name === 'privacy' ? 'privacy' : 'terms';
    gate.querySelectorAll('[data-legal-tab]').forEach((tab) => {
      const active = tab.dataset.legalTab === key;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.setAttribute('tabindex', active ? '0' : '-1');
    });
    gate.querySelectorAll('.consent-pane').forEach((pane) => { pane.hidden = pane.id !== `${key}Panel`; });
    const scroll = document.getElementById('consentScroll');
    try { scroll?.scrollTo({ top: 0 }); } catch {}
  }

  function legalSectionHtml(section) {
    const paragraphs = (section.paragraphs || []).map((text) => `<p>${esc(text)}</p>`).join('');
    const items = Array.isArray(section.items) && section.items.length
      ? `<ul>${section.items.map((text) => `<li>${esc(text)}</li>`).join('')}</ul>`
      : '';
    const contact = section.contact
      ? `<button class="btn primary consent-contact" type="button" data-open-modmail>Message the moderators</button>`
      : '';
    return `<section class="consent-section"><h3>${esc(section.heading || '')}</h3>${paragraphs}${items}${contact}</section>`;
  }

  function bindLegalTabs() {
    const gate = document.getElementById('consentGate');
    if (!gate) return;
    const tabs = [...gate.querySelectorAll('[data-legal-tab]')];
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => setLegalTab(tab.dataset.legalTab));
      tab.addEventListener('keydown', (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
        const target = tabs[next];
        setLegalTab(target.dataset.legalTab);
        target.focus();
      });
    });
  }

  function renderLegalData() {
    if (!legalData) return;
    const gate = document.getElementById('consentGate');
    const subtitles = document.getElementById('consentSubtitle');
    const summaryTitle = document.getElementById('consentSummaryTitle');
    const summaryText = document.getElementById('consentSummaryText');
    const loading = document.getElementById('legalLoading');
    const tabsBox = document.getElementById('legalTabs');
    const panesBox = document.getElementById('legalPanes');
    if (!gate || !tabsBox || !panesBox) return;
    const entries = Object.entries(legalData.documents || {});
    if (!entries.length) return;
    if (subtitles) subtitles.textContent = legalData.subtitle || '';
    if (summaryTitle) summaryTitle.textContent = legalData.summary?.title || '';
    if (summaryText) summaryText.textContent = legalData.summary?.text || '';
    if (loading) loading.hidden = true;
    tabsBox.innerHTML = entries.map(([key, doc], index) => `<button class="consent-tab${index === 0 ? ' active' : ''}" id="${key}Tab" type="button" role="tab" data-legal-tab="${key}" aria-selected="${index === 0 ? 'true' : 'false'}" aria-controls="${key}Panel"${index === 0 ? '' : ' tabindex="-1"'}>${esc(doc.label || key)}</button>`).join('');
    panesBox.innerHTML = entries.map(([key, doc], index) => `<section class="consent-policy consent-pane" id="${key}Panel" role="tabpanel" aria-labelledby="${key}Tab"${index === 0 ? '' : ' hidden'}><div class="consent-pane-head"><h2>${esc(doc.title || doc.label || key)}</h2><p class="consent-updated">${esc(legalData.updated || '')}</p></div>${(doc.sections || []).map(legalSectionHtml).join('')}</section>`).join('');
    const version = document.getElementById('legalVersion');
    if (version) version.textContent = `Version ${legalData.version} · Review anytime in Settings.`;
    const accept = document.getElementById('consentAccept');
    if (accept) accept.disabled = !document.getElementById('consentCheck')?.checked;
    bindLegalTabs();
    setLegalTab('terms');
  }

  function showLegalError(message) {
    const loading = document.getElementById('legalLoading');
    if (loading) {
      loading.hidden = false;
      loading.innerHTML = `<span>${esc(message || 'The terms could not be loaded.')}</span><button class="btn" type="button" data-legal-retry>Retry</button>`;
    }
    const accept = document.getElementById('consentAccept');
    if (accept) accept.disabled = true;
  }

  async function ensureLegalData(force = false) {
    if (legalData && !force) return legalData;
    if (legalLoad && !force) return legalLoad;
    legalLoad = fetch('./assets/data/legal.json', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`The terms could not be loaded (${response.status}).`);
        const data = await response.json();
        if (!data?.version || !data?.documents?.terms || !data?.documents?.privacy) throw new Error('The terms file is incomplete.');
        legalData = data;
        renderLegalData();
        return data;
      })
      .catch((error) => { showLegalError(error.message); throw error; })
      .finally(() => { legalLoad = null; });
    return legalLoad;
  }

  function showLegal(mode = 'required') {
    const { gate, scroll, checkWrap, accept, close } = legalElements();
    if (!gate) return;
    const review = mode === 'review';
    gate.dataset.mode = mode;
    gate.hidden = false;
    if (legalData) setLegalTab('terms');
    else ensureLegalData().catch(() => {});
    if (checkWrap) checkWrap.hidden = review;
    if (accept) { accept.hidden = review; accept.disabled = review || !legalData || !document.getElementById('consentCheck')?.checked; }
    if (close) close.hidden = !review;
    document.body.classList.add('consent-open');
    try { scroll?.scrollTo({ top: 0 }); } catch {}
    requestAnimationFrame(() => { try { (review ? close : scroll)?.focus({ preventScroll: true }); } catch {} });
  }

  function initLegal() {
    const { check, accept, close } = legalElements();
    if (!check || !accept) return;
    const sync = () => { accept.disabled = !legalData || !check.checked; };
    check.addEventListener('change', sync);
    accept.addEventListener('click', () => {
      if (!check.checked || !legalData) return;
      try { localStorage.setItem(LEGAL_KEY, JSON.stringify({ version: legalData.version, acceptedAt: new Date().toISOString() })); } catch {}
      hideLegal();
      toast('Terms accepted', 'You can review the terms any time from Settings.', 'success');
    });
    close?.addEventListener('click', hideLegal);
    document.getElementById('legalLoading')?.addEventListener('click', (event) => {
      if (!event.target.closest('[data-legal-retry]')) return;
      const loading = document.getElementById('legalLoading');
      if (loading) loading.textContent = 'Loading terms…';
      ensureLegalData(true).catch(() => {});
    });
    ensureLegalData().then(() => {
      if (!legalAccepted()) showLegal('required');
    }).catch(() => {});
    // While the legal gate is open, keep keyboard focus and shortcuts inside
    // it so the rest of the app cannot be used behind the overlay.
    document.addEventListener('keydown', (event) => {
      const gate = document.getElementById('consentGate');
      if (!gate || gate.hidden) return;
      if (event.key === 'Escape' && gate.dataset.mode === 'review') { hideLegal(); return; }
      if (!gate.contains(event.target)) event.stopImmediatePropagation();
      if (event.key !== 'Tab') return;
      const focusables = [...gate.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex="0"]')]
        .filter((el) => !el.hidden && el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!gate.contains(event.target)) { event.preventDefault(); first.focus(); return; }
      if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); }
    }, true);
    sync();
    if (!legalAccepted()) showLegal('required');
  }

  function openLegal() {
    showLegal('review');
  }

  /* ---------- advanced search: fuzzy, scored, filtered ---------- */

  const SEARCH_ZONES = [
    { id: 'all', label: 'Everything' }, { id: 'mine', label: 'Installed' }, { id: 'offline', label: 'Offline' },
    { id: 'exclusive', label: 'Exclusives' }, { id: 'eagler', label: 'Eaglercraft' }, { id: 'online', label: 'Online' }, { id: 'custom', label: 'Custom' }
  ];

  function searchUniverse() {
    const all = gamesUniverse();
    const ids = new Set(all.map((game) => game.id));
    // Installed records are named from the file (local-*), so an Eaglercraft
    // client with another id (eagler-*) would otherwise show twice.
    const urls = new Set(all.map((game) => absAsset(game.rawUrl || game.url)).filter(Boolean));
    return [...all, ...state.installed.filter((game) => {
      if (isHiddenEaglerRuntime(game) || ids.has(game.id)) return false;
      const url = absAsset(game.rawUrl || game.url);
      return !url || !urls.has(url);
    })];
  }
  function searchPayload(universe, query, zone) {
    return {
      query, zone, installed: [...installedSet()],
      games: universe.map((game) => ({
        id: game.id,
        name: game.name || game.title || '',
        category: game.category || '',
        zone: game.zone || '',
        tags: game.tags || [],
        source: game.source || '',
        custom: !!game.custom
      }))
    };
  }
  function mapSearchOrder(order, universe) {
    if (!Array.isArray(order)) return [];
    const byId = new Map(universe.map((game) => [game.id, game]));
    return order.map((id) => byId.get(id)).filter(Boolean);
  }
  // Scoring lives in heavy-core.js, the same file the worker imports.
  function searchMatches() {
    const universe = searchUniverse();
    const order = window.FlashHeavyCore.search(searchPayload(universe, state.query.trim().toLowerCase(), state.searchZone || 'all'));
    return mapSearchOrder(order, universe);
  }
  // Same scoring, off the main thread. Only the fields the scorer reads cross
  // the worker boundary, and the returned ids map back to live game objects.
  async function searchMatchesAsync(query = state.query.trim().toLowerCase(), zone = state.searchZone || 'all') {
    const universe = searchUniverse();
    try {
      const order = await backgroundWork.run('search', searchPayload(universe, query, zone));
      return mapSearchOrder(order, universe);
    } catch { return searchMatches(); }
  }

  async function renderSearchResults() {
    const target = $('#searchResults'); if (!target) return;
    const chips = $('#searchChips');
    if (chips) {
      chips.innerHTML = SEARCH_ZONES.map((z) => `<button class="search-chip ${((state.searchZone || 'all') === z.id) ? 'active' : ''}" data-search-zone="${z.id}">${esc(z.label)}</button>`).join('');
      $$('[data-search-zone]', chips).forEach((b) => b.addEventListener('click', () => { state.searchZone = b.dataset.searchZone; state.searchIndex = 0; renderSearchResults(); }));
    }
    // Snapshot the query this pass is for: the box may keep changing while the
    // worker answers, and keyboard shortcuts must never act on a stale list.
    const query = state.query.trim().toLowerCase();
    const zone = state.searchZone || 'all';
    const token = (state.searchToken = (state.searchToken || 0) + 1);
    const results = await searchMatchesAsync(query, zone);
    // A newer keystroke owns the box now; never paint an older answer over it.
    if (token !== state.searchToken) return;
    state.searchList = results;
    state.searchListKey = `${query}|${zone}`;
    if (!results.length) { target.innerHTML = emptyState('No matches', query ? `Nothing matched “${esc(query)}”.` : 'Load more games from the collection first.', 'search-x'); refreshIcons(target); return; }
    state.searchIndex = Math.min(state.searchIndex, results.length - 1);
    const installed = installedSet();
    const top = query ? `<div class="search-group">Best match</div>` : `<div class="search-group">Start typing — results drop in instantly</div>`;
    target.innerHTML = top + results.map((game, index) => `<button class="search-result ${index === state.searchIndex ? 'active' : ''}" data-search-game="${esc(game.id)}"><img loading="lazy" src="${esc(gameCover(game))}" alt="" onerror="this.onerror=null;this.src='./offline/logo.png'"><span><strong>${esc(game.name)}</strong><small>${esc(game.category || game.zone || 'HTML Game')}${installed.has(game.id) ? ' · installed' : ''}</small></span>${geneIcon(game.zone)}${icon('arrow-up-right')}</button>`).join('');
    refreshIcons(target);
  }

  function geneIcon(zone) { return `<span class="search-zone">${icon(zone === 'LUMIN' ? 'wifi' : zone === 'EAGLECRAFT' ? 'blocks' : 'gamepad-2')}</span>`; }

  function openSearch() {
    const backdrop = $('#searchBackdrop'); if (!backdrop) return;
    backdrop.hidden = false;
    state.searchZone = state.searchZone || 'all';
    if ($('#searchInput')) $('#searchInput').value = state.query;
    state.searchIndex = 0;
    renderSearchResults();
    $('#searchInput')?.focus();
    // Search asks for the full catalogue and the Eaglercraft list on demand.
    FlashData.loadGames().then((catalogue) => {
      const loaded = catalogue?.games || [];
      if (!loaded.length) return;
      state.games = loaded;
      if (!$('#searchBackdrop')?.hidden) renderSearchResults();
    }).catch(() => {});
    if (!state.eaglerClients.length) {
      ensureEaglerClients().then(() => { if (!$('#searchBackdrop')?.hidden) renderSearchResults(); }).catch(() => {});
    }
  }
  async function loadInstalled() { state.installed = await FlashGamesStore.getAllCachedGames(); state.favourites = FlashGamesStore.getFavourites(); }

  function isEaglerGame(game) {
    try { if (window.FlashEaglerGPU?.isEagler?.(game, game?.rawUrl || game?.url || '')) return true; } catch {}
    return !!game && (String(game.zone || '').toUpperCase() === 'EAGLERCRAFT'
      || /eaglercraft|eagler|pixelclient|astraclient|shadownet|tuff[ _-]?client|resent[ _-]?client/i.test(`${game.name || ''} ${game.rawUrl || game.url || ''}`)
      || /\/offline\/(?:1\.21|26\.2|26\.3)\.html?(?:$|[?#])/i.test(`${game.rawUrl || game.url || ''}`));
  }

  function focusPlayerFrame() {
    const frame = $('#gameFrame');
    const overlay = $('#playerOverlay');
    if (!frame || !overlay || overlay.hidden || !document.body.classList.contains('player-open')) return;
    const active = document.activeElement;
    if (active && active !== frame && typeof active.blur === 'function') {
      try { active.blur(); } catch {}
    }
    try { frame.focus({ preventScroll: true }); } catch { try { frame.focus(); } catch {} }
    try { frame.contentWindow?.focus?.(); } catch {}
  }

  function rememberPlay(game) {
    if (!game?.id || isHiddenEaglerRuntime(game)) return;
    const recent = (() => {
      try { return JSON.parse(localStorage.getItem('flashgames.recent') || '[]'); }
      catch { return []; }
    })();
    localStorage.setItem('flashgames.recent', JSON.stringify([
      game.id,
      ...recent.filter((id) => id !== game.id)
    ].slice(0, 12)));
  }

  // A tab crash takes the page down before any script can react. Mark the
  // open game in sessionStorage, which the browser keeps outside the page,
  // and clear the mark on every normal exit. A mark that survives means the
  // last session ended without a normal close, usually the browser's crash
  // page ("Aw, Snap!"), so the next load can name it instead of silently
  // dropping the player.
  const PLAYER_LIVE_KEY = 'flashgames.player.live';
  function markPlayerLive(game) {
    try {
      sessionStorage.setItem(PLAYER_LIVE_KEY, JSON.stringify({
        name: String(game?.name || 'The game'),
        eagler: isEaglerGame(game),
        at: Date.now()
      }));
    } catch {}
  }
  function clearPlayerLive() {
    try { sessionStorage.removeItem(PLAYER_LIVE_KEY); } catch {}
  }
  function takePlayerCrash() {
    try {
      const raw = sessionStorage.getItem(PLAYER_LIVE_KEY);
      sessionStorage.removeItem(PLAYER_LIVE_KEY);
      const record = raw ? JSON.parse(raw) : null;
      // An old mark says nothing about this session. Six hours covers a long
      // play session without resurrecting a crash from days ago.
      if (!record || Date.now() - Number(record.at || 0) > 6 * 60 * 60 * 1000) return null;
      return record;
    } catch { return null; }
  }

  /* ---------- one heavy client at a time ----------
   * A running Minecraft client keeps 1–2.5 GB alive in its tab. Two clients
   * at once can use up an 8 GB computer, and Chrome then ends a tab with
   * "Aw, Snap!" (error code 5 is out of memory). A tab holds a browser lock
   * (Web Locks) for as long as its client runs: the browser drops the lock
   * by itself when the tab, or the own-window client, closes or crashes, and
   * holding it needs no timer (Chrome slows timers in hidden tabs). Another
   * tab asks before it starts a second client. Browsers without Web Locks
   * skip the check.
   * takeEaglerLock() gives back the held record when this tab has the lock,
   * 'other' when another tab has it, or 'canceled' when a newer launch in
   * this tab replaced the request. */
  const EAGLER_LOCK = 'flashgames.eagler.client';
  let eaglerHeld = null;
  function releaseEaglerLock(held = eaglerHeld) {
    if (!held || typeof held !== 'object') return;
    if (eaglerHeld === held) eaglerHeld = null;
    const release = held.release;
    held.release = null;
    if (release) { try { release(); } catch {} }
  }
  function takeEaglerLock() {
    releaseEaglerLock();
    const held = { release: null };
    const locks = navigator.locks;
    if (!locks || typeof locks.request !== 'function') return Promise.resolve(held);
    eaglerHeld = held;
    return new Promise((resolve) => {
      locks.request(EAGLER_LOCK, { ifAvailable: true }, (lock) => {
        if (eaglerHeld !== held) { resolve('canceled'); return undefined; }
        if (!lock) { eaglerHeld = null; resolve('other'); return undefined; }
        resolve(held);
        return new Promise((done) => {
          held.release = done;
          if (eaglerHeld !== held) { held.release = null; eaglerHeld = null; done(); }
        });
      }).catch(() => {
        // A browser that cannot use locks must not block play.
        if (eaglerHeld === held) { eaglerHeld = null; resolve(held); }
      });
    });
  }
  async function allowHeavyLaunch(game) {
    if (!isEaglerGame(game)) return true;
    const taken = await takeEaglerLock();
    if (taken === 'canceled') return null;              // a newer launch took over
    if (taken !== 'other') return taken;                // this tab holds the lock
    const proceed = await new Promise((resolve) => {
      const shown = confirmDialog(
        'Another Minecraft client is running',
        'A Minecraft client is open in another tab of Flash Games. Each client can hold 1 to 2 GB of memory, and two at once can run out of memory and close with "Aw, Snap!". Close the other tab first, or continue anyway.',
        () => resolve(true), true, () => resolve(false)
      );
      if (!shown) resolve(true); // no dialog available: never block a launch
    });
    return proceed ? { release: null } : null;          // "Continue anyway": this tab holds no lock
  }

  // Only the local offline builds were checked for self-reloads (none of them
  // reloads its own blob URL); remote catalogue clients keep their Blob.
  function canReleaseBlob(game) {
    return /(^|\/)offline\//i.test(String(game?.rawUrl || game?.url || ''));
  }
  // Once a local Minecraft client's frame has loaded, its Blob is dead weight
  // beside the running game: the client never reloads its own blob URL
  // (Restart goes through this app). The full single-file clients are 49–74 MB,
  // so let the Blob go and rebuild the page from the cached copy on Restart.
  function armBlobRelease(frame, url) {
    const onLoad = () => {
      frame.removeEventListener('load', onLoad);
      if (state.objectUrl !== url) return;      // replaced or closed meanwhile
      state.playerBlob = null;
      state.playerSrc = '';
      state.objectUrl = null;
      state.playerCanRebuild = true;
      try { URL.revokeObjectURL(url); } catch {}
      ghSync();
    };
    frame.addEventListener('load', onLoad);
  }

  // While a game is open, the site shell is not needed. Take it out of the
  // document (not just hide it) so the browser does not keep its layout, paint
  // or DOM work beside the game. Restore it when the player closes.
  let parkedShell = [];
  let parkedScroll = null;
  let parkedRoute = '';
  const PLAYER_SHELL_SELECTORS = ['header.topbar', '#app', 'nav.bottom-dock', '#dlDock'];
  function parkSiteShell() {
    if (parkedShell.length) return;
    parkedScroll = { x: window.scrollX || 0, y: window.scrollY || 0 };
    parkedRoute = state.route;
    for (const selector of PLAYER_SHELL_SELECTORS) {
      const node = document.querySelector(selector);
      if (!node?.parentNode) continue;
      const marker = document.createComment('flash-player-shell');
      node.parentNode.insertBefore(marker, node);
      node.remove();
      parkedShell.push({ node, marker });
    }
  }
  function restoreSiteShell() {
    if (!parkedShell.length) return;
    for (const { node, marker } of parkedShell) {
      if (marker.parentNode) marker.replaceWith(node);
      else if (!node.parentNode) document.body.appendChild(node);
    }
    parkedShell = [];
    const scroll = parkedScroll, route = parkedRoute;
    parkedScroll = null; parkedRoute = '';
    try { paintDownloads(); } catch {}
    if (!scroll || state.route !== route) return;
    try { window.scrollTo(scroll.x, scroll.y); } catch {}
    requestAnimationFrame(() => {
      if (state.route !== route || document.body.classList.contains('player-open')) return;
      try { window.scrollTo(scroll.x, scroll.y); } catch {}
    });
  }

  // Every prepared page runs from a blob URL, as it did before 5.5.3. The Blob
  // itself stays, because setting the same blob URL a second time does not
  // reload: Restart only needs a fresh URL for the same bytes. Minecraft
  // clients are the exception: their Blob is released after load.
  async function openPlayer(url, game, doc = '', prep = null) {
    const extras = await ensureExtras().catch(() => null);
    try { extras?.ensurePlayer?.(); } catch {}
    const frame = $('#gameFrame');
    const overlay = $('#playerOverlay');
    if (!frame || !overlay || (!url && !doc)) return;
    try { window.FlashBridge?.reset?.(); } catch {}
    // Same-origin free playback, minus any way out of the app: no popups,
    // no top-level navigation. Games keep scripts, storage, forms, modals.
    frame.setAttribute('allow', 'fullscreen; autoplay; gamepad; clipboard-read; clipboard-write; cross-origin-isolated');
    // A credentialless frame gets a temporary storage partition, so every
    // game setting and save written inside it vanished when the player
    // closed. The game page is same-origin; clear any mark left by an
    // earlier third-party frame before the new document loads.
    frame.removeAttribute('credentialless');
    if (game?.standalone) frame.removeAttribute('sandbox');
    else frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-pointer-lock');
    if (state.reloadTimer) { window.clearTimeout(state.reloadTimer); state.reloadTimer = 0; }
    if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
    state.playerBlob = null;
    state.playerSrc = '';
    state.playerCanRebuild = false;
    state.playerPrep = prep || null;
    state.playerReloadSeq += 1;              // cancel any restart still preparing
    rememberPlay(game);
    markPlayerLive(game);
    state.playerGame = game || null;
    // A prepared page loads as a blob, which keeps this origin and its local
    // storage. The full 1.21 / 26.2 / 26.3 clients are 49–74 MB; a blob holds
    // them. state.playerBlob keeps the bytes for the next Restart.
    state.playerUrl = url || game?.rawUrl || game?.url || '';
    const eagler = isEaglerGame(game);
    let loadUrl = url || '';
    if (doc) {
      // Keep the Blob, not the page text: a restart only needs a new URL.
      // A worker-prepared page arrives as a Blob already, so its bytes are
      // never decoded to a string on the main thread.
      state.playerBlob = doc instanceof Blob ? doc : new Blob([doc], { type: 'text/html' });
      loadUrl = URL.createObjectURL(state.playerBlob);
      state.objectUrl = loadUrl;
      state.playerSrc = loadUrl;
      if (eagler && canReleaseBlob(game)) armBlobRelease(frame, loadUrl);
    } else if (loadUrl.startsWith('blob:')) {
      state.objectUrl = loadUrl;
      state.playerSrc = loadUrl;
    } else {
      state.playerSrc = loadUrl;
    }
    document.body.classList.toggle('eagler-playing', eagler);
    ghBeginGame(game, state.playerUrl);
    frame.removeAttribute('srcdoc');
    if (state.playerSrc) frame.src = state.playerSrc;
    else frame.removeAttribute('src');
    frame.setAttribute('data-last-src', state.playerUrl);
    ghEnsure();
    ghSync();
    overlay.hidden = false;
    document.body.classList.add('player-open');
    parkSiteShell();
    window.FlashSocialOverlay?.sync?.();
    focusPlayerFrame();
    requestAnimationFrame(focusPlayerFrame);
    watchLiveAccess(state.user);
    checkLiveAccess();
    state.stats.played += 1;
    state.gameStartedAt = Date.now();
    saveStats();
    refreshIcons(overlay);
  }

  // Restart and Game DevTools reload the game page, not the source file.
  // A prepared page runs from a blob URL, and setting that same URL again does
  // nothing. Make a new URL for the saved Blob and load that instead.
  function reloadPlayer() {
    const frame = document.getElementById('gameFrame');
    if (!frame || !state.playerGame) return false;
    // A full client (49–74 MB) parses for a long time, so a restart would look
    // dead without feedback. The frame's load event hides this loader again.
    const loader = frame.closest('.player-shell')?.querySelector('[data-game-loader]');
    if (state.playerBlob) {
      let next = '';
      try { next = URL.createObjectURL(state.playerBlob); } catch {}
      if (!next) {
        if (loader) loader.hidden = true;
        return false;
      }
      if (loader) loader.hidden = false;
      const old = state.objectUrl;
      state.objectUrl = next;
      state.playerSrc = next;
      frame.removeAttribute('srcdoc');
      frame.removeAttribute('src');
      frame.src = next;
      if (old && old !== next) { try { URL.revokeObjectURL(old); } catch {} }
      // Restart before the first load finished: arm the release for this URL.
      if (isEaglerGame(state.playerGame) && canReleaseBlob(state.playerGame)) armBlobRelease(frame, next);
      return true;
    }
    if (state.playerCanRebuild && state.playerGame) {
      // The loaded client gave back its Blob. Build a fresh page from the
      // cached copy with the same launch options (server, relay), then swap it in.
      const game = state.playerGame;
      const seq = ++state.playerReloadSeq;
      const src = state.playerUrl || game.rawUrl || game.url || '';
      if (loader) loader.hidden = false;
      (async () => {
        let blob = null, next = '';
        try {
          const prepared = await FlashGamesStore.prepareBlob({ ...game, seVersion: state.playerSeVersion || undefined }, state.playerPrep || undefined);
          if (prepared) {
            blob = prepared;
            next = URL.createObjectURL(blob);
          } else {
            const cached = src ? await FlashGamesStore.getCachedGame(src).catch(() => null) : null;
            const doc = await FlashGamesStore.prepare(cached || game, state.playerPrep || undefined);
            const freshSe = FlashGamesStore.seVersionFor(src);
            if (freshSe) state.playerSeVersion = freshSe;
            blob = new Blob([doc], { type: 'text/html' });
            next = URL.createObjectURL(blob);
          }
        } catch (error) {
          if (seq === state.playerReloadSeq) {
            if (loader) loader.hidden = true;
            toast('Restart failed', error?.message || 'The game could not be reloaded from the cache.', 'error');
          }
          return;
        }
        if (seq !== state.playerReloadSeq || state.playerGame !== game || !document.body.classList.contains('player-open')) {
          try { URL.revokeObjectURL(next); } catch {}
          if (loader) loader.hidden = true;
          return;
        }
        const old = state.objectUrl;
        state.playerBlob = blob;
        state.playerSrc = next;
        state.objectUrl = next;
        state.playerCanRebuild = false;
        armBlobRelease(frame, next);
        frame.removeAttribute('srcdoc');
        frame.removeAttribute('src');
        frame.src = next;
        if (old && old !== next) { try { URL.revokeObjectURL(old); } catch {} }
      })();
      return true;
    }
    if (state.playerSrc) {
      // A plain URL needs two steps: setting the same address is no reload.
      // about:blank fires load at once, so reveal the loader just before the
      // real page starts. Keep the timer so closing the player cancels it.
      const src = state.playerSrc;
      frame.removeAttribute('srcdoc');
      frame.src = 'about:blank';
      state.reloadTimer = window.setTimeout(() => {
        state.reloadTimer = 0;
        if (loader) loader.hidden = false;
        frame.src = src;
      }, 60);
      return true;
    }
    return false;
  }
  window.FlashPlayerReload = reloadPlayer;

  // Online (Lumin) games are NEVER streamed directly. They are downloaded
  // through the install pipeline, cached locally, and played from the
  // cached copy. If caching fails, the player sees an error — no fallback
  // to remote playback, no offline-catalogue substitution.
  async function playOnlineGame(game) {
    if (!game) return;
    toast('Preparing online game', `Caching ${game.name} for local playback…`);
    try {
      await ensureOnlineGames();
      const cached = await FlashGamesStore.getCachedGame(game.id)
        .catch(() => null)
        || await FlashGamesStore.getCachedGame(`online-${game.luminId}`).catch(() => null);
      if (cached?.html) {
        await openPlayer(cached.rawUrl || game.rawUrl || game.url || '', game, await FlashGamesStore.prepare(cached));
        return;
      }
      const value = await window.Lumin.getGameUrl(game.luminId);
      const remote = typeof value === 'string' ? value : value?.url;
      if (!remote) throw new Error('The provider did not return a playable file.');
      await trackDownload(game, (progress) => FlashGamesStore.install({ ...game, url: remote, rawUrl: remote }, progress));
      state.stats.installs += 1;
      saveStats();
      await loadInstalled();
      const stored = await FlashGamesStore.getCachedGame(game.id).catch(() => null)
        || await FlashGamesStore.getCachedGame(`online-${game.luminId}`).catch(() => null)
        || { ...game, rawUrl: remote, url: remote };
      await openPlayer(stored.rawUrl || game.rawUrl || game.url || '', game, await FlashGamesStore.prepare(stored));
    } catch (error) {
      toast('Could not play online game', error.message || 'The game could not be cached for local playback.', 'error');
    }
  }

  // The shell is cross-origin isolated (Bedrock's pack needs shared memory),
  // so a cross-origin frame must be marked credentialless or the browser
  // refuses to load it. The auth iframe and any third-party embed get the
  // attribute as they load; same-origin frames keep their cookies and storage.
  function egCredentiallessFrames() {
    const mark = (frame) => {
      try {
        if (!frame) return;
        const src = frame.getAttribute('src') || '';
        if (!src) return;
        const url = new URL(src, document.baseURI);
        // Blob and data documents inherit this origin, and their URL.origin
        // can read as "null", so never call them third-party. The player
        // frame is a same-origin blob and must keep local storage.
        const local = ['blob:', 'data:', 'about:'].includes(url.protocol)
          || url.origin === location.origin;
        if (local) { frame.removeAttribute('credentialless'); return; }
        if (!frame.hasAttribute('credentialless')) frame.setAttribute('credentialless', '');
      } catch {}
    };
    try {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
      if (descriptor && descriptor.set) {
        Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
          configurable: true,
          enumerable: true,
          get: descriptor.get,
          set(value) {
            descriptor.set.call(this, value);
            mark(this);
          }
        });
      }
    } catch {}
    const scan = (root) => {
      if (!root || !root.querySelectorAll) return;
      root.querySelectorAll('iframe[src]').forEach(mark);
    };
    scan(document);
    try {
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!node || node.nodeType !== 1) continue;
            if (node.tagName === 'IFRAME') mark(node);
            else scan(node);
          }
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    } catch {}
  }

  // The one supported way to fill an about:blank window: take its document,
  // replace documentElement.innerHTML (never document.write/open, which hands
  // the blank document this page's URL), then swap inert scripts for live ones
  // in source order. The opener link is cut before any build script runs.
  function egBlankDocument(win) {
    try {
      if (win && win.document && win.document.documentElement) return win.document;
    } catch {}
    return null;
  }
  // A real window, not a tab: popup=1 plus a size asks for a window, and a
  // fresh name every launch keeps it from retargeting the window that already
  // owns a name (which is what turns the popup back into a tab).
  function egBlankWindow() {
    const spawn = nativeWindowOpen || window.open.bind(window);
    const availW = Math.max(480, Number(screen && screen.availWidth) || 1280);
    const availH = Math.max(360, Number(screen && screen.availHeight) || 800);
    const W = Math.min(availW, 1360, Math.max(720, Math.round(availW * 0.92)));
    const H = Math.min(availH, 900, Math.max(540, Math.round(availH * 0.92)));
    const left = Math.max(0, Math.round((availW - W) / 2));
    const top = Math.max(0, Math.round((availH - H) / 2));
    const features = 'popup=1,width=' + W + ',height=' + H + ',left=' + left + ',top=' + top +
      ',menubar=no,toolbar=no,location=no,status=no,scrollbars=no,resizable=yes';
    const name = 'fggame_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    let win = null;
    try { win = spawn('about:blank', name, features); } catch {}
    return win;
  }
  // The window is titled by about:blank and nothing else: the build's <title>
  // and favicon links are dropped, and later title writes are ignored, so the
  // window never carries the game's name or its icon.
  function egBlankUntitled(win, doc) {
    try {
      Object.defineProperty(win.Document.prototype, 'title', {
        configurable: true,
        get() { return ''; },
        set() {}
      });
    } catch {}
    const clean = (root) => {
      if (!root || !root.querySelectorAll) return;
      root.querySelectorAll('title, link[rel*="icon"]').forEach((node) => node.remove());
    };
    clean(doc);
    try {
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!node || node.nodeType !== 1) continue;
            if (node.tagName === 'TITLE') { node.remove(); continue; }
            if (node.tagName === 'LINK' && /icon/i.test(node.getAttribute('rel') || '')) { node.remove(); continue; }
            clean(node);
          }
        }
      }).observe(doc.documentElement, { childList: true, subtree: true });
    } catch {}
    try { doc.title = ''; } catch {}
  }
  async function egBlankFill(win, html) {
    let doc = null;
    for (let i = 0; i < 40 && !doc; i += 1) {
      doc = egBlankDocument(win);
      if (!doc) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!doc || !html) return false;
    try { win.opener = null; } catch {}
    const parsed = new DOMParser().parseFromString(String(html), 'text/html');
    // No title and no favicon: the window shows the build, not the site.
    parsed.querySelectorAll('title, link[rel*="icon"]').forEach((node) => node.remove());
    for (const attr of parsed.documentElement.attributes) {
      try { doc.documentElement.setAttribute(attr.name, attr.value); } catch {}
    }
    doc.documentElement.innerHTML = parsed.documentElement.innerHTML;
    egBlankUntitled(win, doc);
    for (const source of [...doc.querySelectorAll('script')]) {
      if (!source.parentNode) continue;
      const live = doc.createElement('script');
      for (const attr of source.attributes) live.setAttribute(attr.name, attr.value);
      live.textContent = source.textContent;
      source.replaceWith(live);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    try { doc.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true })); } catch {}
    // A blank window has already fired load before the document was written,
    // so a build that waits for load before booting would wait forever.
    const fireLoad = () => { try { win.dispatchEvent(new Event('load')); } catch {} };
    fireLoad();
    setTimeout(fireLoad, 250);
    setTimeout(fireLoad, 1000);
    try { win.focus(); } catch {}
    return true;
  }

  // Bedrock needs shared memory (cross-origin isolation), which only a
  // worker-controlled page has. The worker installs after the first load, so
  // reload once when Bedrock is launched instead of slowing every first visit.
  const ISOLATED_LAUNCH_KEY = 'flashgames.isolated.launch';
  const ISOLATED_TRIES_KEY = 'flashgames.isolated.tries';
  function needsIsolation(game) {
    return !!game && (game.standalone === true || game.id === 'bedrock' || game.id === 'eagler-bedrock');
  }
  async function reloadForIsolation(game, options = {}) {
    if (window.__CLOAKED__ || !('serviceWorker' in navigator)) return false;
    let tries = 0;
    try { tries = Number(sessionStorage.getItem(ISOLATED_TRIES_KEY) || 0); } catch {}
    if (tries >= 1) return false;
    const go = () => {
      try {
        sessionStorage.setItem(ISOLATED_LAUNCH_KEY, JSON.stringify({
          id: String(game.id || ''),
          runtime: options.runtime === 'window' ? 'window' : '',
          at: Date.now()
        }));
        sessionStorage.setItem(ISOLATED_TRIES_KEY, '1');
      } catch {}
      location.reload();
    };
    if (navigator.serviceWorker.controller) { go(); return true; }
    let registration;
    try {
      registration = await Promise.race([
        window.__swReg,
        new Promise((resolve) => setTimeout(() => resolve(undefined), 10000))
      ]);
    } catch { registration = null; }
    if (window.crossOriginIsolated) return false;
    if (navigator.serviceWorker.controller) { go(); return true; }
    // A first worker install can take several seconds on a slow connection.
    // Wait for it to activate and claim this page before reloading into it.
    if (!registration) return false;
    toast('Preparing Bedrock', 'Reloading once to turn on shared memory for Bedrock…');
    await new Promise((resolve) => {
      if (navigator.serviceWorker.controller) { resolve(); return; }
      let done = false;
      const finish = () => {
        if (done) return; done = true;
        clearTimeout(timer); clearInterval(poll);
        navigator.serviceWorker.removeEventListener('controllerchange', finish);
        resolve();
      };
      const timer = setTimeout(finish, 15000);
      const poll = setInterval(() => { if (navigator.serviceWorker.controller) finish(); }, 200);
      navigator.serviceWorker.addEventListener('controllerchange', finish);
    });
    if (window.crossOriginIsolated) return false;
    if (navigator.serviceWorker.controller) { go(); return true; }
    return false;
  }
  function takeIsolatedLaunch() {
    let pending = null;
    try {
      pending = JSON.parse(sessionStorage.getItem(ISOLATED_LAUNCH_KEY) || 'null');
      sessionStorage.removeItem(ISOLATED_LAUNCH_KEY);
      if (window.crossOriginIsolated) sessionStorage.removeItem(ISOLATED_TRIES_KEY);
    } catch {}
    if (!pending || !pending.id) return null;
    if (!(pending.at > 1e12 && Date.now() - pending.at < 30000)) return null;
    return pending;
  }
  function resumeIsolatedLaunch(pending) {
    if (!pending?.id) return;
    const id = String(pending.id);
    const launch = () => {
      const game = state.eaglerClients.find((g) => String(g.id) === id || String(g.id) === `eagler-${id}`);
      if (game) playGame(game, { runtime: pending.runtime === 'window' ? 'window' : '' });
    };
    if (state.eaglerClients.length) setTimeout(launch, 120);
    else ensureEaglerClients().then(launch).catch(() => {});
  }

  /* ---------- Speed Edition mods: built-in 26.2 Fabric modpacks ---------- */

  const SE_MODPACKS_KEY = 'flashgames.se.modpacks.v1';
  const SE_RUNTIMES = {
    chromium: {
      id: 'eagler-chromium-26-2',
      short: 'Chromium 26.2',
      title: 'Chromium Client 26.2'
    },
    'fabric-se': {
      short: '26.2 SE',
      title: '26.2 SE'
    }
  };
  // Only mods that really exist inside one of our two 26.2 Fabric builds are
  // listed. Anything else cannot run on this page, so it is not offered.
  const SE_MOD_CATALOG = [
    { id: 'modmenu', slug: 'modmenu', title: 'Mod Menu', by: 'Prospector, LambdAurora', desc: 'Open the in-game list of mods and their settings.', cat: 'Utility', runtimes: ['fabric-se', 'chromium'], rec: true },
    { id: 'fabric-api', slug: 'fabric-api', title: 'Fabric API', by: 'FabricMC', desc: 'Core library that most Fabric mods need.', cat: 'Library', runtimes: ['fabric-se', 'chromium'], rec: false },
    { id: 'appleskin', slug: 'appleskin', title: 'AppleSkin', by: 'squeek502', desc: 'Shows hunger, saturation and food values.', cat: 'HUD', runtimes: ['fabric-se', 'chromium'], rec: true },
    { id: 'gamma-utils', slug: 'gamma-utils', title: 'Gamma Utils', by: 'Sjouwer', desc: 'Fullbright and night vision toggles. Press G to light up the dark.', cat: 'Visuals', runtimes: ['fabric-se', 'chromium'], rec: true },
    { id: 'ukus-armor-hud', slug: 'ukus-armor-hud', title: "Uku's Armor HUD", by: 'uku', desc: 'Shows your armor next to the hotbar, with durability.', cat: 'HUD', runtimes: ['fabric-se', 'chromium'], rec: false },
    { id: 'fps-display', slug: 'fps-display', title: 'FPS Display', by: 'HoneyBerries', desc: 'Your FPS in the corner, coloured by how smooth the game is running.', cat: 'HUD', runtimes: ['fabric-se', 'chromium'], rec: true },
    { id: 'tnt-timer', slug: 'tnt-timer', title: 'TNT Timer', by: 'o-Peepo', desc: 'Adds a timer above TNT that shows the time until it explodes.', cat: 'HUD', runtimes: ['fabric-se', 'chromium'], rec: false },
    { id: 'sodium', slug: 'sodium', title: 'Sodium', by: 'Chromium', desc: "Chromium's built-in Sodium-style video settings, built for the browser. With Iris, the Sodium renderer is used. Not the desktop Sodium JAR.", cat: 'Performance', runtimes: ['chromium'], rec: true },
    { id: 'iris', slug: 'iris', title: 'Iris Shaders', by: 'IrisShaders', desc: 'Load shader packs like Complementary. Needs Sodium. Heavy: about 2-3x lower FPS.', cat: 'Visuals', runtimes: ['chromium'], rec: true },
    { id: 'litematica', slug: 'litematica', title: 'Litematica', by: 'masa', desc: 'Load schematics as a ghost build and place them block by block, with material lists and Easy Place.', cat: 'Building', runtimes: ['chromium'], rec: true },
    { id: 'simple-voice-chat', slug: 'simple-voice-chat', title: 'Simple Voice Chat', by: 'henkelmax', desc: 'Proximity voice chat on servers that have Simple Voice Chat.', cat: 'Utility', runtimes: ['chromium'], rec: false },
    { id: 'chromium-map', slug: '', title: 'Chromium Map', by: 'maz_35', desc: 'World map and minimap made for Chromium Client. M opens the map, N shows the minimap.', cat: 'Utility', runtimes: ['chromium'], rec: true },
    { id: 'zoomx-smooth', slug: '', title: 'ZoomX Smooth', by: 'spunkyinsaan', desc: 'Smooth zoom. Press Z to zoom.', cat: 'Utility', runtimes: ['chromium'], rec: false },
    { id: 'bactromod', slug: '', title: 'BactroMod', by: 'Bactrosaurus', desc: 'Fullbright, low fire and shield, no pumpkin blur, fog toggles and item scaling.', cat: 'Visuals', runtimes: ['chromium'], rec: false },
    { id: 'combat-hitboxes', slug: '', title: 'Combat Hitboxes', by: 'sootysplash', desc: 'Hitbox rendering for timing hits and reach.', cat: 'PvP', runtimes: ['chromium'], rec: false },
    { id: 'keycps', slug: '', title: 'KeyCPS', by: 'Lucas', desc: 'A clean keystrokes and CPS overlay: WASD, jump, sneak, sprint and mouse buttons.', cat: 'PvP', runtimes: ['chromium'], rec: false },
    { id: 'betterf3', slug: '', title: 'BetterF3', by: 'cominixo, TreyRuffy', desc: 'A cleaner, customizable F3 debug screen.', cat: 'Utility', runtimes: ['chromium'], rec: false },
    { id: 'inventoryhud', slug: '', title: 'Inventory HUD+', by: 'DmitryLovin', desc: 'Shows your inventory, armor and potion effects on the HUD.', cat: 'HUD', runtimes: ['chromium'], rec: false },
    { id: 'shulkerboxtooltip', slug: '', title: 'Shulker Box Tooltip', by: 'MisterPeModder', desc: 'Preview shulker box and bundle contents in tooltips.', cat: 'Utility', runtimes: ['chromium'], rec: false },
    { id: 'freelook', slug: '', title: 'Freelook', by: 'Celibistrial', desc: 'Hold a key to look around without changing the way you are moving.', cat: 'Utility', runtimes: ['chromium'], rec: false },
    { id: 'mousetweaks', slug: '', title: 'Mouse Tweaks', by: 'YaLTeR', desc: 'Extra mouse actions for moving items in inventory screens.', cat: 'Utility', runtimes: ['chromium'], rec: false },
    { id: 'logical-zoom', slug: '', title: 'Logical Zoom', by: 'LogicalGeekBoy', desc: 'Hold a key to zoom. Built into 26.2 SE.', cat: 'Utility', runtimes: ['fabric-se'], rec: false },
    { id: 'autogg', slug: '', title: 'AutoGG', by: '', desc: 'Writes GG in chat automatically after a game. Built into 26.2 SE.', cat: 'Utility', runtimes: ['fabric-se'], rec: false },
    { id: 'clear-fog', slug: '', title: 'Clear Fog', by: '', desc: 'Removes distance fog. Built into 26.2 SE.', cat: 'Visuals', runtimes: ['fabric-se'], rec: false },
    { id: 'block-outline', slug: '', title: 'Block Outline Customizer', by: '', desc: 'Customize block outlines with colours, styles and presets. Built into 26.2 SE.', cat: 'Visuals', runtimes: ['fabric-se'], rec: false },
    { id: 'cps-plus', slug: '', title: 'CPS Plus', by: '', desc: 'Shows clicks per second on screen. Built into 26.2 SE.', cat: 'HUD', runtimes: ['fabric-se'], rec: false },
    { id: 'clean-keystrokes', slug: '', title: 'Clean Keystrokes', by: '', desc: 'Displays your keystrokes and mouse movement on screen. Built into 26.2 SE.', cat: 'HUD', runtimes: ['fabric-se'], rec: false }
  ];
  const seNormKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const SE_CATALOG_BY_ID = new Map(SE_MOD_CATALOG.map((item) => [item.id, item]));
  const SE_CATALOG_BY_SLUG = new Map();
  const SE_CATALOG_BY_TITLE = new Map();
  for (const item of SE_MOD_CATALOG) {
    if (item.slug) SE_CATALOG_BY_SLUG.set(seNormKey(item.slug), item);
    SE_CATALOG_BY_TITLE.set(seNormKey(item.title), item);
  }
  let seModState = null;
  let seModWired = false;
  let seModLaunchBusy = false;
  let seFabricClient = null;

  function seKnownMod(mod) {
    const id = String(mod?.id || '');
    return (id && SE_CATALOG_BY_ID.get(id))
      || (mod?.slug && SE_CATALOG_BY_SLUG.get(seNormKey(mod.slug)))
      || SE_CATALOG_BY_TITLE.get(seNormKey(mod?.title || ''))
      || null;
  }
  function cleanSeMod(mod) {
    // Runtime support is owned by the catalog, never trusted from storage.
    const known = seKnownMod(mod);
    if (!known) return null;
    return {
      id: known.id,
      slug: known.slug || '',
      title: known.title,
      by: known.by || '',
      desc: known.desc || '',
      icon: '',
      cat: known.cat || '',
      runtimes: known.runtimes.slice()
    };
  }
  function seModLabel(mod) {
    const runtimes = mod?.runtimes || [];
    const chromium = runtimes.includes('chromium');
    const fabric = runtimes.includes('fabric-se');
    if (chromium && fabric) return 'Runs in both 26.2 builds';
    if (chromium) return 'Chromium 26.2';
    if (fabric) return '26.2 SE';
    return 'Unavailable';
  }
  function loadSeModpacks() {
    try {
      const raw = JSON.parse(localStorage.getItem(SE_MODPACKS_KEY) || '[]');
      if (!Array.isArray(raw)) return [];
      return raw.filter((p) => p && typeof p === 'object' && p.id && Array.isArray(p.mods)).slice(0, 50).map((p) => {
        const mods = Array.from(new Map(p.mods.map(cleanSeMod).filter(Boolean).map((m) => [m.id, m])).values());
        return {
          id: String(p.id),
          name: String(p.name || 'My modpack').slice(0, 40),
          mods,
          createdAt: Number(p.createdAt) || Date.now(),
          updatedAt: Number(p.updatedAt) || Date.now(),
          playedAt: Number(p.playedAt) || 0
        };
      }).filter((p) => p.mods.length);
    } catch { return []; }
  }
  function saveSeModpacks(list) {
    try { localStorage.setItem(SE_MODPACKS_KEY, JSON.stringify(list.slice(0, 50))); } catch {}
  }
  function sePacksSorted(packs) {
    return [...packs].sort((a, b) => (b.playedAt || 0) - (a.playedAt || 0) || (b.updatedAt || 0) - (a.updatedAt || 0) || a.name.localeCompare(b.name));
  }
  function seRuntimeForMods(mods) {
    const list = Array.isArray(mods) ? mods : [];
    if (!list.length) return { runtime: '', reason: 'empty', live: [], fabOnly: [], chrOnly: [] };
    const allFabric = list.every((m) => (m.runtimes || []).includes('fabric-se'));
    const allChromium = list.every((m) => (m.runtimes || []).includes('chromium'));
    if (allFabric) return { runtime: 'fabric-se', reason: '', live: [], fabOnly: [], chrOnly: [] };
    if (allChromium) return { runtime: 'chromium', reason: '', live: [], fabOnly: [], chrOnly: [] };
    const live = list.filter((m) => !(m.runtimes || []).some((r) => r === 'fabric-se' || r === 'chromium'));
    const fabOnly = list.filter((m) => (m.runtimes || []).includes('fabric-se') && !(m.runtimes || []).includes('chromium'));
    const chrOnly = list.filter((m) => (m.runtimes || []).includes('chromium') && !(m.runtimes || []).includes('fabric-se'));
    return { runtime: '', reason: live.length ? 'live' : 'mixed', live, fabOnly, chrOnly };
  }
  function seClientVersion(game) {
    if (!game) return '';
    const explicit = String(game.version || '').trim();
    if (explicit) return explicit;
    try { const value = egRecordVersion(game); if (value) return String(value); } catch {}
    const match = `${game.id || ''} ${game.rawUrl || game.url || ''}`.match(/\b(1\.\d+(?:\.\d+)?|26\.\d+)\b/);
    return match ? match[1] : '';
  }
  function seHasFabricFor(game) {
    if (!game) return true;
    const version = seClientVersion(game);
    if (version) return /^26\.2(?:\D|$)/.test(version);
    return /26-2|26\.2/.test(`${game.id || ''} ${game.rawUrl || game.url || ''}`);
  }
  function isSeClientGame(game) {
    if (!game || game.standalone === true || game.zone === 'LUMIN') return false;
    if (!isEaglerGame(game)) return false;
    return egSe(game);
  }
  // Only the 26.2 SE entry opens the mod flow: it is the only SE version with
  // a Fabric-enabled build on this site. Other SE versions launch as chosen.
  function seModsAvailableFor(game) {
    return isSeClientGame(game) && seHasFabricFor(game);
  }
  // The Fabric-enabled 26.2 client runs behind the 26.2 SE card. It is never
  // shown as its own card, saved game, recent item or search result.
  function isHiddenEaglerRuntime(game) {
    if (!game) return false;
    const id = String(game.id || '');
    const url = String(game.rawUrl || game.url || game.file || '');
    return id === 'eagler-26-2-fabric' || id === 'local-26-2-fabric-fast' || /26\.2-fabric-fast\.html/i.test(url);
  }
  function seFabricRuntimeClient() {
    if (seFabricClient) return seFabricClient;
    const raw = {
      id: '26.2-fabric',
      name: '26.2 SE mods',
      version: '26.2',
      file: './offline/26.2-fabric-fast.html',
      image: './offline/official/versions/mc-26.2.jpg',
      description: '26.2 SE with Fabric mods built in.',
      tags: ['WASM', '26.2', 'Fabric', 'Mods', 'Mod Menu', 'Speed Edition'],
      featured: true,
      se: true,
      group: 'group-26-2',
      groupName: '26.2'
    };
    try { seFabricClient = window.FlashEagler?.normalize?.(raw) || null; } catch {}
    if (!seFabricClient) {
      const url = absAsset(raw.file);
      seFabricClient = { ...raw, rawUrl: url, url, zone: 'EAGLERCRAFT', category: 'Eaglercraft', source: 'Eaglercraft', standalone: false };
    }
    return seFabricClient;
  }
  async function egResolveClient(id) {
    let list = state.eaglerClients.length ? state.eaglerClients : (await ensureEaglerClients().catch(() => []));
    const match = (item) => item && (item.id === id || item.id === `eagler-${String(id).replace(/^eagler-/, '')}`);
    let hit = list.find(match);
    if (!hit) {
      const defaults = window.FlashEagler?.defaults?.() || [];
      hit = defaults.find(match);
      if (hit) state.eaglerClients = [...list, hit];
    }
    return hit || null;
  }
  async function ensureGameCached(game) {
    // Cached files are keyed by URL, not by the Eaglercraft client id, so
    // id-only lookups re-downloaded a client that was already installed.
    const source = game.rawUrl || game.url || '';
    const absSource = source ? absAsset(source) : '';
    const findRecord = () => state.installed.find((g) =>
      (absSource && absAsset(g.rawUrl || g.url) === absSource) || String(g.id) === String(game.id)) || null;
    let cachedRecord = findRecord();
    // Existence check only: never read the 50-100 MB page on the main thread
    // just to find out whether it is installed.
    let cachedOk = cachedRecord
      ? await FlashGamesStore.hasCached(cachedRecord.rawUrl || cachedRecord.url || source).catch(() => false)
      : (source ? await FlashGamesStore.hasCached(source).catch(() => false) : false);
    if (!cachedOk && game.id) cachedOk = await FlashGamesStore.hasCached(game.id).catch(() => false);
    if (!cachedOk) {
      if (!window.FlashGamesStore) throw new Error('Local cache is not ready yet.');
      toast('Preparing game', `Downloading ${game.name} for local playback…`);
      await trackDownload(game, (progress) => FlashGamesStore.install(game, progress));
      state.stats.installs += 1;
      saveStats();
      await loadInstalled();
      rerenderRoute();
      cachedRecord = findRecord();
    }
    return cachedRecord;
  }
  async function openSeModLaunch(game, options) {
    if (seModLaunchBusy) return;
    seModLaunchBusy = true;
    try {
      await ensureGameCached(game);
    } catch (error) {
      toast('Could not open game', error?.message || 'The game could not be downloaded.', 'error');
      return;
    } finally { seModLaunchBusy = false; }
    const opened = openSeModsModal({ game, options });
    if (!opened) playGame(game, { ...options, skipModFlow: true });
  }

  function openSeModsModal({ game = null, options = {} } = {}) {
    const backdrop = $('#seModsBackdrop');
    if (!backdrop) return false;
    seModState = {
      game, options: { ...options }, view: 'prompt', packId: '', pack: null,
      packs: loadSeModpacks(), query: '', armedDelete: ''
    };
    backdrop.hidden = false;
    wireSeModsModal();
    renderSeModsModal();
    setTimeout(() => { try { $('#seModsCard')?.focus(); } catch {} }, 30);
    return true;
  }
  function seNextPackName() {
    const names = new Set(loadSeModpacks().map((p) => p.name));
    if (!names.has('My modpack')) return 'My modpack';
    for (let i = 2; i < 100; i++) if (!names.has(`My modpack ${i}`)) return `My modpack ${i}`;
    return 'My modpack';
  }
  function seStartEditingPack(pack) {
    const st = seModState;
    if (!st) return;
    if (pack) {
      const mods = pack.mods.map(cleanSeMod).filter(Boolean);
      st.packId = pack.id;
      st.pack = { name: pack.name, mods };
    } else {
      st.packId = '';
      st.pack = { name: seNextPackName(), mods: [] };
    }
    st.view = 'editor';
    st.query = '';
    st.armedDelete = '';
  }
  function seCloseModal() {
    const backdrop = $('#seModsBackdrop');
    if (backdrop) backdrop.hidden = true;
    const card = $('#seModsCard');
    if (card) card.innerHTML = '';
    seModState = null;
  }
  function seBackToPrompt() {
    const st = seModState;
    if (!st) return;
    st.view = 'prompt';
    st.pack = null;
    st.packId = '';
    st.query = '';
    st.packs = loadSeModpacks();
    st.armedDelete = '';
    renderSeModsModal();
  }
  function seOpenEditorForPack(id) {
    const st = seModState;
    if (!st) return;
    const pack = loadSeModpacks().find((p) => p.id === id);
    if (!pack) { st.packs = loadSeModpacks(); renderSeModsModal(); return; }
    st.packs = loadSeModpacks();
    seStartEditingPack(pack);
    renderSeModsModal();
  }
  function sePromptHtml() {
    const st = seModState;
    const game = st.game;
    const packs = sePacksSorted(st.packs);
    const packRows = packs.length ? packs.map((pack) => {
      const rt = seRuntimeForMods(pack.mods);
      const label = rt.runtime ? SE_RUNTIMES[rt.runtime].short : 'Needs fixing';
      const armed = st.armedDelete === pack.id;
      return `<div class="sem-pack">` +
        `<div class="sem-pack-main"><strong>${esc(pack.name)}</strong><small>${pack.mods.length} mod${pack.mods.length === 1 ? '' : 's'} · ${esc(label)}</small></div>` +
        `<div class="sem-pack-actions">` +
        `<button class="btn sm" type="button" data-sem-pack-edit="${esc(pack.id)}">Edit</button>` +
        `<button class="btn sm primary" type="button" data-sem-pack-play="${esc(pack.id)}" ${rt.runtime ? '' : 'disabled title="Open this pack to fix its mods"'}>${icon('play')} Play</button>` +
        `<button class="btn sm${armed ? ' se-danger' : ''}" type="button" data-sem-pack-delete="${esc(pack.id)}">${armed ? 'Confirm delete' : 'Delete'}</button>` +
        `</div></div>`;
    }).join('') : `<p class="sem-empty sem-empty-sm">No saved modpacks yet. Pick mods to make one.</p>`;
    return `<div class="sem-head">` +
      `<div><p class="sem-kicker">Before you launch</p><h2 id="seModsTitle">${game ? esc(game.name) : '26.2 SE'}</h2></div>` +
      `<button class="icon-btn" type="button" data-sem-close aria-label="Close">${icon('x')}</button>` +
      `</div>` +
      `<p class="sem-lead">Do you want mods in this client? Pick mods or a saved modpack, or play the normal SE client without mods.</p>` +
      `<div class="sem-choice-grid">` +
      `<button class="sem-choice" type="button" data-sem-normal>` +
      `<span class="sem-choice-ic">${icon('play')}</span>` +
      `<span><strong>No mods — play normal SE</strong><small>Starts ${esc(game?.name || '26.2 SE')} as it is.</small></span>` +
      `</button>` +
      `<button class="sem-choice is-mods" type="button" data-sem-choose>` +
      `<span class="sem-choice-ic">${icon('package')}</span>` +
      `<span><strong>Choose mods</strong><small>Pick mods for 26.2 and launch with them.</small></span>` +
      `</button>` +
      `</div>` +
      `<div class="sem-packs"><div class="sem-packs-head"><span>Your modpacks</span><span class="sem-count">${packs.length}</span></div>${packRows}</div>` +
      `<p class="sem-foot-note">Modpacks run in 26.2 with your chosen mods. No mods starts your normal 26.2 SE client.</p>`;
  }
  function seVisibleCatalog() {
    const st = seModState;
    const q = st.query.trim().toLowerCase();
    const list = SE_MOD_CATALOG.filter((m) => !q || `${m.title} ${m.desc} ${m.cat} ${m.by}`.toLowerCase().includes(q));
    return list.slice().sort((a, b) => (b.rec ? 1 : 0) - (a.rec ? 1 : 0) || a.title.localeCompare(b.title));
  }
  function seTileHtml(item) {
    const st = seModState;
    const added = st.pack.mods.some((m) => m.id === item.id);
    const initial = esc(String(item.title || '?').trim().slice(0, 1).toUpperCase() || '?');
    const tip = `${item.title}${item.by ? ` — ${item.by}` : ''}: ${item.desc || ''} (${seModLabel(item)})`;
    const both = item.runtimes.includes('chromium') && item.runtimes.includes('fabric-se');
    const tag = both ? '' : item.runtimes.includes('chromium') ? 'Chromium' : '26.2 SE';
    return `<button class="sem-tile${added ? ' is-selected' : ''}" type="button" role="checkbox" aria-checked="${added}" data-sem-toggle="${esc(item.id)}" title="${esc(tip)}">` +
      `<span class="sem-tile-check" aria-hidden="true">${icon('check')}</span>` +
      (tag ? `<span class="sem-tile-tag" aria-hidden="true">${tag}</span>` : '') +
      `<span class="sem-tile-icon" aria-hidden="true">${initial}</span>` +
      `<span class="sem-tile-name">${esc(item.title)}</span>` +
      `</button>`;
  }
  function seResultsHtml() {
    const st = seModState;
    const list = seVisibleCatalog();
    if (!list.length) return `<p class="sem-empty sem-empty-sm">Nothing matches “${esc(st.query.trim())}”.</p>`;
    return list.map(seTileHtml).join('');
  }
  function seEditorHtml() {
    const st = seModState;
    const count = st.pack.mods.length;
    return `<div class="sem-head">` +
      `<h2 id="seModsTitle">Mods for 26.2 SE</h2>` +
      `<button class="icon-btn" type="button" data-sem-close aria-label="Close">${icon('x')}</button></div>` +
      `<div class="sem-searchrow"><label class="sem-search">${icon('search')}<input id="semSearch" type="search" placeholder="Search mods…" autocomplete="off" spellcheck="false" value="${esc(st.query)}" aria-label="Search mods"></label></div>` +
      `<div id="semResults" class="sem-results" role="group" aria-label="Mods">${seResultsHtml()}</div>` +
      `<div class="sem-foot">` +
      `<button class="sem-confirm" type="button" data-sem-launch id="semLaunch" ${count ? '' : 'disabled'}>Confirm</button>` +
      `<button class="sem-back" type="button" data-sem-back>Back</button>` +
      `</div>`;
  }
  function renderSeModsModal() {
    const card = $('#seModsCard');
    const st = seModState;
    if (!card || !st) return;
    card.className = 'modal-card se-mods-card' + (st.view === 'editor' ? ' is-editor' : '');
    card.innerHTML = st.view === 'editor' ? seEditorHtml() : sePromptHtml();
    refreshIcons(card);
  }
  function seRenderResults() {
    const box = $('#semResults');
    if (!box || !seModState) return;
    box.innerHTML = seResultsHtml();
    refreshIcons(box);
  }
  function seToggleMod(id, tile) {
    const st = seModState;
    if (!st) return;
    const known = SE_CATALOG_BY_ID.get(id);
    if (!known) return;
    const at = st.pack.mods.findIndex((m) => m.id === id);
    const added = at < 0;
    if (added) {
      if (st.pack.mods.length) {
        const current = seRuntimeForMods(st.pack.mods);
        const next = seRuntimeForMods([...st.pack.mods, cleanSeMod(known)]);
        if (!next.runtime) {
          const need = known.runtimes.includes('chromium') && !known.runtimes.includes('fabric-se') ? 'Chromium 26.2' : '26.2 SE';
          toast('Pick mods from one build', `${known.title} runs in ${need}, but your pack is using ${current.runtime ? SE_RUNTIMES[current.runtime].short : 'the other build'}. Remove those mods first.`, 'warn');
          return;
        }
      }
      st.pack.mods.push(cleanSeMod(known));
    } else {
      st.pack.mods.splice(at, 1);
    }
    if (tile && tile.classList) {
      tile.classList.toggle('is-selected', added);
      tile.setAttribute('aria-checked', String(added));
    }
    const confirm = $('#semLaunch');
    if (confirm) confirm.disabled = st.pack.mods.length === 0;
  }
  function seOnSearchInput(value) {
    const st = seModState;
    if (!st) return;
    st.query = String(value || '');
    seRenderResults();
  }
  function seSameMods(a, b) {
    if (a.length !== b.length) return false;
    const ids = new Set(a.map((m) => m.id));
    return b.every((m) => ids.has(m.id));
  }
  function saveSeCurrentPack() {
    const st = seModState;
    if (!st) return null;
    const cleaned = st.pack.mods.map(cleanSeMod).filter(Boolean);
    if (!cleaned.length) { toast('Pick at least one mod', '', 'info'); return null; }
    const now = Date.now();
    const list = loadSeModpacks();
    let entry = st.packId ? list.find((p) => p.id === st.packId) : null;
    if (!entry) entry = list.find((p) => seSameMods(p.mods, cleaned));
    if (!entry) {
      entry = { id: 'mp-' + now.toString(36) + Math.random().toString(36).slice(2, 6), name: seNextPackName(), createdAt: now, playedAt: 0 };
      list.push(entry);
    }
    entry.mods = cleaned;
    entry.updatedAt = now;
    saveSeModpacks(list);
    st.packs = list;
    st.packId = entry.id;
    st.pack.name = entry.name;
    return entry;
  }
  function seBumpPlayed(packId) {
    if (!packId) return;
    const list = loadSeModpacks();
    const entry = list.find((p) => p.id === packId);
    if (!entry) return;
    entry.playedAt = Date.now();
    saveSeModpacks(list);
  }
  async function seLaunchRuntime(runtime, options = {}) {
    const info = SE_RUNTIMES[runtime];
    if (!info) return;
    const client = runtime === 'fabric-se' ? seFabricRuntimeClient() : await egResolveClient(info.id);
    if (!client) {
      toast('Client not found', `${info.title} is not ready yet. Reload the page and try again.`, 'error');
      return;
    }
    const launchOptions = { ...options, skipModFlow: true };
    delete launchOptions.server;
    delete launchOptions.relayIndex;
    playGame(client, launchOptions);
  }
  async function seLaunchPack(pack, saveFirst = false) {
    const st = seModState;
    if (!st) return;
    const rt = seRuntimeForMods(pack.mods);
    if (!rt.runtime) {
      if (rt.reason === 'mixed') {
        const fab = rt.fabOnly.map((m) => m.title).slice(0, 2).join(', ');
        const chr = rt.chrOnly.map((m) => m.title).slice(0, 2).join(', ');
        toast('Pick mods from one 26.2 build', `${fab ? `${fab} needs the 26.2 SE build. ` : ''}${chr ? `${chr} needs the Chromium build. ` : ''}Remove one group and try again.`, 'warn');
      } else {
        toast('Pick at least one mod', '', 'info');
      }
      return;
    }
    let entry = pack;
    if (saveFirst) {
      entry = saveSeCurrentPack();
      if (!entry) return;
    }
    const options = { ...st.options };
    seBumpPlayed(entry.id);
    seCloseModal();
    await seLaunchRuntime(rt.runtime, options);
  }
  function wireSeModsModal() {
    if (seModWired) return;
    const backdrop = $('#seModsBackdrop');
    if (!backdrop) return;
    seModWired = true;
    backdrop.addEventListener('click', async (event) => {
      if (!seModState) return;
      if (event.target === backdrop) { seCloseModal(); return; }
      if (event.target.closest('[data-sem-close]')) { seCloseModal(); return; }
      if (event.target.closest('[data-sem-normal]')) {
        const { game, options } = seModState;
        seCloseModal();
        if (game) playGame(game, { ...options, skipModFlow: true });
        return;
      }
      if (event.target.closest('[data-sem-choose]') || event.target.closest('[data-sem-newpack]')) {
        seStartEditingPack(null);
        renderSeModsModal();
        return;
      }
      if (event.target.closest('[data-sem-back]')) { seBackToPrompt(); return; }
      const edit = event.target.closest('[data-sem-pack-edit]');
      if (edit) { seOpenEditorForPack(edit.dataset.semPackEdit); return; }
      const play = event.target.closest('[data-sem-pack-play]');
      if (play) {
        const pack = seModState.packs.find((p) => p.id === play.dataset.semPackPlay);
        if (pack) await seLaunchPack(pack);
        return;
      }
      const delPack = event.target.closest('[data-sem-pack-delete]');
      if (delPack) {
        const id = delPack.dataset.semPackDelete;
        if (seModState.armedDelete !== id) { seModState.armedDelete = id; renderSeModsModal(); return; }
        const list = loadSeModpacks().filter((p) => p.id !== id);
        saveSeModpacks(list);
        seModState.packs = list;
        seModState.armedDelete = '';
        toast('Modpack deleted', '', 'success');
        renderSeModsModal();
        return;
      }
      const toggle = event.target.closest('[data-sem-toggle]');
      if (toggle) { seToggleMod(toggle.dataset.semToggle, toggle); return; }
      if (event.target.closest('[data-sem-launch]')) { await seLaunchPack(seModState.pack, true); return; }
    });
    backdrop.addEventListener('input', (event) => {
      if (!seModState) return;
      if (event.target.id === 'semSearch') seOnSearchInput(event.target.value);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && seModState && $('#seModsBackdrop') && !$('#seModsBackdrop').hidden) {
        event.preventDefault();
        seCloseModal();
      }
    });
  }

  async function playGame(game, options = {}) {
    if (!game) return;
    if (!options.skipModFlow && seModsAvailableFor(game)) {
      await openSeModLaunch(game, options);
      return;
    }
    if (needsIsolation(game) && !window.crossOriginIsolated) {
      if (await reloadForIsolation(game, options)) return;
    }
    // Minecraft launches hold a browser lock until the client stops; session
    // is true for other games, or null when the user backed out of a warning.
    const session = await allowHeavyLaunch(game);
    if (!session) return;
    // Minecraft launches keep the page lean: the Plus module is site chrome,
    // not a player dependency, so do not load it for an Eaglercraft client.
    const eaglerGame = isEaglerGame(game);
    try { if (window.FlashPlus) { window.FlashPlus.awardGame?.(game); flushPendingPlus(); } } catch {}
    if (!window.FlashPlus && !eaglerGame) ensurePlus().then((plus) => { try { plus?.awardGame?.(game); } catch {} }).catch(() => {});
    if (!window.FlashPlus && eaglerGame && !state.pendingPlus.some((item) => item.id === game.id)) {
      state.pendingPlus.push({ id: game.id, name: game.name });
    }
    ensureExtras().then((extras) => { try { extras?.ensurePlayer?.(); } catch {} }).catch(() => {});
    // The Runtime setting: a build plays in the player frame inside this page,
    // or in its own about:blank window. Bedrock is no exception: it launches
    // through exactly the same two paths as every other build.
    if (game.standalone && typeof WebAssembly?.Suspending !== 'function') {
      releaseEaglerLock(session);
      toast('Update your browser', 'Bedrock needs a current Chrome or Edge with WebAssembly JSPI.', 'error');
      return;
    }
    // A client that runs in its own window keeps the lock until that window
    // closes: watch the popup, with a slow check as a fallback.
    const watchPopup = (win) => {
      if (!session || typeof session !== 'object' || !win) return;
      const timer = window.setInterval(() => {
        if (!win.closed) return;
        window.clearInterval(timer);
        releaseEaglerLock(session);
      }, 1500);
      try { win.addEventListener('pagehide', () => { window.clearInterval(timer); releaseEaglerLock(session); }, { once: true }); } catch {}
    };
    if (options.runtime === 'window') {
      if (session && typeof session === 'object') session.kind = 'window';
      // Horizon is a full page that registers the service worker and fetches
      // its wasm through it. A blank window is not controlled by the worker,
      // so open the page itself.
      const horizonUrl = game.file || game.url;
      if (game.id === 'horizon-26-3' || game.id === 'eagler-horizon-26-3' || /\/horizon\/index\.html(?:[?#]|$)/.test(horizonUrl || '')) {
        const win = window.open(horizonUrl, '_blank');
        if (win) watchPopup(win);
        else { releaseEaglerLock(session); toast('Popup blocked', 'Allow popups for this site to open Horizon in its own tab.', 'error'); }
        return;
      }
      // A real about:blank window, filled here so the address bar never
      // exposes the build and a cross-origin file still runs.
      const blank = egBlankWindow();
      if (!blank) { releaseEaglerLock(session); toast('Popup blocked', 'Allow popups for this site to open a build in its own window.', 'error'); return; }
      const blankDoc = egBlankDocument(blank);
      if (!blankDoc) {
        try { blank.close(); } catch {}
        releaseEaglerLock(session);
        toast('Blank window unavailable', 'The browser opened the window as a separate tab, so the build could not be written into it.', 'error');
        return;
      }
      watchPopup(blank);
      try {
        blankDoc.documentElement.innerHTML = '<head><meta charset="utf-8"><title></title></head><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0d08;color:#b9c6b0;font:15px system-ui">Loading...</body>';
      } catch {}
      rememberPlay(game);
      state.stats.played += 1;
      saveStats();
      const failure = '<head><meta charset="utf-8"><title></title></head><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b0d08;color:#c9d6c1;font:16px system-ui;text-align:center"><div><p>This build could not be loaded in a blank window.</p><p style="opacity:.7;font-size:14px">Play it in the player instead, or try again.</p></div></body>';
      const giveUp = () => {
        releaseEaglerLock(session);
        try { egBlankDocument(blank).documentElement.innerHTML = failure; } catch {}
        toast('Could not open window', 'This build could not be loaded in its own window. Try the player runtime.', 'error');
      };
      try {
        // Go through the store so an installed build opens from cache
        // (offline), with the same base/music/perf preparation the player gets.
        let doc = '';
        try {
          const blob = await FlashGamesStore.launch(game);
          if (blob) {
            doc = await (await fetch(blob)).text();
            URL.revokeObjectURL(blob);
          }
        } catch {}
        if (!doc) {
          const source = absAsset(game.rawUrl || game.url);
          if (!source) { giveUp(); return; }
          const response = await fetch(source, { credentials: 'omit' });
          if (!response.ok) throw new Error(String(response.status));
          const text = await response.text();
          doc = window.FlashGamesStore?.documentHtml?.(text, source, game) || text;
        }
        if (!(await egBlankFill(blank, doc))) throw new Error('blank window refused the document');
      } catch (error) {
        giveUp();
      }
      return;
    }
    // Horizon is a full page that registers the service worker and fetches
    // its wasm through it. A blob URL is not controlled by the worker, so
    // open the page from its own URL instead.
    const horizonUrl = game.file || game.url;
    if (game.id === 'horizon-26-3' || game.id === 'eagler-horizon-26-3' || /\/horizon\/index\.html(?:[?#]|$)/.test(horizonUrl || '')) {
      // A frame inside a page that is not cross-origin isolated can never be
      // isolated itself. On a first visit the shell loads before its worker,
      // so open the page top-level: there it can reload through the worker
      // and get the headers its threads need.
      if (!window.crossOriginIsolated) {
        const win = window.open(horizonUrl, '_blank');
        if (win) watchPopup(win);
        else { releaseEaglerLock(session); toast('Popup blocked', 'Allow popups for this site to open Horizon in its own tab.', 'error'); }
        return;
      }
      if (session && typeof session === 'object') session.kind = 'player';
      await openPlayer(horizonUrl, game);
      return;
    }
    if (game.zone === 'LUMIN') return playOnlineGame(game);
    if (session && typeof session === 'object') session.kind = 'player';
    try {
      const source = game.rawUrl || game.url || '';
      const cachedRecord = await ensureGameCached(game);
      const prep = {};
      if (options.server) prep.server = options.server;
      if (Number.isInteger(options.relayIndex)) prep.relayIndex = options.relayIndex;
      const prepOpts = Object.keys(prep).length ? prep : null;
      // A cached record is keyed by URL and does not carry the manifest's perf
      // profile, so carry it over from the catalogue entry being launched.
      const prepMeta = { ...game, perf: game.perf === true };
      if (cachedRecord?.seVersion) prepMeta.seVersion = cachedRecord.seVersion;
      const preparedBlob = await FlashGamesStore.prepareBlob(prepMeta, prepOpts || undefined);
      if (preparedBlob) {
        state.playerSeVersion = cachedRecord?.seVersion || '';
        await openPlayer(source || cachedRecord?.rawUrl || cachedRecord?.url || game.rawUrl || game.url || '', game, preparedBlob, prepOpts);
        return;
      }
      // Fallback: read and prepare the cached page on the main thread.
      let installed = source ? await FlashGamesStore.getCachedGame(source).catch(() => null) : null;
      if (!installed) installed = await FlashGamesStore.getCachedGame(game.id).catch(() => null);
      if (!installed) throw new Error('The cached game could not be read.');
      const target = { ...installed, perf: game.perf === true };
      const doc = await FlashGamesStore.prepare(target, prepOpts || undefined);
      state.playerSeVersion = FlashGamesStore.seVersionFor(target.rawUrl || target.url || game.rawUrl || game.url) || target.seVersion || '';
      await openPlayer(target.rawUrl || target.url || game.rawUrl || game.url || '', game, doc, prepOpts);
    } catch (error) {
      releaseEaglerLock(session);
      toast('Could not open game', error.message || 'The game could not be downloaded.', 'error');
    }
  }

  function closePlayer() {
    clearPlayerLive();
    if (eaglerHeld && eaglerHeld.kind === 'player') releaseEaglerLock(eaglerHeld);
    const overlay = $('#playerOverlay'), frame = $('#gameFrame');
    if (state.gameStartedAt) { state.stats.time += Math.max(0, Date.now() - state.gameStartedAt); state.gameStartedAt = 0; saveStats(); }
    if (frame) { frame.removeAttribute('sandbox'); frame.removeAttribute('srcdoc'); frame.src = 'about:blank'; }
    try { window.FlashBridge?.reset?.(); } catch {}
    if (overlay) overlay.hidden = true;
    document.body.classList.remove('player-open');
    document.body.classList.remove('eagler-playing');
    restoreSiteShell();
    // A call keeps running after the game closes; the Social window and the
    // island still carry the hangup control.
    window.FlashSocialWindow?.close?.();
    window.FlashSocialOverlay?.sync?.();
    const conferWin = document.getElementById('conferWindow'); if (conferWin) conferWin.remove();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (state.reloadTimer) { window.clearTimeout(state.reloadTimer); state.reloadTimer = 0; }
    if (state.objectUrl) { URL.revokeObjectURL(state.objectUrl); state.objectUrl = null; }
    stopLiveAccessWatch();
    ghEndGame(); state.playerGame = null; state.playerUrl = ''; state.playerBlob = null; state.playerSrc = ''; state.playerPrep = null; state.playerSeVersion = ''; state.playerCanRebuild = false; state.playerReloadSeq += 1; ghSync();

  }

  // The game is the only thing that should receive keys while it is open.
  // HUD buttons such as Performance+ used to keep focus, so Space re-triggered
  // them instead of reaching the game.
  $('#playerOverlay')?.addEventListener('click', (event) => {
    const action = event.target.closest('[data-player-action]')?.dataset.playerAction;
    if (action && ['fullscreen', 'restart', 'perf'].includes(action)) requestAnimationFrame(focusPlayerFrame);
  });

  /* ---------- Ultra Game DevTools ---------- */
  function isUltraUser() { return state.profile?.ultra === true; }
  function ghStore(scope) { try { return scope === 'session' ? sessionStorage : localStorage; } catch { return null; } }
  function ghPanel() { return document.getElementById('gameHacksPanel'); }
  const GH_OWNERS_KEY = 'flashgames.devtools.owners.v1';
  const GH_APP_KEY = /^flashgames\./i;

  function ghGameKey() { return String(state.ghGameId || ''); }
  function ghExpandedSet() { if (!(state.ghExpanded instanceof Set)) state.ghExpanded = new Set(); return state.ghExpanded; }
  function ghOwners() {
    try {
      const value = JSON.parse(localStorage.getItem(GH_OWNERS_KEY) || 'null') || {};
      const map = (side) => side && typeof side === 'object' && !Array.isArray(side) ? side : {};
      return { version: 1, local: map(value.local), session: map(value.session) };
    } catch {
      return { version: 1, local: {}, session: {} };
    }
  }
  function ghSaveOwners(owners) { try { localStorage.setItem(GH_OWNERS_KEY, JSON.stringify(owners)); } catch {} }
  function ghOwnKey(scope, key, gameId = state.ghGameId) {
    if (!key || !gameId || GH_APP_KEY.test(key)) return;
    const side = scope === 'session' ? 'session' : 'local';
    const owners = ghOwners();
    if (owners[side][key] === gameId) return;
    owners[side][key] = gameId;
    ghSaveOwners(owners);
  }
  function ghUnownKey(scope, key) {
    const side = scope === 'session' ? 'session' : 'local';
    const owners = ghOwners();
    if (!owners[side][key]) return;
    delete owners[side][key];
    ghSaveOwners(owners);
  }
  function ghOwnedKeys(scope) {
    const store = ghStore(scope), gameId = ghGameKey();
    if (!store || !gameId) return [];
    const owners = ghOwners()[scope === 'session' ? 'session' : 'local'] || {};
    const keys = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key || GH_APP_KEY.test(key) || owners[key] !== gameId) continue;
      keys.push(key);
    }
    return keys.sort((a, b) => a.localeCompare(b));
  }
  function ghSnapshot(store) {
    const map = new Map();
    if (!store) return map;
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key) continue;
      map.set(key, String(store.getItem(key) ?? ''));
    }
    return map;
  }
  function ghNameMatches(key) {
    const game = state.playerGame;
    if (!game) return false;
    const clean = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const k = clean(key), id = clean(game.id), name = clean(game.name);
    return (id.length >= 4 && k.includes(id)) || (name.length >= 5 && k.includes(name));
  }
  function ghAttribute() {
    const gameId = state.ghGameId;
    if (!gameId) return;
    const owners = ghOwners();
    let dirty = false;
    for (const scope of ['local', 'session']) {
      const store = ghStore(scope), baseline = state.ghBaseline?.[scope];
      if (!store) continue;
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (!key || GH_APP_KEY.test(key)) continue;
        const value = String(store.getItem(key) ?? '');
        const changed = baseline ? (!baseline.has(key) || baseline.get(key) !== value) : false;
        if ((changed || ghNameMatches(key)) && owners[scope][key] !== gameId) {
          owners[scope][key] = gameId;
          dirty = true;
        }
      }
    }
    if (dirty) ghSaveOwners(owners);
  }
  function ghBeginGame(game, url) {
    state.ghGameId = String(game?.id || game?.name || url || '');
    state.ghBaseline = { local: ghSnapshot(ghStore('local')), session: ghSnapshot(ghStore('session')) };
    state.ghExpanded = new Set();
    state.ghIdbCache = null;
    ghAutoIdbGame = '';
    ghAttribute();
    const panel = ghPanel();
    if (!panel) return;
    ghHideDetail(panel);
    panel.dataset.scope = 'local';
    panel.querySelectorAll('[data-gh-scope]').forEach((item) => item.classList.toggle('active', item.dataset.ghScope === 'local'));
    const search = panel.querySelector('#ghSearch');
    if (search) search.value = '';
    const add = panel.querySelector('#ghAdd');
    if (add) add.hidden = true;
    ghRender();
  }
  function ghEndGame() {
    ghAttribute();
    state.ghBaseline = null;
    state.ghGameId = '';
    state.ghExpanded = new Set();
    state.ghIdbCache = null;
    ghAutoIdbGame = '';
    const panel = ghPanel();
    if (panel) { ghHideDetail(panel); panel.hidden = true; }
  }
  function ghOnStorage(event) {
    if (!state.ghGameId || !event.key || GH_APP_KEY.test(event.key)) return;
    let scope = 'local';
    try { if (event.storageArea === sessionStorage) scope = 'session'; } catch {}
    ghOwnKey(scope, event.key);
    const panel = ghPanel();
    if (panel && !panel.hidden && panel.dataset.scope === scope && !panel.querySelector('.gh-row.open')) ghRender();
  }

  /* ---------- value inspection ---------- */
  // The decoder lives in heavy-core.js so the page and the worker run one
  // implementation. This synchronous call serves small values and list
  // badges; ghIdbInfo sends large payloads to the worker.
  function ghInspect(raw, depth = 0) {
    const core = window.FlashHeavyCore;
    if (core?.inspect) return core.inspect(raw, depth);
    return { kind: 'Text', chain: ['Text'], preview: String(raw ?? ''), note: '' };
  }

  function ghBadgeClass(label) {
    const value = String(label).toLowerCase();
    if (value.includes('json')) return 'json';
    if (value.includes('base64')) return 'base64';
    if (value.includes('jwt')) return 'jwt';
    if (value.includes('url')) return 'url';
    if (value.includes('html')) return 'html';
    if (value.includes('hex') || value.includes('binary')) return 'hex';
    if (value.includes('opaque')) return 'opaque';
    return 'text';
  }
  function ghBadges(info) {
    return info.chain.map((label) => `<span class="gh-badge gh-${ghBadgeClass(label)}">${esc(label)}</span>`).join('');
  }
  function ghCopy(text, label) {
    const done = () => toast('Copied', label, 'success');
    const fallback = () => {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { document.execCommand('copy'); done(); } catch {}
      area.remove();
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done).catch(fallback);
    else fallback();
  }

  function ghKeys() {
    const panel = ghPanel();
    if (!panel) return [];
    const scope = panel.dataset.scope === 'session' ? 'session' : 'local';
    const store = ghStore(scope);
    if (!store) return [];
    const needle = String(panel.querySelector('#ghSearch')?.value || '').toLowerCase();
    return ghOwnedKeys(scope).filter((key) => {
      if (!needle) return true;
      if (key.toLowerCase().includes(needle)) return true;
      const value = String(store.getItem(key) ?? '');
      return value.toLowerCase().includes(needle) || ghInspect(value).preview.toLowerCase().includes(needle);
    });
  }
  const GH_IDB_SKIP = /^(firebaseLocalStorageDb|flashgames-library|UnityCache)$/i;
  const GH_IDB_MAX_ROWS = 120;
  let ghIdbLoading = false;
  let ghAutoIdbGame = '';

  function ghIdbOpen(name) {
    return new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open(name); } catch (error) { reject(error); return; }
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Could not open this database.'));
      req.onblocked = () => reject(new Error('This database is blocked by another tab.'));
    });
  }
  function ghIdbKey(key) { try { return typeof key === 'string' ? key : JSON.stringify(key); } catch { return String(key); } }
  function ghIdbBytes(value) {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return null;
  }
  function ghIdbBinaryInfo(bytes) {
    return window.FlashHeavyCore.binaryInfo(bytes);
  }

  async function ghIdbInfo(value) {
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      if (value.size > 2000000) return { kind: 'Blob', chain: ['Binary'], preview: `Blob · ${value.size.toLocaleString()} bytes\nPreview skipped to keep DevTools responsive.`, note: 'Large binary value.' };
      const bytes = new Uint8Array(await value.arrayBuffer());
      const copy = bytes.slice();
      try { return await backgroundWork.run('binary', { bytes: copy.buffer }, [copy.buffer]); }
      catch { return ghIdbBinaryInfo(bytes); }
    }
    const bytes = ghIdbBytes(value);
    if (bytes) {
      // Scan a copy so transferring it to the worker never detaches the cached
      // record (editing a record must not turn its value into a zero-length view).
      const copy = bytes.slice();
      try { return await backgroundWork.run('binary', { bytes: copy.buffer }, [copy.buffer]); }
      catch { return ghIdbBinaryInfo(bytes); }
    }
    let text;
    if (typeof value === 'string') text = value;
    else if (value == null || ['number', 'boolean', 'bigint'].includes(typeof value)) text = String(value);
    else { try { text = JSON.stringify(value, null, 2); } catch { text = String(value); } }
    if (text.length > 200000) text = text.slice(0, 200000);
    const info = text.length >= 2048
      ? await backgroundWork.run('inspect', { text }).catch(() => ghInspect(text))
      : ghInspect(text);
    return info.preview.length > 14000 ? { ...info, preview: `${info.preview.slice(0, 14000)}\n…` } : info;
  }
  function ghIdbCursor(store) {
    return new Promise((resolve, reject) => {
      const rows = [];
      let req;
      try { req = store.openCursor(); } catch (error) { reject(error); return; }
      req.onerror = () => reject(req.error || new Error('Could not read records.'));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || rows.length >= 50) { resolve(rows); return; }
        rows.push({ key: cursor.key, value: cursor.value });
        try { cursor.continue(); } catch { resolve(rows); }
      };
    });
  }
  async function ghIdbScan() {
    let names = [];
    try { names = await indexedDB.databases(); } catch {}
    names = names.map((db) => db?.name).filter((name) => name && !GH_IDB_SKIP.test(name));
    if (!names.length && !indexedDB.databases) names = ['/idbfs'];
    const dbs = [];
    let remaining = GH_IDB_MAX_ROWS;
    for (const name of names) {
      if (remaining <= 0) break;
      let db;
      try {
        db = await ghIdbOpen(name);
        const stores = [];
        for (const storeName of [...db.objectStoreNames]) {
          if (remaining <= 0) break;
          let tx;
          try { tx = db.transaction(storeName, 'readonly'); } catch { continue; }
          const rows = await ghIdbCursor(tx.objectStore(storeName)).catch(() => []);
          const records = [];
          for (const row of rows) {
            records.push({ key: ghIdbKey(row.key), rawKey: row.key, value: row.value, info: await ghIdbInfo(row.value) });
            remaining -= 1;
            if (remaining <= 0) break;
          }
          stores.push({ name: storeName, records, keyPath: tx.objectStore(storeName).keyPath || '' });
        }
        if (stores.length) dbs.push({ name, stores });
      } catch { /* blocked or private databases are skipped */ }
      finally { try { db?.close(); } catch {} }
    }
    return dbs;
  }
  function ghHideDetail(panel = ghPanel()) {
    const detail = panel?.querySelector('#ghDetail');
    if (detail) detail.hidden = true;
  }
  function ghOpenDetail(panel, title, meta, info) {
    const detail = panel?.querySelector('#ghDetail');
    if (!detail) return null;
    detail.hidden = false;
    const titleNode = detail.querySelector('#ghDetailTitle');
    if (titleNode) titleNode.textContent = title;
    const metaNode = detail.querySelector('#ghDetailMeta');
    if (metaNode) metaNode.textContent = meta;
    const badges = detail.querySelector('#ghDetailBadges');
    if (badges) badges.innerHTML = ghBadges(info);
    return detail;
  }
  function ghShowLocalDetail(panel, key) {
    const scope = panel.dataset.scope === 'session' ? 'session' : 'local';
    const store = ghStore(scope);
    if (!store || !key) return;
    const value = String(store.getItem(key) ?? '');
    const info = ghInspect(value);
    const detail = ghOpenDetail(panel, key, `${scope === 'session' ? 'Session storage' : 'Local storage'} · ${value.length.toLocaleString()} characters`, info);
    if (!detail) return;
    const body = detail.querySelector('#ghDetailBody');
    body.innerHTML =
      `<div class="gh-detail-card"><div class="gh-detail-card-head"><div><strong>${esc(info.kind)}</strong><small>${esc(info.note || 'Raw value')}</small></div><button class="btn gh-mini" type="button" data-gh-copy>${icon('copy')} Copy decoded</button></div><pre>${esc(info.preview)}</pre></div>` +
      `<div class="gh-detail-card"><div class="gh-detail-card-head"><div><strong>Edit raw value</strong><small>Saved directly to ${scope}Storage for this origin.</small></div><span class="gh-size">${value.length.toLocaleString()} chars</span></div><textarea class="gh-input gh-detail-input" spellcheck="false" data-gh-value>${esc(value)}</textarea><div class="gh-detail-actions"><button class="btn primary" type="button" data-gh-save>${icon('save')} Save changes</button><button class="btn gh-danger" type="button" data-gh-del>${icon('trash-2')} Delete key</button><span class="gh-detail-msg" data-gh-msg></span></div></div>`;
    refreshIcons(body);
    body.querySelector('[data-gh-copy]').onclick = () => ghCopy(info.preview, key);
    body.querySelector('[data-gh-save]').onclick = () => {
      try {
        store.setItem(key, body.querySelector('[data-gh-value]').value);
        ghOwnKey(scope, key);
        ghRender();
        ghShowLocalDetail(panel, key);
        toast('Saved', key, 'success');
      } catch (error) {
        const message = body.querySelector('[data-gh-msg]');
        if (message) message.textContent = error.message || 'Storage rejected the write.';
      }
    };
    let armed = false;
    body.querySelector('[data-gh-del]').onclick = (event) => {
      const button = event.currentTarget;
      if (!armed) {
        armed = true;
        button.textContent = 'Click again to delete';
        setTimeout(() => { if (armed) { armed = false; button.innerHTML = `${icon('trash-2')} Delete key`; refreshIcons(button); } }, 3500);
        return;
      }
      try {
        store.removeItem(key);
        ghUnownKey(scope, key);
        ghHideDetail(panel);
        ghRender();
        toast('Deleted', key, 'success');
      } catch (error) {
        const message = body.querySelector('[data-gh-msg]');
        if (message) message.textContent = error.message || 'Storage rejected the change.';
      }
    };
  }
  function ghIdbEditable(value) {
    if (typeof value === 'string') return { kind: 'String', text: value, parse: (text) => text };
    if (typeof value === 'number') return { kind: 'Number', text: String(value), parse: (text) => { const number = Number(text); if (!Number.isFinite(number)) throw new Error('Enter a finite number.'); return number; } };
    if (typeof value === 'boolean') return { kind: 'Boolean', text: String(value), parse: (text) => { if (text !== 'true' && text !== 'false') throw new Error('Use true or false.'); return text === 'true'; } };
    try {
      if (Array.isArray(value)) return { kind: 'JSON array', text: JSON.stringify(value, null, 2), parse: (text) => { const parsed = JSON.parse(text); if (!Array.isArray(parsed)) throw new Error('Use a JSON array.'); return parsed; } };
      if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) return { kind: 'JSON object', text: JSON.stringify(value, null, 2), parse: (text) => JSON.parse(text) };
    } catch {}
    return null;
  }
  function ghIdbWrite(name, storeName, rawKey, value, remove = false) {
    return new Promise((resolve, reject) => {
      let request;
      try { request = indexedDB.open(name); } catch (error) { reject(error); return; }
      request.onerror = () => reject(request.error || new Error('Could not open this database.'));
      request.onblocked = () => reject(new Error('This database is blocked by another tab.'));
      request.onsuccess = () => {
        const db = request.result;
        let tx;
        try {
          tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          const op = remove ? store.delete(rawKey) : (store.keyPath ? store.put(value) : store.put(value, rawKey));
          op.onerror = () => reject(op.error || new Error('The record could not be written.'));
          tx.oncomplete = () => { try { db.close(); } catch {} resolve(); };
          tx.onerror = () => { try { db.close(); } catch {} reject(tx.error || new Error('The transaction failed.')); };
          tx.onabort = () => { try { db.close(); } catch {} reject(tx.error || new Error('The transaction was aborted.')); };
        } catch (error) { try { db.close(); } catch {} reject(error); }
      };
    });
  }
  async function ghShowIdbDetail(panel, row) {
    const cache = state.ghIdbCache;
    const db = cache?.dbs[Number(row.dataset.ghDb)];
    const store = db?.stores[Number(row.dataset.ghStore)];
    const record = store?.records[Number(row.dataset.ghRow)];
    if (!db || !store || !record) return;
    const editable = store.keyPath ? null : ghIdbEditable(record.value);
    const info = record.info;
    const detail = ghOpenDetail(panel, record.key, `${db.name} / ${store.name} · ${info.kind}${store.keyPath ? ' · inline-key store' : ''}`, info);
    if (!detail) return;
    const body = detail.querySelector('#ghDetailBody');
    body.innerHTML =
      `<div class="gh-detail-card"><div class="gh-detail-card-head"><div><strong>${esc(info.kind)}</strong><small>${esc(info.note || 'IndexedDB value')}</small></div><button class="btn gh-mini" type="button" data-gh-copy>${icon('copy')} Copy decoded</button></div><pre>${esc(info.preview)}</pre></div>` +
      (editable
        ? `<div class="gh-detail-card"><div class="gh-detail-card-head"><div><strong>Edit ${esc(editable.kind)} record</strong><small>The value type is preserved when saved.</small></div></div><textarea class="gh-input gh-detail-input" spellcheck="false" data-gh-value>${esc(editable.text)}</textarea><div class="gh-detail-actions"><button class="btn primary" type="button" data-gh-save>${icon('save')} Save record</button><button class="btn gh-danger" type="button" data-gh-del>${icon('trash-2')} Delete record</button><span class="gh-detail-msg" data-gh-msg></span></div></div>`
        : `<div class="gh-detail-card"><div class="gh-detail-card-head"><div><strong>Read-only record</strong><small>Binary, inline-key and complex records are shown for inspection only. Local and session values can still be edited directly.</small></div></div></div>`);
    refreshIcons(body);
    body.querySelector('[data-gh-copy]').onclick = () => ghCopy(info.preview, record.key);
    if (!editable) return;
    body.querySelector('[data-gh-save]').onclick = async () => {
      const message = body.querySelector('[data-gh-msg]');
      let next;
      try { next = editable.parse(body.querySelector('[data-gh-value]').value); }
      catch (error) { if (message) message.textContent = error.message || 'That value is not valid.'; return; }
      try {
        await ghIdbWrite(db.name, store.name, record.rawKey, next);
        record.value = next;
        record.info = await ghIdbInfo(next);
        ghRenderIdb(panel);
        await ghShowIdbDetail(panel, row);
        toast('Saved record', record.key, 'success');
      } catch (error) { if (message) message.textContent = error.message || 'The record could not be saved.'; }
    };
    let armed = false;
    body.querySelector('[data-gh-del]').onclick = async (event) => {
      const button = event.currentTarget;
      if (!armed) {
        armed = true;
        button.textContent = 'Click again to delete';
        setTimeout(() => { if (armed) { armed = false; button.innerHTML = `${icon('trash-2')} Delete record`; refreshIcons(button); } }, 3500);
        return;
      }
      try {
        await ghIdbWrite(db.name, store.name, record.rawKey, null, true);
        state.ghIdbCache = null;
        ghHideDetail(panel);
        ghRenderIdb(panel);
        toast('Deleted record', record.key, 'success');
      } catch (error) {
        const message = body.querySelector('[data-gh-msg]');
        if (message) message.textContent = error.message || 'The record could not be deleted.';
      }
    };
  }
  async function ghRenderIdb(panel) {
    const list = panel.querySelector('#ghList');
    if (!list) return;
    panel.querySelectorAll('[data-gh-storage-only]').forEach((node) => { node.hidden = true; });
    const add = panel.querySelector('#ghAdd'); if (add) add.hidden = true;
    const note = panel.querySelector('[data-gh-note]');
    if (note) note.textContent = 'IndexedDB is shared on this origin. Game save files, including Unity PlayerPrefs, appear here.';
    const gameName = state.playerGame?.name || 'this game';
    const title = panel.querySelector('#ghTitle'); if (title) title.textContent = gameName;
    const gameNameNode = panel.querySelector('#ghGameName'); if (gameNameNode) gameNameNode.textContent = gameName;
    if (!state.ghIdbCache || state.ghIdbCache.gameId !== state.ghGameId) {
      if (ghIdbLoading) return;
      ghIdbLoading = true;
      list.innerHTML = `<div class="gh-empty">${icon('loader-circle')}Reading IndexedDB…</div>`;
      refreshIcons(list);
      try { state.ghIdbCache = { gameId: state.ghGameId, dbs: await ghIdbScan() }; }
      catch { state.ghIdbCache = { gameId: state.ghGameId, dbs: [] }; }
      finally { ghIdbLoading = false; }
      if (panel.dataset.scope !== 'indexeddb' || panel.hidden) return;
    }
    const needle = String(panel.querySelector('#ghSearch')?.value || '').toLowerCase();
    const dbs = state.ghIdbCache.dbs;
    let total = 0, shown = 0;
    const sections = dbs.map((db, dbIndex) => {
      const stores = db.stores.map((store, storeIndex) => {
        const rows = store.records.map((row, rowIndex) => ({ row, rowIndex })).filter(({ row }) => !needle || `${row.key} ${row.info.preview} ${row.info.kind}`.toLowerCase().includes(needle));
        total += store.records.length;
        shown += rows.length;
        if (!rows.length) return '';
        return `<div class="gh-idb-group"><strong>${esc(store.name)}</strong><span>${rows.length}${store.records.length >= 50 ? '+' : ''} record${rows.length === 1 ? '' : 's'}</span></div>` +
          rows.map(({ row, rowIndex }) => {
            const info = row.info;
            return `<article class="gh-row gh-idb-row" data-gh-db="${dbIndex}" data-gh-store="${storeIndex}" data-gh-row="${rowIndex}"><button class="gh-row-head" type="button" data-gh-open><span class="gh-caret">${icon('chevron-right')}</span><code>${esc(row.key)}</code><span class="gh-badges">${ghBadges(info)}</span><span class="gh-size">${info.preview.length.toLocaleString()} ch</span></button></article>`;
          }).join('');
      }).join('');
      if (!stores) return '';
      return `<div class="gh-idb-group gh-idb-db"><strong>${esc(db.name)}</strong><span>database</span></div>${stores}`;
    }).filter(Boolean).join('');
    const count = panel.querySelector('#ghCount');
    if (count) count.textContent = needle ? `${shown} of ${total} record${total === 1 ? '' : 's'}` : `${total} record${total === 1 ? '' : 's'}`;
    list.innerHTML = sections || `<div class="gh-empty">No IndexedDB save data found${needle ? ` for <strong>${esc(needle)}</strong>` : ''}.<br>Storage written outside this game may live in localStorage or another origin.</div>`;
    refreshIcons(list);
  }
  async function ghAutoOpenIdb(panel) {
    if (!panel || panel.hidden || panel.dataset.scope !== 'local') return;
    if (!state.ghGameId || ghAutoIdbGame === state.ghGameId) return;
    if (ghOwnedKeys('local').length || ghOwnedKeys('session').length) return;
    const gameId = state.ghGameId;
    ghAutoIdbGame = gameId;
    const dbs = await ghIdbScan();
    if (!dbs.some((db) => db.name === '/idbfs' || db.name === 'idbfs')) return;
    if (panel.hidden || state.ghGameId !== gameId || panel.dataset.scope !== 'local') return;
    state.ghIdbCache = { gameId, dbs };
    panel.dataset.scope = 'indexeddb';
    panel.querySelectorAll('[data-gh-scope]').forEach((item) => item.classList.toggle('active', item.dataset.ghScope === 'indexeddb'));
    ghRenderIdb(panel);
  }

  function ghRender() {
    const panel = ghPanel();
    if (!panel || panel.hidden) return;
    if (panel.dataset.scope === 'indexeddb') { ghRenderIdb(panel); return; }
    panel.querySelectorAll('[data-gh-storage-only]').forEach((node) => { node.hidden = false; });
    const note = panel.querySelector('[data-gh-note]');
    if (note) note.textContent = 'Only storage owned by this game is shown. Edits write straight to this origin.';
    ghAttribute();
    const list = panel.querySelector('#ghList'), store = ghStore(panel.dataset.scope);
    if (!list || !store) return;
    const gameName = state.playerGame?.name || 'this game';
    const title = panel.querySelector('#ghTitle');
    if (title) title.textContent = gameName;
    const gameNameNode = panel.querySelector('#ghGameName');
    if (gameNameNode) gameNameNode.textContent = gameName;
    const keys = ghKeys();
    const owned = ghOwnedKeys(panel.dataset.scope);
    const needle = String(panel.querySelector('#ghSearch')?.value || '').trim();
    const count = panel.querySelector('#ghCount');
    if (count) count.textContent = needle ? `${keys.length} of ${owned.length} key${owned.length === 1 ? '' : 's'}` : `${keys.length} key${keys.length === 1 ? '' : 's'}`;
    if (!keys.length) {
      const message = !state.ghGameId
        ? 'Open a game to inspect its storage.'
        : needle
          ? `No keys match <strong>${esc(needle)}</strong>.`
          : `No saved data here for <strong>${esc(gameName)}</strong> yet.<br>Unity/WebGL games usually save in the <strong>IndexedDB</strong> tab. Play a little, then hit Refresh.`;
      list.innerHTML = `<div class="gh-empty">${message}</div>`;
      refreshIcons(list);
      return;
    }
    list.innerHTML = keys.map((key) => {
      const value = String(store.getItem(key) ?? '');
      const info = ghInspect(value);
      return `<article class="gh-row" data-gh-key="${esc(key)}"><button class="gh-row-head" type="button" data-gh-open aria-haspopup="dialog"><span class="gh-caret">${icon('chevron-right')}</span><code>${esc(key)}</code><span class="gh-badges">${ghBadges(info)}</span><span class="gh-size">${value.length.toLocaleString()} ch</span></button></article>`;
    }).join('');
    refreshIcons(list);
  }
  function ghRefresh() { state.ghIdbCache = null; ghHideDetail(); ghAttribute(); ghRender(); }
  function ghReload() {
    const frame = document.getElementById('gameFrame');
    if (!frame) return;
    toast('Reloading game', 'Applying your storage changes…');
    if (typeof window.FlashPlayerReload === 'function' && window.FlashPlayerReload()) {
      setTimeout(ghRefresh, 450);
      return;
    }
    const src = frame.getAttribute('data-last-src') || frame.src;
    if (!src) return;
    try {
      frame.src = 'about:blank';
      setTimeout(() => { try { frame.src = src; setTimeout(ghRefresh, 450); } catch {} }, 60);
    } catch {}
  }
  function ghOpen(show = true) {
    if (!isUltraUser()) { toast('Ultra only', 'Game DevTools is reserved for Ultra accounts.', 'warn'); return; }
    const panel = ghEnsure();
    if (!panel) return;
    panel.hidden = !show;
    if (show) { ghHideDetail(panel); ghRender(); ghAutoOpenIdb(panel); }
    else if (document.fullscreenElement === panel) document.exitFullscreen().catch(() => {});
  }
  function ghEnsure() {
    const shell = document.querySelector('.player-shell');
    if (!shell) return null;
    const existing = ghPanel();
    if (existing) return existing;
    const panel = document.createElement('div');
    panel.id = 'gameHacksPanel';
    panel.className = 'confer-window gh-window';
    panel.hidden = true;
    panel.dataset.scope = 'local';
    const resizers = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map((dir) => `<div class="resizer" data-dir="${dir}"></div>`).join('');
    panel.innerHTML =
      resizers +
      `<div class="confer-window-bar" data-drag-handle>` +
      `<span class="confer-window-title">${icon('wrench')}<span>Game DevTools</span><em id="ghTitle">Current game</em></span>` +
      `<div class="confer-window-actions">` +
      `<button class="confer-window-btn" type="button" data-win-action="refresh" data-gh-refresh aria-label="Refresh keys" title="Refresh keys">${icon('refresh-cw')}</button>` +
      `<button class="confer-window-btn" type="button" data-win-action="full" aria-label="Fullscreen">${icon('maximize-2')}</button>` +
      `<button class="confer-window-btn" type="button" data-win-action="close" aria-label="Close devtools">${icon('x')}</button></div></div>` +
      `<div class="confer-window-body gh-body"><div class="gh-shell">` +
      `<div class="gh-toolbar"><div class="segmented gh-seg"><button type="button" class="active" data-gh-scope="local">Local</button><button type="button" data-gh-scope="session">Session</button><button type="button" data-gh-scope="indexeddb">IndexedDB</button></div><input id="ghSearch" class="gh-input gh-search" placeholder="Filter this game's keys and values…" autocomplete="off" spellcheck="false"><button class="btn gh-mini" type="button" data-gh-refresh>${icon('refresh-cw')} Refresh</button><button class="btn gh-mini" type="button" data-gh-addtoggle data-gh-storage-only>${icon('plus')} Add key</button></div>` +
      `<div class="gh-summary"><span id="ghCount">0 keys</span><span>Scoped to <strong id="ghGameName">this game</strong></span></div>` +
      `<div class="gh-add" id="ghAdd" hidden><input id="ghNewKey" class="gh-input" placeholder="New key" autocomplete="off" spellcheck="false"><textarea id="ghNewValue" class="gh-input" rows="2" placeholder="Value (plain text, JSON, Base64…)" spellcheck="false"></textarea><button class="btn primary gh-wide" type="button" data-gh-add>${icon('plus')} Add / overwrite for this game</button></div>` +
      `<div class="gh-list" id="ghList"></div>` +
      `<div class="gh-foot"><div class="gh-foot-actions"><button class="btn" type="button" data-gh-reload>${icon('rotate-cw')} Reload game</button><button class="btn gh-danger" type="button" data-gh-wipe data-gh-storage-only>${icon('trash-2')} Wipe this game</button></div><small data-gh-note>Only storage owned by this game is shown. Edits write straight to this origin.</small></div>` +
      `</div><section class="gh-detail" id="ghDetail" hidden><div class="gh-detail-head"><button class="gh-back" type="button" data-gh-back>${icon('arrow-left')} Back</button><div class="gh-detail-id"><strong id="ghDetailTitle"></strong><small id="ghDetailMeta"></small></div><span class="gh-badges" id="ghDetailBadges"></span></div><div class="gh-detail-body" id="ghDetailBody"></div></section></div><span class="confer-window-grip" aria-hidden="true">${icon('grip-horizontal')}</span>`;
    document.body.appendChild(panel);
    refreshIcons(panel);
    window.FlashFloatWindow?.wire(panel, {
      width: 820, height: 740, minWidth: 340, minHeight: 320, top: 52, viewportHeight: 0.88,
      onClose: () => { if (document.fullscreenElement === panel) document.exitFullscreen().catch(() => {}); panel.hidden = true; }
    });

    let btn = document.getElementById('gameHacksBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'gameHacksBtn';
      btn.type = 'button';
      btn.title = 'Game DevTools — Ultra';
      btn.innerHTML = `${icon('wrench')}<span>DevTools</span>`;
      btn.addEventListener('click', () => { const current = ghPanel(); ghOpen(!current || current.hidden); });
    }
    btn.className = 'player-control';
    btn.hidden = true;
    const controls = shell.querySelector('.player-controls');
    if (controls) controls.insertBefore(btn, controls.querySelector('[data-player-action="close"]'));
    else shell.appendChild(btn);

    panel.querySelectorAll('[data-gh-scope]').forEach((scope) => scope.addEventListener('click', () => {
      ghHideDetail(panel);
      panel.dataset.scope = ['session', 'indexeddb'].includes(scope.dataset.ghScope) ? scope.dataset.ghScope : 'local';
      if (panel.dataset.scope === 'indexeddb') state.ghIdbCache = null;
      panel.querySelectorAll('[data-gh-scope]').forEach((item) => item.classList.toggle('active', item === scope));
      ghRender();
    }));
    panel.querySelector('#ghSearch').addEventListener('input', ghRender);
    panel.querySelectorAll('[data-gh-refresh]').forEach((button) => button.addEventListener('click', ghRefresh));
    const addBox = panel.querySelector('#ghAdd');
    panel.querySelector('[data-gh-addtoggle]').addEventListener('click', () => {
      addBox.hidden = !addBox.hidden;
      if (!addBox.hidden) panel.querySelector('#ghNewKey').focus();
    });
    panel.querySelector('[data-gh-add]').addEventListener('click', () => {
      const key = String(panel.querySelector('#ghNewKey').value || '').trim();
      const value = panel.querySelector('#ghNewValue').value;
      const scope = panel.dataset.scope === 'session' ? 'session' : 'local';
      const store = ghStore(scope);
      if (!key) { toast('Key required', 'Enter a storage key first.', 'warn'); return; }
      if (GH_APP_KEY.test(key)) { toast('Reserved key', 'Keys beginning with flashgames. belong to the app.', 'warn'); return; }
      try {
        store.setItem(key, value);
        ghOwnKey(scope, key);
        panel.querySelector('#ghNewKey').value = '';
        panel.querySelector('#ghNewValue').value = '';
        ghRender();
        toast('Saved', key, 'success');
      } catch (error) { toast('Could not save', error.message || 'Storage rejected the write.', 'error'); }
    });
    const list = panel.querySelector('#ghList');
    list.addEventListener('click', (event) => {
      const row = event.target.closest('.gh-row');
      if (!row || !event.target.closest('[data-gh-open]')) return;
      if (panel.dataset.scope === 'indexeddb') { void ghShowIdbDetail(panel, row); return; }
      ghShowLocalDetail(panel, row.dataset.ghKey);
    });
    panel.querySelector('[data-gh-back]').addEventListener('click', () => ghHideDetail(panel));
    panel.querySelector('[data-gh-reload]').addEventListener('click', ghReload);
    panel.querySelector('[data-gh-wipe]').addEventListener('click', () => {
      const scope = panel.dataset.scope === 'session' ? 'session' : 'local';
      const store = ghStore(scope);
      if (!store) return;
      const keys = ghOwnedKeys(scope);
      if (!keys.length) { toast('Nothing to wipe', 'This game has no saved keys here.', 'info'); return; }
      const gameName = state.playerGame?.name || 'this game';
      confirmDialog('Wipe this game\'s data?', `Delete ${keys.length} ${scope === 'session' ? 'session' : 'local'} key${keys.length === 1 ? '' : 's'} saved by ${gameName}? This cannot be undone.`, () => {
        keys.forEach((key) => { try { store.removeItem(key); } catch {} ghUnownKey(scope, key); });
        ghRender();
        toast('Wiped', `${keys.length} keys removed.`, 'success');
      }, true);
    });
    return panel;
  }
  function ghSync() {
    const btn = document.getElementById('gameHacksBtn');
    const panel = ghPanel();
    const controls = document.querySelector('.player-controls');
    if (btn && controls && btn.parentElement !== controls) controls.insertBefore(btn, controls.querySelector('[data-player-action="close"]'));
    const available = isUltraUser() && !!(state.playerBlob || state.playerSrc || state.playerGame);
    if (btn) btn.hidden = !available;
    if (!available && panel) {
      panel.hidden = true;
      if (document.fullscreenElement === panel) document.exitFullscreen().catch(() => {});
    }
  }
  window.addEventListener('storage', ghOnStorage);
  function rerenderRoute() { if (state.route === 'games') paintView(renderGames); else if (state.route === 'home') paintView(renderHome); else if (state.route === 'eagler') paintView(renderEagler); }
  async function installGame(game) {
    try {
      await trackDownload(game, (progress) => FlashGamesStore.install(game, progress));
      state.stats.installs += 1; saveStats(); await loadInstalled();
      toast('Installed', `${game.name} is now in your Library.`, 'success');
      rerenderRoute(); refreshPackDetail();
    } catch (error) {
      if (error?.message !== 'busy') toast('Install failed', error.message || 'The game could not be cached.', 'error');
    }
  }
  async function removeGame(game) { confirmDialog('Remove game?', `${game.name} will be removed from your local library.`, async () => { await FlashGamesStore.deleteCachedGame(game.id); const url = game.rawUrl || game.url; if (url && url !== game.id) await FlashGamesStore.deleteCachedGame(url); await loadInstalled(); toast('Removed', `${game.name} was removed from your library.`, 'success'); rerenderRoute(); refreshPackDetail(); }, true); }
  function toggleFavourite(game) { const enabled = !state.favourites.has(game.id); FlashGamesStore.setFavourite(game.id, enabled); state.favourites = FlashGamesStore.getFavourites(); toast(enabled ? 'Added to favorites' : 'Removed from favorites', game.name, 'success'); rerenderRoute(); }

  let authWired = false;
  let authUnsub = null;
  let authFirstDone = false;
  let authFirstResolve = null;
  let authFirst = new Promise((resolve) => { authFirstResolve = resolve; });

  function isAdminUser(user, profile = {}) {
    const role = String(profile?.role || profile?.accountRole || '').toLowerCase();
    const email = String(user?.email || '').toLowerCase();
    return role === 'admin' || role === 'owner' || role.includes('admin') || role.includes('owner') || /admin|owner|itsmeh1/.test(email);
  }

  function wireAuth() {
    const auth = window.__flashFirebase?.auth;
    if (!auth || authWired) return;
    authWired = true;
    const unsub = auth.onAuthStateChanged(async (user) => {
      try { await loadUserProfile(user); }
      finally {
        if (!authFirstDone) { authFirstDone = true; authFirstResolve?.(true); }
      }
    });
    if (typeof unsub === 'function') authUnsub = unsub;
  }

  async function waitForAuth(maxMs = 2500) {
    try { await ensureFirebase(); } catch {}
    wireAuth();
    if (authFirstDone) return;
    await Promise.race([authFirst, new Promise((resolve) => setTimeout(resolve, maxMs))]);
  }

  async function loadUserProfile(user) {
    // Keep the cached profile while the same user's record reloads: a role-only
    // admin (no admin word in the email) must not lose their role during the
    // async read, or a slow reconnect would bounce them off #admin.
    const sameUser = !!user && state.user?.uid === user.uid;
    const prevProfile = sameUser ? (state.profile || {}) : {};
    const prevSocial = sameUser ? (state.socialProfile || {}) : {};
    state.user = user || null; state.profile = prevProfile; state.socialProfile = prevSocial; const db = window.__flashFirebase?.db;
    if (user && db) {
      try {
        const snapshot = await db.collection('users').doc(user.uid).get();
        state.profile = snapshot.exists ? (snapshot.data() || {}) : prevProfile;
      } catch { /* keep the cached profile: rules can block the read */ }
      try { const socialSnap = await db.collection('fg_profiles').doc(user.uid).get(); if (socialSnap.exists) state.socialProfile = socialSnap.data() || {}; } catch { /* social profile is optional */ }
    }
    renderProfile(); updateAdminVisibility(); ghSync(); state.notifications = user ? await FlashData.loadNotifications(user.uid) : []; renderNotifications(); ensureWarningNotice(); if (state.route === 'admin') await renderAdmin(); if (state.route === 'profile') renderProfilePage();
    const blocked = await enforceExclusions();
    if (blocked) stopLiveAccessWatch();
    else await enforceMaintenance();
    watchLiveAccess(user);
  }
  function updateAdminVisibility() {
    const allowed = isAdminUser(state.user, state.profile);
    $('#adminNav')?.classList.toggle('hidden', !allowed);
    if (!allowed && state.route === 'admin' && mountedRoute === 'admin') setRoute('home');
  }
  const ANNOUNCE_KEY = 'flashgames.announce.dismissed';
  function dismissedAnnouncements() {
    try { const v = JSON.parse(localStorage.getItem(ANNOUNCE_KEY) || '[]'); return new Set(Array.isArray(v) ? v.map(String) : []); } catch { return new Set(); }
  }
    let currentAnnouncementId = '';
  function renderAnnouncement() {
    // Announcements are island items: one quiet card per message.
    const dismissed = dismissedAnnouncements();
    const next = (state.announcements || []).find((a) => a && a.id && !dismissed.has(String(a.id)));
    if (!next) { currentAnnouncementId = ''; return; }
    currentAnnouncementId = String(next.id);
    const level = ['warn', 'critical'].includes(next.level) ? next.level : 'info';
    const markdown = String(next.markdown || '').trim();
    if (markdown) {
      window.FlashIsland?.notify({
        id: `announce-${next.id}`,
        title: next.title || 'Flash Games',
        caption: next.level === 'critical' ? 'Critical notice from staff' : next.level === 'warn' ? 'Notice from staff' : 'Global message from staff',
        markdown,
        buttons: announcementButtons(next),
        icon: level === 'info' ? 'megaphone' : 'triangle-alert',
        tone: level === 'info' ? '' : 'bad',
        timeout: 24000,
        onDismiss: () => markAnnouncementSeen(next.id)
      });
      return;
    }
    window.FlashIsland?.notify({
      id: `announce-${next.id}`,
      title: next.title || 'Flash Games',
      text: next.message || '',
      icon: level === 'info' ? 'megaphone' : 'triangle-alert',
      tone: level === 'info' ? '' : 'bad',
      timeout: 9000,
      actions: [{ label: 'Dismiss', onClick: () => dismissAnnouncement() }]
    });
  }
  // Buttons a moderator attaches to a Markdown message: in-app routes stay
  // inside the app, web links open in a new tab.
  function announcementButtons(next) {
    const buttons = Array.isArray(next.buttons) ? next.buttons.slice(0, 4) : [];
    return buttons
      .filter((button) => button && String(button.label || '').trim() && String(button.url || '').trim())
      .map((button) => {
        const url = String(button.url).trim();
        const external = /^https?:/i.test(url);
        return {
          label: String(button.label).trim(),
          icon: external ? 'external-link' : 'arrow-right',
          url: external ? url : '',
          onClick: external ? null : () => {
            const route = url.replace(/^#/, '');
            if (!route) return;
            if (typeof setRoute === 'function') setRoute(route);
            else location.hash = route;
          }
        };
      });
  }
  function markAnnouncementSeen(id) {
    if (!id) return;
    const set = dismissedAnnouncements(); set.add(String(id));
    try { localStorage.setItem(ANNOUNCE_KEY, JSON.stringify([...set].slice(-40))); } catch {}
  }
  function dismissAnnouncement() {
    markAnnouncementSeen(currentAnnouncementId);
    currentAnnouncementId = '';
    renderAnnouncement();
  }

  const NOTIF_ICONS = { warning: 'triangle-alert', moderator: 'shield', info: 'bell' };
  const NOTIF_ISLAND_KEY = 'flashgames.notifications.island.v1';
  function islandSeenNotifications() {
    try { const raw = JSON.parse(localStorage.getItem(NOTIF_ISLAND_KEY) || '[]'); return new Set(Array.isArray(raw) ? raw.map(String) : []); } catch { return new Set(); }
  }
  function markIslandNotification(id) {
    const seen = islandSeenNotifications(); seen.add(String(id));
    try { localStorage.setItem(NOTIF_ISLAND_KEY, JSON.stringify([...seen].slice(-80))); } catch {}
  }
  function renderNotifications() {
    // The feed lives in the Dynamic Island. Warnings are persistent items that
    // wait for an acknowledgement; every other notification is a normal card.
    const seen = islandSeenNotifications();
    const items = (state.notifications || [])
      .filter((n) => String(n.type || n.kind || 'info') !== 'warning')
      .slice().sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    items.filter((n) => n.id && !seen.has(String(n.id))).slice(0, 3).forEach((note) => {
      const type = String(note.type || note.kind || 'info');
      markIslandNotification(note.id);
      try {
        window.FlashIsland?.notify({
          id: `note-${note.id}`,
          title: note.title || 'Flash Games',
          text: note.message || note.body || '',
          icon: NOTIF_ICONS[type] || 'bell',
          tone: type === 'moderator' ? 'good' : '',
          timeout: 7600
        });
      } catch {}
    });
  }

  /* Warnings are not a feed item you can scroll past: they open a blocking
   * sheet that only closes when acknowledged. The acknowledgement is written
   * to Firestore when the rules allow it, and always kept locally so a failed
   * write never resurrects the same warning on the next reload. */
  const WARNING_ACK_KEY = 'flashgames.warnings.ack.v1';
  function warningAcks() { try { return JSON.parse(localStorage.getItem(WARNING_ACK_KEY) || '{}') || {}; } catch { return {}; } }
  function pendingWarning() {
    const acks = warningAcks();
    return (state.notifications || [])
      .filter((n) => String(n.type || n.kind || '') === 'warning' && !n.read && !acks[n.id])
      .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))[0] || null;
  }
  function ensureWarningNotice() {
    // Warnings are island notifications that wait for an acknowledgement,
    // not a second notification layer that covers the whole screen.
    const note = pendingWarning();
    if (!note) return;
    window.FlashIsland?.notify({
      id: `warning-${note.id || note.createdAt || 'mod'}`,
      title: note.title || 'Warning from moderation',
      text: note.message || note.body || '',
      icon: 'triangle-alert',
      tone: 'bad',
      size: 'large',
      timeout: 0,
      actions: [{
        label: 'I understand',
        icon: 'check',
        onClick: async () => {
          const acks = warningAcks(); acks[note.id] = Date.now();
          try { localStorage.setItem(WARNING_ACK_KEY, JSON.stringify(acks)); } catch {}
          note.read = true;
          try { await window.__flashFirebase?.db?.collection('notifications').doc(note.id).update({ read: true, readAt: Date.now() }); } catch {}
          renderNotifications();
          ensureWarningNotice();
        }
      }]
    });
  }

  /* ---------- member exclusions: ban / suspension / kick (5.4.3 ops deck) ---------- */
  const EXCLUSION_TIPS = {
    ban: [
      'Send an appeal from the button below; include your account email and what you were doing at the time.',
      'A moderator reviews appeals in the order they arrive — the reply appears in your mod mail thread.',
      'Do not create another account to get around this; that is treated as evasion and closes the appeal.'
    ],
    susp: [
      'Wait for the date above — access returns automatically when the suspension ends.',
      'If you think this was a mistake, message the moderators from the button below and include your account email.'
    ],
    kick: [
      'Sign in again to continue; the session, not the account, was ended.',
      'If this keeps happening, message the moderators and say what you were doing when you were removed.'
    ]
  };
  function paintExclusion(kind, title, blurb, reason) {
    const main = $('#app'); if (!main) return;
    document.body.classList.remove('player-open'); // close any live game layer behind the screen
    const overlay = $('#playerOverlay'); if (overlay) overlay.hidden = true;
    const tags = { ban: 'Account banned', susp: 'Account suspended', kick: 'Session ended' };
    const tips = EXCLUSION_TIPS[kind] || EXCLUSION_TIPS.ban;
    // The nav would paint over this screen while all views are gone; hide it
    // so the only way forward is the support button or a re-check.
    document.body.classList.add('excluded');
    main.innerHTML = `<section class="exclusion exclusion-${kind}">
      <div class="exclusion-card">
        <header class="exclusion-head">
          <span class="exclusion-tag">${esc(tags[kind] || 'Access')}</span>
          <h1>${title}</h1>
          <p>${blurb}</p>
        </header>
        <section class="exclusion-block">
          <h2>Reason</h2>
          <p>${reason ? esc(reason) : 'No reason was recorded for this action.'}</p>
        </section>
        <section class="exclusion-block">
          <h2>What you can do</h2>
          <ul>${tips.map((tip) => `<li>${tip}</li>`).join('')}</ul>
        </section>
        <div class="exclusion-actions">
          <button class="btn primary" type="button" data-open-modmail>${icon('message-square')} Message the moderators</button>
          <button class="btn" type="button" id="exclusionRefresh">${icon('refresh-cw')} Check again</button>
        </div>
        <p class="exclusion-ref">Account reference ${esc(String(state.user?.uid || 'guest').slice(0, 10))}</p>
      </div>
    </section>`;
    $('#exclusionRefresh')?.addEventListener('click', () => location.reload());
    refreshIcons(main);
  }
  async function enforceExclusions() {
    if (!state.user || isAdminUser(state.user, state.profile)) return false;
    const p = state.profile || {};
    let kickSeen = 0;
    try { kickSeen = Number(localStorage.getItem('flashgames.kick.seen') || 0); } catch {}
    const kickAt = Number(p.kickAt || 0);
    if (kickAt > kickSeen) {
      try { localStorage.setItem('flashgames.kick.seen', String(kickAt)); } catch {}
      try { await window.__flashFirebase?.auth?.signOut?.(); } catch {}
      state.user = null; state.profile = {};
      renderProfile(); updateAdminVisibility(); // runs before painting so nav refresh never repaints the screen
      paintExclusion('kick', 'You were kicked.', 'A moderator removed your session from Flash Games.', p.kickReason || '');
      return true;
    }
    if (p.banned || p.disabled) {
      paintExclusion('ban', 'Account banned.', 'This account is blocked from Flash Games.', p.banReason || '');
      return true;
    }
    const susp = Number(p.suspendedUntil || 0);
    if (susp > Date.now()) {
      paintExclusion('susp', 'Account suspended.', `You are suspended until ${new Date(susp).toLocaleString()}.`, p.suspendReason || '');
      return true;
    }
    return false;
  }
  /* Live access check: one small profile read every 10s, only while a game is
   * actually open and visible. The timer is started/stopped with the player,
   * so it costs nothing while browsing or sitting in a menu. */
  const LIVE_ACCESS_MS = 10000;
  let liveAccessTimer = 0;
  let liveAccessUid = '';
  let liveAccessBusy = false;
  function stopLiveAccessWatch() {
    if (liveAccessTimer) clearInterval(liveAccessTimer);
    liveAccessTimer = 0;
    liveAccessUid = '';
    liveAccessBusy = false;
  }
  function watchLiveAccess(user) {
    const uid = String(user?.uid || '');
    const db = window.__flashFirebase?.db;
    if (!uid || !db || !document.body.classList.contains('player-open')) { stopLiveAccessWatch(); return; }
    if (liveAccessTimer && liveAccessUid === uid) return;
    stopLiveAccessWatch();
    liveAccessUid = uid;
    liveAccessTimer = setInterval(checkLiveAccess, LIVE_ACCESS_MS);
  }
  async function checkLiveAccess() {
    if (liveAccessBusy || !liveAccessUid) return;
    if (document.hidden || navigator.onLine === false) return;
    if (!document.body.classList.contains('player-open')) return;
    const auth = window.__flashFirebase?.auth;
    const db = window.__flashFirebase?.db;
    const user = auth?.currentUser;
    if (!user || String(user.uid) !== liveAccessUid || !db) return;
    liveAccessBusy = true;
    try {
      const snapshot = await db.collection('users').doc(user.uid).get();
      if (!snapshot?.exists) return;
      const current = window.__flashFirebase?.auth?.currentUser;
      if (!current || String(current.uid) !== liveAccessUid) return;
      state.profile = { ...(state.profile || {}), ...(snapshot.data() || {}) };
      if (await enforceExclusions()) stopLiveAccessWatch();
    } catch { /* a dropped poll is harmless; the next tick retries */ }
    finally { liveAccessBusy = false; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkLiveAccess(); });

  async function enforceMaintenance() {
    if (!state.user || isAdminUser(state.user, state.profile)) return;
    const maintenance = await window.FlashData?.readMaintenance?.(); if (!maintenance?.enabled) return; const main = $('#app'); if (!main) return;
    const shutdown = String(maintenance.mode || 'maintenance') === 'shutdown';
    main.innerHTML = shutdown
      ? `<section class="maintenance glass shutdown"><div class="maintenance-icon">${icon('power')}</div><h1>Flash Games has been shut down.</h1><p>${esc(maintenance.message || 'The service is temporarily offline. Check back later.')}</p><button class="btn" id="maintenanceRefresh">${icon('power')} Try to power on</button></section>`
      : `<section class="maintenance glass"><div class="maintenance-icon">${icon('wrench')}</div><h1>Flash Games is updating.</h1><p>${esc(maintenance.message || 'Please check back soon.')}</p><button class="btn" id="maintenanceRefresh">${icon('refresh-cw')} Check again</button></section>`;
    $('#maintenanceRefresh')?.addEventListener('click', () => location.reload()); refreshIcons(main);
  }

  function handleClick(event) {
    if (event.target.closest('.replay-shell-tour')) { openShellTour(true); return; }
    const sectionButton = event.target.closest('[data-games-section]');
    if (sectionButton) {
      state.gamesSection = sectionButton.dataset.gamesSection;
      localStorage.setItem('flashgames.section', state.gamesSection);
      if (state.route !== 'games') setRoute('games');
      else paintView(renderGames);
      return;
    }
    const routeButton = event.target.closest('[data-route]'); if (routeButton) { event.preventDefault(); setRoute(routeButton.dataset.route); return; }
    const close = event.target.closest('[data-close]'); if (close) { closePanel(close.dataset.close); return; }
    if (event.target.closest('#openSearch')) { openSearch(); return; }
    if (event.target.closest('#openProfile')) { setRoute('profile'); return; }
    if (event.target.closest('.open-modmail, [data-open-modmail]')) {
      (async () => {
        try {
          const firebase = await ensureFirebase();
          if (!firebase?.auth?.currentUser) {
            toast('Sign in to message the moderators', 'Open Profile and sign in first.', 'info');
            setRoute('profile');
            return;
          }
          const social = await ensureFeature('social');
          const releaseModalSocial = () => {
            if (state.route === 'social') return;
            try { window.FlashSocial?.unmount?.(); } catch {}
            unloadFeature('social');
            unloadFirebaseIfIdle();
            unloadAuthIfIdle();
          };
          social?.openModmail?.(releaseModalSocial);
          // If the modal could not open (no database, etc.), release right away.
          if (!document.getElementById('modmailBackdrop')) releaseModalSocial();
        } catch {}
      })();
      return;
    }
    if (event.target.closest('.open-legal, [data-open-legal]')) { openLegal(); return; }
    if (event.target.closest('.open-diagnostics, #openDiagnostics')) { ensureFeature('extras').then((extras) => extras?.openDiagnostics?.()).catch(() => {}); return; }
    if (event.target.closest('#closePlayer')) { closePlayer(); return; }
    const category = event.target.closest('[data-category]'); if (category) { state.category = category.dataset.category; renderStore(); return; }
    const packAction = event.target.closest('[data-pack-action]'); if (packAction) { const packCard = packAction.closest('[data-pack-id]'); if (packCard && packCard.dataset.packId) { if (packAction.dataset.packAction === 'view') openPackDetail(packCard.dataset.packId); else installPackFlow(packCard.dataset.packId); } return; }
    const searchGame = event.target.closest('[data-search-game]'); if (searchGame) { const game = gamesUniverse().find((item) => item.id === searchGame.dataset.searchGame); if (game) { closePanel('searchBackdrop'); playGame(game); } return; }
    const action = event.target.closest('[data-game-action]'); if (!action) return;
    const card = action.closest('[data-game-id]'); const id = action.dataset.gameId || card?.dataset.gameId;
    // gamesUniverse() collapses one entry per file, so a catalogue row can own
    // the URL and hide the Eaglercraft client's own id. Without this fallback
    // Play/Install on those cards was a silent no-op.
    const game = gamesUniverse().find((item) => item.id === id)
      || state.installed.find((item) => item.id === id)
      || state.eaglerClients.find((item) => item.id === id);
    if (!game) return;
    if (action.dataset.gameAction === 'bedrock-clear') {
      Promise.all(BEDROCK_STORES.map((name) => caches.delete(name).catch(() => false)))
        .then(() => toast('Bedrock data cleared', 'The game pack will download again on the next launch.', 'success'));
      return;
    }
    if (action.dataset.gameAction === 'details') { openGameDetails(game); return; }
    if (action.dataset.gameAction === 'play') { playGame(game, { runtime: action.closest('.eg2') ? egNova.runtime : '' }); return; }
    if (action.dataset.gameAction === 'install' && game.zone === 'LUMIN') { playGame(game); return; } if (action.dataset.gameAction === 'install') installGame(game); if (action.dataset.gameAction === 'remove') removeGame(game); if (action.dataset.gameAction === 'favorite') toggleFavourite(game);
    if (action.dataset.gameAction === 'boost') { state.performance = !state.performance; localStorage.setItem('flashgames.performance', state.performance ? '1' : '0'); applyPreferences(); toast(state.performance ? 'Performance mode on' : 'Performance mode off', 'Only interface effects are reduced.', 'success'); }
  }

  function showSettingsSection(section) {
    const panels = $$('#settingsView [data-settings-panel]');
    if (!panels.length) return;
    const next = panels.some((panel) => panel.dataset.settingsPanel === section) ? section : 'appearance';
    state.settingsSection = next;
    $$('#settingsView .settings-nav [data-settings-section]').forEach((button) => {
      const active = button.dataset.settingsSection === next;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    });
    panels.forEach((panel) => {
      const active = panel.dataset.settingsPanel === next;
      panel.hidden = !active;
      panel.classList.toggle('active', active);
    });
  }

  function handleSettings() {
    $$('.ui-choices button').forEach((button) => button.addEventListener('click', () => setUi(button.dataset.ui)));
    $$('.settings-nav [data-settings-section]').forEach((button) => button.addEventListener('click', () => {
      showSettingsSection(button.dataset.settingsSection);
      if (matchMedia('(max-width: 760px)').matches) $('#settingsView .settings-panels')?.scrollIntoView({ behavior: state.motion ? 'smooth' : 'auto', block: 'start' });
    }));
    $$('.design-choices button').forEach((button) => button.addEventListener('click', () => setDesign(button.dataset.design)));
    $$('.theme-choices button').forEach((button) => button.addEventListener('click', () => { setTheme(button.dataset.theme); applyPreferences(); }));
    $$('.accent-picker').forEach((picker) => picker.addEventListener('input', (event) => { state.accent = event.target.value; localStorage.setItem('flashgames.accent', state.accent); applyPreferences(); }));
    $$('.accent-swatch').forEach((button) => button.addEventListener('click', () => { state.accent = button.dataset.accent; localStorage.setItem('flashgames.accent', state.accent); applyPreferences(); }));
    $$('.bg-picker').forEach((picker) => picker.addEventListener('input', (event) => { state.customBg = event.target.value; localStorage.setItem('flashgames.bg', state.customBg); applyPreferences(); }));
    $$('.bg-reset').forEach((button) => button.addEventListener('click', () => { state.customBg = ''; localStorage.removeItem('flashgames.bg'); applyPreferences(); }));
    $$('.reset-look').forEach((button) => button.addEventListener('click', () => {
      state.design = 'latest';
      state.accent = '#ff5c35';
      state.customBg = '';
      localStorage.setItem('flashgames.design', 'latest');
      localStorage.setItem('flashgames.accent', '#ff5c35');
      localStorage.removeItem('flashgames.bg');
      applyPreferences();
      toast('Look reset', 'The Latest shell and default colours are back.', 'success');
    }));
    $$('.opacity-range').forEach((range) => range.addEventListener('input', (event) => { state.opacity = Number(event.target.value); localStorage.setItem('flashgames.opacity', String(state.opacity)); applyPreferences(); }));
    $$('.blur-range').forEach((range) => range.addEventListener('input', (event) => { state.blur = Number(event.target.value); localStorage.setItem('flashgames.blur', String(state.blur)); applyPreferences(); }));
    $$('.toggle-motion').forEach((row) => row.addEventListener('click', () => { state.motion = !state.motion; localStorage.setItem('flashgames.motion', state.motion ? '1' : '0'); applyPreferences(); }));
    $$('.toggle-performance').forEach((row) => row.addEventListener('click', () => { state.performance = !state.performance; localStorage.setItem('flashgames.performance', state.performance ? '1' : '0'); applyPreferences(); }));
    $$('.optimizer-open').forEach((row) => row.addEventListener('click', () => openOptimizer()));
    $$('.cloak-open').forEach((row) => row.addEventListener('click', () => { try { window.FlashCloak?.launch?.(); } catch {} }));
    $$('.clear-library').forEach((row) => row.addEventListener('click', () => confirmDialog('Clear library?', 'All locally installed game files will be removed.', async () => { await FlashGamesStore.clearGameCache(); await loadInstalled(); renderProfile(); toast('Library cleared', 'Your installed games were removed.', 'success'); setRoute('games'); }, true)));
  }

  function handleSearch() {
    const input = $('#searchInput'); if (!input) return;
    input.addEventListener('input', () => { state.query = input.value; state.searchIndex = 0; clearTimeout(state.searchTimer); state.searchTimer = setTimeout(renderSearchResults, 60); });
    input.addEventListener('keydown', (event) => {
      const key = `${state.query.trim().toLowerCase()}|${state.searchZone || 'all'}`;
      const results = state.searchListKey === key && state.searchList?.length ? state.searchList : searchMatches();
      if (event.key === 'ArrowDown') { event.preventDefault(); state.searchIndex = Math.min(state.searchIndex + 1, Math.max(0, results.length - 1)); renderSearchResults(); $('#searchResults .search-result.active')?.scrollIntoView({ block: 'nearest' }); }
      if (event.key === 'ArrowUp') { event.preventDefault(); state.searchIndex = Math.max(0, state.searchIndex - 1); renderSearchResults(); $('#searchResults .search-result.active')?.scrollIntoView({ block: 'nearest' }); }
      if (event.key === 'Enter' && results[state.searchIndex]) {
        const query = state.query.trim();
        state.query = '';
        closePanel('searchBackdrop');
        playGame(results[state.searchIndex]);
        if (query) {
          try {
            const recents = JSON.parse(localStorage.getItem('flashgames.searches') || '[]').filter((q) => q !== query);
            recents.unshift(query);
            localStorage.setItem('flashgames.searches', JSON.stringify(recents.slice(0, 6)));
          } catch {}
        }
      }
      if (event.key === 'Escape') closePanel('searchBackdrop');
    });
  }

  function handleGlobalKeys(event) { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); openSearch(); } if (event.key === 'Escape') { document.getElementById('packDetailBackdrop')?.remove(); document.getElementById('diagBackdrop')?.remove(); document.getElementById('customInstallBackdrop')?.remove(); closePanel('searchBackdrop'); closePanel('userManagementBackdrop'); closePlayer(); } }

  const ozSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function optimizerBenchmark(withLoad, ms = 1400) {
    return new Promise((resolve) => {
      const cv = document.createElement('canvas');
      cv.width = 240; cv.height = 140;
      cv.style.cssText = 'position:fixed;left:-9999px;top:0;width:240px;height:140px;z-index:-1';
      document.body.appendChild(cv);
      const ctx = cv.getContext('2d');
      let frames = 0;
      const t0 = performance.now();
      const tick = () => {
        frames++;
        if (withLoad) {
          const t = performance.now();
          ctx.fillStyle = '#0b0d12'; ctx.fillRect(0, 0, 240, 140);
          ctx.fillStyle = '#ff5c35';
          for (let i = 0; i < 220; i++) {
            const x = (Math.sin(t / 300 + i) * 110 + 120) | 0;
            const y = (Math.cos(t / 430 + i * 1.7) * 60 + 70) | 0;
            ctx.fillRect(x, y, 3, 3);
          }
        }
        const dt = performance.now() - t0;
        if (dt >= ms) { cv.remove(); resolve(frames / (dt / 1000)); return; }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  function optimizerStorageSpeed() {
    try {
      const blob = 'x'.repeat(256 * 1024);
      const probe = 'flashgames.oz-probe';
      const t0 = performance.now();
      for (let i = 0; i < 16; i++) localStorage.setItem(probe, blob + String(i % 10));
      for (let i = 0; i < 16; i++) localStorage.getItem(probe);
      const dt = performance.now() - t0;
      localStorage.removeItem(probe);
      return 5.24 / (dt / 1000);
    } catch { return 0; }
  }

  function openOptimizer() {
    document.getElementById('optimizerBackdrop')?.remove();
    const oz = {
      target: Number(localStorage.getItem('flashgames.optimizer.target')) || 60,
      feel: localStorage.getItem('flashgames.optimizer.feel') || 'balanced',
      session: localStorage.getItem('flashgames.optimizer.session') || 'long'
    };
    const backdrop = document.createElement('div');
    backdrop.id = 'optimizerBackdrop'; backdrop.className = 'modal-backdrop';
    backdrop.innerHTML =
      `<section class="modal-card optimizer-card" role="dialog" aria-modal="true">` +
      `<div class="panel-head"><div><h2>Get your target FPS</h2></div><button class="icon-btn" data-optimizer-close aria-label="Close"><i data-lucide="x"></i></button></div>` +
      `<div id="optimizerBody"></div>` +
      `<p class="panel-note" id="optimizerStatus"></p></section>`;
    document.body.appendChild(backdrop);
    refreshIcons(backdrop);
    const body = () => backdrop.querySelector('#optimizerBody');
    const status = () => backdrop.querySelector('#optimizerStatus');
    const close = () => backdrop.remove();
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop || e.target.closest('[data-optimizer-close]')) close(); });

    const seg = (cls, items, cur, fmt) => `<div class="segmented ${cls}">${items.map(([key, label]) => `<button data-${fmt(1)}="${key}" class="${cur === key ? 'active' : ''}">${label}</button>`).join('')}</div>`;

    function mark(t, st) {
      const li = backdrop.querySelector(`.optimizer-steps [data-t="${t}"]`);
      if (li) { li.dataset.state = st; li.querySelector('.oz-dot')?.classList.add(st); }
    }

    function stepIntro() {
      body().innerHTML =
        `<p class="panel-note">This walkthrough measures your device, asks a few questions, and tunes Flash Games itself so gameplay and interface hit your target FPS — or better where the hardware allows.</p>` +
        `<div class="dialog-actions"><button class="btn primary" id="optimizerBegin">Run tests</button></div>`;
      body().querySelector('#optimizerBegin')?.addEventListener('click', stepQuestions);
    }

    function stepQuestions() {
      body().innerHTML =
        `<div class="optimizer-q"><strong>Target FPS</strong>${seg('optimizer-target', [['30','30'],['60','60'],['120','120']], String(oz.target), () => 'target')}<small class="oz-hint">What smoothness should feel like. 60 is the sane default; 120 for high-refresh screens.</small></div>` +
        `<div class="optimizer-q"><strong>Interface feel</strong>${seg('optimizer-feel', [['fast','Max speed'],['balanced','Balanced'],['full','Full effects']], oz.feel, () => 'feel')}<small class="oz-hint">Full effects stay enabled only if your device clearly has headroom.</small></div>` +
        `<div class="optimizer-q"><strong>Session style</strong>${seg('optimizer-session', [['short','Shorter bursts'],['long','Long sessions']], oz.session, () => 'session')}<small class="oz-hint">Long sessions get extra in-game relief (Performance+).</small></div>` +
        `<div class="dialog-actions"><button class="btn primary" id="optimizerRun">Start tests</button></div>`;
      const wire = (cls, key, cast) => body().querySelectorAll(`.${cls} button`).forEach((b) => b.addEventListener('click', () => {
        oz[key] = cast ? Number(b.dataset[key]) : b.dataset[key];
        b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      }));
      wire('optimizer-target', 'target', true);
      wire('optimizer-feel', 'feel', false);
      wire('optimizer-session', 'session', false);
      body().querySelector('#optimizerRun')?.addEventListener('click', stepTests);
    }

    async function stepTests() {
      body().innerHTML =
        `<ul class="optimizer-steps">` +
        `<li data-t="device"><span class="oz-dot"></span><span>Device profile (cores · memory · network)</span></li>` +
        `<li data-t="storage"><span class="oz-dot"></span><span>Storage speed</span></li>` +
        `<li data-t="fps"><span class="oz-dot"></span><span>Idle FPS (interface baseline)</span></li>` +
        `<li data-t="load"><span class="oz-dot"></span><span>Loaded FPS (render stress)</span></li></ul>` +
        `<div class="dialog-actions"><span class="panel-note">Measuring…</span></div>`;
      status().textContent = '';
      try {
        mark('device', 'run');
        const mem = Number(navigator.deviceMemory || 0), cores = Number(navigator.hardwareConcurrency || 0);
        const conn = navigator.connection || {};
        oz.hw = { memory: mem, cores, net: conn.effectiveType ? conn.effectiveType + (conn.downlink ? ' · ~' + conn.downlink + ' Mbps' : '') : '—' };
        await ozSleep(180); mark('device', 'done');
        mark('storage', 'run');
        oz.storageMps = optimizerStorageSpeed();
        await ozSleep(120); mark('storage', 'done');
        mark('fps', 'run');
        oz.fpsIdle = await optimizerBenchmark(false, 1400);
        mark('fps', 'done');
        mark('load', 'run');
        oz.fpsLoad = await optimizerBenchmark(true, 1400);
        mark('load', 'done');
        await ozSleep(220);
        stepResults();
      } catch { status().textContent = 'A test failed — try again.'; }
    }

    function stepResults() {
      const need = oz.fpsLoad < oz.target - 3;
      const headroom = oz.fpsIdle / Math.max(1, oz.target);
      const plan = [
        { checked: need || (oz.hw.memory > 0 && oz.hw.memory <= 4), label: 'Performance mode', why: 'Solid surfaces — no glass compositing while rendering' },
        { checked: (need || oz.feel !== 'full') && headroom < 1.35, label: 'Motion off', why: 'Reclaims the animation frame budget' },
        { checked: oz.target >= 90 || need, label: 'Minimal glass', why: 'Blur 14px · opacity 52%' },
        { checked: oz.session !== 'short' && (need || oz.target >= 60), label: 'Player Performance+', why: 'HUD effects off during games' }
      ];
      const net = oz.hw.cores ? `${oz.hw.cores} cores · ${oz.hw.memory ? oz.hw.memory + ' GB' : 'mem n/a'} · ${oz.hw.net}` : '—';
      body().innerHTML =
        `<div class="optimizer-facts">${net} · storage ~${oz.storageMps.toFixed(1)} MB/s · idle ${Math.round(oz.fpsIdle)} fps · loaded ${Math.round(oz.fpsLoad)} fps</div>` +
        `<div class="optimizer-plan">${plan.map((p, i) => `<label><input type="checkbox" data-oz-item="${i}" ${p.checked ? 'checked' : ''}><span><strong>${p.label}</strong><small>${p.why}</small></span></label>`).join('')}</div>` +
        `<div class="dialog-actions"><button class="btn primary" id="optimizerApply">Apply optimizations</button></div>`;
      body().querySelector('#optimizerApply')?.addEventListener('click', () => {
        body().querySelectorAll('[data-oz-item]').forEach((cb) => { plan[Number(cb.dataset.ozItem)].checked = cb.checked; });
        applyPlan(plan);
        stepDone();
      });
    }

    function applyPlan(plan) {
      plan.forEach((p) => {
        if (p.label === 'Performance mode') localStorage.setItem('flashgames.performance', p.checked ? '1' : '0');
        if (p.label === 'Motion off') localStorage.setItem('flashgames.motion', p.checked ? '0' : '1');
        if (p.label === 'Minimal glass') { localStorage.setItem('flashgames.opacity', '52'); localStorage.setItem('flashgames.blur', '14'); }
        if (p.label === 'Player Performance+') localStorage.setItem('flashgames.perfplus', p.checked ? '1' : '0');
      });
      localStorage.setItem('flashgames.optimizer.done', '1');
      localStorage.setItem('flashgames.optimizer.target', String(oz.target));
      localStorage.setItem('flashgames.optimizer.feel', oz.feel);
      localStorage.setItem('flashgames.optimizer.session', oz.session);
      state.performance = localStorage.getItem('flashgames.performance') === '1';
      state.motion = localStorage.getItem('flashgames.motion') !== '0';
      state.opacity = Number(localStorage.getItem('flashgames.opacity')) || state.opacity;
      state.blur = Number(localStorage.getItem('flashgames.blur')) || state.blur;
      applyPreferences(); rerenderRoute();
      toast('Optimized', `Target ${oz.target} FPS profile applied.`, 'success');
    }

    async function stepDone() {
      body().innerHTML = `<p class="panel-note">Applied. Quick re-check…</p>`;
      status().textContent = '';
      const after = await optimizerBenchmark(false, 1000);
      body().innerHTML =
        `<h3>Done</h3>` +
        `<p class="panel-note">Idle ~${Math.round(after)} fps (was ~${Math.round(oz.fpsIdle)}). The ${oz.target} FPS profile is saved — re-run anytime from Settings ⇢ Setup Optimizer.</p>` +
        `<div class="dialog-actions"><button class="btn primary" data-optimizer-close>Finish</button></div>`;
    }

    stepIntro();
  }

  function noticeOptimizer() {
    try {
      if (window.__CLOAKED__) return; if (window.__OZN_SEEN__) return;
      if ([...document.querySelectorAll('.modal-backdrop')].some((node) => !node.hidden)) { setTimeout(noticeOptimizer, 1800); return; }
      window.__OZN_SEEN__ = true;
      if (localStorage.getItem('flashgames.optimizer.done') === '1' || localStorage.getItem('flashgames.optimizer.notice') === '0') return;
      const backdrop = document.createElement('div');
      backdrop.id = 'optimizerNotice'; backdrop.className = 'modal-backdrop';
      backdrop.innerHTML =
        `<section class="modal-card" role="dialog" aria-modal="true">` +
        `<div class="panel-head"><div><h2>Setup Optimizer</h2></div><button class="icon-btn" data-ozn-close aria-label="Close"><i data-lucide="x"></i></button></div>` +
        `<p class="panel-note">A guided walkthrough: quick device tests, you set a target FPS, and Flash Games tunes itself to reach it — or better.</p>` +
        `<label class="cloak-ask-toggle"><input type="checkbox" id="optimizerDontNotice"><span><strong>Don't show again</strong><small>Dismisses this startup prompt for good.</small></span></label>` +
        `<div class="dialog-actions"><button class="btn" id="optimizerLater">Not now</button><button class="btn primary" id="optimizerGo"><i data-lucide="sliders-horizontal"></i> Open it</button></div></section>`;
      document.body.appendChild(backdrop);
      refreshIcons(backdrop);
      const close = () => backdrop.remove();
      const stay = () => { if (backdrop.querySelector('#optimizerDontNotice')?.checked) localStorage.setItem('flashgames.optimizer.notice', '0'); };
      backdrop.addEventListener('click', (e) => { if (e.target === backdrop || e.target.closest('[data-ozn-close]')) { stay(); close(); } });
      backdrop.querySelector('#optimizerLater')?.addEventListener('click', () => { stay(); close(); });
      backdrop.querySelector('#optimizerGo')?.addEventListener('click', () => { close(); openOptimizer(); });
    } catch {}
  }

  /* ---------- Game Mode: custom in-game HUD (widgets + shortcut + editor) ---------- */
  const GM_TYPES = {
    fps:       { label: 'FPS counter',      icon: 'activity',            group: 'Performance' },
    frame:     { label: 'Frame time',       icon: 'gauge',               group: 'Performance' },
    memory:    { label: 'Memory',           icon: 'memory-stick',        group: 'Performance' },
    net:       { label: 'Connection',       icon: 'wifi',                group: 'Performance' },
    keys:      { label: 'Keystrokes',       icon: 'keyboard',            group: 'Input' },
    stats:     { label: 'Input stats',      icon: 'mouse-pointer-click', group: 'Input' },
    gamepad:   { label: 'Controller',       icon: 'gamepad-2',           group: 'Input' },
    clock:     { label: 'Clock',            icon: 'clock',               group: 'Time' },
    date:      { label: 'Date',             icon: 'calendar-days',       group: 'Time' },
    timer:     { label: 'Session timer',    icon: 'hourglass',           group: 'Time' },
    stopwatch: { label: 'Stopwatch',        icon: 'timer',               group: 'Time' },
    battery:   { label: 'Battery',          icon: 'battery-medium',      group: 'Device' },
    media:     { label: 'Now playing',      icon: 'music',               group: 'Device' },
    confer:    { label: 'Social',           icon: 'users',               group: 'Social', hint: 'Open calls and messages over the game.' },
    note:      { label: 'Note',             icon: 'sticky-note',         group: 'Custom', custom: 1, hint: 'Pin a short message over the game.' },
    counter:   { label: 'Counter',          icon: 'hash',                group: 'Custom', custom: 1, hint: 'Tap to count deaths, wins or attempts.' },
    link:      { label: 'Link',             icon: 'link',                group: 'Custom', custom: 1, hint: 'A one-tap shortcut to any page.' }
  };
  const GM_ORDER = Object.keys(GM_TYPES);
  const GM_GROUPS = ['Performance', 'Input', 'Time', 'Device', 'Social', 'Custom'];
  const GM_STYLES = [['solid', 'Solid'], ['outline', 'Outline'], ['ghost', 'Ghost'], ['accent', 'Accent'], ['light', 'Light']];
  const GM_SIZE_MIN = 0.7, GM_SIZE_MAX = 2;
  const gmUid = () => 'w' + Math.random().toString(36).slice(2, 9);
  const gmClamp = (v, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) ? Number(v) : 50));
  const gmNum = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const gmLS = (k) => 'flashgames.gamemode.' + k;
  const gmGet = (k, d) => { try { return localStorage.getItem(gmLS(k)) ?? d; } catch { return d; } };
  const gmSet = (k, v) => { try { localStorage.setItem(gmLS(k), v); } catch {} };
  const gmHost = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'Link'; } };

  function gmBaseSize() { return gmNum(gmGet('scale', '1'), 1, GM_SIZE_MIN, GM_SIZE_MAX); }
  function gmBaseOpacity() { return gmNum(gmGet('opacity', '78'), 78, 10, 100); }

  function gmNormalize(w) {
    const type = GM_TYPES[w && w.type] ? w.type : 'note';
    const base = gmBaseSize();
    return {
      id: (w && typeof w.id === 'string' && w.id) ? w.id : gmUid(),
      type,
      x: gmClamp(w && w.x, 0, 100),
      y: gmClamp(w && w.y, 0, 100),
      on: w && w.on === 0 ? 0 : 1,
      label: w && typeof w.label === 'string' ? w.label.slice(0, 24) : '',
      icon: w && typeof w.icon === 'string' ? w.icon.slice(0, 32) : '',
      style: (w && GM_STYLES.some(([s]) => s === w.style)) ? w.style : 'solid',
      size: gmNum(w && w.size, base, GM_SIZE_MIN, GM_SIZE_MAX),
      opacity: gmNum(w && w.opacity, gmBaseOpacity(), 10, 100),
      radius: gmNum(w && w.radius, 12, 0, 28),
      accent: (w && typeof w.accent === 'string' && /^#[0-9a-f]{6}$/i.test(w.accent)) ? w.accent : '',
      text: w && typeof w.text === 'string' ? w.text.slice(0, 180) : '',
      url: w && typeof w.url === 'string' ? w.url.slice(0, 300) : '',
      count: w && Number.isFinite(Number(w.count)) ? Math.round(Number(w.count)) : 0
    };
  }

  function gmDefaultLayout() {
    return [
      { id: gmUid(), type: 'fps',    x: 3,  y: 5,  on: 1, style: 'solid' },
      { id: gmUid(), type: 'keys',   x: 3,  y: 69, on: 1, style: 'solid' },
      { id: gmUid(), type: 'clock',  x: 86, y: 5,  on: 1, style: 'solid' },
      { id: gmUid(), type: 'timer',  x: 86, y: 19, on: 1, style: 'solid' },
      { id: gmUid(), type: 'confer', x: 45, y: 88, on: 1, style: 'ghost' }
    ].map(gmNormalize);
  }
  function gmLoadLayout() {
    try {
      const raw = JSON.parse(localStorage.getItem(gmLS('layout')) || 'null');
      if (Array.isArray(raw)) {
        const clean = raw.filter((w) => w && GM_TYPES[w.type]).map(gmNormalize);
        if (clean.length) return clean;
      }
    } catch {}
    return gmDefaultLayout();
  }
  const gmLayout = gmLoadLayout();
  let gmHot = String(gmGet('hotkey', 'Ctrl+Shift+G'));

  /* --- shortcut labels (letters, digits, punctuation, function keys) --- */
  const GM_CODE_LABELS = {
    Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backspace: 'Backspace', Delete: 'Delete',
    Escape: 'Esc', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
    CapsLock: 'Caps', ContextMenu: 'Menu', NumpadAdd: 'Num +', NumpadSubtract: 'Num -',
    NumpadMultiply: 'Num *', NumpadDivide: 'Num /', NumpadDecimal: 'Num .', NumpadEnter: 'Num Enter'
  };
  function gmKeyLabel(code) {
    const c = String(code || '');
    if (/^Key[A-Z]$/.test(c)) return c.slice(3);
    if (/^Digit[0-9]$/.test(c)) return c.slice(5);
    if (/^Numpad[0-9]$/.test(c)) return 'Num ' + c.slice(6);
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(c)) return c;
    return GM_CODE_LABELS[c] || c.replace(/^Intl/, '');
  }
  function gmReadHot(hk) { return String(hk || '').split('+').filter(Boolean).map(gmKeyLabel).join(' + ') || 'Not set'; }
  const GM_MODS = ['Ctrl', 'Meta', 'Alt', 'Shift'];
  function gmComboOf(e) {
    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.metaKey) parts.push('Meta');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    const key = gmKeyLabel(e.code || '');
    // A bare modifier is not a shortcut; the recorder keeps listening.
    if (!key || GM_MODS.includes(key)) return '';
    parts.push(key);
    return parts.join('+');
  }

  /* --- widget rendering --- */
  function gmKeysHTML() {
    return '<div class="gm-keys">' +
      '<div class="gm-krow"><span class="gm-key" data-gm-code="KeyW">W</span></div>' +
      '<div class="gm-krow"><span class="gm-key" data-gm-code="KeyA">A</span><span class="gm-key" data-gm-code="KeyS">S</span><span class="gm-key" data-gm-code="KeyD">D</span></div>' +
      '<div class="gm-krow"><span class="gm-key gm-wide" data-gm-code="Space">Space</span></div>' +
      '<div class="gm-krow"><span class="gm-mbtn"><b data-gm-cps="0">0</b><small>lmb</small></span><span class="gm-mbtn"><b data-gm-cps="2">0</b><small>rmb</small></span></div>' +
      '</div>';
  }

  function gmBodyHTML(w) {
    const label = w.label || GM_TYPES[w.type].label;
    switch (w.type) {
      case 'fps':       return `<span class="gm-dot" data-gm-dot></span><b class="gm-big" data-gm-live="fps">--</b><span class="gm-sub">${esc(label === 'FPS counter' ? 'fps' : label)}</span>`;
      case 'frame':     return `<b class="gm-big" data-gm-live="frame">--</b><span class="gm-sub">${esc(w.label || 'ms')}</span>`;
      case 'memory':    return `<b class="gm-big" data-gm-live="mem">--</b><span class="gm-sub">${esc(label === 'Memory' ? 'ram' : label)}</span>`;
      case 'net':       return `<span class="gm-dot" data-gm-dot></span><b class="gm-big" data-gm-live="net">--</b><span class="gm-sub">${esc(label === 'Connection' ? 'net' : label)}</span>`;
      case 'keys':      return gmKeysHTML() + (w.label ? `<span class="gm-sub">${esc(w.label)}</span>` : '');
      case 'stats':     return `<span class="gm-pair"><b data-gm-live="kps">0</b><small>keys</small></span><span class="gm-pair"><b data-gm-live="cps">0</b><small>clicks</small></span>`;
      case 'gamepad':   return `${icon('gamepad-2')}<b class="gm-big" data-gm-live="pad">0</b><span class="gm-sub">${esc(label === 'Controller' ? 'pads' : label)}</span>`;
      case 'clock':     return `<b class="gm-big" data-gm-live="clock">--:--</b>` + (w.label ? `<span class="gm-sub">${esc(w.label)}</span>` : '');
      case 'date':      return `<b class="gm-big" data-gm-live="date">—</b>` + (w.label ? `<span class="gm-sub">${esc(w.label)}</span>` : '');
      case 'timer':     return `<b class="gm-big" data-gm-live="timer">0:00</b><span class="gm-sub">${esc(label === 'Session timer' ? 'session' : label)}</span>`;
      case 'stopwatch': return `<b class="gm-big" data-gm-live="stopwatch">0:00.0</b><span class="gm-sub gm-act" data-gm-act="stopwatch">${gmStopwatch.on ? 'pause' : 'start'}</span>` + (w.label ? `<span class="gm-sub">${esc(w.label)}</span>` : '');
      case 'battery':   return `<b class="gm-big" data-gm-live="batt">--%</b><span class="gm-sub" data-gm-live="battsub">batt</span>`;
      case 'media':     return `<span class="gm-media">${icon('music')}<span data-gm-live="media">Nothing playing</span></span>`;
      case 'confer':    return `<button class="gm-chip" data-gm-act="confer" type="button">${icon(GM_TYPES.confer.icon)}<span>${esc(label)}</span></button>`;
      case 'note':      return `<span class="gm-note">${esc(w.text || label)}</span>`;
      case 'counter':   return `<button class="gm-counter" data-gm-act="counter" type="button"><b data-gm-live="count">${Number(w.count) || 0}</b><span>${esc(label === 'Counter' ? 'count' : label)}</span></button>`;
      case 'link':      return `<button class="gm-link" data-gm-act="link" type="button">${icon('external-link')}<span>${esc(w.label || gmHost(w.url))}</span></button>`;
      default:          return '';
    }
  }
  const GM_ACTS = { counter: 1, link: 1, confer: 1, stopwatch: 1 };

  function gmStyleVars(el, w) {
    el.style.setProperty('--gw-scale', String(w.size));
    el.style.setProperty('--gw-op', String(w.opacity));
    el.style.setProperty('--gw-radius', `${w.radius}px`);
    if (w.accent) el.style.setProperty('--gw-accent', w.accent);
    else el.style.removeProperty('--gw-accent');
  }
  function gmPlaceWidget(el, w) {
    const host = el?.parentElement;
    if (!host || !w) return;
    const maxX = Math.max(0, host.clientWidth - el.offsetWidth);
    const maxY = Math.max(0, host.clientHeight - el.offsetHeight);
    const x = Math.min(100, Math.max(0, Number(w.x) || 0));
    const y = Math.min(100, Math.max(0, Number(w.y) || 0));
    el.style.left = `${(x / 100) * maxX}px`;
    el.style.top = `${(y / 100) * maxY}px`;
  }
  function gmPlaceAll(root = gmLayer()) {
    root.querySelectorAll('.gm-widget').forEach((el) => {
      const w = gmLayout.find((item) => item.id === el.dataset.gmId);
      if (w) gmPlaceWidget(el, w);
    });
  }
  function gmWidgetEl(w) {
    const el = document.createElement('div');
    const interactive = !!GM_ACTS[w.type];
    el.className = `gm-widget gm-widget-${w.type} gm-style-${w.style}` + (interactive ? ' gm-clickable' : '');
    el.dataset.gmId = w.id;
    if (!w.on) el.classList.add('gm-off');
    if (w.accent) el.style.setProperty('--gw-accent', w.accent);
    gmStyleVars(el, w);
    const glyph = w.icon && !['keys', 'confer', 'gamepad', 'media', 'link'].includes(w.type) ? `<i data-lucide="${esc(w.icon)}"></i>` : '';
    el.innerHTML = glyph + gmBodyHTML(w);
    return el;
  }

  const gmPlaying = () => document.body.classList.contains('player-open');
  document.getElementById('gameFrame')?.addEventListener('load', () => {
    gmAttachRelay(); // blob/srcdoc loads swap the window object
    if (document.body.classList.contains('player-open')) requestAnimationFrame(focusPlayerFrame);
  });

  function gmLayer() {
    let l = document.getElementById('gmLayer');
    if (!l) {
      l = document.createElement('div');
      l.id = 'gmLayer';
      (document.querySelector('.player-shell') || document.body).appendChild(l);
    }
    return l;
  }

  /* --- live widget loops (all stopped the instant the HUD hides) --- */
  let gmLive = false;
  let gmRaf = 0;
  let gmTickTimer = 0;
  let gmFrames = 0;
  let gmFpsT0 = 0;
  let gmFrameMs = 0;
  let gmSessionStart = 0;
  let gmBattery = null;
  let gmBatteryAsked = false;
  const gmClicks = [[], []];
  const gmKeysDown = new Set();
  const gmKeyTimes = [];
  const gmStopwatch = { on: false, acc: 0, t0: 0 };

  const gmPad2 = (n) => String(n).padStart(2, '0');
  function gmFmtClock() { return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  function gmFmtDate() { return new Date().toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }); }
  function gmFmtTimer() {
    const s = gmSessionStart ? Math.max(0, Math.floor((Date.now() - gmSessionStart) / 1000)) : 0;
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h}:${gmPad2(m)}:${gmPad2(sec)}` : `${m}:${gmPad2(sec)}`;
  }
  function gmFmtStop() {
    const ms = gmStopwatch.acc + (gmStopwatch.on ? Date.now() - gmStopwatch.t0 : 0);
    const tenths = Math.floor((ms % 1000) / 100);
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return (h ? `${h}:${gmPad2(m)}` : String(m)) + `:${gmPad2(sec)}.${tenths}`;
  }
  function gmWatchBattery() {
    if (gmBattery || gmBatteryAsked || typeof navigator.getBattery !== 'function') return;
    gmBatteryAsked = true;
    navigator.getBattery().then((b) => { gmBattery = b; }).catch(() => {});
  }
  function gmMediaNow() {
    const meta = navigator.mediaSession?.metadata;
    const title = meta?.title || '';
    if (!title) return 'Nothing playing';
    const artist = meta?.artist || '';
    return (artist ? `${artist} — ` : '') + title;
  }
  function gmNetLabel() {
    if (!navigator.onLine) return 'offline';
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    return String(c?.effectiveType || 'online').toUpperCase();
  }

  function gmSetLiveText(root, key, value) {
    const el = root.querySelector(`[data-gm-live="${key}"]`);
    if (el && el.textContent !== String(value)) el.textContent = String(value);
  }
  function gmFillLive() {
    const l = gmLayer();
    gmSetLiveText(l, 'clock', gmFmtClock());
    gmSetLiveText(l, 'date', gmFmtDate());
    gmSetLiveText(l, 'timer', gmFmtTimer());
    gmSetLiveText(l, 'stopwatch', gmFmtStop());
    gmSetLiveText(l, 'net', gmNetLabel());
    gmSetLiveText(l, 'media', gmMediaNow());
    gmSetLiveText(l, 'pad', (navigator.getGamepads?.() || []).filter(Boolean).length);
    const pm = performance.memory;
    gmSetLiveText(l, 'mem', pm ? `${Math.round(pm.usedJSHeapSize / 1048576)}` : (navigator.deviceMemory ? `${navigator.deviceMemory}` : '—'));
    if (gmBattery) {
      gmSetLiveText(l, 'batt', `${Math.round(gmBattery.level * 100)}%`);
      gmSetLiveText(l, 'battsub', gmBattery.charging ? 'charging' : 'batt');
    }
    const now = Date.now();
    gmClicks.forEach((arr, i) => { gmClicks[i] = arr.filter((t) => now - t < 1000); const el = l.querySelector(`[data-gm-cps="${i}"]`); if (el) el.textContent = String(gmClicks[i].length); });
    while (gmKeyTimes.length && now - gmKeyTimes[0] > 1000) gmKeyTimes.shift();
    gmSetLiveText(l, 'kps', gmKeyTimes.length);
    gmSetLiveText(l, 'cps', gmClicks[0].length + gmClicks[1].length);
    const netDot = l.querySelector('.gm-widget-net [data-gm-dot]');
    if (netDot) netDot.classList.toggle('gm-bad', !navigator.onLine);
  }
  function gmFpsLoop() {
    gmRaf = requestAnimationFrame(gmFpsLoop);
    gmFrames++;
    const now = performance.now();
    const dt = now - (gmFpsT0 || now);
    gmFrameMs = gmFrameMs ? gmFrameMs * 0.82 + dt * 0.18 : dt;
    if (now - gmFpsT0 < 500) return;
    const v = Math.round((gmFrames * 1000) / (now - gmFpsT0));
    gmFrames = 0; gmFpsT0 = now;
    const l = gmLayer();
    gmSetLiveText(l, 'fps', Math.min(999, v));
    gmSetLiveText(l, 'frame', gmFrameMs.toFixed(1));
    const dot = l.querySelector('[data-gm-live="fps"]')?.parentElement?.querySelector('[data-gm-dot]');
    if (dot) dot.className = 'gm-dot' + (v >= 50 ? '' : v >= 28 ? ' gm-mid' : ' gm-bad');
  }
  function gmStopLoops() {
    if (gmRaf) cancelAnimationFrame(gmRaf);
    gmRaf = 0;
    if (gmTickTimer) clearInterval(gmTickTimer);
    gmTickTimer = 0;
  }
  function gmStartLoops() {
    gmStopLoops();
    if (!gmLive) return;
    const l = gmLayer();
    if (l.querySelector('[data-gm-live="fps"]') || l.querySelector('[data-gm-live="frame"]')) { gmFrames = 0; gmFpsT0 = performance.now(); gmRaf = requestAnimationFrame(gmFpsLoop); }
    gmWatchBattery();
    gmTickTimer = setInterval(() => { if (!gmPlaying()) return; gmAttachRelay(); gmFillLive(); }, 400);
    gmFillLive();
  }
  function gmRenderLive() {
    const l = gmLayer();
    l.innerHTML = '';
    gmLayout.filter((w) => w.on).forEach((w) => l.appendChild(gmWidgetEl(w)));
    requestAnimationFrame(() => gmPlaceAll(l));
    setTimeout(() => { if (gmLive) gmPlaceAll(l); }, 90);
    l.onclick = (e) => {
      const btn = e.target.closest('[data-gm-act]');
      if (!btn) return;
      const host = btn.closest('.gm-widget');
      const w = gmLayout.find((x) => x.id === host?.dataset.gmId);
      if (!w) return;
      e.preventDefault();
      e.stopPropagation();
      if (w.type === 'confer') {
        const openConfer = () => { try { window.FlashSocialWindow?.open?.() || window.FlashConfer?.open?.(); } catch {} };
        if (window.FlashSocial) openConfer();
        else ensureExtras().then(() => ensureSocial()).then(openConfer).catch(() => {});
        return;
      }
      if (w.type === 'stopwatch') {
        if (gmStopwatch.on) { gmStopwatch.acc += Date.now() - gmStopwatch.t0; gmStopwatch.on = false; }
        else { gmStopwatch.t0 = Date.now(); gmStopwatch.on = true; }
        btn.textContent = gmStopwatch.on ? 'pause' : 'start';
        gmFillLive();
        return;
      }
      if (w.type === 'counter') {
        w.count = Math.max(-9999, (Number(w.count) || 0) + (e.shiftKey || e.button === 2 ? -1 : 1));
        gmSet('layout', JSON.stringify(gmLayout));
        gmSetLiveText(host, 'count', w.count);
        return;
      }
      if (w.type === 'link') {
        if (!w.url) { toast('No link set', 'Open Game Mode and add a URL to this widget.', 'warn'); return; }
        const win = window.FlashBridge?.openWindow?.(w.url);
        if (!win) { try { navigator.clipboard?.writeText(w.url); } catch {} toast('Link copied', w.url, 'success'); }
      }
    };
    l.oncontextmenu = (e) => {
      const host = e.target.closest('.gm-widget-counter');
      if (!host) return;
      e.preventDefault();
      const w = gmLayout.find((x) => x.id === host.dataset.gmId);
      if (!w) return;
      w.count = Math.max(-9999, (Number(w.count) || 0) - 1);
      gmSet('layout', JSON.stringify(gmLayout));
      gmSetLiveText(host, 'count', w.count);
    };
    try { window.lucide?.createIcons?.({ root: l, attrs: { 'stroke-width': 1.5 } }); } catch {}
    gmStartLoops();
  }

  /* --- input: parent listeners + same-origin game-frame relay --- */
  function gmNoteKey(code, down) {
    if (down) gmKeysDown.add(code); else gmKeysDown.delete(code);
    if (!gmLive) return;
    const k = gmLayer().querySelector(`[data-gm-code="${code}"]`);
    if (k) k.classList.toggle('on', !!down);
  }
  function gmNoteClick(btn) { if (btn >= 0 && btn <= 1) gmClicks[btn].push(Date.now()); }
  function gmIsHot(e) { const combo = gmComboOf(e); return !!combo && !!gmHot && combo === gmHot; }
  window.addEventListener('keydown', (e) => {
    if (!e.repeat && gmIsHot(e) && gmPlaying()) { e.preventDefault(); e.stopPropagation(); gmToggle(); return; }
    if (!e.repeat) { gmKeyTimes.push(Date.now()); if (gmKeyTimes.length > 40) gmKeyTimes.shift(); }
    gmNoteKey(e.code, true);
  }, true);
  window.addEventListener('keyup', (e) => gmNoteKey(e.code, false), true);
  window.addEventListener('mousedown', (e) => { if (e.button === 0 || e.button === 2) gmNoteClick(e.button); }, true);

  const gmKd = (e) => { try { if (!e.repeat && gmIsHot(e)) gmToggle(); gmNoteKey(e.code, true); } catch {} };
  const gmKu = (e) => { try { gmNoteKey(e.code, false); } catch {} };
  const gmMd = (e) => { try { if (e.button === 0 || e.button === 2) gmNoteClick(e.button); } catch {} };
  /* Idempotent attach: stable handler refs + same target = never duplicated,
     so the tick can re-run this blindly. Frames swap documents (blob/srcdoc/
     Ruffle reloads) constantly — each 400ms tick re-binds whatever doc and
     window are current, healing every swap. Window capture is enough: it sees
     every event aimed at that window's documents, and binding the doc as well
     would double-fire each key (hotkey would toggle on→off→on, reading as
     dead). Cross-origin frames refuse contentWindow access (caught); the
     HUD button always works there. */
  function gmAttachRelay() {
    const fr = document.getElementById('gameFrame');
    if (!fr || !gmPlaying()) return;
    const bind = (w) => {
      if (!w) return;
      try {
        w.addEventListener('keydown', gmKd, true);
        w.addEventListener('keyup', gmKu, true);
        w.addEventListener('mousedown', gmMd, true);
        for (let i = 0; i < w.frames.length; i++) bind(w.frames[i]); // games that embed their own frames (emulators, cloud streams)
      } catch {} // cross-origin subframes refuse access; the HUD button always works
    };
    bind(fr.contentWindow);
  }
  new MutationObserver(() => {
    if (gmPlaying()) {
      if (!gmSessionStart) { gmSessionStart = Date.now(); gmAttachRelay(); }
    } else {
      gmSessionStart = 0;
      if (gmLive) gmSetLive(false);
    }
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  function gmSetLive(on) {
    if (on === gmLive) return;
    gmLive = on;
    gmLayer().classList.toggle('gm-on', on);
    const btn = document.querySelector('[data-player-action="gm"]');
    if (btn) btn.classList.toggle('active', on);
    if (on) gmRenderLive(); else gmStopLoops();
    gmApplyMods();
    toast(on ? 'Game mode on' : 'Game mode off', on ? `Press ${gmReadHot(gmHot)} to hide.` : '', on ? 'success' : 'info');
  }
  function gmToggle() { if (!gmPlaying()) return false; gmSetLive(!gmLive); return gmLive; }

  function gmApplyVars() {
    document.documentElement.style.setProperty('--gm-scale', gmGet('scale', '1'));
    document.documentElement.style.setProperty('--gm-op', gmGet('opacity', '78'));
  }
  gmApplyVars();

  let gmBrightness = gmNum(gmGet('brightness', '100'), 100, 50, 150);
  let gmBrightnessOn = gmGet('brightnessOn', '0') === '1';
  function gmApplyMods() {
    const frame = document.getElementById('gameFrame');
    if (!frame) return;
    const value = gmLive && gmBrightnessOn ? gmBrightness / 100 : 1;
    frame.style.filter = Math.abs(value - 1) > .005 ? `brightness(${value})` : '';
  }
  window.addEventListener('resize', () => { if (gmLive) gmPlaceAll(); });
  document.addEventListener('fullscreenchange', () => { if (gmLive) gmPlaceAll(); });

  /* --- settings editor: add, place, style, save --- */
  function gmOpenEditor() {
    document.getElementById('gmEditor')?.remove();
    let draft = gmLayout.map(gmNormalize);
    let selected = draft[0]?.id || '';
    let draftHot = gmHot;
    let tab = 'add';
    let recording = false;
    let draftBrightness = gmBrightness;
    let draftBrightnessOn = gmBrightnessOn;

    const bd = document.createElement('div');
    bd.id = 'gmEditor';
    bd.className = 'modal-backdrop';
    bd.innerHTML =
      `<section class="modal-card gm-editor-card" role="dialog" aria-modal="true">` +
      `<div class="panel-head"><div><h2>Build your game HUD</h2></div><button class="icon-btn" data-gm-close aria-label="Close"><i data-lucide="x"></i></button></div>` +
      `<div class="gm-editor-grid">` +
      `<div class="gm-stage">` +
      `<div class="gm-preview" data-gm-preview><div class="gm-sky"></div><div class="gm-sun"></div><div class="gm-floor"></div><div class="gm-grid"></div><div class="gm-horizon"></div><span class="gm-empty" data-gm-empty hidden>Nothing here yet — add a widget from the right.</span></div>` +
      `<p class="gm-stage-note">Drag to place · preview matches the live player area · double-click to centre</p></div>` +
      `<aside class="gm-side">` +
      `<div class="gm-tabs"><button type="button" data-gm-tab="add">Widgets</button><button type="button" data-gm-tab="look">Style</button><button type="button" data-gm-tab="mods">Mods</button></div>` +
      `<div class="gm-pane" data-gm-pane="add"></div>` +
      `<div class="gm-pane" data-gm-pane="look" hidden></div>` +
      `<div class="gm-pane" data-gm-pane="mods" hidden></div>` +
      `</aside></div>` +
      `<div class="gm-foot">` +
      `<button class="gm-hotkey-btn" data-gm-hotkey type="button"><kbd data-gm-hotkey-kbd>${esc(gmReadHot(draftHot))}</kbd><span data-gm-hotkey-lbl>Open shortcut</span></button>` +
      `<span class="gm-foot-spacer"></span>` +
      `<button class="btn" data-gm-reset type="button">Reset layout</button>` +
      `<button class="btn primary" data-gm-save type="button"><i data-lucide="check"></i>Save HUD</button>` +
      `</div>` +
      `<p class="panel-note" data-gm-note></p></section>`;
    document.body.appendChild(bd);
    refreshIcons(bd);

    const preview = bd.querySelector('[data-gm-preview]');
    preview.style.aspectRatio = gmStageAspect();
    const paneAdd = bd.querySelector('[data-gm-pane="add"]');
    const paneLook = bd.querySelector('[data-gm-pane="look"]');
    const paneMods = bd.querySelector('[data-gm-pane="mods"]');
    const noteEl = () => bd.querySelector('[data-gm-note]');
    const say = (msg) => { const n = noteEl(); if (n) n.textContent = msg || ''; };
    const sel = () => draft.find((x) => x.id === selected);
    function gmStageAspect() {
      const shell = document.querySelector('.player-shell');
      const width = shell?.clientWidth > 0 ? shell.clientWidth : Math.max(320, Math.min(1120, window.innerWidth - 56));
      const height = shell?.clientHeight > 0 ? shell.clientHeight : Math.max(220, Math.min(780, window.innerHeight * .84));
      return `${Math.max(1, width)} / ${Math.max(1, height)}`;
    }
    function placePreview() {
      preview.querySelectorAll('.gm-widget').forEach((el) => {
        const w = draft.find((item) => item.id === el.dataset.gmId);
        if (w) gmPlaceWidget(el, w);
      });
    }
    const onStageResize = () => { preview.style.aspectRatio = gmStageAspect(); placePreview(); };
    window.addEventListener('resize', onStageResize);

    function renderAdd() {
      const groups = GM_GROUPS.map((g) => {
        const list = GM_ORDER.filter((t) => GM_TYPES[t].group === g);
        if (!list.length) return '';
        return `<h3>${g}</h3><div class="gm-chips">` + list.map((t) =>
          `<button class="gm-add" data-gm-add="${t}" type="button">${icon(GM_TYPES[t].icon)}<span>${esc(GM_TYPES[t].label)}</span></button>`).join('') + `</div>`;
      }).join('');
      paneAdd.innerHTML = groups +
        `<h3>Make your own</h3>` +
        `<div class="gm-custom">` +
        `<input class="gm-input" data-gm-cname placeholder="Name it (e.g. Deaths)" maxlength="24">` +
        `<div class="segmented gm-kind">` +
        `<button type="button" data-gm-ckind="note" class="active">${icon('sticky-note')}Note</button>` +
        `<button type="button" data-gm-ckind="counter">${icon('hash')}Counter</button>` +
        `<button type="button" data-gm-ckind="link">${icon('link')}Link</button>` +
        `</div>` +
        `<input class="gm-input" data-gm-cval placeholder="Message, start value, or URL" maxlength="180">` +
        `<button class="btn primary gm-create" data-gm-create type="button">${icon('plus')}Create widget</button>` +
        `<p class="gm-hintline">Notes pin a message, counters count your taps, links jump to a page.</p>` +
        `</div>`;
      refreshIcons(paneAdd);
    }

    function rangeRow(key, label, min, max, step, value, suffix) {
      return `<label class="gm-field gm-range-field"><span>${label}<output data-gm-out="${key}">${value}${suffix || ''}</output></span>` +
        `<input class="gm-range" type="range" data-gm-f="${key}" min="${min}" max="${max}" step="${step}" value="${value}"></label>`;
    }

    function renderLook() {
      const w = sel();
      if (!w) {
        paneLook.innerHTML = `<div class="gm-empty-inspect">${icon('mouse-pointer-click')}<strong>Nothing selected</strong><span>Pick a widget on the left to change how it looks, what it says and where it sits.</span></div>`;
        refreshIcons(paneLook);
        return;
      }
      const t = GM_TYPES[w.type];
      const typeFields =
        w.type === 'note'
          ? `<label class="gm-field gm-wide-field"><span>Message</span><textarea class="gm-input" data-gm-f="text" rows="3" maxlength="180" placeholder="Type the note shown over the game">${esc(w.text)}</textarea></label>`
          : w.type === 'link'
            ? `<label class="gm-field gm-wide-field"><span>URL</span><input class="gm-input" data-gm-f="url" maxlength="300" placeholder="https://example.com" value="${esc(w.url)}"></label>`
            : w.type === 'counter'
              ? `<label class="gm-field"><span>Start value</span><input class="gm-input" type="number" data-gm-f="count" value="${Number(w.count) || 0}"></label>`
              : '';
      paneLook.innerHTML =
        `<div class="gm-inspect-head">` +
        `<span class="gm-inspect-badge">${icon(w.icon || t.icon)}</span>` +
        `<div><strong>${esc(w.label || t.label)}</strong><small>${esc(t.label)}</small></div>` +
        `<button class="icon-btn gm-inspect-del" data-gm-del type="button" aria-label="Delete widget">${icon('trash-2')}</button>` +
        `</div>` +
        `<label class="gm-field"><span>Label</span><input class="gm-input" data-gm-f="label" maxlength="24" placeholder="${esc(t.label)}" value="${esc(w.label)}"></label>` +
        `<label class="gm-field"><span>Icon <small>lucide name</small></span><input class="gm-input" data-gm-f="icon" maxlength="32" placeholder="${esc(t.icon)}" value="${esc(w.icon)}"></label>` +
        `<div class="gm-field gm-wide-field"><span>Look</span><div class="gm-swatches">` +
        GM_STYLES.map(([s, l]) => `<button type="button" class="gm-swatch gm-swatch-${s} ${w.style === s ? 'active' : ''}" data-gm-style="${s}">${l}</button>`).join('') +
        `</div></div>` +
        rangeRow('size', 'Size', GM_SIZE_MIN, GM_SIZE_MAX, 0.05, w.size, '×') +
        rangeRow('opacity', 'Opacity', 10, 100, 1, w.opacity, '%') +
        rangeRow('radius', 'Corners', 0, 28, 1, w.radius, 'px') +
        `<div class="gm-field gm-wide-field"><span>Accent <small>blank matches your theme</small></span><div class="gm-accent-row">` +
        `<input type="color" class="gm-color" data-gm-f="accent" value="${esc(w.accent || '#ff5c35')}">` +
        `<button class="btn tiny" type="button" data-gm-accent-clear>Use theme</button></div></div>` +
        typeFields +
        `<div class="gm-inspect-actions">` +
        `<button class="btn tiny" type="button" data-gm-dupe>${icon('copy')}Duplicate</button>` +
        `<button class="btn tiny" type="button" data-gm-toggle>${icon(w.on ? 'eye' : 'eye-off')}${w.on ? 'Hide' : 'Show'}</button>` +
        `</div>`;
      refreshIcons(paneLook);
    }

    function renderMods() {
      const pct = Math.round(draftBrightness);
      paneMods.innerHTML =
        `<div class="gm-mod-card">` +
        `<div class="gm-mod-head"><div><strong>Brightness</strong><small>Dim or lift the game without touching the HUD.</small></div><button type="button" class="gm-mod-toggle${draftBrightnessOn ? ' on' : ''}" data-gm-bright-toggle aria-pressed="${draftBrightnessOn}" aria-label="Toggle brightness mod"><span></span></button></div>` +
        `<label class="gm-field gm-range-field"><span>Game brightness<output data-gm-bright-out>${pct}%</output></span><input class="gm-range" type="range" data-gm-brightness min="50" max="150" step="1" value="${pct}"></label>` +
        `<div class="gm-mod-actions"><button class="btn tiny" type="button" data-gm-bright-reset>Reset 100%</button><span class="gm-hintline">Saved with the HUD</span></div>` +
        `</div>` +
        `<p class="gm-hintline">Brightness filters the game frame only while Game Mode is active. The widgets stay at full brightness.</p>`;
      const range = paneMods.querySelector('[data-gm-brightness]');
      const out = paneMods.querySelector('[data-gm-bright-out]');
      const toggle = paneMods.querySelector('[data-gm-bright-toggle]');
      range.oninput = () => { draftBrightness = Number(range.value); if (out) out.textContent = `${draftBrightness}%`; };
      toggle.onclick = () => {
        draftBrightnessOn = !draftBrightnessOn;
        toggle.classList.toggle('on', draftBrightnessOn);
        toggle.setAttribute('aria-pressed', String(draftBrightnessOn));
      };
      paneMods.querySelector('[data-gm-bright-reset]').onclick = () => { draftBrightness = 100; draftBrightnessOn = false; renderMods(); };
      refreshIcons(paneMods);
    }

    function drawPreview() {
      preview.querySelectorAll('.gm-widget').forEach((n) => n.remove());
      draft.forEach((w) => {
        const el = gmWidgetEl(w);
        if (w.id === selected) el.classList.add('gm-selected');
        el.insertAdjacentHTML('beforeend', `<span class="gm-tools"><button data-gm-del type="button" aria-label="Remove">${icon('trash-2')}</button></span>`);
        preview.appendChild(el);
      });
      bd.querySelector('[data-gm-empty]').hidden = draft.length > 0;
      requestAnimationFrame(placePreview);
      setTimeout(placePreview, 90);
      // Never rebuild the inspector here — it holds the field being typed in.
      refreshIcons(preview);
    }

    function paintLook() { if (tab === 'look') renderLook(); }
    function setTab(next) {
      tab = next;
      bd.querySelectorAll('[data-gm-tab]').forEach((b) => b.classList.toggle('active', b.dataset.gmTab === next));
      paneAdd.hidden = next !== 'add';
      paneLook.hidden = next !== 'look';
      paneMods.hidden = next !== 'mods';
      if (next === 'look') renderLook();
      else if (next === 'mods') renderMods();
      else renderAdd();
    }
    function selectWidget(id) {
      selected = id;
      setTab('look');
      drawPreview();
    }

    /* --- preview interactions --- */
    let drag = null;
    preview.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.gm-tools')) return;
      const el = e.target.closest('.gm-widget');
      if (!el) return;
      e.preventDefault();
      const w = draft.find((x) => x.id === el.dataset.gmId);
      if (!w) return;
      if (selected !== w.id) { selected = w.id; setTab('look'); }
      preview.querySelectorAll('.gm-widget').forEach((n) => n.classList.toggle('gm-selected', n === el));
      const box = preview.getBoundingClientRect();
      drag = { el, w, box, grabX: e.clientX - box.left - el.offsetLeft, grabY: e.clientY - box.top - el.offsetTop, maxX: Math.max(0, preview.clientWidth - el.offsetWidth), maxY: Math.max(0, preview.clientHeight - el.offsetHeight) };
      el.classList.add('dragging');
      try { el.setPointerCapture(e.pointerId); } catch {}
    });
    preview.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const left = Math.max(0, Math.min(drag.maxX, e.clientX - drag.box.left - drag.grabX));
      const top = Math.max(0, Math.min(drag.maxY, e.clientY - drag.box.top - drag.grabY));
      drag.w.x = drag.maxX ? Math.round((left / drag.maxX) * 100) : 0;
      drag.w.y = drag.maxY ? Math.round((top / drag.maxY) * 100) : 0;
      drag.el.style.left = `${left}px`;
      drag.el.style.top = `${top}px`;
    });
    const endDrag = () => { if (drag) { drag.el.classList.remove('dragging'); drag = null; } };
    preview.addEventListener('pointerup', endDrag);
    preview.addEventListener('pointercancel', endDrag);
    preview.addEventListener('dblclick', (e) => {
      const el = e.target.closest('.gm-widget');
      if (!el) return;
      const w = draft.find((x) => x.id === el.dataset.gmId);
      if (!w) return;
      w.x = 50; w.y = 45;
      drawPreview();
    });
    preview.addEventListener('click', (e) => {
      const el = e.target.closest('.gm-widget');
      if (!el) return;
      if (e.target.closest('[data-gm-del]')) {
        draft = draft.filter((x) => x.id !== el.dataset.gmId);
        if (selected === el.dataset.gmId) selected = draft[0]?.id || '';
        drawPreview();
        renderLook();
        return;
      }
      selectWidget(el.dataset.gmId);
    });

    /* --- add pane --- */
    paneAdd.addEventListener('click', (e) => {
      const add = e.target.closest('[data-gm-add]');
      if (add) {
        const type = add.dataset.gmAdd;
        const w = gmNormalize({ id: gmUid(), type, x: 30 + (draft.length % 5) * 8, y: 28 + (draft.length % 4) * 11, on: 1 });
        draft.push(w);
        selected = w.id;
        drawPreview();
        setTab('look');
        say(`${GM_TYPES[type].label} added — drag it into place.`);
        return;
      }
      const kind = e.target.closest('[data-gm-ckind]');
      if (kind) {
        paneAdd.querySelectorAll('[data-gm-ckind]').forEach((b) => b.classList.toggle('active', b === kind));
        const val = paneAdd.querySelector('[data-gm-cval]');
        if (val) val.placeholder = kind.dataset.gmCkind === 'note' ? 'Message shown over the game' : kind.dataset.gmCkind === 'link' ? 'https://example.com' : 'Start value (0)';
        return;
      }
      if (e.target.closest('[data-gm-create]')) {
        const nameInput = paneAdd.querySelector('[data-gm-cname]');
        const valInput = paneAdd.querySelector('[data-gm-cval]');
        const kindBtn = paneAdd.querySelector('[data-gm-ckind].active');
        const type = kindBtn?.dataset.gmCkind || 'note';
        const raw = String(valInput?.value || '').trim();
        const w = gmNormalize({ id: gmUid(), type, x: 34 + (draft.length % 4) * 8, y: 34, on: 1, label: String(nameInput?.value || '').trim().slice(0, 24) });
        if (type === 'note') w.text = raw.slice(0, 180);
        if (type === 'link') w.url = /^https?:\/\//i.test(raw) ? raw : (raw ? `https://${raw}` : '');
        if (type === 'counter') w.count = Number.isFinite(Number(raw)) ? Math.round(Number(raw)) : 0;
        draft.push(w);
        selected = w.id;
        if (nameInput) nameInput.value = '';
        if (valInput) valInput.value = '';
        drawPreview();
        setTab('look');
        say(`${GM_TYPES[type].label} widget created.`);
      }
    });

    /* --- style pane --- */
    paneLook.addEventListener('click', (e) => {
      const w = sel();
      const styleBtn = e.target.closest('[data-gm-style]');
      if (styleBtn && w) {
        w.style = styleBtn.dataset.gmStyle;
        drawPreview();
        renderLook();
        return;
      }
      if (!w) return;
      if (e.target.closest('[data-gm-del]')) {
        draft = draft.filter((x) => x.id !== w.id);
        selected = draft[0]?.id || '';
        drawPreview();
        renderLook();
        return;
      }
      if (e.target.closest('[data-gm-accent-clear]')) { w.accent = ''; drawPreview(); renderLook(); return; }
      if (e.target.closest('[data-gm-dupe]')) {
        const copy = gmNormalize({ ...w, id: gmUid(), x: Math.min(96, w.x + 4), y: Math.min(96, w.y + 4) });
        draft.push(copy);
        selected = copy.id;
        drawPreview();
        renderLook();
        return;
      }
      if (e.target.closest('[data-gm-toggle]')) { w.on = w.on ? 0 : 1; drawPreview(); renderLook(); return; }
      if (e.target.closest('[data-gm-close]')) { closeEd(); return; }
    });
    paneLook.addEventListener('input', (e) => {
      const w = sel();
      const field = e.target.closest('[data-gm-f]');
      if (!w || !field) return;
      const key = field.dataset.gmF;
      if (key === 'size' || key === 'opacity' || key === 'radius') {
        w[key] = Number(field.value);
        const out = paneLook.querySelector(`[data-gm-out="${key}"]`);
        if (out) out.textContent = `${field.value}${key === 'size' ? '×' : key === 'opacity' ? '%' : 'px'}`;
      } else if (key === 'count') {
        w.count = Number(field.value) || 0;
      } else {
        w[key] = field.value;
      }
      drawPreview();
      if (key === 'label' || key === 'icon') {
        const head = paneLook.querySelector('.gm-inspect-head');
        if (head) {
          const strong = head.querySelector('strong');
          if (strong) strong.textContent = w.label || GM_TYPES[w.type].label;
        }
      }
    });

    /* --- shortcut recorder --- */
    const hotBtn = bd.querySelector('[data-gm-hotkey]');
    const kbdEl = bd.querySelector('[data-gm-hotkey-kbd]');
    const hotLbl = bd.querySelector('[data-gm-hotkey-lbl]');
    const onRecKey = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape' && !e.ctrlKey && !e.metaKey) { stopRec('Shortcut unchanged.'); return; }
      if (e.repeat) return;
      const combo = gmComboOf(e);
      if (!combo) return;
      draftHot = combo;
      stopRec('');
    };
    function stopRec(message) {
      document.removeEventListener('keydown', onRecKey, true);
      recording = false;
      hotBtn?.classList.remove('recording');
      if (kbdEl) kbdEl.textContent = gmReadHot(draftHot);
      if (hotLbl) hotLbl.textContent = 'Open shortcut';
      const reserved = ['Ctrl+T', 'Ctrl+W', 'Ctrl+N', 'Ctrl+Q', 'Meta+T', 'Meta+W', 'Meta+N', 'Ctrl+Shift+T'].includes(draftHot);
      say(message || (reserved ? 'Browsers reserve that combo — it may never fire. Try adding Shift.' : ''));
    }
    hotBtn?.addEventListener('click', () => {
      recording = !recording;
      hotBtn.classList.toggle('recording', recording);
      if (recording) {
        if (kbdEl) kbdEl.textContent = 'Press keys…';
        if (hotLbl) hotLbl.textContent = 'Esc cancels';
        say('');
        document.addEventListener('keydown', onRecKey, true);
      } else stopRec('');
    });

    /* --- footer --- */
    bd.querySelector('[data-gm-reset]')?.addEventListener('click', () => {
      draft = gmDefaultLayout();
      selected = draft[0]?.id || '';
      drawPreview();
      renderLook();
      say('Layout reset to the defaults — save to keep it.');
    });
    const closeEd = () => {
      document.removeEventListener('keydown', onRecKey, true);
      document.removeEventListener('keydown', onEdKeys, true);
      window.removeEventListener('resize', onStageResize);
      bd.remove();
    };
    const onEdKeys = (e) => {
      if (e.key === 'Escape' && !recording) { closeEd(); return; }
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '');
      if (!typing && selected && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        draft = draft.filter((x) => x.id !== selected);
        selected = draft[0]?.id || '';
        drawPreview();
        renderLook();
      }
    };
    document.addEventListener('keydown', onEdKeys, true);
    bd.querySelector('[data-gm-save]')?.addEventListener('click', () => {
      gmLayout.length = 0;
      draft.forEach((w) => gmLayout.push(gmNormalize(w)));
      gmHot = draftHot || gmHot;
      gmSet('layout', JSON.stringify(gmLayout));
      gmSet('hotkey', gmHot);
      gmSet('brightness', String(draftBrightness));
      gmSet('brightnessOn', draftBrightnessOn ? '1' : '0');
      gmSet('setup', '1');
      gmBrightness = draftBrightness;
      gmBrightnessOn = draftBrightnessOn;
      gmApplyVars();
      gmApplyMods();
      if (gmLive) gmRenderLive();
      toast('Game mode saved', gmLive ? 'Live HUD and mods updated.' : `Press ${gmReadHot(gmHot)} in a game to open it.`, 'success');
      closeEd();
    });
    bd.addEventListener('click', (e) => { if (e.target === bd || e.target.closest('[data-gm-close]')) closeEd(); });

    bd.querySelectorAll('[data-gm-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.gmTab)));
    setTab('add');
    drawPreview();
  }
  document.addEventListener('click', (e) => { if (e.target.closest('.gamemode-open')) { e.preventDefault(); gmOpenEditor(); } });

  function gmOpenSettingsHighlight() {
    try {
      setRoute('settings');
      setTimeout(() => {
        const row = document.querySelector('.gamemode-open');
        if (!row) return;
        row.scrollIntoView({ block: 'center', behavior: 'auto' });
        row.classList.add('gm-highlight');
        setTimeout(() => row.classList.remove('gm-highlight'), 4200);
      }, 260);
    } catch {}
  }

  /* --- startup notice (same pattern as Setup Optimizer) --- */
  function noticeGameMode() {
    if (window.__CLOAKED__ || document.getElementById('gmNotice')) return;
    if ([...document.querySelectorAll('.modal-backdrop')].some((node) => node.id !== 'gmNotice' && !node.hidden)) {
      setTimeout(noticeGameMode, 1800);
      return;
    }
    if (gmGet('setup', '') === '1' || gmGet('notice', '') === '0') return;
    const bd = document.createElement('div');
    bd.id = 'gmNotice';
    bd.className = 'modal-backdrop';
    bd.innerHTML =
      `<section class="modal-card" role="dialog" aria-modal="true">` +
      `<div class="panel-head"><div><h2>Game Mode</h2></div><button class="icon-btn" data-gmn-close aria-label="Close"><i data-lucide="x"></i></button></div>` +
      `<p class="panel-note">Build your own in-game HUD: 17 widget types — FPS, frame time, keystrokes, input stats, controller, clock, date, session timer, stopwatch, connection, battery, memory, now playing and Social — plus your own notes, counters and links. Style each one, drag it anywhere, and use the Mods tab for brightness.</p>` +
      `<label class="cloak-ask-toggle"><input type="checkbox" id="gmDontNotice"><span><strong>Don't show again</strong><small>Dismisses this startup prompt for good.</small></span></label>` +
      `<div class="dialog-actions"><button class="btn" data-gmn-later type="button">Not now</button><button class="btn primary" data-gmn-go type="button"><i data-lucide="gamepad-2"></i> Set it up in Settings</button></div></section>`;
    document.body.appendChild(bd);
    refreshIcons(bd);
    const closeN = () => bd.remove();
    const stay = () => { if (bd.querySelector('#gmDontNotice')?.checked) gmSet('notice', '0'); };
    bd.addEventListener('click', (e) => { if (e.target === bd || e.target.closest('[data-gmn-close]')) { stay(); closeN(); } });
    bd.querySelector('[data-gmn-later]')?.addEventListener('click', () => { stay(); closeN(); });
    bd.querySelector('[data-gmn-go]')?.addEventListener('click', () => { stay(); closeN(); gmOpenSettingsHighlight(); });
  }
  if (gmGet('setup', '') !== '1' && gmGet('notice', '') !== '0') setTimeout(noticeGameMode, 3400);

  window.GameMode = {
    toggle: gmToggle,
    isActive: () => gmLive,
    editor: gmOpenEditor,
    setup: gmOpenSettingsHighlight,
    types: () => GM_ORDER.slice()
  };

  function checkStartupNotifications() {
    try {
      const lastSeenUpdate = localStorage.getItem('flashgames.lastSeenUpdate') || '0.0.0';
      const lastSeenArticle = localStorage.getItem('flashgames.lastSeenArticle') || '';
      const currentVersion = state.updates?.version || '0.0.0';
      const latestArticle = state.articles?.[0]?.id || '';

      if (currentVersion !== '0.0.0' && currentVersion !== lastSeenUpdate) {
        // Mark the release seen only after the note has had a chance to show.
        // A forced update reloads the page moments after this runs, and
        // setting the key first would swallow the note for good.
        const markSeen = () => { try { localStorage.setItem('flashgames.lastSeenUpdate', currentVersion); } catch {} };
        // 5.5.2 is the release that removed the sign-in wall. Its one-time
        // note says where game data lives. Later releases keep the normal
        // update dialog, and this note never covers the Terms or a game.
        const dataNote = currentVersion === '5.5.2';
        let tries = 0;
        const showUpdateNote = () => {
          const player = document.getElementById('playerOverlay');
          const terms = document.getElementById('consentGate');
          const gate = document.getElementById('flashGate');
          if ([...document.querySelectorAll('.modal-backdrop')].some((node) => !node.hidden)
            || (terms && !terms.hidden) || (gate && !gate.hidden)
            || (player && !player.hidden)) {
            // A first visit keeps the Setup Optimizer open for a while. Wait
            // for it (and for a game) instead of dropping the note after a
            // minute; the next load retries if the wait runs out.
            if (++tries < 600) setTimeout(showUpdateNote, 1600);
            return;
          }
          confirmDialog(dataNote ? 'Your games are still here' : 'New Update!',
            dataNote
              ? `Version ${esc(currentVersion)} is ready. The sign-in wall is gone, and signing in is optional. Saves, worlds and installed games stay on this device; the update does not upload or delete them. Old look settings found on this device were put back.`
              : `Version ${esc(currentVersion)} is now available.`,
            () => {
              markSeen();
              setRoute('updates');
              state.updatesView = 'whatsnew';
              renderUpdates();
            }, false);
          setTimeout(markSeen, 20000);
        };
        setTimeout(showUpdateNote, 800);
      }

      if (latestArticle && latestArticle !== lastSeenArticle) {
        localStorage.setItem('flashgames.lastSeenArticle', latestArticle);
        setTimeout(() => {
          confirmDialog('New Article!', `New article: "${esc(state.articles[0].title)}"`, () => {
            setRoute('updates');
            state.updatesView = 'articles';
            renderUpdates();
            setTimeout(() => openArticle(latestArticle), 100);
          }, false, 'Read Article');
        }, 1200);
      }
    } catch {}
  }

  /* ---------- Flash+ → Latest shell tour ---------- */
  const SHELL_TOUR_KEY = 'flashgames.shell-tour.latest.v1';
  let shellTourRetry = 0;

  function shellTourSeen() {
    try { return !!localStorage.getItem(SHELL_TOUR_KEY); } catch { return false; }
  }
  function markShellTour(choice) {
    try { localStorage.setItem(SHELL_TOUR_KEY, JSON.stringify({ choice, at: Date.now(), version: RELEASE.label })); } catch {}
  }
  function shellTourBlocked() {
    if (document.body.classList.contains('gated') || document.body.classList.contains('updating')) return true;
    if (document.querySelector('#consentGate:not([hidden]), #updateScreen:not([hidden])')) return true;
    return [...document.querySelectorAll('.modal-backdrop')].some((node) => !node.hidden && node.id !== 'shellTour');
  }
  function previewShell(design) {
    state.design = design === 'flash' ? 'flash' : 'latest';
    applyPreferences();
    syncNavCondense();
  }
  function openShellTour(manual = false) {
    try {
      if (window.__CLOAKED__) return false;
      const savedDesign = localStorage.getItem('flashgames.design');
      if (!manual && (savedDesign !== 'flash' || shellTourSeen())) return false;
      if (document.getElementById('shellTour') || document.getElementById('migrationSample')) return true;
      if (shellTourBlocked()) {
        clearTimeout(shellTourRetry);
        shellTourRetry = setTimeout(() => openShellTour(manual), 1400);
        return false;
      }
      const startDesign = state.design === 'flash' ? 'flash' : 'latest';
      const wrap = document.createElement('div');
      wrap.id = 'shellTour';
      wrap.className = 'modal-backdrop shell-tour-backdrop';
      wrap.innerHTML = `<section class="shell-tour" role="dialog" aria-modal="true" aria-labelledby="shellTourTitle">
        <header class="shell-tour-head">
          <span class="shell-tour-kicker">${icon('sparkles')} Flash+ → Latest</span>
          <button class="icon-btn" type="button" data-tour-close aria-label="Keep my current shell">${icon('x')}</button>
        </header>
        <div class="shell-tour-body">
          <div class="shell-tour-copy">
            <h1 id="shellTourTitle">Same Flash. A new shell.</h1>
            <p>You came from Flash+. Latest keeps every game, friend and setting — and moves the whole interface forward.</p>
            <ul class="shell-tour-list">
              <li>${icon('layout-grid')} <span><strong>Square shelf.</strong> 1:1 cards with floating names and a real details window.</span></li>
              <li>${icon('smartphone')} <span><strong>Dynamic Island.</strong> Messages, calls, installs and notices all arrive in one place.</span></li>
              <li>${icon('palette')} <span><strong>Your Flash.</strong> A sectioned Settings workspace with your own accent and page background.</span></li>
            </ul>
            <p class="shell-tour-note">Nothing is saved until you choose. Flash+ stays available in <strong>Settings → Appearance</strong>.</p>
          </div>
          <div class="shell-tour-preview" aria-hidden="true">
            <div class="shell-tour-frame is-old"><span>Flash+</span><i></i><div class="shell-tour-tiles"><b></b><b></b><b></b><b></b></div></div>
            <div class="shell-tour-frame is-new"><span>Latest</span><i class="pip"></i><div class="shell-tour-tiles is-square"><b></b><b></b><b></b><b></b></div></div>
          </div>
        </div>
        <footer class="shell-tour-foot">
          <span>You can switch back at any time.</span>
          <div class="dialog-actions">
            <button class="btn" type="button" data-tour-stay>Stay on Flash+</button>
            <button class="btn primary" type="button" data-tour-sample>${icon('play')} Sample Latest</button>
          </div>
        </footer>
      </section>`;
      document.body.appendChild(wrap);
      refreshIcons(wrap);
      const close = () => {
        clearTimeout(shellTourRetry);
        document.removeEventListener('keydown', onKey, true);
        wrap.remove();
      };
      const finish = (design, message) => {
        close();
        setDesign(design);
        markShellTour(design);
        if (message) toast(design === 'latest' ? 'Latest is on' : 'Flash+ kept', message, design === 'latest' ? 'success' : 'info');
      };
      const sample = () => {
        close();
        previewShell('latest');
        const bar = document.createElement('div');
        bar.id = 'migrationSample';
        bar.className = 'migration-sample-bar';
        bar.setAttribute('role', 'region');
        bar.setAttribute('aria-label', 'Latest shell sample');
        bar.innerHTML = `<span class="migration-sample-mark">${icon('sparkles')}</span><div class="migration-sample-copy"><strong>Sampling the Latest shell</strong><small>Browse around, then keep it or go back. Your current choice is not saved yet.</small></div><div class="migration-sample-actions"><button class="btn" type="button" data-sample-back>Back to Flash+</button><button class="btn primary" type="button" data-sample-keep>Keep Latest</button><button class="icon-btn" type="button" data-sample-close aria-label="Close sample">${icon('x')}</button></div>`;
        document.body.appendChild(bar);
        refreshIcons(bar);
        const done = (design, message) => {
          document.removeEventListener('keydown', onSampleKey, true);
          bar.remove();
          setDesign(design);
          markShellTour(design);
          toast(design === 'latest' ? 'Latest is on' : 'Flash+ kept', message, design === 'latest' ? 'success' : 'info');
        };
        const onSampleKey = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          done(startDesign, 'Your original shell is back. You can switch anytime in Settings.');
        };
        document.addEventListener('keydown', onSampleKey, true);
        bar.addEventListener('click', (event) => {
          if (event.target.closest('[data-sample-keep]')) done('latest', 'Your games and account are unchanged. Flash+ is still in Settings.');
          else if (event.target.closest('[data-sample-back]')) done('flash', 'Flash+ is back. You can try Latest again from Settings → Help.');
          else if (event.target.closest('[data-sample-close]')) done(startDesign, 'Your original shell is back.');
        });
        requestAnimationFrame(() => bar.querySelector('[data-sample-keep]')?.focus({ preventScroll: true }));
      };
      const onKey = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        finish(startDesign, '');
      };
      document.addEventListener('keydown', onKey, true);
      wrap.addEventListener('click', (event) => {
        if (event.target === wrap || event.target.closest('[data-tour-close]')) finish(startDesign, '');
        else if (event.target.closest('[data-tour-stay]')) finish('flash', 'You can try Latest anytime from Settings → Help.');
        else if (event.target.closest('[data-tour-sample]')) sample();
      });
      requestAnimationFrame(() => wrap.querySelector('[data-tour-sample]')?.focus({ preventScroll: true }));
      return true;
    } catch (error) {
      console.warn('Shell tour failed', error);
      return false;
    }
  }

  function autoLightMode() {
    try {
      if (localStorage.getItem('flashgames.performance')) return; // user's own choice
      const mem = Number(navigator.deviceMemory || 0);
      const cores = Number(navigator.hardwareConcurrency || 0);
      const lite = (mem > 0 && mem <= 4) || (cores > 0 && cores <= 4);
      if (lite) { localStorage.setItem('flashgames.performance', '1'); state.performance = true; toast('Lite graphics on', 'This device is modest — interface effects were disabled for 60fps.', 'info'); }
    } catch {}
  }

  /* ---------- forced updates ---------- */
  // A new service worker is a new build. The user is not asked whether to take
  // it: the screen covers the app, real install progress streams in, and the
  // page reloads into the new build on its own.
  const updateFlow = { active: false, startedAt: 0, pct: 0, reloading: false, reloadTimer: 0, installedLabel: '' };
  // Written immediately before an automatic reload. It only ever suppresses
  // the tail of the update we just installed: the label has to be the build
  // this page is already running, and only for a few seconds. A newer build
  // always has a different label, so it can never be swallowed by this.
  const UPDATE_LATCH = 'flashgames.update.reloaded';
  function readLatch() {
    try { const raw = sessionStorage.getItem(UPDATE_LATCH); return raw ? JSON.parse(raw) : null; } catch { return null; }
  }
  function justInstalledThisBuild() {
    const latch = readLatch();
    if (!latch || !latch.label) return false;
    if (latch.label !== RELEASE.label) return false;      // a different build: never skip it
    return Date.now() - Number(latch.at || 0) < 12000;
  }

  function paintUpdateScreen({ title, stage, note, pct } = {}) {
    const screen = $('#updateScreen');
    if (!screen) return;
    if (screen.hidden) {
      screen.hidden = false;
      document.body.classList.add('updating');
      refreshIcons(screen);
    }
    const set = (id, text) => { if (!text) return; const el = $(id); if (el) el.textContent = text; };
    set('#updateTitle', title);
    set('#updateNote', note);
    set('#updateStage', stage);
    if (typeof pct === 'number') {
      const value = Math.max(0, Math.min(100, Math.round(pct)));
      updateFlow.pct = value;
      const bar = $('#updateBar'); if (bar) bar.style.width = `${value}%`;
      set('#updatePct', `${value}%`);
      $('#updateBarWrap')?.setAttribute('aria-valuenow', String(value));
    }
  }

  // A game writes its save when it pauses or exits. Reloading the shell while
  // the player is open kills that game page before it can write, so every
  // update waits for the player to close first.
  function runWhenPlayerClosed(run) {
    if (typeof run !== 'function') return;
    if (!document.body.classList.contains('player-open')) { run(); return; }
    setTimeout(() => runWhenPlayerClosed(run), 3000);
  }

  // Single shot: progress, ready and controllerchange all land here, and only
  // the first call arms the timer. Nothing can reload this page twice.
  function reloadIntoUpdate(delay, label) {
    if (updateFlow.reloading) return;
    updateFlow.reloading = true;
    if (label) updateFlow.installedLabel = label;
    clearTimeout(updateFlow.reloadTimer);
    updateFlow.reloadTimer = setTimeout(() => {
      updateFlow.reloadTimer = 0;
      runWhenPlayerClosed(() => {
        // Only a known new label can latch. An unknown one means the next page
        // is allowed to show the update again rather than silently skip it.
        try { sessionStorage.setItem(UPDATE_LATCH, JSON.stringify({ label: updateFlow.installedLabel || null, at: Date.now() })); } catch {}
        location.reload();
      });
    }, Math.max(400, delay));
  }

  // Keep the site's saves, worlds and installed games on this device. Under
  // storage pressure the browser may evict an origin's data; asking for
  // persistent storage removes it from that eviction pool.
  function persistStorage() {
    try {
      const storage = navigator.storage;
      if (!storage || typeof storage.persist !== 'function') return;
      const ask = () => { try { storage.persist().catch(() => {}); } catch {} };
      if (typeof storage.persisted === 'function') {
        storage.persisted().then((yes) => { if (!yes) ask(); }).catch(ask);
      } else ask();
    } catch {}
  }

  // Recorded once, at startup. A first install claims this page after it has
  // already loaded, so asking "is there a controller" later would answer yes
  // and show the update screen to someone who just arrived for the first time.
  let hadControllerAtBoot = false;
  function beginForcedUpdate(worker) {
    if (window.__CLOAKED__) return;                    // transient blank window
    if (!('serviceWorker' in navigator)) return;
    if (!hadControllerAtBoot) return;                  // first install replaces nothing
    if (!navigator.serviceWorker.controller) return;
    if (updateFlow.active || updateFlow.reloading) return;
    if (justInstalledThisBuild()) return;              // tail of the update we just took
    // The update screen covers the player (z-index above it), and a reload
    // during play loses whatever the game has not saved yet. Hold the whole
    // update until the player closes, then restart with the installed build.
    if (document.body.classList.contains('player-open')) {
      updateFlow.deferred = true;
      if (!updateFlow.deferredTimer) {
        updateFlow.deferredTimer = setInterval(() => {
          if (document.body.classList.contains('player-open')) return;
          clearInterval(updateFlow.deferredTimer);
          updateFlow.deferredTimer = 0;
          if (!updateFlow.deferred) return;
          updateFlow.deferred = false;
          // Only restart for a finished install. If the download is still
          // running, the READY message will start the normal update flow.
          if (updateFlow.deferredReady) reloadIntoUpdate(300);
        }, 3000);
      }
      return;
    }
    updateFlow.active = true;
    updateFlow.startedAt = Date.now();
    paintUpdateScreen({
      title: 'Update is starting',
      stage: 'Contacting server',
      pct: 2,
      note: 'Installing the newest build. Flash Games restarts by itself when it is ready.'
    });
    if (worker) {
      const nudge = () => { try { worker.postMessage({ type: 'FLASH_SKIP_WAITING' }); } catch {} };
      worker.addEventListener('statechange', () => { if (worker.state === 'installed') nudge(); });
      if (worker.state === 'installed') nudge();
    }
  }

  async function initUpdateFlow() {
    if (!('serviceWorker' in navigator) || window.__CLOAKED__) return;
    hadControllerAtBoot = !!navigator.serviceWorker.controller;
    // Normal pages run fine before the worker takes control. Bedrock reloads
    // into isolation only when it is launched (see reloadForIsolation), so a
    // first visit no longer reloads itself.
    if (window.crossOriginIsolated) {
      try { sessionStorage.removeItem('flashgames.isolating'); sessionStorage.removeItem('flashgames.isolating.tries'); } catch {}
    }
    let registration = null;
    try { registration = await (window.__swReg || navigator.serviceWorker.getRegistration()); } catch {}
    if (!registration) return;

    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data || {};
      if (updateFlow.reloading) return;                // reload already armed
      if (data.type === 'FLASH_UPDATE_PROGRESS') {
        if (!updateFlow.active) beginForcedUpdate(null);
        if (!updateFlow.active) return;
        // Downloads occupy the first 90% so "applying" stays a distinct step.
        paintUpdateScreen({ stage: 'Downloading files', pct: 4 + (Number(data.pct) || 0) * 0.86 });
        return;
      }
      if (data.type === 'FLASH_UPDATE_INSTALLED') {
        if (!updateFlow.active) beginForcedUpdate(null);
        if (!updateFlow.active) return;
        paintUpdateScreen({ title: 'Applying patches', stage: 'Swapping in the new build', pct: 94 });
        return;
      }
      if (data.type === 'FLASH_UPDATE_READY') {
        updateFlow.deferredReady = true;
        if (!updateFlow.active) beginForcedUpdate(null);
        // A page that just booted out of an update gets this broadcast too. It
        // must not paint anything: that is how an old overlay used to come
        // back at 100% with no reload behind it.
        if (!updateFlow.active) return;
        const label = data.label ? ` ${data.label}` : '';
        paintUpdateScreen({ title: 'Restarting', stage: 'Applying patches', pct: 100, note: `Flash Games${label} is installed. Restarting now.` });
        const shown = Date.now() - updateFlow.startedAt;
        const newLabel = data.label ? String(data.label) : '';
        reloadIntoUpdate(1400 - shown, newLabel.startsWith('v') ? newLabel : newLabel ? `v${newLabel}` : '');
      }
    });

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!updateFlow.active) return;
      paintUpdateScreen({ stage: 'Applying patches', pct: 100 });
      reloadIntoUpdate(500);
    });

    const consider = (worker) => { if (worker && navigator.serviceWorker.controller) beginForcedUpdate(worker); };
    if (registration.waiting) consider(registration.waiting);
    registration.addEventListener('updatefound', () => consider(registration.installing));

    const check = () => {
      if (document.hidden || navigator.onLine === false) return;
      registration.update().catch(() => {});
    };
    // One idle check instead of a permanent interval. Returning to the tab
    // checks again, and the browser checks on navigation as usual.
    if (typeof requestIdleCallback === 'function') requestIdleCallback(check, { timeout: 8000 });
    else setTimeout(check, 5000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
  }

  async function init() {
    initLegal();
    persistStorage();
    autoLightMode();
    egCredentiallessFrames();
    // Popup shield: games never spawn tabs. The one exception is the user-
    // initiated Cloak below, which captures native window.open first.
    try {
      nativeWindowOpen = window.open.bind(window);
      // Nothing on the site is meant to open in a new tab.
      window.open = function () { return null; };

      /* ---------- about:blank cloak ----------
       * A cloaked window is a real about:blank document that inherited
       * this origin. Nothing is framed, embedded or loaded from the site:
       * the shell markup, every local stylesheet and script, and even the
       * CDN scripts are injected into that document as text. A <base>
       * keeps the runtime fetches the app genuinely needs (clients.json,
       * offline clients, update data) resolving against this origin.
       *
       * The document is replaced with ONE documentElement.innerHTML
       * assignment. document.write()/document.open() are never used: they
       * would hand the blank window this page's URL (measured in Chrome),
       * which is exactly what the cloak exists to avoid. The price is
       * quirks mode, because a browser only leaves it for a parsed doctype.
       * Inert <script> nodes from that assignment are then swapped for
       * live ones in source order, and DOMContentLoaded is dispatched
       * because the document finished loading before the app arrived.
       *
       * Nothing here waits on the network without a cap: every fetch has
       * an AbortController timeout, missing files fail the launch with a
       * message instead of a dead window, and a slow CDN only means its
       * script reports itself unavailable.
       */

      // ('text:' or 'data:' + url) -> Promise<string>; warm across launches.
      const assets = new Map();
      let builtPagePromise = null;     // the inlined shell, built once

      // One bounded reader for both kinds of asset text. Every fetch has an
      // AbortController timeout, and a failure is forgotten so the next
      // launch retries instead of replaying a transient network error.
      function readAsset(url, timeoutMs, asDataUrl) {
        const urlKey = String(url);
        const key = (asDataUrl ? 'data:' : 'text:') + urlKey;
        if (assets.has(key)) return assets.get(key);
        const task = (async () => {
          const controller = typeof AbortController === 'function' ? new AbortController() : null;
          const timer = controller ? setTimeout(() => controller.abort(), timeoutMs || 8000) : null;
          try {
            const res = await fetch(urlKey, { cache: 'no-cache', signal: controller ? controller.signal : undefined });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            if (!asDataUrl) return await res.text();
            const blob = await res.blob();
            return await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result || ''));
              reader.onerror = () => reject(reader.error || new Error('the file could not be read'));
              reader.readAsDataURL(blob);
            });
          } catch (error) {
            console.warn('[Flash Cloak] could not read ' + urlKey + ': ' + ((error && error.message) || error));
            assets.delete(key);     // a later launch retries a transient failure
            return '';
          } finally {
            if (timer) clearTimeout(timer);
          }
        })();
        assets.set(key, task);
        return task;
      }
      const readText = (url, timeoutMs) => readAsset(url, timeoutMs, false);
      const readDataUrl = (url, timeoutMs) => readAsset(url, timeoutMs, true);

      // Pictures and the tab icon become data: URLs: the blank window must
      // not ask this site for a single piece of page content.
      const transparentPixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

      function blankPageHtml(note) {
        return '<head><meta charset="utf-8"><title></title>' +
          '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0d12;color:#e8eaf2;font-family:system-ui,sans-serif}p{opacity:.85;font-size:15px;max-width:70%;text-align:center}</style>' +
          '</head><body><p>' + esc(note || 'You can close this window.') + '</p></body>';
      }

      // Build the whole cloaked page as one HTML string, with every local
      // style, every local script and every CDN script inlined as text.
      async function buildCloakPage() {
        const builtAt = performance.now();
        let source = shellHtml;
        if (!source || !/<html/i.test(source)) source = await readText(new URL('./index.html', location.href).href, 8000);
        if (!source || !/<html/i.test(source)) return '';
        const page = new DOMParser().parseFromString(source, 'text/html');
        // innerHTML replaces the children of <html>, not its attributes,
        // so lang/data-theme are applied by the boot script below.
        const pageAttrs = {};
        for (const attr of page.documentElement.attributes) pageAttrs[attr.name] = attr.value;
        const site = new URL('./', document.baseURI || location.href).href;
        const siteOrigin = new URL(site).origin;
        const localUrl = (value) => {
          try {
            const url = new URL(String(value || ''), site);
            return url.origin === siteOrigin ? url.href : '';
          } catch { return ''; }
        };
        const assets = [...page.querySelectorAll('script[src], link[rel="stylesheet"][href]')]
          .map((el) => ({ el, url: localUrl(el.getAttribute('src') || el.getAttribute('href')) }))
          .filter((asset) => asset.url);
        const texts = await Promise.all(assets.map((asset) => readText(asset.url, 8000)));
        if (!assets.length || texts.some((text) => !text)) return '';
        console.info('[Flash Cloak] read ' + assets.length + ' local files');
        assets.forEach(({ el }, index) => {
          const text = texts[index];
          if (el.tagName === 'LINK') {
            const style = page.createElement('style');
            style.textContent = text;
            el.replaceWith(style);
            return;
          }
          const script = page.createElement('script');
          script.textContent = text.replace(/<\/(script)/gi, '<\\/$1');
          el.replaceWith(script);
        });
        const remote = [...page.querySelectorAll('script[src]')];
        const remoteTexts = await Promise.all(remote.map((el) => readText(el.getAttribute('src'), 5000)));
        remote.forEach((el, index) => {
          const script = page.createElement('script');
          script.textContent = remoteTexts[index] || 'console.warn("[Flash Cloak] CDN script unavailable");';
          el.replaceWith(script);
        });
        page.querySelectorAll('link[rel="manifest"], title, link[rel*="icon"]').forEach((el) => el.remove());
        const pictures = [...page.querySelectorAll('img[src]')]
          .map((el) => ({ el, url: localUrl(el.getAttribute('src')) }))
          .filter((picture) => picture.url);
        const icons = [...page.querySelectorAll('link[rel="icon"][href]')]
          .map((el) => ({ el, url: localUrl(el.getAttribute('href')) }))
          .filter((icon) => icon.url);
        const pictureTexts = await Promise.all([
          ...pictures.map((picture) => readDataUrl(picture.url, 8000)),
          ...icons.map((icon) => readDataUrl(icon.url, 8000)),
        ]);
        pictures.forEach(({ el }, index) => el.setAttribute('src', pictureTexts[index] || transparentPixel));
        icons.forEach(({ el }, index) => el.setAttribute('href', pictureTexts[pictures.length + index] || transparentPixel));
        console.info('[Flash Cloak] inlined ' + remote.length + ' CDN scripts, ' + pictures.length + ' pictures in ' + Math.round(performance.now() - builtAt) + 'ms');
        // These run before every app script, exactly like the shields that
        // used to sit at the front of the page.
        const bootCode =
          'var A=' + JSON.stringify(pageAttrs) + ';for(var a in A)document.documentElement.setAttribute(a,A[a]);' +
          'window.flashCloakUrlCheck=function(){var h=location.href;' +
          'var b=h==="about:blank"||h.indexOf("about:blank#")===0,o=h.indexOf("blob:")===0;' +
          'console[b?"info":"warn"]("[Flash Cloak] window URL is "+h+(b?" - no site URL detected":o?" - same-origin blob copy, no site URL detected":" - SITE URL DETECTED"));' +
          'return b||o;};' +
          'try{window.flashCloakUrlCheck()}catch(e){}' +
          'addEventListener("hashchange",function(){try{window.flashCloakUrlCheck()}catch(e){}});';
        // A same-origin frame would put a site URL inside the blank window,
        // so the page is read here and runs from srcdoc instead: about:srcdoc
        // inherits this origin, so the panel keeps its storage, workers and
        // the built-in model API, and no address anywhere names the site.
        // Games live on blob:/about:/data: and pass untouched.
        const note = '<!doctype html>' +
          blankPageHtml('This panel could not be read into the blank window. Check the connection and open it again.');
        const loading = '<!doctype html>' +
          blankPageHtml('Loading this panel into the blank window\u2026');
        const guardCode =
          '(function(){var d=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,"src");' +
          'if(!d||!d.set)return;var B=' + JSON.stringify(site) + ',O=' + JSON.stringify(siteOrigin) +
          ',N=' + JSON.stringify(note) + ',L=' + JSON.stringify(loading) + ',C=Object.create(null);' +
          'var same=function(v){var u;try{u=new URL(String(v),B)}catch(e){return null}' +
          'if(u.protocol==="blob:"||u.protocol==="about:"||u.protocol==="data:"||u.protocol==="flash:")return null;' +
          'return u.origin===O?u:null};' +
          'var dir=function(u){var s=u.href;return s.slice(0,s.lastIndexOf("/")+1)};' +
          'var load=function(frame,u){var key=u.href;' +
          'if(C[key]){frame.setAttribute("srcdoc",C[key]);return}' +
          'frame.setAttribute("srcdoc",L);' +
          'var x=new XMLHttpRequest();x.open("GET",key);x.responseType="text";' +
          'x.onload=function(){if(x.status<200||x.status>=300){frame.setAttribute("srcdoc",N);return}' +
          'var t=String(x.response||""),b=\'<base href="\'+dir(u)+\'">\';' +
          'var html=/<head[^>]*>/i.test(t)?t.replace(/<head([^>]*)>/i,function(m,a){return "<head"+a+">"+b}):"<!doctype html>"+b+t;' +
          'C[key]=html;frame.setAttribute("srcdoc",html);};' +
          'x.onerror=function(){frame.setAttribute("srcdoc",N)};x.send();};' +
          'var fix=function(frame){if(frame.getAttribute("data-cloak-frame")==="1")return;' +
          'var v=frame.getAttribute("src");if(!v)return;var u=same(v);if(!u)return;' +
          'frame.setAttribute("data-cloak-frame","1");frame.removeAttribute("src");load(frame,u);};' +
          'Object.defineProperty(HTMLIFrameElement.prototype,"src",{configurable:true,enumerable:true,get:d.get,' +
          'set:function(v){var u=same(v);if(u){this.removeAttribute("src");load(this,u);return}d.set.call(this,v)}});' +
          'var scan=function(root){if(!root||!root.querySelectorAll)return;var list=root.querySelectorAll("iframe[src]");for(var i=0;i<list.length;i++)fix(list[i])};' +
          'try{new MutationObserver(function(recs){for(var i=0;i<recs.length;i++){var r=recs[i];' +
          'if(r.type==="attributes"){if(r.target.tagName==="IFRAME")fix(r.target)}' +
          'else{for(var j=0;j<r.addedNodes.length;j++){var n=r.addedNodes[j];if(!n||n.nodeType!==1)continue;' +
          'if(n.tagName==="IFRAME")fix(n);else scan(n)}}}}).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["src"]})}catch(e){}' +
          'try{scan(document)}catch(e){}' +
          '})();';
        // The app resets avatars and its onerror fallback to the site's
        // logo at runtime, and profile markup can carry the same URL. Only
        // the shell's own pictures are in this map, so those become the
        // inlined data: URL, while game covers are app content fetched the
        // same way the real page fetches them.
        const pictureMap = {};
        pictures.forEach((picture, index) => { pictureMap[picture.url] = pictureTexts[index] || transparentPixel; });
        icons.forEach((icon, index) => { pictureMap[icon.url] = pictureTexts[pictures.length + index] || transparentPixel; });
        const pictureCode =
          '(function(){var B=' + JSON.stringify(site) + ',K=' + JSON.stringify(pictureMap) + ';' +
          'var P=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"src");' +
          'if(!P||!P.set)return;' +
          'var known=function(v){var x;try{x=new URL(String(v),B)}catch(e){return null}return (x&&K[x.href])||null};' +
          'var fix=function(img){var v=img.getAttribute("src"),d=known(v);if(d&&v!==d)P.set.call(img,d)};' +
          'var scan=function(root){if(!root.querySelectorAll)return;[].forEach.call(root.querySelectorAll("img[src]"),fix)};' +
          'Object.defineProperty(HTMLImageElement.prototype,"src",{configurable:true,enumerable:true,get:P.get,set:function(v){' +
          'var d=known(v);if(d){P.set.call(this,d);return}P.set.call(this,v)}});' +
          'try{new MutationObserver(function(list){for(var i=0;i<list.length;i++){var m=list[i];' +
          'if(m.type==="attributes"){if(m.target.tagName==="IMG")fix(m.target)}' +
          'else{for(var j=0;j<m.addedNodes.length;j++){var n=m.addedNodes[j];if(n.nodeType!==1)continue;' +
          'if(n.tagName==="IMG")fix(n);else scan(n)}}}}).observe(document,{childList:true,subtree:true,attributes:true,attributeFilter:["src"]})}catch(e){}' +
          'try{scan(document)}catch(e){}' +
          '})();';
        // Shift+End blanks the window without document.write(): the blank
        // is built in place and never hands the site URL back.
        const exitCode =
          '(function(){var note=' + JSON.stringify(String(window.FlashCloak.EXIT_PAGE('You can close this window.'))) + ';' +
          'var blank=function(){try{var t=new DOMParser().parseFromString(note,"text/html");' +
          'document.documentElement.innerHTML="<head>"+t.head.innerHTML+"</head><body>"+t.body.innerHTML+"</body>";' +
          'document.title="about:blank";}catch(e){try{document.body.textContent="You can close this window."}catch(_){}}' +
          'try{window.flashCloakUrlCheck&&window.flashCloakUrlCheck()}catch(e){}};' +
          'window.__flashCloakExit=blank;' +
          'document.addEventListener("keydown",function(e){if(e.shiftKey&&(e.key==="End"||e.code==="End")){e.preventDefault();blank()}},true);' +
          // A game runs in a blob: iframe and takes the keyboard focus, so
          // the same shortcut is installed inside every same-origin frame.
          'var keys=function(frame){var d=null;try{d=frame.contentDocument}catch(e){return}' +
          'if(!d||d.__flashCloakKeys)return;try{d.__flashCloakKeys=true;' +
          'd.addEventListener("keydown",function(e){if(e.shiftKey&&(e.key==="End"||e.code==="End")){e.preventDefault();blank()}},true)}catch(e){}};' +
          'var scanFrames=function(){try{[].forEach.call(document.querySelectorAll("iframe"),keys)}catch(e){}};' +
          'document.addEventListener("load",scanFrames,true);try{scanFrames()}catch(e){};})();';
        // In this order, in the head, before every app script (the app
        // scripts sit at the end of the body). The base comes first so the
        // runtime fetches the app needs resolve against this origin.
        for (const code of [bootCode, guardCode, exitCode, pictureCode]) {
          const script = page.createElement('script');
          script.textContent = code;
          page.head.appendChild(script);
        }
        const baseTag = page.createElement('base');
        baseTag.href = site;
        page.head.insertBefore(baseTag, page.head.firstChild);
        // No doctype: innerHTML cannot carry one, and launch() explains why
        // the doctype route (document.open/write) is not on the table.
        return page.documentElement.outerHTML;
      }

      window.FlashCloak = Object.freeze({
        EXIT_PAGE(msg) { return blankPageHtml(msg); },
        async launch() {
          if (window.__CLOAKED__) { toast('Already cloaked', 'This window is already an about:blank session.'); return; }
          // Open FIRST, synchronously, inside the click: any await before
          // window.open drops the user activation and the popup is blocked.
          const availW = Math.max(480, Number(screen && screen.availWidth) || 1280);
          const availH = Math.max(360, Number(screen && screen.availHeight) || 800);
          const W = Math.min(availW, 1360, Math.max(720, Math.round(availW * 0.92)));
          const H = Math.min(availH, 900, Math.max(540, Math.round(availH * 0.92)));
          const left = Math.max(0, Math.round((availW - W) / 2));
          const top = Math.max(0, Math.round((availH - H) / 2));
          // A real popup feature string (popup=1 + a size that is not the
          // whole work area) is what asks for a window instead of a tab.
          const features = 'popup=1,width=' + W + ',height=' + H + ',left=' + left + ',top=' + top +
            ',menubar=no,toolbar=no,location=no,status=no,scrollbars=no,resizable=yes';
          // A fresh name every launch is a real new window: reusing one name
          // retargets the window that already owns it, which opens as a tab.
          const name = 'fgcloak_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          let win = null;
          try { win = nativeWindowOpen('about:blank', name, features); } catch {}
          if (!win) {
            confirmDialog('Pop-ups are blocked',
              'The browser blocked the blank window. Allow pop-ups for this site (the blocked-pop-up icon in the address bar), then launch the Cloak again.',
              () => { try { window.FlashCloak.launch(); } catch {} });
            return;
          }
          // Same-origin access to the blank document is the whole cloak:
          // scripted popups keep it, while a tab opened from full screen
          // gets an opaque document that nothing can be injected into.
          let doc = null;
          let docError = null;
          for (let i = 0; i < 40 && !doc; i++) {
            try { if (win.document && win.document.documentElement) doc = win.document; } catch (error) { docError = error; }
            if (!doc) await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const fail = (note, title, message) => {
            try { doc.documentElement.innerHTML = blankPageHtml(note); } catch {}
            toast(title, message, 'error');
          };
          if (!doc) {
            try { win.close(); } catch {}
            if (docError) console.error('[Flash Cloak] the blank window refused document access:', docError.message || docError);
            fail('This browser opened the blank window as a separate tab, so the app could not be injected into it.', 'Cloak failed', 'Leave full screen, allow pop-ups, and launch again.');
            return;
          }
          try { win.__CLOAKED__ = true; } catch {}
          try {
            doc.title = '';
            doc.body.innerHTML = '<p style="display:grid;place-items:center;min-height:90vh;margin:0;color:#9aa1b2;font:15px system-ui">Loading cloaked session…</p>';
          } catch {}
          try { win.resizeTo(W, H); win.moveTo(left, top); } catch {}
          let html = '';
          let buildTimedOut = false;
          try {
            if (!builtPagePromise) builtPagePromise = buildCloakPage();
            html = await Promise.race([
              builtPagePromise,
              new Promise((resolve) => setTimeout(() => { buildTimedOut = true; resolve(''); }, 20000)),
            ]);
          } catch (error) {
            console.error('[Flash Cloak] could not build the page:', (error && error.message) || error);
          }
          if (buildTimedOut) {
            builtPagePromise = null;
            console.error('[Flash Cloak] the page did not finish loading within 20s');
            fail('The app files did not finish loading, so this window was left empty. Close it and try again.', 'Cloak timed out', 'The app files did not finish loading into this blank window.');
            return;
          }
          if (!html) {
            builtPagePromise = null;
            fail('The app shell could not be read, so this window was left empty. Close it and try again.', 'Cloak unavailable', 'The app files could not be read into this blank window.');
            return;
          }
          try {
            // One innerHTML assignment replaces the whole document and keeps
            // its about:blank URL. document.open()/write() would give the
            // document a doctype (standards mode) but would also give it
            // this page's URL, which is exactly what the cloak prevents.
            // An about:blank document is always in quirks mode, so the page
            // is injected as it is and the interface still lays itself out
            // the same way (measured against the real page).
            doc.documentElement.innerHTML = html.replace(/^<!doctype[^>]*>/i, '');
            // innerHTML leaves inert scripts behind, and a swapped-in copy can
            // still be dropped while the blank window finishes its first
            // navigation (measured: a shell with no app). Run each script's
            // text in the window's own realm instead: same globals, same
            // document, in source order, and it cannot be skipped.
            const scripts = [...doc.querySelectorAll('script')];
            for (const source of scripts) {
              const type = String(source.getAttribute('type') || '').toLowerCase();
              const code = source.textContent || '';
              source.remove();
              if (!code.trim()) continue;
              // Payload scripts (application/octet-stream) are data, not code.
              if (type && !/^(?:text|application)\/(?:javascript|ecmascript)$/.test(type)) continue;
              try { win.eval(code); } catch (error) {
                try { (win.__cloakErr = win.__cloakErr || []).push(String((error && error.message) || error)); } catch {}
                console.error('[Flash Cloak] a script failed:', (error && error.message) || error);
              }
              // The inlined code runs on this same thread (fp.js alone is
              // 2.3 MB). Yield only after a big script: a macrotask after
              // every one of the 23 scripts costs a second each in a
              // background tab and turns the launch into a 25 s wait.
              if (code.length > 150000) await new Promise((resolve) => setTimeout(resolve, 0));
            }
            doc.title = '';
            // The scripts above ran after this document had finished loading,
            // so DOMContentLoaded is already gone. Replay it, or the app
            // never starts and the window stays a dead shell. A big script can
            // still be compiling when the first replay lands, so keep replaying
            // until the app has mounted (dlDock is the last node init() adds),
            // then stop. Without this the window could stay an empty shell.
            const bootDeadline = Date.now() + 8000;
            try {
              win.onerror = (msg, src, line, col, err) => {
                try { (win.__cloakErr = win.__cloakErr || []).push('boot: ' + ((err && err.stack) || msg)); } catch {}
                return true;
              };
              win.addEventListener('unhandledrejection', (event) => {
                try { (win.__cloakErr = win.__cloakErr || []).push('reject: ' + ((event.reason && (event.reason.stack || event.reason.message)) || event.reason)); } catch {}
              });
            } catch {}
            const replay = () => {
              try { doc.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true })); } catch {}
              try { win.dispatchEvent(new Event('load')); } catch {}
              if (doc.getElementById('dlDock') || Date.now() > bootDeadline) return;
              setTimeout(replay, 250);
            };
            replay();
            try { win.focus(); } catch {}
            try { win.opener = null; } catch {}
            if (!doc.getElementById('app')) {
              fail('The app shell could not be placed in this window. Close it and try again.', 'Cloak failed', 'The app shell did not land in the blank window.');
              return;
            }
            setTimeout(() => {
              try {
                const home = doc.getElementById('homeView');
                if (home && !home.innerHTML.trim()) {
                  doc.body.insertAdjacentHTML('afterbegin', '<p style="position:fixed;left:16px;bottom:16px;z-index:9999;margin:0;padding:10px 14px;border-radius:10px;background:#1b1f28;color:#f5f6f8;font:13px system-ui">The interface did not start. Close this window and launch it again.</p>');
                }
              } catch {}
            }, 3500);
            toast('Cloaked', 'Flash Games is running in a blank window. Press Shift+End to blank it.', 'success');
            return win;
          } catch (error) {
            console.error('[Flash Cloak] the blank window could not be written:', (error && error.message) || error);
            fail('This window could not be written, so it was left empty.', 'Cloak failed', (error && error.message) || 'The window could not be written.');
            return null;
          }
        }
      });
    } catch {}
    // The top bar's ghost button is the always-there door to the cloak.
    document.getElementById('openCloak')?.addEventListener('click', () => { try { window.FlashCloak?.launch?.(); } catch {} });

    const dlDock = document.createElement('div');
    dlDock.id = 'dlDock'; dlDock.className = 'dl-dock'; dlDock.hidden = true;
    document.body.appendChild(dlDock);
    document.addEventListener('click', handleClick); document.addEventListener('keydown', handleGlobalKeys); window.addEventListener('hashchange', () => setRoute(location.hash.replace('#', '') || 'home')); window.addEventListener('message', (event) => { if (event.origin !== location.origin) return; const data = event.data || {}; if (data.type === 'flash:open-browse') openBrowseUrl(data.url); }); window.addEventListener('pagehide', (event) => { if (!event.persisted) { clearPlayerLive(); releaseEaglerLock(); } }); window.addEventListener('scroll', syncNavCondense, { passive: true }); window.addEventListener('resize', () => requestAnimationFrame(syncNavCondense), { passive: true }); window.addEventListener('flashgames:library-changed', async () => { await loadInstalled(); rerenderRoute(); renderProfile(); });
    // Initialize mermaid early so it's ready when articles render
    if (window.mermaid) {
      mermaid.initialize({ startOnLoad: false, theme: 'dark', themeVariables: { primaryColor: '#ff5c35', primaryTextColor: '#fff', primaryBorderColor: '#ff5c35', lineColor: '#9aa1b2', secondaryColor: '#1a1a2e', tertiaryColor: '#2a2a3e' }, suppressErrors: true, logLevel: 'error' });
    }
    // Background refreshes replay into the UI without a reload: the newest
    // listing simply repaints whatever view is open.
    window.addEventListener('flashgames:catalogue-updated', (event) => {
      const games = Array.isArray(event.detail?.games) ? event.detail.games : null;
      if (!games || !games.length || games.length === state.games.length) return;
      state.games = games;
      if (state.route === 'games' && mountedRoute === 'games') paintView(renderGames);
      else if (mountedRoute === state.route) rerenderRoute();
      if (!$('#searchBackdrop')?.hidden) renderSearchResults();
    });
    // Cloud titles open inside the player, so they are plays like any other.
    window.addEventListener('flashgames:cloud-open', () => {
      state.stats.played += 1;
      state.stats.cloud = Number(state.stats.cloud || 0) + 1;
      if (!state.gameStartedAt) state.gameStartedAt = Date.now();
      saveStats();
    });
    handleSettings(); handleSearch(); applyPreferences(); refreshIcons();
    window.addEventListener('flashgames:firebase-ready', () => {
      wireAuth();
      FlashData.loadAnnouncements().then((list) => { state.announcements = Array.isArray(list) ? list : []; renderAnnouncement(); }).catch(() => {});
    }, { once: true });
    if (window.__flashFirebase?.auth) wireAuth();
    initUpdateFlow();
    renderMermaid();
    try {
      if (localStorage.getItem('flashgames.optimizer.done') !== '1' && localStorage.getItem('flashgames.optimizer.notice') !== '0') setTimeout(noticeOptimizer, 2400);
      if (localStorage.getItem('flashgames.design') === 'flash' && !shellTourSeen()) setTimeout(() => openShellTour(false), 1500);
    } catch {}
    // The tab ended last time with a game open, usually on the browser's
    // crash page ("Aw, Snap!"). Name the likely cause before the staff
    // announcement takes the island queue.
    const crashedPlayer = takePlayerCrash();
    if (crashedPlayer) setTimeout(() => {
      // A note card, not a one-line toast: the explanation and the settings
      // fix do not fit in the island's preview line.
      window.FlashIsland?.notify({
        id: 'player-crash',
        title: 'The game tab crashed',
        caption: `${crashedPlayer.name} · session ended`,
        markdown: 'If you saw "Aw, Snap!", the tab usually ran out of memory. '
          + (crashedPlayer.eagler
            ? 'Set **Render Distance** to 4-6 and close other tabs before you join again.'
            : 'Close other tabs before you try again.'),
        icon: 'circle-alert',
        tone: 'bad',
        timeout: 16000
      });
    }, 400);
    // The first seconds belong to the terms gate, the tour and announcements.
    // Retry until the question is settled, so a busy start never hides it.
    let cloakTries = 0;
    const cloakTick = () => {
      if (noticeCloak() || ++cloakTries > 30) return;
      setTimeout(cloakTick, 15000);
    };
    let cloakAutoWanted = true;
    try { cloakAutoWanted = localStorage.getItem('flashgames.cloak.auto') !== '0'; } catch {}
    if (cloakAutoWanted) setTimeout(cloakTick, 12000);
    try {
      // Startup does local work only: installed-library index and the saved
      // catalogue/manifest. Network listings, Eaglercraft clients, updates,
      // Firebase, account tools and every optional page wait for their route.
      await loadInstalled(); state.favourites = FlashGamesStore.getFavourites();
      try {
        const local = await FlashData.cachedGames?.();
        state.games = Array.isArray(local?.games) ? local.games : [];
      } catch {}
      if (!state.games.length) { try { state.games = await FlashData.localGames(); } catch {} }
      renderProfile(); renderNotifications(); updateAdminVisibility(); setRoute(state.route);
      const pendingLaunch = takeIsolatedLaunch();
      scheduleLucide();
      if (pendingLaunch) resumeIsolatedLaunch(pendingLaunch);
      // Only the small Plus bundle: it backs Leaderboard, Profile and Settings.
      const warmNextPages = () => prefetchFeature('plus');
      if (typeof requestIdleCallback === 'function') requestIdleCallback(warmNextPages, { timeout: 2000 });
      else setTimeout(warmNextPages, 900);
    } catch (error) { console.error('Flash Games initialization failed:', error); toast('Startup error', error.message || 'Flash Games could not finish loading.', 'error'); renderHome(); }
  }

  document.addEventListener('DOMContentLoaded', init, { once: true });
})();
