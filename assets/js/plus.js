/* Flash Plus — plans, badges, XP, leagues, leaderboard and the custom navbar.
 * Local-first: the plan, XP and navbar live on this device; when an account is
 * signed in they are also written to `users/{uid}` (best effort). The
 * leaderboard reads a small public row per player from `fg_leaderboard`,
 * ordered by this week's XP, and always shows the local player. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls = '') => `<i data-lucide="${name}"${cls ? ` class="${cls}"` : ''}></i>`;
  const icons = (root = document) => { try { window.lucide?.createIcons?.({ root, attrs: { 'stroke-width': 1.8 } }); } catch {} };
  const toast = (t, m, k = 'success') => { try { window.FlashUI?.toast?.(t, m, k); } catch {} };

  /* ---------- plans ---------- */

  const PLANS = {
    free: {
      id: 'free', name: 'Free', rank: 0, price: '$0',
      boost: 1, navMax: 10, groups: 1, badge: '', color: '#8b93a7'
    },
    pro: {
      id: 'pro', name: 'Pro', rank: 1, price: '$4/mo',
      boost: 1.25, navMax: 16, groups: 4, badge: 'PRO', color: '#2563eb'
    },
    max: {
      id: 'max', name: 'Max', rank: 2, price: '$9/mo',
      boost: 1.5, navMax: 24, groups: 12, badge: 'ULTRA', color: '#e8a308'
    }
  };
  const roleTitles = { owner: 'OWNER', admin: 'ADMIN', moderator: 'MOD' };

  /* ---------- storage ---------- */

  const PKEY = 'flashgames.plus.v1';
  const NKEY = 'flashgames.nav.v1';
  const readJSON = (key, fallback) => { try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v && typeof v === 'object' ? v : fallback; } catch { return fallback; } };
  const writeJSON = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };

  const LEAGUES = [
    { name: 'Wooden', color: '#9a6a43', glyph: 'trees' },
    { name: 'Bronze', color: '#b06d3b', glyph: 'medal' },
    { name: 'Silver', color: '#94a3b8', glyph: 'shield' },
    { name: 'Gold', color: '#e8b923', glyph: 'crown' },
    { name: 'Sapphire', color: '#3b82f6', glyph: 'gem' },
    { name: 'Ruby', color: '#e2445c', glyph: 'flame' },
    { name: 'Emerald', color: '#10b981', glyph: 'sparkles' },
    { name: 'Diamond', color: '#67e8f9', glyph: 'diamond' }
  ];

  const todayKey = () => new Date().toISOString().slice(0, 10);
  function weekKey(date = new Date()) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + 4 - (d.getDay() || 7));
    const yearStart = new Date(d.getFullYear(), 0, 1);
    const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return `${d.getFullYear()}-W${String(week).padStart(2, '0')}`;
  }
  function weekEndsIn() {
    const now = new Date();
    const day = now.getDay() || 7;
    const end = new Date(now);
    end.setDate(now.getDate() + (8 - day));
    end.setHours(0, 0, 0, 0);
    let ms = end - now;
    if (ms < 0) ms = 0;
    const d = Math.floor(ms / 86400000);
    const h = Math.floor((ms % 86400000) / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    return `${d}d ${h}h ${m}m`;
  }

  const blank = () => ({
    version: 1, plan: 'free', xp: 0, weekXp: 0, week: weekKey(), league: 0,
    streak: 0, lastDay: '', remote: { role: '', verified: false }
  });
  let data = Object.assign(blank(), readJSON(PKEY, {}));
  // Stored data can come from an older build or a hand-edited profile. Keep
  // every field in range so the leaderboard and profile cannot throw on a
  // missing league or a bad plan name.
  function normalizeData() {
    if (!PLANS[data.plan]) data.plan = 'free';
    if (!data.remote || typeof data.remote !== 'object') data.remote = { role: '', verified: false };
    data.xp = Math.max(0, Number(data.xp) || 0);
    data.weekXp = Math.max(0, Number(data.weekXp) || 0);
    data.streak = Math.max(0, Math.floor(Number(data.streak) || 0));
    const league = Number(data.league);
    data.league = Number.isFinite(league) ? Math.min(LEAGUES.length - 1, Math.max(0, Math.floor(league))) : 0;
    data.lastDay = typeof data.lastDay === 'string' ? data.lastDay : '';
    data.week = typeof data.week === 'string' && /^\d{4}-W\d{2}$/.test(data.week) ? data.week : weekKey();
  }
  normalizeData();
  // A new week is settled in settleSeason(), which needs last week's XP to
  // rank the player. Never zero it here: that ranked everyone last and
  // demoted the whole board on every reload.

  function save() { writeJSON(PKEY, data); paintChrome(); }

  const plan = () => PLANS[data.plan] || PLANS.free;
  const league = () => LEAGUES[data.league] || LEAGUES[0];

  function tierOf(planId, role, verified) {
    const r = String(role || '').toLowerCase();
    if (r === 'owner') return { key: 'owner', label: roleTitles.owner, tone: 'red', check: true };
    if (r === 'admin') return { key: 'admin', label: roleTitles.admin, tone: 'orange', check: true };
    if (r === 'moderator') return { key: 'mod', label: roleTitles.moderator, tone: 'blue', check: true };
    if (roleTitles[r]) return { key: r, label: roleTitles[r], tone: 'role', check: true };
    if (planId === 'max') return { key: 'max', label: PLANS.max.badge, tone: 'yellow', check: true };
    if (planId === 'pro') return { key: 'pro', label: PLANS.pro.badge, tone: 'blue', check: true };
    if (verified) return { key: 'verified', label: 'VERIFIED', tone: 'blue', check: true };
    return null;
  }
  function tier() { return tierOf(data.plan, data.remote?.role, data.remote?.verified); }

  function badgeMarkup(t, cls = '') {
    return `<span class="fp-badge fp-badge--${t.tone} ${cls}" title="${esc(t.label)}">${t.check ? icon('badge-check', 'fp-badge-check') : ''}<b>${esc(t.label)}</b></span>`;
  }
  function badgeHTML(cls = '') { const t = tier(); return t ? badgeMarkup(t, cls) : ''; }
  function badgeFor(row) { const t = tierOf(row.plan, row.role, row.verified); return t ? badgeMarkup(t, 'fp-badge--row') : ''; }

  function setPlan(id, quiet = false) {
    if (!PLANS[id]) return;
    data.plan = id;
    save();
    enforceNavLimits();
    pushSoon();
    if (window.__flashFirebase?.auth?.currentUser && window.__flashFirebase?.db) {
      window.__flashFirebase.db.collection('users').doc(window.__flashFirebase.auth.currentUser.uid)
        .set({ plan: id, planAt: Date.now() }, { merge: true }).catch(() => {});
    }
    enhanceProfile(); renderLeaderboard();
    if (!quiet) toast(`${PLANS[id].name} is active`, id === 'free' ? 'Back to the free plan.' : `${PLANS[id].price} · billed locally in this demo.`, 'success');
  }

  /* ---------- XP + streak ---------- */

  const XP_FOR = { play: 12, install: 8, favorite: 2, profile: 6, daily: 15 };

  function dayRoll() {
    const today = todayKey();
    if (data.lastDay === today) return false;
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    data.streak = data.lastDay === yesterday ? (data.streak || 0) + 1 : 1;
    data.lastDay = today;
    data.xp += (XP_FOR.daily || 0) * 1; // daily visit XP (no plan boost on the streak bonus)
    data.weekXp += XP_FOR.daily;
    return true;
  }

  function award(reason = 'play', amount = null) {
    if (data.week !== weekKey()) settleSeason();
    const base = amount ?? XP_FOR[reason] ?? 5;
    const gained = Math.max(1, Math.round(base * plan().boost));
    data.xp += gained;
    data.weekXp += gained;
    save();
    pushSoon();
    return gained;
  }

  function awardGame(game) {
    const id = String(game?.id || game?.name || '');
    if (!id) return;
    const today = todayKey();
    data.played = data.played || {};
    const entry = data.played[id];
    if (entry === today) return; // one XP award per game per day
    data.played[id] = today;
    const gained = award('play');
    toast(`+${gained} XP`, `${String(game?.name || 'Game').slice(0, 28)} counts for today.`, 'success');
  }

  /* ---------- season ---------- */

  function settleSeason() {
    // Rank with last week's XP, then reset: the order matters.
    const table = boardRows();
    const me = table.find((row) => row.me);
    const others = table.filter((row) => !row.me).length;
    const rank = me ? me.rank : 0;
    const from = LEAGUES[data.league]?.name || LEAGUES[0].name;
    // A board with no other players cannot rank anyone: never promote or
    // demote on an empty league.
    const promoted = others >= 2 && !!rank && rank <= 3 && data.league < LEAGUES.length - 1;
    const demoted = others >= 2 && !!rank && !promoted && rank >= table.length - 2 && data.league > 0;
    if (promoted) data.league += 1;
    else if (demoted) data.league -= 1;
    data.weekXp = 0;
    data.week = weekKey();
    save();
    setTimeout(() => {
      const to = league().name;
      toast(promoted ? `Promoted to ${to}` : demoted ? `Back to ${to}` : `New week in ${to} League`,
        `${from} week closed. Your XP is fresh again.`, 'info');
    }, 1200);
  }

  /* ---------- leaderboard: real accounts ---------- */

  const AVATAR_TONES = [['#f87171', '#fca5a5'], ['#60a5fa', '#93c5fd'], ['#fbbf24', '#fde68a'], ['#34d399', '#6ee7b7'], ['#c084fc', '#d8b4fe'], ['#fb7185', '#fda4af'], ['#22d3ee', '#67e8f9'], ['#a3e635', '#bef264']];
  function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '?';
  const avatarTone = (name) => AVATAR_TONES[hash(String(name)) % AVATAR_TONES.length];

  function avatarHTML(name, cls = '', photo = '') {
    const [a, b] = avatarTone(name);
    const img = photo ? `<img src="${esc(photo)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">` : '';
    return `<span class="fp-avatar ${cls}" style="--a:${a};--b:${b}">${img}${esc(initials(name))}</span>`;
  }

  // The board is the real `users` collection, ordered by this week's XP. A
  // player with no document yet still sees their own row from local data.
  let board = { rows: [], state: 'idle', at: 0 };
  let boardLoading = false;

  function myName() {
    const user = currentUser();
    return String(user?.displayName || (user?.email || '').split('@')[0] || 'You');
  }
  function myPhoto() { return String(currentUser()?.photoURL || ''); }

  function boardRows() {
    const uid = currentUser()?.uid || '';
    const rows = board.rows
      .filter((row) => Number(row.league || 0) === data.league)
      .filter((row) => !row.week || row.week === data.week)
      .filter((row) => !uid || row.uid !== uid)
      .map((row) => ({ ...row, me: false }));
    rows.push({ uid, name: myName(), photo: myPhoto(), xp: data.weekXp || 0, me: true, plan: data.plan, role: data.remote?.role, verified: data.remote?.verified });
    rows.sort((a, b) => b.xp - a.xp || a.name.localeCompare(b.name));
    let lastXp = null; let lastRank = 0;
    rows.forEach((row, i) => {
      if (row.xp === lastXp) row.rank = lastRank;
      else { row.rank = i + 1; lastRank = row.rank; lastXp = row.xp; }
    });
    return rows;
  }

  async function loadBoard() {
    const db = window.__flashFirebase?.db;
    if (!db) { board = { rows: [], state: 'offline', at: Date.now() }; return; }
    if (boardLoading) return;
    boardLoading = true;
    try {
      // A small public row per player. The account document stays private:
      // it holds the email, and a board only needs a name, a picture and XP.
      const snap = await db.collection('fg_leaderboard').orderBy('weekXp', 'desc').limit(100).get();
      board = {
        rows: snap.docs.map((doc) => {
          const u = doc.data() || {};
          return {
            uid: doc.id,
            name: u.displayName || u.username || u.name || String(u.email || '').split('@')[0] || 'Player',
            photo: u.pfp || u.photoURL || u.photo || '',
            xp: Number(u.weekXp) || 0,
            week: u.week || '',
            league: Number(u.league) || 0,
            plan: u.plan || 'free',
            role: String(u.role || '').toLowerCase(),
            verified: !!u.verified
          };
        }).filter((row) => row.xp > 0),
        state: 'ok', at: Date.now()
      };
    } catch (error) {
      board = { rows: [], state: 'error', at: Date.now(), error: String(error?.code || error?.message || error) };
      console.warn('Leaderboard load failed:', board.error);
    }
    boardLoading = false;
    if ($('#leaderboardView')?.classList.contains('active')) renderLeaderboard();
  }

  /* ---------- profile ---------- */

  function currentUser() { return window.__flashFirebase?.auth?.currentUser || null; }

  async function pullRemote() {
    const user = currentUser();
    const db = window.__flashFirebase?.db;
    if (!user || !db) return;
    try {
      const snap = await db.collection('users').doc(user.uid).get();
      const row = snap.exists ? snap.data() || {} : {};
      const remotePlan = ['pro', 'max', 'free'].includes(row.plan) ? row.plan : '';
      data.remote = { role: String(row.role || '').toLowerCase(), verified: !!row.verified || !!row.ultra };
      if (remotePlan && remotePlan !== data.plan) data.plan = remotePlan;
      if (Number.isFinite(Number(row.xp))) data.xp = Math.max(data.xp, Number(row.xp));
      if (row.week === data.week && Number.isFinite(Number(row.weekXp))) data.weekXp = Math.max(data.weekXp, Number(row.weekXp));
      if (Number.isFinite(Number(row.league))) data.league = Math.min(LEAGUES.length - 1, Math.max(0, Number(row.league)));
      if (Number.isFinite(Number(row.streak))) data.streak = Math.max(data.streak, Number(row.streak));
      save();
    } catch { /* rules or offline: the local copy stands */ }
  }

  let lastPush = 0;
  function pushSoon() {
    const now = Date.now();
    if (now - lastPush < 15000) return;
    lastPush = now;
    pushRemote();
  }

  function pushRemote() {
    const user = currentUser();
    const db = window.__flashFirebase?.db;
    if (!user || !db) return;
    db.collection('users').doc(user.uid).set({
      plan: data.plan, xp: data.xp, weekXp: data.weekXp, week: data.week,
      league: data.league, leagueName: league().name, streak: data.streak, xpUpdatedAt: Date.now()
    }, { merge: true }).catch(() => {});
    // The public row the leaderboard reads. No email, no bio, no saves.
    db.collection('fg_leaderboard').doc(user.uid).set({
      name: myName(), photo: myPhoto(), plan: data.plan, role: String(data.remote?.role || ''),
      verified: !!data.remote?.verified, xp: data.xp, weekXp: data.weekXp, week: data.week,
      league: data.league, at: Date.now()
    }, { merge: true }).catch(() => {});
  }

  function enhanceProfile() {
    const view = $('#profileView');
    if (!view) return;
    const t = tier();
    const badge = $('#profileBadge');
    if (badge) { badge.innerHTML = badgeHTML('fp-badge--hero'); badge.className = `fp-badge-slot${t ? ' has-badge' : ''}`; }
    if ($('#profileStreak')) $('#profileStreak').textContent = String(data.streak || 0);
    if ($('#profileXp')) $('#profileXp').textContent = (data.xp || 0).toLocaleString();
    if ($('#profileLeague')) $('#profileLeague').textContent = league().name;
    if ($('#profileLeagueGlyph')) $('#profileLeagueGlyph').innerHTML = icon(league().glyph);
    const avatar = $('#profileAvatar');
    if (avatar) {
      avatar.classList.remove('fp-ring-pro', 'fp-ring-max');
      if (data.plan === 'max' || t?.tone === 'yellow') avatar.classList.add('fp-ring-max');
      else if (data.plan === 'pro' || t?.tone === 'blue') avatar.classList.add('fp-ring-pro');
    }
    const bio = $('#profileBio');
    if (bio && !bio.textContent.trim() && bio.hidden !== false) bio.hidden = true;
    const addBio = $('#profileAddBio');
    if (addBio) {
      const signedIn = !!currentUser();
      addBio.hidden = !signedIn || !!($('#profileBio')?.textContent || '').trim();
      addBio.onclick = () => $('#profileEditBtn')?.click();
    }
    icons(view);
  }

  function leagueStripHTML() {
    const current = data.league;
    return `<div class="fp-league-strip">
      ${LEAGUES.map((l, i) => `<span class="fp-league-glyph ${i <= current ? 'is-open' : 'is-locked'}" style="--c:${l.color}" title="${l.name}${i <= current ? '' : ' (locked)'}">${icon(i <= current ? l.glyph : 'lock')}</span>`).join('')}
    </div>`;
  }

  /* ---------- leaderboard view ---------- */

  function leaderboardRowsHTML(rows = boardRows()) {
    return rows.map((row) => {
      const top = row.rank <= 3 ? `<span class="fp-rank-medal fp-rank-${row.rank}">${icon(row.rank === 1 ? 'trophy' : row.rank === 2 ? 'medal' : 'award')}</span>` : `<span class="fp-rank-num">${row.rank}</span>`;
      return `<li class="fp-lb-row${row.me ? ' is-you' : ''}">
        ${top}
        ${avatarHTML(row.name, '', row.photo)}
        <span class="fp-lb-name"><span class="fp-lb-name-text">${esc(row.me && row.name !== 'You' ? `${row.name} (you)` : row.name)}</span>${badgeFor(row)}</span>
        <span class="fp-lb-xp">${icon('zap')}${row.xp.toLocaleString()}</span>
      </li>`;
    }).join('');
  }

  function boardEmptyHTML() {
    if (board.state === 'offline') return `<p class="fp-lb-empty">${icon('users')} Sign in to compete with other players. Your XP still counts on this device.</p>`;
    if (board.state === 'error') return `<p class="fp-lb-empty">${icon('wifi-off')} The player list is not available yet. Check your connection, or ask the owner to switch the leaderboard on.</p>`;
    if (board.state === 'loading') return `<p class="fp-lb-empty">${icon('loader')} Loading players…</p>`;
    return `<p class="fp-lb-empty">${icon('flag')} No other players in this league yet. Play a game to take first place.</p>`;
  }

  let countdownTimer = 0;
  function startCountdown() {
    if (countdownTimer) return;
    countdownTimer = setInterval(() => {
      if (!document.body.classList.contains('player-open')) {
        const el = $('#fpCountdown');
        if (el) el.textContent = weekEndsIn();
      }
      if (data.week !== weekKey()) settleSeason();
    }, 60000);
  }
  function stopCountdown() {
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = 0; }
  }

  function renderLeaderboard() {
    const view = $('#leaderboardView');
    if (!view || !view.classList.contains('active')) return;
    const current = league();
    const rows = boardRows();
    const others = rows.length - 1;
    const players = rows.length;
    view.innerHTML = `<div class="page-head fp-lb-head"><div><h1>Leaderboard</h1><p>This week's race · resets every Monday</p></div><span class="fp-countdown">${icon('timer')}<b id="fpCountdown">${weekEndsIn()}</b></span></div>
      <div class="fp-lb-top">
        <div class="fp-lb-league" style="--c:${current.color}">
          <span class="fp-lb-league-emblem" aria-hidden="true">${icon(current.glyph)}</span>
          <strong class="fp-lb-league-name">${esc(current.name)} League</strong>
          <span class="fp-lb-league-players">${icon('users')} ${players} player${players === 1 ? '' : 's'}</span>
          ${leagueStripHTML()}
        </div>
      </div>
      <ol class="fp-lb-list">${leaderboardRowsHTML(rows)}</ol>
      ${others > 0 ? '' : boardEmptyHTML()}
      <p class="fp-note">${icon('info')} Top 3 move up a league. XP resets each week; your total XP and streak stay.</p>`;
    icons(view);
    const age = Date.now() - board.at;
    if (board.state === 'ok' ? age > 60000 : age > 15000) {
      if (board.state === 'idle') board.state = 'loading';
      loadBoard();
    }
  }

  /* ---------- navbar ---------- */

  const ROUTES = [
    { r: 'eagler', label: 'Eaglercraft', icon: 'blocks' },
    { r: 'games', label: 'Games', icon: 'gamepad-2' },
    { r: 'leaderboard', label: 'Leaderboard', icon: 'trophy' },
    { r: 'quickq', label: 'QuickQ', icon: 'swords' },
    { r: 'tools', label: 'Tools', icon: 'wrench' },
    { r: 'social', label: 'Social', icon: 'users' },
    { r: 'cloud', label: 'Cloud', icon: 'cloud' },
    { r: 'updates', label: 'Updates', icon: 'history' },
    { r: 'settings', label: 'Settings', icon: 'settings-2' }
  ];
  const routeById = (id) => ROUTES.find((x) => x.r === id);
  const defaultNav = () => ({ version: 1, setup: false, items: ROUTES.map((x) => ({ t: 'route', r: x.r })) });
  let nav = Object.assign(defaultNav(), readJSON(NKEY, {}));
  if (!Array.isArray(nav.items) || !nav.items.length) nav = defaultNav();

  const navSave = () => writeJSON(NKEY, nav);
  // Saved navbars from before the Tools hub still list AI and Browse. Merge
  // them into one Tools button in place, so nobody keeps dead buttons or
  // loses the whole bar to a missing page.
  (() => {
    let changed = false;
    let haveTools = false;
    const fix = (list) => {
      const out = [];
      for (const item of list) {
        if (!item || typeof item !== 'object') { changed = true; continue; }
        if (item.t === 'route' && (item.r === 'ai' || item.r === 'browse')) {
          changed = true;
          if (!haveTools) { out.push({ t: 'route', r: 'tools' }); haveTools = true; }
          continue;
        }
        if (item.t === 'route' && item.r === 'tools') {
          if (haveTools) { changed = true; continue; }
          haveTools = true;
        }
        if (item.t === 'group' && Array.isArray(item.kids)) {
          const kids = fix(item.kids);
          if (kids.length !== item.kids.length || kids.some((kid, index) => kid !== item.kids[index])) { item.kids = kids; changed = true; }
          if (!item.kids.length && out.every((x) => x.r !== 'tools')) { /* keep an emptied group out of the bar */ }
        }
        out.push(item);
      }
      return out;
    };
    nav.items = fix(nav.items);
    if (!haveTools) { nav.items.push({ t: 'route', r: 'tools' }); changed = true; }
    if (changed) navSave();
  })();
  const navLimits = () => ({ max: plan().navMax, groups: plan().groups });
  const countTop = () => nav.items.length;

  function label(item) {
    if (item.label) return item.label;
    const route = routeById(item.r);
    return route ? route.label : 'Link';
  }
  function glyph(item) {
    if (item.icon) return item.icon;
    const route = routeById(item.r);
    return route ? route.icon : item.t === 'group' ? 'folder' : 'link';
  }

  function navItemHTML(item) {
    if (item.t === 'group') {
      const kids = (item.kids || []).map((kid) => `<button class="fp-nav-menu-item" type="button" ${kid.t === 'link' ? `data-nav-link="${esc(kid.url)}"` : `data-route="${esc(kid.r)}"`}>${icon(glyph(kid))}<span>${esc(label(kid))}</span></button>`).join('');
      return `<div class="fp-nav-group"><button class="nav-item fp-nav-group-btn" type="button" aria-haspopup="true">${icon(glyph(item))}<span>${esc(label(item))}</span>${icon('chevron-down', 'fp-caret')}</button><div class="fp-nav-menu" role="menu">${kids || '<span class="fp-nav-empty">Empty group</span>'}</div></div>`;
    }
    if (item.t === 'link') {
      return `<a class="nav-item fp-nav-link" href="${esc(item.url || '#')}" target="_blank" rel="noopener">${icon(glyph(item))}<span>${esc(label(item))}</span></a>`;
    }
    return `<button class="nav-item" type="button" data-route="${esc(item.r)}">${icon(glyph(item))}<span>${esc(label(item))}</span></button>`;
  }

  function renderNav() {
    const bar = $('.desktop-nav');
    if (!bar) return;
    // #adminNav is owned by the app's auth state, not the customisable nav.
    // Carry it across redraws so an admin never loses the button after a
    // navbar save, and a signed-out user never sees it.
    const adminBtn = bar.querySelector('#adminNav');
    const adminHidden = adminBtn ? adminBtn.classList.contains('hidden') : true;
    bar.innerHTML = nav.items.map(navItemHTML).join('');
    bar.classList.toggle('fp-nav-grouped', nav.items.some((i) => i.t === 'group'));
    const admin = document.createElement('button');
    admin.className = `nav-item${adminHidden ? ' hidden' : ''}`;
    admin.id = 'adminNav';
    admin.dataset.route = 'admin';
    admin.innerHTML = `${icon('shield-check')}<span>Admin</span>`;
    bar.appendChild(admin);
    icons(bar);
    const active = (window.FlashRoutes?.current?.() || 'home');
    const activeKey = active === 'tools' || active.startsWith('tools-') ? 'tools' : active;
    $$('[data-route]', bar).forEach((btn) => btn.classList.toggle('active', btn.dataset.route === activeKey));
  }

  function paintChrome() {
    const name = $('#headerName');
    const avatar = $('#headerAvatar');
    if (avatar) {
      avatar.classList.toggle('fp-ring-pro', data.plan === 'pro');
      avatar.classList.toggle('fp-ring-max', data.plan === 'max');
    }
    if (name) name.classList.toggle('fp-name-gold', data.plan === 'max');
  }

  /* ---------- navbar settings ---------- */

  function navSettingsHTML() {
    const limits = navLimits();
    const rows = nav.items.map((item, i) => `
      <li class="fp-nav-row" data-index="${i}">
        <span class="fp-nav-drag">${icon(glyph(item))}</span>
        <span class="fp-nav-row-label">${esc(label(item))}<small>${item.t === 'group' ? `Group · ${(item.kids || []).length} items` : item.t === 'link' ? 'Custom link' : 'Page button'}</small></span>
        <span class="fp-nav-row-actions">
          <button type="button" class="fp-mini" data-nav-up="${i}" title="Move up" aria-label="Move up">${icon('chevron-up')}</button>
          <button type="button" class="fp-mini" data-nav-down="${i}" title="Move down" aria-label="Move down">${icon('chevron-down')}</button>
          ${item.t === 'group' ? `<button type="button" class="fp-mini" data-nav-ungroup="${i}" title="Ungroup">${icon('folder-open')}</button>` : ''}
          <button type="button" class="fp-mini danger" data-nav-remove="${i}" title="Remove">${icon('x')}</button>
        </span>
      </li>`).join('');
    const remaining = ROUTES.filter((route) => !nav.items.some((item) => item.r === route.r) && !nav.items.some((item) => (item.kids || []).some((kid) => kid.r === route.r)));
    return `<section class="settings-group glass fp-nav-settings" id="fpNavSettings">
      <div class="group-head"><div><h2>Navigation bar</h2></div><span class="ghost-hint">${countTop()}/${limits.max} buttons · ${plan().groups} ${plan().groups === 1 ? 'group slot' : 'group slots'} on ${plan().name}</span></div>
      <div class="fp-nav-preview">${nav.items.map(navItemHTML).join('') || '<span class="fp-nav-empty">No buttons yet</span>'}</div>
      <ul class="fp-nav-rows">${rows || '<li class="fp-nav-empty">Add a button below.</li>'}</ul>
      <div class="fp-nav-add">
        <label class="fp-field"><span>Page</span><select id="fpNavPage">${remaining.map((r) => `<option value="${r.r}">${r.label}</option>`).join('') || '<option value="">All pages added</option>'}</select></label>
        <button class="btn" type="button" id="fpNavAddPage" ${remaining.length ? '' : 'disabled'}>${icon('plus')} Add page</button>
        <label class="fp-field"><span>Name</span><input id="fpNavLinkLabel" maxlength="18" placeholder="Discord"></label>
        <label class="fp-field grow"><span>Address</span><input id="fpNavLinkUrl" placeholder="https://…"></label>
        <button class="btn" type="button" id="fpNavAddLink">${icon('link')} Add link</button>
      </div>
      <div class="fp-nav-add">
        <label class="fp-field grow"><span>New group</span><input id="fpNavGroupName" maxlength="18" placeholder="Play"></label>
        <button class="btn" type="button" id="fpNavGroupPick">${icon('folder-plus')} Group pages…</button>
        <button class="btn" type="button" id="fpNavReset">${icon('rotate-ccw')} Reset</button>
      </div>
      <p class="fp-note">${icon('info')} Hover a dropdown to open its menu. ${plan().id === 'free' ? 'Free allows 10 buttons and 1 dropdown — Pro adds 16 and 4.' : `Your ${plan().name} plan allows ${limits.max} buttons and ${limits.groups} dropdowns.`}</p>
    </section>`;
  }

  function firstRunWizard(fromCurrent = false) {
    if (nav.setup && !fromCurrent) return;
    document.querySelector('.fp-wizard')?.remove();
    const host = document.createElement('div');
    host.className = 'fp-wizard';
    let draft = fromCurrent && nav.items.length
      ? nav.items.map((item) => ({ ...item, kids: item.kids ? item.kids.map((kid) => ({ ...kid })) : undefined }))
      : ROUTES.map((r) => ({ t: 'route', r: r.r }));
    let groupName = '';
    const groupPicks = new Set();
    const groupLimit = plan().groups;
    const inDraft = (route) => draft.some((item) => item.t === 'route' ? item.r === route : (item.kids || []).some((kid) => kid.r === route));
    const topRoutes = () => draft.filter((item) => item.t === 'route');
    const groupCount = () => draft.filter((item) => item.t === 'group').length;

    function paint() {
      host.innerHTML = `<section class="fp-wizard-card glass" role="dialog" aria-modal="true" aria-labelledby="fpWizardTitle">
        <button class="fp-wizard-close" type="button" id="fpWizardClose" aria-label="Close">${icon('x')}</button>
        <h2 id="fpWizardTitle">Build your navbar</h2>
        <p>Pick the pages you want. The preview updates as you choose.</p>
        <div class="fp-wizard-preview">
          <span class="fp-wizard-preview-label">Preview</span>
          <div class="fp-nav-preview">${draft.map(navItemHTML).join('') || '<span class="fp-nav-empty">No buttons yet</span>'}</div>
        </div>
        <div class="fp-wizard-list">${ROUTES.map((r) => `<label class="fp-check"><input type="checkbox" data-page="${r.r}" ${inDraft(r.r) ? 'checked' : ''}><span>${icon(r.icon)}<b>${r.label}</b></span></label>`).join('')}</div>
        <div class="fp-wizard-groups">
          <div class="fp-wizard-groups-head"><strong>Dropdowns</strong><span>${groupCount()}/${groupLimit}</span></div>
          ${draft.filter((item) => item.t === 'group').map((g, gi) => `<div class="fp-wizard-group-row"><span>${icon('folder')}<b>${esc(g.label)}</b><small>${(g.kids || []).length} items</small></span><button class="fp-mini danger" type="button" data-ungroup="${gi}" aria-label="Remove dropdown">${icon('x')}</button></div>`).join('')}
          ${groupLimit > 0 && groupCount() < groupLimit ? `<div class="fp-wizard-group-add">
            <input id="fpWizardGroupName" maxlength="18" placeholder="Dropdown name" value="${esc(groupName)}">
            <div class="fp-wizard-group-picks">${topRoutes().map((item) => `<label class="fp-check fp-check--sm"><input type="checkbox" data-group-pick="${item.r}" ${groupPicks.has(item.r) ? 'checked' : ''}><span>${esc(label(item))}</span></label>`).join('') || '<span class="fp-nav-empty">Add pages first</span>'}</div>
            <button class="btn" type="button" id="fpWizardAddGroup">${icon('folder-plus')} Add dropdown</button>
          </div>` : `<p class="fp-note">${icon('info')} ${groupLimit > 0 ? 'Dropdown limit reached. Remove one to make another.' : 'Dropdowns need Pro.'}</p>`}
        </div>
        <div class="fp-wizard-actions">
          <button class="btn" type="button" id="fpWizardAll">Select all</button>
          <button class="btn primary" type="button" id="fpWizardSave">Save navbar</button>
        </div>
      </section>`;
      icons(host);
    }

    host.addEventListener('input', (event) => {
      if (event.target.id === 'fpWizardGroupName') groupName = event.target.value;
    });

    host.addEventListener('change', (event) => {
      const pick = event.target.closest('[data-group-pick]');
      if (pick) {
        if (pick.checked) groupPicks.add(pick.dataset.groupPick);
        else groupPicks.delete(pick.dataset.groupPick);
        return;
      }
      const page = event.target.closest('[data-page]');
      if (!page) return;
      const route = page.dataset.page;
      if (page.checked) {
        if (!inDraft(route)) draft.push({ t: 'route', r: route });
      } else {
        draft = draft.flatMap((item) => {
          if (item.t === 'route') return item.r === route ? [] : [item];
          const kids = (item.kids || []).filter((kid) => kid.r !== route);
          return kids.length ? [{ ...item, kids }] : [];
        });
      }
      paint();
    });

    host.addEventListener('click', (event) => {
      const ungroup = event.target.closest('[data-ungroup]');
      if (ungroup) {
        const group = draft.filter((item) => item.t === 'group')[Number(ungroup.dataset.ungroup)];
        if (!group) return;
        draft.splice(draft.indexOf(group), 1, ...(group.kids || []));
        paint();
        return;
      }
      if (event.target.closest('#fpWizardAddGroup')) {
        const name = String(groupName || '').trim().slice(0, 18) || 'More';
        const picks = [...groupPicks];
        if (picks.length < 2) { toast('Pick two or more', 'A dropdown needs at least two pages.', 'info'); return; }
        if (groupCount() >= groupLimit) { toast('Dropdown limit', `${plan().name} allows ${groupLimit} dropdowns.`, 'info'); return; }
        const kids = draft.filter((item) => item.t === 'route' && picks.includes(item.r)).map((item) => ({ t: 'route', r: item.r }));
        draft = draft.filter((item) => !(item.t === 'route' && picks.includes(item.r)));
        draft.push({ t: 'group', label: name, icon: 'folder', kids });
        groupName = '';
        groupPicks.clear();
        paint();
        return;
      }
      if (event.target.closest('#fpWizardAll')) {
        const have = new Set(draft.flatMap((item) => item.t === 'route' ? [item.r] : (item.kids || []).map((kid) => kid.r)));
        ROUTES.forEach((r) => { if (!have.has(r.r)) draft.push({ t: 'route', r: r.r }); });
        paint();
        return;
      }
      if (event.target.closest('#fpWizardSave') || event.target.closest('#fpWizardClose')) {
        if (!draft.length) { toast('Pick at least one page', 'The bar needs one button.', 'info'); return; }
        nav = { version: 1, setup: true, items: draft };
        navSave(); renderNav(); host.remove();
        toast('Navbar saved', 'Change it any time in Settings → Appearance.', 'success');
      }
    });

    paint();
    document.body.appendChild(host);
  }

  function openGroupPicker() {
    const choices = nav.items.map((item, i) => ({ i, name: label(item) }));
    if (plan().groups <= 0) { toast('Groups need Pro', 'Upgrade to Pro to put pages in a dropdown.', 'info'); return; }
    const existing = nav.items.filter((i) => i.t === 'group').length;
    if (existing >= plan().groups) { toast('Group limit', `${plan().name} allows ${plan().groups} groups.`, 'info'); return; }
    const host = document.createElement('div');
    host.className = 'fp-wizard';
    host.innerHTML = `<section class="fp-wizard-card glass" role="dialog" aria-modal="true">
      <h2>New group</h2><p>Choose the bar items that go inside. They leave the bar.</p>
      <div class="fp-wizard-list">${choices.map((c) => `<label class="fp-check"><input type="checkbox" value="${c.i}"><span><b>${esc(c.name)}</b></span></label>`).join('')}</div>
      <div class="fp-wizard-actions"><button class="btn" type="button" data-cancel>Cancel</button><button class="btn primary" type="button" data-ok>Create group</button></div>
    </section>`;
    document.body.appendChild(host);
    host.addEventListener('click', (event) => {
      if (event.target.closest('[data-cancel]')) host.remove();
      if (event.target.closest('[data-ok]')) {
        const picks = $$('input:checked', host).map((b) => Number(b.value)).sort((a, b) => a - b);
        if (picks.length < 2) { toast('Pick two or more', 'A group needs at least two items.', 'info'); return; }
        const name = String($('#fpNavGroupName')?.value || 'Group').slice(0, 18) || 'Group';
        const kids = picks.map((i) => nav.items[i]).filter((item) => item && item.t !== 'group').map((item) => ({ t: item.t, r: item.r, label: item.label, icon: item.icon, url: item.url }));
        nav.items = nav.items.filter((_, i) => !picks.includes(i));
        nav.items.push({ t: 'group', label: name, icon: 'folder', kids });
        navSave(); renderNav(); renderSettingsPanel(); host.remove();
      }
    });
    icons(host);
  }

  function renderSettingsPanel() {
    const panel = $('#flashSettingsAppearancePanel') || $('#settings-panel-appearance');
    if (!panel) return;
    const old = $('#fpNavSettings', panel);
    const wrap = document.createElement('div');
    wrap.innerHTML = navSettingsHTML();
    const next = wrap.firstElementChild;
    if (old) old.replaceWith(next); else panel.appendChild(next);
    icons(next);
    $('#fpNavAddPage', next)?.addEventListener('click', () => {
      const route = $('#fpNavPage', next)?.value;
      if (!route) return;
      if (countTop() >= plan().navMax) { toast('Bar is full', `${plan().name} allows ${plan().navMax} buttons.`, 'info'); return; }
      nav.items.push({ t: 'route', r: route }); navSave(); renderNav(); renderSettingsPanel();
    });
    $('#fpNavAddLink', next)?.addEventListener('click', () => {
      const labelText = String($('#fpNavLinkLabel', next)?.value || '').trim();
      const url = String($('#fpNavLinkUrl', next)?.value || '').trim();
      if (!labelText || !/^https?:\/\//i.test(url)) { toast('Check the link', 'Give it a name and a full https:// address.', 'info'); return; }
      if (countTop() >= plan().navMax) { toast('Bar is full', `${plan().name} allows ${plan().navMax} buttons.`, 'info'); return; }
      nav.items.push({ t: 'link', label: labelText.slice(0, 18), url, icon: 'link' }); navSave(); renderNav(); renderSettingsPanel();
    });
    $('#fpNavGroupPick', next)?.addEventListener('click', openGroupPicker);
    $('#fpNavReset', next)?.addEventListener('click', () => {
      nav = defaultNav(); nav.setup = true; navSave(); renderNav(); renderSettingsPanel();
      toast('Navbar reset', 'Every page is back on the bar.', 'success');
    });
    $$('[data-nav-up]', next).forEach((b) => b.addEventListener('click', () => moveItem(Number(b.dataset.navUp), -1)));
    $$('[data-nav-down]', next).forEach((b) => b.addEventListener('click', () => moveItem(Number(b.dataset.navDown), 1)));
    $$('[data-nav-remove]', next).forEach((b) => b.addEventListener('click', () => {
      nav.items.splice(Number(b.dataset.navRemove), 1); navSave(); renderNav(); renderSettingsPanel();
    }));
    $$('[data-nav-ungroup]', next).forEach((b) => b.addEventListener('click', () => {
      const index = Number(b.dataset.navUngroup);
      const group = nav.items[index];
      if (!group || group.t !== 'group') return;
      nav.items.splice(index, 1, ...(group.kids || []));
      navSave(); renderNav(); renderSettingsPanel();
    }));
  }

  // A downgrade must not leave a bar the plan does not allow: dissolve the
  // extra groups (their items stay on the bar) and cut the tail.
  function enforceNavLimits() {
    const limits = navLimits();
    let groups = nav.items.filter((item) => item.t === 'group').length;
    if (groups > limits.groups) {
      nav.items = nav.items.flatMap((item) => {
        if (item.t !== 'group') return [item];
        if (groups > limits.groups) {
          groups -= 1;
          return (item.kids || []).map((kid) => ({ t: kid.t, r: kid.r, label: kid.label, icon: kid.icon, url: kid.url }));
        }
        return [item];
      });
    }
    if (nav.items.length > limits.max) nav.items = nav.items.slice(0, limits.max);
    navSave();
    renderNav();
  }

  function moveItem(index, step) {
    const target = index + step;
    if (target < 0 || target >= nav.items.length) return;
    const [item] = nav.items.splice(index, 1);
    nav.items.splice(target, 0, item);
    navSave(); renderNav(); renderSettingsPanel();
  }

  /* ---------- wiring ---------- */

  let globalBound = false;
  let authUnsub = null;
  function bindGlobal() {
    if (globalBound) return;
    globalBound = true;
    document.addEventListener('click', (event) => {
      const link = event.target.closest('[data-nav-link]');
      if (link) { const url = link.dataset.navLink; if (url) window.open(url, '_blank', 'noopener'); return; }
      const routeBtn = event.target.closest('.fp-nav-menu-item[data-route]');
      if (routeBtn) { event.preventDefault(); window.FlashRoutes?.go?.(routeBtn.dataset.route); }
    });
  }

  function accountChanged(u) {
    if (u) {
      pullRemote().then(() => {
        enhanceProfile();
        if (window.FlashRoutes?.current?.() === 'leaderboard') loadBoard();
      });
    } else {
      data.remote = { role: '', verified: false };
      save();
      enhanceProfile();
      if (window.FlashRoutes?.current?.() === 'leaderboard') loadBoard();
    }
  }

  function bindAccount() {
    const a = window.__flashFirebase?.auth;
    if (!a || authUnsub) return;
    try { authUnsub = a.onAuthStateChanged(accountChanged); } catch { authUnsub = null; }
  }

  let wizardQueued = false;
  let wizardTimer = 0;
  function mount(route = window.FlashRoutes?.current?.() || '') {
    bindAccount();
    if (route === 'leaderboard') {
      startCountdown();
      loadBoard();
    } else {
      stopCountdown();
    }
    if (route === 'profile') enhanceProfile();
    if (route === 'settings') {
      renderSettingsPanel();
      if (!nav.setup && !wizardQueued && !document.body.classList.contains('player-open')) {
        wizardQueued = true;
        if (wizardTimer) clearTimeout(wizardTimer);
        wizardTimer = setTimeout(() => {
          wizardTimer = 0;
          wizardQueued = false;
          if (window.FlashRoutes?.current?.() !== 'settings') return;
          if (!nav.setup && !document.querySelector('.fp-wizard')) firstRunWizard();
        }, 450);
      }
    }
  }

  function unmount() {
    stopCountdown();
    if (authUnsub) { try { authUnsub(); } catch {} authUnsub = null; }
    if (wizardTimer) { clearTimeout(wizardTimer); wizardTimer = 0; }
    wizardQueued = false;
    document.querySelector('.fp-wizard')?.remove();
  }

  function boot() {
    dayRoll();
    save();
    renderNav();
    paintChrome();
    if (data.week !== weekKey()) settleSeason();
    $('#openProfile')?.addEventListener('click', () => setTimeout(enhanceProfile, 30));
    $('#mobileProfile')?.addEventListener('click', () => setTimeout(enhanceProfile, 30));
    bindGlobal();
  }

  window.FlashPlus = Object.freeze({
    plans: PLANS, plan, tier, setPlan, award, awardGame,
    enhanceProfile, renderLeaderboard, renderNav, renderSettingsPanel,
    mount, unmount,
    nav: () => nav, resetNav: () => { nav = defaultNav(); nav.setup = true; navSave(); renderNav(); },
    xp: () => ({ xp: data.xp, weekXp: data.weekXp, streak: data.streak, league: data.league, leagueName: league().name }),
    openWizard: () => firstRunWizard(true)
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
