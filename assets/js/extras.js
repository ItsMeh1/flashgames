/* Flash Games extras — player controls, custom install, stats, cloud links,
 * sync button, moderation helpers. Merged from player-fixes.js +
 * custom-install.js + profile-fixes.js + cloud-playback.js + sync.js +
 * moderation-fixes.js (terminal / commit-history / IP-gate bloat removed). */
(() => {
  'use strict';

  const icon = (n) => `<i data-lucide="${n}"></i>`;
  const toast = (t, m, type = 'info') => window.FlashUI?.toast?.(t, m, type);
  const icons = (root = document) => { try { window.lucide?.createIcons?.({ root, attrs: { 'stroke-width': 1.5 } }); } catch {} };
  // One signal covers every page-level listener this module adds, so leaving
  // the page can remove the script, globals and listeners together.
  const uiAbort = new AbortController();
  const uiOpts = { signal: uiAbort.signal };

  /* ---------- player: loader + controls ---------- */


  function ensurePlayer() {
    const overlay = document.getElementById('playerOverlay');
    const shell = overlay?.querySelector('.player-shell');
    const frame = document.getElementById('gameFrame');
    if (!overlay || !shell || !frame) return false;

    if (!overlay.querySelector('[data-game-loader]')) {
      const loader = document.createElement('div');
      loader.dataset.gameLoader = '1';
      loader.className = 'game-loader';
      loader.innerHTML = '<div class="game-spinner" aria-hidden="true"></div><strong>Loading game…</strong><span>Preparing local playback.</span>';
      shell.appendChild(loader);
      frame.addEventListener('load', () => { loader.hidden = true; }, uiOpts);
      document.addEventListener('click', (e) => {
        if (e.target.closest('[data-game-action="play"]')) {
          loader.hidden = false;
          setTimeout(() => { loader.hidden = true; }, 15000);
        }
      }, uiOpts);
    }

    if (!shell.querySelector('.player-controls')) {
      const oldClose = document.getElementById('closePlayer');
      if (oldClose) oldClose.hidden = true;
      const notch = document.createElement('button');
      notch.className = 'player-notch';
      notch.type = 'button';
      notch.setAttribute('aria-label', 'Show game controls');
      shell.appendChild(notch);
      const controls = document.createElement('div');
      controls.className = 'player-controls';
      const perfOn = localStorage.getItem('flashgames.perfplus') === '1';
      controls.innerHTML =
        `<button class="player-control" data-player-action="fullscreen">${icon('maximize')}<span>Fullscreen</span></button>` +
        `<button class="player-control" data-player-action="restart">${icon('rotate-ccw')}<span>Restart game</span></button>` +
        `<button class="player-control ${perfOn ? 'active' : ''}" data-player-action="perf">${icon('gauge')}<span>Performance+</span></button>` +
        `<button class="player-control" data-player-action="social">${icon('users')}<span>Social</span></button>` +
        `<button class="player-control" data-player-action="gm">${icon('gamepad-2')}<span>Game mode</span></button>` +
        `<button class="player-control close" data-player-action="close">${icon('x')}<span>Close game</span></button>`;
      if (perfOn) document.body.classList.add('perf-plus');
      shell.appendChild(controls);
      // HUD hide fires ONLY after a real leave of both hotspots (notch+bar).
      // Entering either disarms the pending hide; each bar hover is also a
      // disarm. Touch has no resting pointer, so its grace is long.
      let hudHideTimer = 0;
      const touchUI = window.matchMedia?.('(hover: none)')?.matches ?? false;
      const reveal = () => { window.clearTimeout(hudHideTimer); shell.classList.add('player-controls-visible'); };
      const hide = () => shell.classList.remove('player-controls-visible');
      const armHide = () => { window.clearTimeout(hudHideTimer); hudHideTimer = window.setTimeout(hide, touchUI ? 6000 : 900); };
      notch.addEventListener('pointerenter', reveal);
      notch.addEventListener('pointerleave', armHide);
      notch.addEventListener('click', reveal);
      controls.addEventListener('pointerenter', reveal);
      controls.addEventListener('pointerleave', armHide);
      controls.addEventListener('pointerdown', reveal);
      controls.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-player-action]');
        if (!btn) return;
        if (btn.dataset.playerAction === 'fullscreen') {
          if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
          else (shell.requestFullscreen || frame.requestFullscreen)?.call(shell).catch?.(() => frame.requestFullscreen?.().catch(() => {}));
        }
        if (btn.dataset.playerAction === 'restart') {
          const reload = window.FlashPlayerReload;
          if (typeof reload === 'function' && reload()) {
            toast('Restarting', 'The game is reloading.');
            return;
          }
          const was = frame.getAttribute('data-last-src') || frame.src || '';
          if (!was || was === 'about:blank') { toast('Nothing to restart', 'Load a game first.'); return; }
          btn.classList.add('busy');
          frame.src = 'about:blank';
          window.setTimeout(() => { frame.src = was; btn.classList.remove('busy'); }, 60);
          toast('Restarting', 'The game is reloading from the cached copy.');
        }
        if (btn.dataset.playerAction === 'social') {
          openSocialWindow();
        }
        if (btn.dataset.playerAction === 'gm') {
          window.GameMode?.toggle?.(); // Game Mode syncs the button's active state itself
        }
        if (btn.dataset.playerAction === 'perf') {
          const on = !document.body.classList.contains('perf-plus');
          document.body.classList.toggle('perf-plus', on);
          localStorage.setItem('flashgames.perfplus', on ? '1' : '0');
          btn.classList.toggle('active', on);
          toast(on ? 'Performance+ on' : 'Performance+ off', on ? 'All player animations and effects are disabled while playing.' : 'Interface effects restored.');
        }
        if (btn.dataset.playerAction === 'close') {
          // Route through the app's real close (stats, bridge reset, blob cleanup).
          document.getElementById('closePlayer')?.click();
        }
      });
    }
    return true;
  }

  /* ---------- Social side window (draggable w/ inertia, resizable) ----------
   * The Social app already lives in #socialView, so the window moves that live
   * view over the game instead of loading a second copy in an iframe. Calls
   * and messages keep their state while the player is open. */

  window.FlashConfer = { open: () => openSocialWindow() }; // older Game Mode widget name
  window.FlashSocialWindow = { open: () => openSocialWindow(), close: () => closeSocialWindow() };
  window.FlashSocialOverlay = { sync: () => updateCallOverlay() }; // keep the call bar in step with the player
  window.FlashFloatWindow = { wire: wireConferWindow }; // shared floating window wiring

  function socialUser() { return window.__flashFirebase?.auth?.currentUser || null; }

  function openSocialWindow() {
    const view = document.getElementById('socialView');
    if (!view) return;
    if (!window.FlashSocial) {
      const ready = window.FlashFeatures?.ensureSocial?.() || window.FlashFeatures?.ensure?.('social');
      if (ready) {
        ready.then(() => { if (!document.getElementById('socialWindow')) openSocialWindow(); }).catch(() => {});
        return;
      }
    }
    let win = document.getElementById('socialWindow');
    if (win) {
      win.hidden = false;
      window.FlashSocial?.mount?.(view);
      document.querySelector('[data-player-action="social"]')?.classList.add('active');
      updateCallOverlay();
      return;
    }
    win = document.createElement('div');
    win.id = 'socialWindow';
    win.className = 'confer-window social-window';
    win.setAttribute('role', 'dialog');
    win.setAttribute('aria-label', 'Social');
    const resizers = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map((d) => `<div class="resizer" data-dir="${d}"></div>`).join('');
    win.innerHTML =
      resizers +
      `<div class="confer-window-bar" data-drag-handle>` +
      `<span class="social-window-head">${icon('users')}<span>Social</span><em data-social-who></em></span>` +
      `<div class="confer-window-actions">` +
      `<button class="confer-window-btn" data-win-action="full" aria-label="Fullscreen">${icon('maximize-2')}</button>` +
      `<button class="confer-window-btn" data-win-action="close" aria-label="Close Social">${icon('x')}</button></div></div>` +
      `<div class="confer-window-body"></div>` +
      `<span class="confer-window-grip" aria-hidden="true">${icon('grip-horizontal')}</span>`;
    // A fullscreen shell hides everything outside it, so the window joins the
    // fullscreen element. A fullscreen game iframe cannot hold children, so
    // that fullscreen is left first.
    const full = document.fullscreenElement;
    if (full && full.tagName === 'IFRAME') document.exitFullscreen?.().catch?.(() => {});
    const host = full && full.tagName !== 'IFRAME' && full !== document.documentElement ? full : document.body;
    host.appendChild(win);
    window.FlashSocial?.mount?.(view);
    win.querySelector('.confer-window-body').appendChild(view);
    // The gate lives inside the window. Its sign-in button closes the game so
    // the profile form is visible instead of opening behind the player.
    win.addEventListener('click', (event) => {
      if (!event.target.closest('[data-social-signin]')) return;
      closeSocialWindow();
      document.getElementById('closePlayer')?.click();
      window.FlashRoutes?.go?.('profile');
    });
    const who = win.querySelector('[data-social-who]');
    const profile = window.FlashSocial?.state?.().profile || {};
    const user = socialUser();
    const name = String(profile.name || profile.displayName || profile.username || user?.displayName || (user?.email || '').split('@')[0] || '').trim();
    if (who && name) who.textContent = name;
    icons(win);
    wireConferWindow(win, { width: 760, height: 700, top: 72, minWidth: 320, minHeight: 300, onClose: () => closeSocialWindow() });
    watchSocialWidth(win);
    document.querySelector('[data-player-action="social"]')?.classList.add('active');
    updateCallOverlay();
  }

  // Below 620px the rail stacks on top of the conversation, the same shape the
  // Social tab uses on a phone. The app stays readable when the window is
  // dragged small on a desktop.
  function watchSocialWidth(win) {
    const body = win.querySelector('.confer-window-body');
    if (!body || typeof ResizeObserver === 'undefined') return;
    const apply = () => win.classList.toggle('is-narrow', body.clientWidth < 620);
    win.__socialResizeObserver = new ResizeObserver(apply);
    win.__socialResizeObserver.observe(body);
    apply();
  }

  /* ---------- in-game call bar (Discord-style call overlay) ----------
   * The Social window does not need to stay open during a call. While a call
   * runs and that window is shut, this small bar floats over the game and
   * mirrors the real call controls. It is draggable and lives inside the
   * player shell, so fullscreen keeps it visible. */

  const CALL_BAR_GAP = 8;
  const CALL_BAR_POS_KEY = 'flashgames.social.callpos';
  const voiceMeter = { ctx: null, entries: new Map(), timer: 0 };

  function callBarState() {
    const S = window.FlashSocial?.state?.();
    if (!S) return null;
    // A ring while playing uses the same bar, so calls can be answered without
    // opening Social. The island behind the player cannot be reached.
    if (S.ringing && S.ringingData) {
      const ring = S.ringingData;
      const name = String(ring.fromName || '').trim() || 'Someone';
      return {
        S, incoming: true,
        people: [{ uid: 'ring', name, photo: String(ring.fromPhoto || '') }]
      };
    }
    if (!S.call) return null;
    const me = window.__flashFirebase?.auth?.currentUser?.uid || '';
    const all = Object.entries(S.call.participants || {}).map(([uid, entry]) => ({
      uid,
      name: String(entry?.name || '').trim() || (uid === me ? 'You' : 'Guest'),
      photo: String(entry?.photo || '')
    }));
    // The overlay is for the people you are calling. Your own picture only
    // shows while you are alone, so the strip still has something to drag.
    const others = all.filter((person) => person.uid !== me);
    return { S, incoming: false, people: others.length ? others : all };
  }

  function callBarHost() {
    const overlay = document.getElementById('playerOverlay');
    if (!overlay || overlay.hidden || !document.body.classList.contains('player-open')) return null;
    return overlay.querySelector('.player-shell');
  }

  function callInitials(name) {
    const words = String(name || '').replace(/\(.*?\)/g, '').trim().split(/\s+/).filter(Boolean);
    return (words.slice(0, 2).map((word) => word[0]).join('') || '?').toUpperCase();
  }

  function callBarPeopleSig(state) {
    return `${state.incoming ? 'in' : 'out'}:${state.people.map((person) => `${person.uid}|${person.photo}|${person.name}`).join(',')}`;
  }

  function restoreCallBarPos(el) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(CALL_BAR_POS_KEY) || 'null'); } catch {}
    if (!saved || !Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return;
    el.style.left = `${Math.round(saved.x)}px`;
    el.style.top = `${Math.round(saved.y)}px`;
    el.style.bottom = 'auto';
  }

  function clampCallBar() {
    const el = document.getElementById('socialCallOverlay');
    const shell = callBarHost();
    if (!el || !shell) return;
    // The strip can sit anywhere in the player, on phones too. Keep it inside.
    if (!el.style.left && !el.style.top) return;
    const x = Math.min(Math.max(parseFloat(el.style.left) || 0, CALL_BAR_GAP), Math.max(CALL_BAR_GAP, shell.clientWidth - el.offsetWidth - CALL_BAR_GAP));
    const y = Math.min(Math.max(parseFloat(el.style.top) || 0, CALL_BAR_GAP), Math.max(CALL_BAR_GAP, shell.clientHeight - el.offsetHeight - CALL_BAR_GAP));
    el.style.left = `${Math.round(x)}px`;
    el.style.top = `${Math.round(y)}px`;
  }

  function updateCallOverlay() {
    const shell = callBarHost();
    const state = shell ? callBarState() : null;
    let el = document.getElementById('socialCallOverlay');
    if (!state || document.getElementById('socialWindow')) {
      stopVoiceMeter();
      el?.remove();
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'socialCallOverlay';
      el.className = 'call-overlay';
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', 'Call');
      el.innerHTML =
        `<button class="call-overlay-strip" type="button" data-call-bar="open" aria-label="Open Social" title="Open Social">` +
          `<span class="call-overlay-people" data-call-bar-people></span>` +
        `</button>` +
        `<span class="call-overlay-actions" hidden>` +
          `<button type="button" class="decline" data-call-bar="decline" aria-label="Decline call"><i data-lucide="phone-off"></i></button>` +
          `<button type="button" class="accept" data-call-bar="accept" aria-label="Accept call"><i data-lucide="phone"></i></button>` +
        `</span>`;
      restoreCallBarPos(el);
      shell.appendChild(el);
      wireCallBar(el, shell);
      paintCallBar(el, state);
      icons(el);
      startVoiceMeter();
    }
    paintCallBar(el, state);
    clampCallBar();
  }

  function paintCallBar(el, state) {
    const { incoming, people } = state;
    const box = el.querySelector('[data-call-bar-people]');
    const sig = callBarPeopleSig(state);
    if (box && el.__peopleSig !== sig) {
      box.innerHTML = people.map((person) =>
        `<span class="call-overlay-avatar" data-call-person="${esc(person.uid)}" title="${esc(person.name)}">${person.photo ? `<img src="${esc(person.photo)}" alt="">` : esc(callInitials(person.name))}</span>`
      ).join('');
      el.__peopleSig = sig;
      el.__speaking = null;
      el.__speakingSig = null;
    }
    el.classList.toggle('is-incoming', !!incoming);
    el.setAttribute('aria-label', incoming ? 'Incoming call' : 'Call');
    const strip = el.querySelector('.call-overlay-strip');
    if (strip) strip.setAttribute('aria-label', incoming ? 'Incoming call. Open Social' : 'Open Social');
    const actions = el.querySelector('.call-overlay-actions');
    if (actions) actions.hidden = !incoming;
    paintSpeaking(el);
  }

  /* Speak detection: one analyser per live audio stream. Audio playback stays
   * on the call's own <audio> element; this only reads the level. */

  function callBarAudioStreams(state) {
    const map = new Map();
    const shown = new Set(state.people.map((person) => person.uid));
    state.S.remoteStreams?.forEach((stream, peerId) => {
      const uid = String(peerId || '').replace(/^flash-/, '');
      if (stream && shown.has(uid)) map.set(uid, stream);
    });
    const me = window.__flashFirebase?.auth?.currentUser?.uid || '';
    if (shown.has(me) && state.S.localStream && !state.S.muted) map.set(me, state.S.localStream);
    return map;
  }

  function voiceEntryFor(uid, stream) {
    const existing = voiceMeter.entries.get(uid);
    if (existing && existing.stream === stream) return existing;
    if (existing) { try { existing.source.disconnect(); } catch {} voiceMeter.entries.delete(uid); }
    if (!stream?.getAudioTracks?.().length) return null;
    if (!voiceMeter.ctx || voiceMeter.ctx.state === 'closed') {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      try { voiceMeter.ctx = new Ctx(); } catch { return null; }
    }
    try {
      if (voiceMeter.ctx.state === 'suspended') voiceMeter.ctx.resume().catch?.(() => {});
      const source = voiceMeter.ctx.createMediaStreamSource(stream);
      const analyser = voiceMeter.ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.4;
      source.connect(analyser);
      const float = typeof analyser.getFloatTimeDomainData === 'function';
      const entry = {
        stream, source, analyser, float,
        buf: new Float32Array(analyser.fftSize),
        bytes: float ? null : new Uint8Array(analyser.fftSize),
        loud: false, hold: 0
      };
      voiceMeter.entries.set(uid, entry);
      return entry;
    } catch { return null; }
  }

  function paintSpeaking(el) {
    const speaking = el.__speaking || new Set();
    el.querySelectorAll('[data-call-person]').forEach((avatar) => {
      avatar.classList.toggle('is-speaking', speaking.has(avatar.dataset.callPerson));
    });
  }

  function voiceTick() {
    const el = document.getElementById('socialCallOverlay');
    const state = callBarState();
    if (!el || !state) return;
    const streams = callBarAudioStreams(state);
    for (const [uid, entry] of voiceMeter.entries) {
      if (streams.has(uid)) continue;
      try { entry.source.disconnect(); } catch {}
      voiceMeter.entries.delete(uid);
    }
    const live = new Set();
    const now = performance.now();
    streams.forEach((stream, uid) => {
      const entry = voiceEntryFor(uid, stream);
      if (!entry) return;
      try {
        if (entry.float) entry.analyser.getFloatTimeDomainData(entry.buf);
        else {
          entry.analyser.getByteTimeDomainData(entry.bytes);
          for (let i = 0; i < entry.bytes.length; i++) entry.buf[i] = (entry.bytes[i] - 128) / 128;
        }
      } catch { return; }
      let sum = 0;
      for (let i = 0; i < entry.buf.length; i++) sum += entry.buf[i] * entry.buf[i];
      const rms = Math.sqrt(sum / entry.buf.length);
      if (rms > 0.042) { entry.loud = true; entry.hold = now + 220; }
      else if (entry.loud && now > entry.hold && rms < 0.022) entry.loud = false;
      if (entry.loud) live.add(uid);
    });
    const sig = [...live].sort().join('|');
    if (sig === el.__speakingSig) return;
    el.__speakingSig = sig;
    el.__speaking = live;
    paintSpeaking(el);
  }

  function startVoiceMeter() {
    if (voiceMeter.timer) return;
    voiceMeter.timer = window.setInterval(voiceTick, 110);
    voiceTick();
  }

  function stopVoiceMeter() {
    if (voiceMeter.timer) { window.clearInterval(voiceMeter.timer); voiceMeter.timer = 0; }
    voiceMeter.entries.forEach((entry) => { try { entry.source.disconnect(); } catch {} });
    voiceMeter.entries.clear();
    // The meter owns this context. Releasing the entries alone left the audio
    // hardware open after every call, and Chrome stops handing out contexts
    // once enough of them are alive. Close it and let the next call make one.
    const ctx = voiceMeter.ctx;
    voiceMeter.ctx = null;
    if (ctx) {
      try { ctx.close()?.catch?.(() => {}); } catch {}
    }
  }

  function refocusGame() {
    window.setTimeout(() => {
      const frame = document.getElementById('gameFrame');
      if (!frame) return;
      try { document.activeElement?.blur?.(); } catch {}
      try { frame.focus({ preventScroll: true }); } catch {}
      try { frame.contentWindow?.focus?.(); } catch {}
    }, 0);
  }

  function wireCallBar(el, shell) {
    el.addEventListener('click', (event) => {
      const action = event.target.closest('[data-call-bar]')?.dataset.callBar;
      if (!action) return;
      if (action === 'open') {
        if (Date.now() - (el.__draggedAt || 0) < 350) return;
        openSocialWindow();
        return;
      }
      // The island owns ring cleanup and the join. Click its real buttons so
      // the answer path stays in one place.
      if (action === 'accept' || action === 'decline') {
        document.querySelector(`#island [data-call="${action}"]`)?.click();
        refocusGame();
        window.setTimeout(updateCallOverlay, 80);
      }
    });
    const strip = el.querySelector('.call-overlay-strip');
    let drag = null;
    strip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const shellRect = shell.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      drag = { id: event.pointerId, x0: event.clientX, y0: event.clientY, left: rect.left - shellRect.left, top: rect.top - shellRect.top, moved: false };
      try { strip.setPointerCapture(event.pointerId); } catch {}
    });
    strip.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const dx = event.clientX - drag.x0;
      const dy = event.clientY - drag.y0;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      drag.moved = true;
      el.classList.add('dragging');
      const maxX = Math.max(CALL_BAR_GAP, shell.clientWidth - el.offsetWidth - CALL_BAR_GAP);
      const maxY = Math.max(CALL_BAR_GAP, shell.clientHeight - el.offsetHeight - CALL_BAR_GAP);
      const x = Math.min(Math.max(drag.left + dx, CALL_BAR_GAP), maxX);
      const y = Math.min(Math.max(drag.top + dy, CALL_BAR_GAP), maxY);
      el.style.left = `${Math.round(x)}px`;
      el.style.top = `${Math.round(y)}px`;
      el.style.right = 'auto';
      el.style.bottom = 'auto';
    });
    const end = () => {
      if (!drag) return;
      if (drag.moved) {
        el.__draggedAt = Date.now();
        try {
          localStorage.setItem(CALL_BAR_POS_KEY, JSON.stringify({
            x: Math.round(parseFloat(el.style.left) || 0),
            y: Math.round(parseFloat(el.style.top) || 0)
          }));
        } catch {}
      }
      drag = null;
      el.classList.remove('dragging');
    };
    ['pointerup', 'pointercancel'].forEach((type) => strip.addEventListener(type, end));
  }

  function closeSocialWindow() {
    const win = document.getElementById('socialWindow');
    if (!win) return true;
    win.__socialResizeObserver?.disconnect?.();
    const view = document.getElementById('socialView');
    const app = document.getElementById('app');
    if (view && app && win.contains(view)) app.appendChild(view);
    win.remove();
    document.querySelector('[data-player-action="social"]')?.classList.remove('active');
    // A Social window opened over a game belongs to that game. Once it closes
    // outside the Social page, its listeners and script are released too.
    if (window.FlashRoutes?.current?.() !== 'social') {
      try { window.FlashSocial?.unmount?.(); } catch {}
      try { window.FlashFeatures?.unload?.('social'); } catch {}
      try { window.FlashFeatures?.releaseFirebase?.(); } catch {}
    }
    updateCallOverlay();
    return true;
  }

  window.addEventListener('flash:social-call', updateCallOverlay, uiOpts);
  window.addEventListener('resize', clampCallBar, uiOpts);
  document.addEventListener('fullscreenchange', () => { window.setTimeout(clampCallBar, 60); }, uiOpts);

  function wireConferWindow(win, opts = {}) {
    // All movement runs through translate3d (GPU composite), left/top stay at
    // 0. Physics: critically-damped follow while dragging, inertia glide with
    // soft wall bounce on release. The iframe gets pointer-events:none while
    // interacting so drags never stutter when crossing its area.
    const body = win.querySelector('.confer-window-body');
    const interact = (on) => win.classList.toggle('interacting', on);
    const MIN_W = opts.minWidth || 300, MIN_H = opts.minHeight || 220;
    const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
    const geom = () => ({ x: win.__x || 0, y: win.__y || 0, w: win.offsetWidth, h: win.offsetHeight });
    const setGeom = (g) => {
      win.__x = g.x; win.__y = g.y;
      if (g.w) win.style.width = `${Math.round(g.w)}px`;
      if (g.h) win.style.height = `${Math.round(g.h)}px`;
      win.style.transform = `translate3d(${Math.round(g.x)}px, ${Math.round(g.y)}px, 0)`;
    };
    // Initial placement (center-ish): handled via transform, no centering CSS.
    const placeInitial = () => {
      const wantedW = opts.width || 420, wantedH = opts.height || 640;
      const w = Math.min(wantedW, window.innerWidth * 0.92), h = Math.min(wantedH, window.innerHeight * (opts.viewportHeight || 0.74));
      setGeom({ x: clamp((window.innerWidth - w) / 2, 8, window.innerWidth - w - 8), y: opts.top || 84, w, h });
    };
    placeInitial();

    let raf = 0;
    const step = () => {
      const w = win.offsetWidth, h = win.offsetHeight;
      const dragging = win.__drag, resizing = win.__resize;
      if (dragging) {
        win.__pos.x += (win.__target.x - win.__pos.x) * 0.5;
        win.__pos.y += (win.__target.y - win.__pos.y) * 0.5;
        win.__vel.x = (win.__pos.x - win.__last.x) || 0;
        win.__vel.y = (win.__pos.y - win.__last.y) || 0;
        win.__last.x = win.__pos.x; win.__last.y = win.__pos.y;
      } else if (!resizing) {
        win.__vel.x = clamp(win.__vel.x, -18, 18);
        win.__vel.y = clamp(win.__vel.y, -18, 18);
        win.__pos.x += win.__vel.x; win.__pos.y += win.__vel.y;
        win.__vel.x *= 0.9; win.__vel.y *= 0.9;
      }
      // Soft walls: bounce instead of hard clamp.
      if (win.__pos.x < 8) { win.__pos.x = 8; win.__vel.x = Math.abs(win.__vel.x) * 0.3; }
      if (win.__pos.y < 8) { win.__pos.y = 8; win.__vel.y = Math.abs(win.__vel.y) * 0.3; }
      if (win.__pos.x + w > window.innerWidth - 8) { win.__pos.x = window.innerWidth - 8 - w; win.__vel.x = -Math.abs(win.__vel.x) * 0.3; }
      if (win.__pos.y + 44 > window.innerHeight - 8) { win.__pos.y = window.innerHeight - 8 - Math.min(h, win.__y !== undefined ? 44 : h); }
      setGeom({ x: win.__pos.x, y: win.__pos.y });
      const settled = !dragging && !resizing && Math.abs(win.__vel.x) < 0.35 && Math.abs(win.__vel.y) < 0.35;
      if (settled) { raf = 0; return; }
      raf = requestAnimationFrame(step);
    };
    const startLoop = () => { if (!raf) { win.__last = { x: win.__pos.x, y: win.__pos.y }; raf = requestAnimationFrame(step); } };

    const bar = win.querySelector('[data-drag-handle]');
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('[data-win-action]') || e.target.closest('.resizer')) return;
      const g = geom();
      win.__resize = null;
      win.__drag = true;
      win.__pos = { x: g.x, y: g.y };
      win.__vel = { x: 0, y: 0 };
      win.__target = { x: g.x, y: g.y };
      win.__grab = { dx: e.clientX - g.x, dy: e.clientY - g.y };
      try { bar.setPointerCapture(e.pointerId); } catch {}
      interact(true);
      startLoop();
    });
    bar.addEventListener('pointermove', (e) => {
      if (!win.__drag) return;
      win.__target.x = clamp(e.clientX - win.__grab.dx, -win.offsetWidth + 80, window.innerWidth - 80);
      win.__target.y = clamp(e.clientY - win.__grab.dy, 8, window.innerHeight - 56);
    });
    ['pointerup', 'pointercancel'].forEach((t) => bar.addEventListener(t, () => {
      win.__drag = false; interact(false); startLoop();
    }));

    win.querySelectorAll('.resizer').forEach((handle) => {
      handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        const dir = handle.dataset.dir;
        const g = geom();
        win.__drag = false;
        win.__resize = { dir, x0: e.clientX, y0: e.clientY, w: g.w, h: g.h, gx: g.x, gy: g.y };
        try { handle.setPointerCapture(e.pointerId); } catch {}
        interact(true);
        const move = (ev) => {
          const r = win.__resize; if (!r) return;
          const dx = ev.clientX - r.x0, dy = ev.clientY - r.y0;
          const maxW = window.innerWidth * 0.92, maxH = window.innerHeight * 0.9;
          let { w, h, gx, gy } = r;
          if (r.dir.includes('e')) w = clamp(r.w + dx, MIN_W, maxW);
          if (r.dir.includes('s')) h = clamp(r.h + dy, MIN_H, maxH);
          if (r.dir.includes('w')) { w = clamp(r.w - dx, MIN_W, maxW); gx = r.gx + (r.w - w); }
          if (r.dir.includes('n')) { h = clamp(r.h - dy, MIN_H, maxH); gy = r.gy + (r.h - h); }
          setGeom({ x: gx, y: gy, w, h });
        };
        const end = () => {
          win.__resize = null;
          interact(false);
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', end);
          window.removeEventListener('pointercancel', end);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', end);
        window.addEventListener('pointercancel', end);
      });
    });

    const dbl = win.querySelector('[data-drag-handle]');
    dbl.addEventListener('dblclick', (e) => {
      if (e.target.closest('[data-win-action]')) return;
      if (document.fullscreenElement === win) document.exitFullscreen().catch(() => {});
      else win.requestFullscreen?.().catch?.(() => {});
    });
    win.querySelector('[data-win-action="full"]').onclick = () => {
      if (document.fullscreenElement === win) document.exitFullscreen().catch(() => {});
      else win.requestFullscreen?.().catch?.(() => {});
    };
    win.querySelector('[data-win-action="close"]').onclick = () => {
      if (raf) cancelAnimationFrame(raf);
      if (opts.onClose) opts.onClose(win); else win.remove();
    };
  }

  /* ---------- cloud links: launch through the bridge (in-player framing) ---------- */

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cloud-url]');
    if (!btn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const url = btn.dataset.cloudUrl;
    if (!url) return;
    if (window.FlashBridge?.open) {
      const label = btn.closest('.cloud-game-card')?.querySelector('h3')?.textContent || 'Cloud Game';
      const original = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `${icon('loader-circle')}<span>Opening…</span>`;
      icons(btn);
      toast('Loading title', `Connecting to ${label}…`);
      window.FlashBridge.open(url, label).then((mode) => {
        if (mode === 'framing') toast('Opening', `${label} is loading in the player.`, 'success');
        if (mode === 'tab-unreachable') {
          let host = '';
          try {
            const dest = (window.FlashBridge?.lastUrl?.() || url);
            host = new URL(dest).hostname;
          } catch {}
          toast('Heads up', host ? `This device can't reach ${host}. Check your connection or filter.` : `${label} may not load on this network.`, 'warn');
        }
      }).catch((e) => {
        const msg = (e && e.message) || 'Unavailable.';
        toast('Could not load', msg, 'error');
      }).finally(() => {
        btn.disabled = false;
        btn.innerHTML = original;
        icons(btn);
      });
      return;
    }
    toast('Cloud unavailable', 'The cloud engine could not be loaded on this device.', 'warn');
  }, { capture: true, signal: uiOpts.signal });

  /* ---------- diagnostics (settings → Diagnostics) ---------- */

  const bootedAt = Date.now();
  const fmtBytes = (n) => !Number.isFinite(n) ? '—' : n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;
  const fmtAgo = (t) => {
    const n = Number(t || 0);
    if (!n) return 'never';
    const mins = Math.max(0, Math.round((Date.now() - n) / 60000));
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    if (mins < 1440) return `${Math.floor(mins / 60)} h ago`;
    return `${Math.floor(mins / 1440)} d ago`;
  };
  const drow = (label, value, level = '') =>
    `<div class="diag-row"><span>${esc(label)}</span><strong class="${level}">${esc(value)}</strong></div>`;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function lsBytes() {
    try {
      let total = 0;
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        total += (k.length + String(localStorage.getItem(k) || '').length) * 2;
      }
      return { total, keys: localStorage.length, ok: true };
    } catch { return { total: 0, keys: 0, ok: false }; }
  }

  async function cacheSizes() {
    if (!('caches' in window)) return [];
    try {
      return (await Promise.all((await caches.keys()).map(async (name) => {
        const keys = await (await caches.open(name)).keys().catch(() => []);
        return { name, count: keys.length };
      })));
    } catch { return []; }
  }

  async function diagnose() {
    const bridge = window.FlashBridge?.status?.() || {};
    const sync = window.FlashData?.getSyncMeta?.() || {};
    const gameKeys = 'caches' in window ? await Promise.race([
      caches.open(window.FlashGamesStore?.cacheName || 'flash-games-cache').then((c) => c.keys()),
      new Promise((r) => setTimeout(() => r([]), 3000))
    ]).catch(() => []) : [];
    const sw = navigator.serviceWorker?.getRegistration ? (await navigator.serviceWorker.getRegistration().catch(() => null)) : null;
    const estimate = navigator.storage?.estimate ? await navigator.storage.estimate().catch(() => null) : null;
    const ls = lsBytes();
    const device = [
      drow('Online', navigator.onLine ? 'Yes' : 'No', navigator.onLine ? 'ok' : 'warn'),
      drow('Browser UA', navigator.userAgent || '—'),
      drow('Screen', `${screen.width}×${screen.height} · ${window.devicePixelRatio || 1}x`),
      drow('Hardware', [navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} cores` : '', navigator.deviceMemory ? `${navigator.deviceMemory} GB RAM` : ''].filter(Boolean).join(' · ') || '—'),
      drow('Time zone', Intl.DateTimeFormat().resolvedOptions().timeZone || '—'),
      drow('Session', `${Math.max(1, Math.round((Date.now() - bootedAt) / 1000))}s`)
    ];
    const app = [
      drow('Catalogue games', String(Number(window.FlashData?.getCachedCatalogue?.().games?.length ?? 0).toLocaleString?.() ?? (window.FlashData?.getCachedCatalogue?.().games?.length ?? '—'))),
      drow('Last catalogue sync', sync.at ? `${fmtAgo(sync.at)} · ${sync.source || 'network'}` : 'not yet'),
      drow('Installed games', String(gameKeys.length)),
      drow('Theme', document.documentElement.dataset.theme || 'dark')
    ];
    const storage = [
      drow('localStorage', ls.ok ? `${fmtBytes(ls.total)} · ${ls.keys} keys` : 'Unavailable', ls.ok ? '' : 'bad'),
      drow('Cache stores', 'caches' in window ? String((await cacheSizes()).length) : 'Unavailable'),
      estimate ? drow('Quota used', `${fmtBytes(estimate.usage)} / ${fmtBytes(estimate.quota)}`) : ''
    ].filter(Boolean);
    const connect = [
      drow('Service worker', sw ? (sw.active ? 'Active' : 'Installing…') : 'None', sw ? (sw.active ? 'ok' : 'warn') : 'bad'),
      drow('Firebase', window.__flashFirebase?.auth ? 'Ready' : 'Offline / blocked', window.__flashFirebase?.auth ? 'ok' : 'warn'),
      drow('Fetch engine', bridge.engine ? 'WASM loaded' : (bridge.engineError ? `Error: ${bridge.engineError}` : 'Idle until needed'), bridge.engine ? 'ok' : ''),
      drow('Engine endpoint', bridge.endpointUrl || bridge.mode || '—'),
      drow('Cloud region', bridge.region || 'auto'),
      drow('Lumin SDK', window.Lumin ? 'Loaded' : 'Not loaded')
    ];
    const checks = [
      { label: 'offline.json reachable', run: async () => { const t0 = performance.now(); const r = await fetch(`./assets/data/offline.json?v=${Date.now()}`, { cache: 'no-store' }); const list = await r.json(); if (!r.ok || !Array.isArray(list)) throw new Error(`HTTP ${r.status}`); return { level: 'ok', value: `${list.length} entries · ${Math.round(performance.now() - t0)} ms` }; } },
      { label: 'Game listing (mirror ladder)', run: async () => { const t0 = performance.now(); const r = await fetch('https://ungh.cc/repos/CoolDude2349/Offline-HTML-Games-Pack/files/master', { cache: 'no-store' }); if (!r.ok) throw new Error(`HTTP ${r.status}`); const data = await r.json(); const n = Array.isArray(data?.files) ? data.files.filter((f) => /^offline\/.*\.html$/i.test(f.path)).length : 0; if (!n) throw new Error('No game files listed.'); return { level: 'ok', value: `${n} games · ${Math.round(performance.now() - t0)} ms` }; } },
      { label: 'GitHub raw reachable', run: async () => { const r = await fetch('https://raw.githubusercontent.com/CoolDude2349/Offline-HTML-Games-Pack/master/README.md', { cache: 'no-store' }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return { level: 'ok', value: `OK · ${r.status}` }; } },
      { label: 'Eaglercraft manifest', run: async () => { const r = await fetch(`./eagler/clients.json?v=${Date.now()}`, { cache: 'no-store' }); const data = await r.json(); const n = Array.isArray(data?.clients) ? data.clients.length : 0; if (!n) throw new Error('Manifest has no clients.'); return { level: 'ok', value: `${n} clients` }; } },
      { label: 'localStorage writable', run: async () => { try { localStorage.setItem('flashgames.diag.probe', '1'); localStorage.removeItem('flashgames.diag.probe'); return { level: 'ok', value: 'OK' }; } catch (e) { throw new Error('Read-only or blocked'); } } },
      { label: 'Cache Storage usable', run: async () => { const c = await caches.open('diag-probe'); await c.put('diag://probe', new Response('1')); const hit = await c.match('diag://probe'); await caches.delete('diag-probe'); if (!hit) throw new Error('Write/read failed'); return { level: 'ok', value: 'OK' }; } },
      { label: 'Firebase ready', run: async () => { const auth = window.__flashFirebase?.auth; if (!auth) throw new Error('Not loaded'); return { level: 'ok', value: auth.currentUser ? 'Signed in' : 'Ready (signed out)' }; } },
      { label: 'Fetch engine', run: async () => { const s = window.FlashBridge?.status?.(); if (s?.engine) return { level: 'ok', value: 'WASM loaded' }; return { level: 'warn', value: 'Not warmed (loads on first cloud game)' }; } }
    ];
    return { device, app, storage, connect, checks };
  }

  function reportTextRows(report) {
    const strip = (rows) => (rows || []).map((r) => {
      const m = /<span>([^<]+)<\/span><strong[^>]*>([^<]+)<\/strong>/.exec(r || '');
      return m ? `  ${m[1]}: ${m[2]}` : '';
    }).filter(Boolean);
    return [
      ...strip(report.device), ...strip(report.app), ...strip(report.storage), ...strip(report.connect),
      '  Self-check:',
      ...(report.checks || []).map((c) => `    ${c.label}: ${c.level || 'ok'} — ${c.value || 'OK'}`)
    ];
  }

  function fillDiagRows(id, rows) {
    const box = document.getElementById(id);
    if (box) box.innerHTML = rows.join('');
  }

  async function runDiagChecks(checks, list, report) {
    if (!list) return;
    list.innerHTML = '';
    report.checks = [];
    for (const check of checks) {
      const node = document.createElement('div');
      node.className = 'diag-check pending';
      node.innerHTML = `<span class="diag-check-icon"><i data-lucide="loader-circle"></i></span><span>${esc(check.label)}</span><span class="diag-badge">Running</span>`;
      list.appendChild(node);
      icons(node);
      try {
        const out = await Promise.race([
          check.run(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out')), 9000))
        ]);
        node.className = `diag-check ${out?.level === 'warn' ? 'warn' : 'ok'}`;
        node.querySelector('.diag-check-icon').innerHTML = `<i data-lucide="${out?.level === 'warn' ? 'triangle-alert' : 'circle-check'}"></i>`;
        node.querySelector('.diag-badge').outerHTML = `<span class="diag-badge ${out?.level === 'warn' ? 'warn' : 'ok'}">${esc(out?.value || 'OK')}</span>`;
        report.checks.push({ label: check.label, level: out?.level === 'warn' ? 'warn' : 'ok', value: out?.value || 'OK' });
      } catch (e) {
        const msg = e?.message || 'Failed';
        const level = /Timed out|Not warmed|Installing/i.test(msg) ? 'warn' : 'bad';
        node.className = `diag-check ${level}`;
        node.querySelector('.diag-check-icon').innerHTML = `<i data-lucide="${level === 'warn' ? 'triangle-alert' : 'circle-x'}"></i>`;
        node.querySelector('.diag-badge').outerHTML = `<span class="diag-badge ${level}">${esc(msg)}</span>`;
        report.checks.push({ label: check.label, level, value: msg });
      }
      icons(node);
    }
    const bad = report.checks.filter((c) => c.level === 'bad').length;
    const warn = report.checks.filter((c) => c.level === 'warn').length;
    const summary = document.getElementById('diagSummary');
    if (summary) {
      summary.textContent = bad
        ? `${bad} check${bad === 1 ? '' : 's'} failed — details below.`
        : warn ? `${warn} warning${warn === 1 ? '' : 's'} — all critical paths OK.` : 'All checks passed.';
    }
  }

  function openDiagnostics() {
    document.getElementById('diagBackdrop')?.remove();
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.id = 'diagBackdrop';
    backdrop.innerHTML =
      `<section class="modal-card diag-modal" role="dialog" aria-modal="true"><div class="panel-head"><div><h2>Diagnostics</h2><p class="panel-note" id="diagSummary">Collecting device and network info…</p></div>` +
      `<button class="icon-btn" id="closeDiag" aria-label="Close">${icon('x')}</button></div>` +
      `<div class="diag-grid">` +
      `<div class="diag-card"><h4>${icon('laptop')}Device</h4><div class="diag-rows" id="diagDevice"></div></div>` +
      `<div class="diag-card"><h4>${icon('gamepad-2')}App</h4><div class="diag-rows" id="diagApp"></div></div>` +
      `<div class="diag-card"><h4>${icon('database')}Storage</h4><div class="diag-rows" id="diagStorage"></div></div>` +
      `<div class="diag-card"><h4>${icon('wifi')}Connectivity</h4><div class="diag-rows" id="diagConnect"></div></div></div>` +
      `<h4 class="diag-subhead">${icon('clipboard-check')}Self-check</h4>` +
      `<div class="diag-check-list" id="diagCheckList"></div>` +
      `<div class="dialog-actions"><button class="btn" id="diagCopy">${icon('copy')} Copy report</button><button class="btn primary" id="diagRerun">${icon('activity')} Run checks</button></div></section>`;
    document.body.appendChild(backdrop);
    icons(backdrop);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop || e.target.closest('#closeDiag')) backdrop.remove(); });

    const report = {};
    const refresh = (data) => {
      Object.assign(report, data);
      fillDiagRows('diagDevice', data.device);
      fillDiagRows('diagApp', data.app);
      fillDiagRows('diagStorage', data.storage);
      fillDiagRows('diagConnect', data.connect);
      return runDiagChecks(data.checks, document.getElementById('diagCheckList'), report);
    };
    diagnose().then(refresh).catch(() => {
      const summary = document.getElementById('diagSummary');
      if (summary) summary.textContent = 'Diagnostics could not be collected on this device.';
    });
    document.getElementById('diagRerun').onclick = () => {
      const summary = document.getElementById('diagSummary');
      if (summary) summary.textContent = 'Re-running checks…';
      diagnose().then(refresh);
    };
    document.getElementById('diagCopy').onclick = async () => {
      try {
        const text = [
          'Flash Games diagnostics',
          `Generated: ${new Date().toISOString()}`,
          ...reportTextRows(report)
        ].join('\n');
        await navigator.clipboard.writeText(text);
        toast('Copied', 'Diagnostics report is on your clipboard.', 'success');
      } catch {
        toast('Copy failed', 'Your browser blocked clipboard access.', 'error');
      }
    };
  }

  /* ---------- custom install from URL ---------- */

  function closeCustom() { document.getElementById('customInstallBackdrop')?.remove(); }

  function openCustom() {
    closeCustom();
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.id = 'customInstallBackdrop';
    backdrop.innerHTML =
      `<section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="customInstallTitle">` +
      `<div class="panel-head"><div><h2 id="customInstallTitle">Install from URL</h2></div>` +
      `<button class="icon-btn" data-custom-close aria-label="Close">${icon('x')}</button></div>` +
      `<div class="form-grid"><label>Game URL<input id="customGameUrl" type="url" placeholder="https://…/game.html" autocomplete="url"></label>` +
      `<label>Name<input id="customGameName" type="text" placeholder="My Game"></label>` +
      `<label>Description<input id="customGameDescription" type="text" placeholder="A game I added myself"></label>` +
      `<label>Cover URL<input id="customGameCover" type="text" placeholder="https://…/icon.png"></label>` +
      `<p class="panel-note">Only single-file HTML games can be cached for offline play.</p></div>` +
      `<div class="dialog-actions"><button class="btn" data-custom-close>Cancel</button>` +
      `<button class="btn primary" id="customInstallSubmit">${icon('download')} Install</button></div></section>`;
    document.body.appendChild(backdrop);
    icons(backdrop);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop || e.target.closest('[data-custom-close]')) closeCustom();
    });
    backdrop.querySelector('#customInstallSubmit').addEventListener('click', async () => {
      const url = backdrop.querySelector('#customGameUrl').value;
      const name = backdrop.querySelector('#customGameName').value;
      const description = backdrop.querySelector('#customGameDescription').value;
      const cover = backdrop.querySelector('#customGameCover').value;
      const submit = backdrop.querySelector('#customInstallSubmit');
      try {
        const showPct = (p) => {
          if (!submit) return;
          const label = p && p.pct != null ? `${p.pct}%` : 'Downloading…';
          if (submit.dataset.text === label) return;
          submit.dataset.text = label;
          submit.innerHTML = `${icon('loader-circle')}<span>${label}</span>`;
          icons(submit);
        };
        if (submit) { submit.disabled = true; showPct({}); }
        const game = await window.FlashGamesStore.installCustom({ url, name, description, cover }, { onProgress: showPct });
        toast('Installed', `${game.name} is now in your Library.`, 'success');
        window.dispatchEvent(new CustomEvent('flashgames:library-changed'));
        closeCustom();
      } catch (err) { toast('Install failed', err.message || 'The game could not be cached.', 'error'); }
      finally { if (submit) { submit.disabled = false; submit.innerHTML = `${icon('download')}<span>Install</span>`; icons(submit); } }
    });
  }

  function ensureCustomTrigger() {
    const head = document.querySelector('#gamesView .page-head');
    if (!head || head.querySelector('.custom-install-trigger')) return;
    const btn = document.createElement('button');
    btn.className = 'btn custom-install-trigger';
    btn.type = 'button';
    btn.innerHTML = `${icon('plus')}<span>From URL</span>`;
    btn.addEventListener('click', openCustom);
    head.appendChild(btn);
    icons(btn);
  }

  /* ---------- store sync button (actually refreshes the view) ---------- */

  let syncing = false;
  function ensureSyncTrigger() {
    const head = document.querySelector('#gamesView .page-head');
    if (!head || head.querySelector('.sync-button')) return;
    const btn = document.createElement('button');
    btn.className = 'btn sync-button';
    btn.type = 'button';
    btn.innerHTML = `${icon('refresh-cw')}<span>Sync games</span>`;
    btn.addEventListener('click', async () => {
      if (syncing) return;
      syncing = true;
      btn.disabled = true;
      try {
        const result = await window.FlashData.syncGames();
        toast('Catalogue synced', `${result.games.length.toLocaleString()} games are up to date.`, 'success');
        setTimeout(() => location.reload(), 800);
      } catch (err) { toast('Sync failed', err.message || 'The catalogue could not be refreshed.', 'error'); }
      finally { syncing = false; btn.disabled = false; }
    });
    head.appendChild(btn);
    icons(btn);
  }

  /* ---------- moderation helpers for the admin editor ---------- */

  async function saveProfile(uid, changes) {
    const db = window.__flashFirebase?.db, me = window.__flashFirebase?.auth?.currentUser;
    if (!db || !me) throw new Error('Firebase is not available.');
    await db.collection('users').doc(uid).set({ ...changes, updatedAt: Date.now(), updatedBy: me.uid }, { merge: true });
  }
  function confirmAction(title, text, action, danger = false) {
    const b = document.getElementById('dialogBackdrop');
    if (!b) return;
    document.getElementById('dialogTitle').textContent = title;
    document.getElementById('dialogText').textContent = text;
    document.getElementById('dialogIcon').innerHTML = icon(danger ? 'triangle-alert' : 'circle-help');
    const ok = document.getElementById('dialogConfirm');
    const cancel = document.getElementById('dialogCancel');
    ok.className = `btn ${danger ? 'danger' : 'primary'}`;
    b.hidden = false;
    icons(b);
    const close = () => { b.hidden = true; ok.onclick = null; cancel.onclick = null; };
    cancel.onclick = close;
    ok.onclick = async () => { try { await action(); } catch (e) { toast('Moderation failed', e.message || 'The change could not be saved.', 'error'); } finally { close(); } };
  }
  function ensureModerationTools() {
    const editor = document.getElementById('adminUserEditor');
    const uid = editor?.dataset?.uid;
    if (!editor || editor.hidden || !uid || editor.querySelector('.moderation-tools')) return;
    const name = editor.querySelector('.admin-editor-head h3')?.textContent || 'this member';
    const section = document.createElement('section');
    section.className = 'moderation-tools';
    section.innerHTML =
      `<h4>Moderation</h4><div class="row"><button type="button" class="btn danger" id="modBan">${icon('ban')} Ban</button>` +
      `<button type="button" class="btn" id="modUnban">${icon('circle-check')} Unban</button></div>` +
      `<label>Suspension end<input id="modSuspension" type="datetime-local"></label>` +
      `<div class="row"><button type="button" class="btn" id="modSuspend">${icon('clock')} Suspend</button></div>`;
    editor.appendChild(section);
    icons(section);
    section.querySelector('#modBan').onclick = () => confirmAction('Ban member?', `${name} will be banned.`, () => saveProfile(uid, { banned: true }), true);
    section.querySelector('#modUnban').onclick = () => confirmAction('Unban member?', `${name} will be restored.`, () => saveProfile(uid, { banned: false, suspendedUntil: 0 }));
    section.querySelector('#modSuspend').onclick = () => {
      const until = new Date(section.querySelector('#modSuspension').value).getTime();
      if (!Number.isFinite(until)) { toast('Missing date', 'Pick a suspension end date.', 'error'); return; }
      confirmAction('Suspend member?', `${name} will be suspended.`, () => saveProfile(uid, { suspendedUntil: until }));
    };
  }

  /* ---------- boot ---------- */

  // Remove everything this module added to the shared player shell and page,
  // then abort its listeners. The app drops the script tag and global too.
  function unmount() {
    try { stopVoiceMeter(); } catch {}
    try { uiAbort.abort(); } catch {}
    try { closeSocialWindow(); } catch {}
    document.getElementById('diagBackdrop')?.remove();
    document.getElementById('customInstallBackdrop')?.remove();
    document.getElementById('conferWindow')?.remove();
    document.getElementById('socialCallOverlay')?.remove();
    document.querySelectorAll('.player-notch, .player-controls, [data-game-loader]').forEach((node) => node.remove());
    const close = document.getElementById('closePlayer');
    if (close) close.hidden = false;
  }

  function boot() {
    ensurePlayer();
    /* From URL + Sync live in the unified options bar now (app.js). */
  }
  window.FlashExtras = { openCustom, openDiagnostics, ensurePlayer, ensureModerationTools, unmount };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
