/* Flash Social 2.0 — friends, messages, calls, mod mail.
 * One system instead of three. Firestore holds the roster and the thread
 * history; PeerJS carries the audio. Everything transient (rings, presence)
 * lives in small documents so a missed call costs one write, not a stream.
 *
 * Retention: messages older than 30 days fold into a per-thread digest and
 * the raw rows are removed in batches. Text survives in the digest; nothing
 * is lost, only compacted.
 */
(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const icon = (name) => `<i data-lucide="${name}"></i>`;
  const clampText = (value, max = 1200) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
  const cleanHandle = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
  const ms = (value) => Number(value || 0);
  const DAY = 86400000;
  const KEEP_DAYS = 30;
  const MEDIA_DAYS = 7;
  const CALL_STALE = 90000;
  const MAX_CALL_PEOPLE = 6;
  const PEER_WAIT_MS = 12000;
  const ICE_SERVERS = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  const timeShort = (at) => {
    const t = ms(at);
    if (!t) return '';
    const diff = Date.now() - t;
    if (diff < 60000) return 'now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m`;
    if (diff < DAY) return `${Math.floor(diff / 3600000)}h`;
    if (diff < 7 * DAY) return `${Math.floor(diff / DAY)}d`;
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };
  const stamp = (at) => { try { return new Date(ms(at)).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };
  const initial = (name) => (String(name || '?').trim().charAt(0) || '?').toUpperCase();
  const avatarOf = (profile, name) => profile?.photo || `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#1a1a1e"/><text x="50%" y="55%" dominant-baseline="middle" text-anchor="middle" font-family="system-ui" font-size="26" fill="#c4c4ca">${initial(name)}</text></svg>`)}`;

  const fb = () => window.__flashFirebase || null;
  const auth = () => fb()?.auth || null;
  const db = () => fb()?.db || null;
  const uidNow = () => auth()?.currentUser?.uid || '';

  const S = {
    mounted: false,
    user: null,
    profile: {},
    admin: false,
    tab: 'messages',
    threads: [],
    threadId: '',
    groupBusy: false,
    messages: [],
    digest: null,
    friends: [],
    requests: [],
    requestsOut: [],
    profiles: new Map(),
    presence: new Map(),
    peers: [],
    counts: {},
    modThread: null,
    modMessages: [],
    modInboxMessages: [],
    modThreads: [],
    modOpen: '',
    modNew: false,
    modMembers: [],
    viewing: 'inbox',
    composerDraft: '',
    peer: null,
    peerReady: false,
    peerRetryAt: 0,
    peerMissing: false,
    localStream: null,
    call: null,
    calls: new Map(),
    remoteStreams: new Map(),
    cameraOff: false,
    leaving: false,
    audioUnlock: false,
    ringUnsub: null,
    ringing: '',
    listeners: [],
    lastNotified: '',
    searchResults: [],
    paneDirty: new Set(['messages', 'friends', 'modmail']),
    railHtml: '',
    messagesHtml: '',
    modBooted: false,
    threadsBooted: false,
    ringingData: null,
    nameLookups: new Set(),
    nameBackfill: new Set()
  };

  const profileOf = (uid) => S.profiles.get(uid) || {};

  // Profiles are written by their owner, but reads of another member's profile
  // can be denied by rules. Threads therefore carry a denormalized copy of each
  // participant's name and photo (`names.<uid>`), so a DM can always say who is
  // in it and who wrote a message instead of falling back to "Member".
  function threadPerson(thread, uid) {
    const entry = thread?.names?.[uid];
    const profile = profileOf(uid);
    return {
      name: String(profile.name || profile.displayName || profile.username || entry?.name || '').trim(),
      photo: profile.photo || profile.photoURL || profile.pfp || entry?.photo || '',
      handle: String(profile.handle || entry?.handle || '').trim()
    };
  }
  function memberCard(uid) {
    for (const thread of S.threads) {
      const card = threadPerson(thread, uid);
      if (card.name || card.photo || card.handle) return card;
    }
    return threadPerson(null, uid);
  }
  const nameOf = (uid) => {
    const own = uid === uidNow() ? S.profile : null;
    const ownName = own ? String(own.name || own.displayName || own.username || '').trim() : '';
    const card = memberCard(uid);
    const name = ownName || card.name;
    return name || (uid === uidNow() ? 'You' : (card.handle ? `@${card.handle}` : 'Member'));
  };
  const photoOf = (uid) => memberCard(uid).photo;

  // The identity this build publishes into calls, rings, mod mail and threads.
  function identityCard() {
    const user = auth()?.currentUser;
    const name = String(
      S.profile.name || S.profile.displayName || S.profile.username
      || user?.displayName || String(user?.email || '').split('@')[0] || ''
    ).trim();
    return {
      name: name || 'Member',
      photo: S.profile.photo || S.profile.photoURL || user?.photoURL || '',
      handle: String(S.profile.handle || S.profile.username || '').trim(),
      at: Date.now()
    };
  }
  function rememberOwnName(threadId) {
    const dbi = db();
    const me = uidNow();
    const thread = S.threads.find((entry) => entry.id === threadId);
    if (!dbi || !me || !thread) return;
    // One attempt per thread per session: a denied write must not be retried
    // on every thread snapshot (which fires on every message). Skipped while
    // the profile is still unknown so a placeholder name is never published.
    if (S.nameBackfill.has(threadId)) return;
    const card = identityCard();
    if (!card.name || card.name === 'Member') return;
    S.nameBackfill.add(threadId);
    thread.names = { ...(thread.names || {}), [me]: card };
    try {
      // update() accepts a dotted field path and leaves every other member's
      // entry alone. This is safer than a shallow set({ names }, { merge }).
      dbi.collection('fg_threads').doc(threadId)
        .update({ [`names.${me}`]: card })
        .catch(() => {});
    } catch {}
  }

  // Friendships made before names were denormalized still have the request
  // that created them. It carries the sender's chosen name, so it repairs old
  // threads immediately instead of waiting for both sides to update. Each pair
  // is looked up at most once per session.
  async function nameFromRequest(me, other) {
    const dbi = db();
    if (!dbi || !me || !other) return null;
    const key = [me, other].sort().join('_');
    if (S.nameLookups.has(key)) return null;
    S.nameLookups.add(key);
    for (const id of [requestId(other, me), requestId(me, other)]) {
      const snap = await dbi.collection('fg_requests').doc(id).get().catch(() => null);
      if (!snap?.exists) continue;
      const data = snap.data() || {};
      if (data.from === other && data.fromName) return { name: data.fromName, photo: data.fromPhoto || '' };
    }
    return null;
  }

  function refreshIcons(root = document) {
    try { window.lucide?.createIcons?.({ root, attrs: { 'stroke-width': 1.7, width: 16, height: 16 } }); } catch {}
  }

  function pushUnsub(unsub) {
    if (typeof unsub === 'function') S.listeners.push(unsub);
  }

  function clearListeners() {
    S.listeners.forEach((unsub) => { try { unsub(); } catch {} });
    S.listeners = [];
    if (S.ringUnsub) { try { S.ringUnsub(); } catch {} S.ringUnsub = null; }
    if (S.threadUnsub) { try { S.threadUnsub(); } catch {} S.threadUnsub = null; }
    if (S.modUnsub) { try { S.modUnsub(); } catch {} S.modUnsub = null; }
    if (S.modAdminUnsub) { try { S.modAdminUnsub(); } catch {} S.modAdminUnsub = null; }
    if (S.presenceTimer) { clearInterval(S.presenceTimer); S.presenceTimer = null; }
    if (S.peerWarmTimer) { clearTimeout(S.peerWarmTimer); S.peerWarmTimer = null; }
    if (S.retentionTimer) { clearTimeout(S.retentionTimer); S.retentionTimer = null; }
  }

  function pane(name) { return $(`#socialView [data-social-pane="${name}"]`); }
  function paneName(tab = S.tab) { return tab === 'friends' ? 'friends' : tab === 'modmail' ? 'modmail' : 'messages'; }
  function showPane(name) {
    $$('#socialView [data-social-pane]').forEach((node) => { node.hidden = node.dataset.socialPane !== name; });
  }
  function markPane(name) { S.paneDirty.add(name); }
  function refreshFriendsPane() { if (S.tab === 'friends') paintFriends(); else markPane('friends'); }
  function refreshThreadPane() {
    if (S.tab !== 'messages') { markPane('messages'); return; }
    if (S.threadId && !S.threads.some((thread) => thread.id === S.threadId)) { paintThread(); return; }
    // Thread metadata only changes the rail and unread marks. The open thread's
    // message listener paints its own bubbles, so never rebuild the composer
    // or the scroll box for an incoming message.
    paintMessages();
  }
  function paintActivePane(force = false) {
    const name = paneName();
    showPane(name);
    if (!force && !S.paneDirty.has(name) && pane(name)?.childElementCount) return;
    if (name === 'friends') paintFriends();
    else if (name === 'modmail') paintModmail();
    else paintThread();
  }

  /* ───────────────────────── identity ───────────────────────── */

  async function ensureProfile(user) {
    if (!user) return null;
    const dbi = db();
    if (!dbi) return null;
    const ref = dbi.collection('fg_profiles').doc(user.uid);
    let snap = null;
    try { snap = await ref.get(); } catch { return null; }
    let data = snap?.exists ? snap.data() : null;
    let legacy = {};
    try {
      const legacySnap = await dbi.collection('users').doc(user.uid).get();
      legacy = legacySnap.exists ? legacySnap.data() || {} : {};
    } catch {}
    if (!data) {
      const base = cleanHandle(legacy.username || user.displayName || (user.email || '').split('@')[0]) || `member${String(user.uid).slice(0, 4)}`;
      let handle = base || 'member';
      for (let attempt = 0; attempt < 40; attempt++) {
        const candidate = attempt === 0 ? handle : `${base.slice(0, 16)}${attempt}`;
        const taken = await dbi.collection('fg_handles').doc(candidate).get().catch(() => null);
        if (!taken?.exists || taken.data()?.uid === user.uid) { handle = candidate; break; }
      }
      data = {
        uid: user.uid,
        name: legacy.displayName || legacy.username || user.displayName || `${String(user.email || 'member').split('@')[0]}`,
        handle,
        photo: legacy.pfp || legacy.photoURL || user.photoURL || '',
        bio: '',
        admin: ['owner', 'admin', 'moderator'].includes(String(legacy.role || '').toLowerCase()),
        at: Date.now()
      };
      try {
        await ref.set(data, { merge: true });
        await dbi.collection('fg_handles').doc(handle).set({ uid: user.uid, at: Date.now() });
      } catch (error) { console.warn('Flash Social: profile write blocked', error?.code || error); }
    } else {
      // Merge in a name/photo added to the legacy profile later.
      const patch = {};
      if (!data.photo && (legacy.pfp || legacy.photoURL)) patch.photo = legacy.pfp || legacy.photoURL;
      if (!data.name && (legacy.displayName || legacy.username)) patch.name = legacy.displayName || legacy.username;
      if (['owner', 'admin', 'moderator'].includes(String(legacy.role || '').toLowerCase())) patch.admin = true;
      if (Object.keys(patch).length) { try { await ref.set(patch, { merge: true }); Object.assign(data, patch); } catch {} }
    }
    S.profile = data;
    S.profiles.set(user.uid, data);
    S.admin = !!data.admin || !!window.FlashAdmin?.isAdmin?.(user, legacy);
    return data;
  }

  async function refreshProfile() {
    const user = auth()?.currentUser;
    if (!user) return;
    await ensureProfile(user);
    if (S.mounted) paintSocial();
  }

  // Firebase's v9+ compat build no longer exposes Firestore#getAll. Every
  // batched profile read therefore threw a TypeError that the surrounding
  // catch swallowed, which is why other members never left “Member” and never
  // showed as online. Read the documents in parallel and tolerate individual
  // denials instead of losing the whole batch.
  async function readDocs(dbi, collection, uids) {
    const snaps = await Promise.all(uids.map((uid) => dbi.collection(collection).doc(uid).get().catch(() => null)));
    return snaps.filter((snap) => snap && snap.exists);
  }

  async function loadProfiles(uids) {
    const dbi = db();
    if (!dbi) return;
    const wanted = [...new Set(uids)].filter((uid) => uid && (!S.profiles.has(uid) || !String(profileOf(uid).name || '').trim()));
    if (!wanted.length) return;
    const snaps = await readDocs(dbi, 'fg_profiles', wanted);
    snaps.forEach((snap) => {
      S.profiles.set(snap.id, { ...(S.profiles.get(snap.id) || {}), ...(snap.data() || {}) });
    });
    // Someone can send a request before they ever open Social, so their
    // fg_profile may not exist yet. The legacy users record still carries the
    // display name and photo; read it so the island never says “Member”.
    const missing = wanted.filter((uid) => !String(profileOf(uid).name || '').trim());
    if (missing.length) {
      const legacy = await readDocs(dbi, 'users', missing);
      legacy.forEach((snap) => {
        const data = snap.data() || {};
        const merged = { ...(S.profiles.get(snap.id) || {}) };
        const name = data.displayName || data.username || data.name || '';
        const photo = data.pfp || data.photoURL || data.photo || '';
        if (!merged.name && name) merged.name = name;
        if (!merged.photo && photo) merged.photo = photo;
        if (!merged.handle && data.username) merged.handle = cleanHandle(data.username);
        S.profiles.set(snap.id, merged);
      });
    }
    // Do not cache a "Member" placeholder: it would make later lookups skip
    // the profile that carries the person's real name.
  }

  async function heartbeat() {
    const user = uidNow();
    const dbi = db();
    if (!user || !dbi) return;
    try { await dbi.collection('fg_presence').doc(user).set({ uid: user, at: Date.now() }, { merge: true }); } catch {}
  }

  async function loadPresence() {
    const dbi = db();
    if (!dbi) return;
    const uids = S.friends.map((friend) => friend.uid).filter(Boolean);
    if (!uids.length) return;
    try {
      const snaps = await Promise.all(uids.map((uid) => dbi.collection('fg_presence').doc(uid).get().catch(() => null)));
      snaps.forEach((snap) => { if (snap) S.presence.set(snap.id, snap.exists ? snap.data() : null); });
    } catch {}
  }

  /* ───────────────────────── friends ───────────────────────── */

  const pairId = (a, b) => [a, b].sort().join('_');
  const requestId = (from, to) => `${from}_${to}`;

  function watchFriends() {
    const dbi = db();
    const me = uidNow();
    if (!dbi || !me) return;
    pushUnsub(dbi.collection('fg_friends').where('members', 'array-contains', me).onSnapshot(async (snap) => {
      S.friends = snap.docs.map((doc) => {
        const data = doc.data() || {};
        return { id: doc.id, uid: (data.members || []).find((uid) => uid !== me), at: data.at };
      }).filter((friend) => friend.uid);
      await loadProfiles(S.friends.map((friend) => friend.uid));
      await loadPresence();
      refreshFriendsPane();
      paintRail();
    }, (error) => console.warn('Social friends listener', error?.code || error)));

    pushUnsub(dbi.collection('fg_requests').where('to', '==', me).onSnapshot((snap) => {
      const before = new Set(S.requests.map((request) => request.id));
      S.requests = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) })).filter((request) => request.status === 'pending');
      S.requests.forEach((request) => {
        if (before.has(request.id)) return;
        loadProfiles([request.from]).then(() => {
          const cached = profileOf(request.from);
          if (request.fromName && !String(cached.name || '').trim()) {
            S.profiles.set(request.from, { ...cached, name: request.fromName, photo: cached.photo || request.fromPhoto || '' });
          }
          refreshFriendsPane();
          const name = request.fromName || nameOf(request.from);
          window.FlashIsland?.notify({
            id: `friend-${request.id}`,
            title: 'Friend request',
            text: `${name} wants to connect`,
            avatar: request.fromPhoto || avatarOf(profileOf(request.from), name),
            icon: 'user-plus',
            size: 'large',
            timeout: 10000,
            actions: [{ label: 'View', icon: 'users', onClick: () => { window.FlashRoutes?.go?.('social'); setTab('friends'); } }]
          });
        });
      });
      refreshFriendsPane();
      paintRail();
    }, (error) => console.warn('Social request listener', error?.code || error)));

    pushUnsub(dbi.collection('fg_requests').where('from', '==', me).onSnapshot((snap) => {
      S.requestsOut = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) })).filter((request) => request.status === 'pending');
      refreshFriendsPane();
    }, () => {}));
  }

  async function sendFriendRequest(targetUid) {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi || !targetUid || targetUid === me) return;
    if (S.friends.some((friend) => friend.uid === targetUid)) { window.FlashUI?.toast?.('Already friends', 'You two are already connected.', 'info'); return; }
    try {
      await dbi.collection('fg_requests').doc(requestId(me, targetUid)).set({
        from: me, to: targetUid, status: 'pending', at: Date.now(),
        fromName: identityCard().name,
        fromPhoto: identityCard().photo
      });
      window.FlashUI?.toast?.('Request sent', `We asked ${nameOf(targetUid)} to connect.`, 'success');
      S.searchResults = [];
      paintFriends();
    } catch (error) {
      window.FlashUI?.toast?.('Could not send request', 'Firestore refused the write. Check your connection.', 'error');
      console.warn('Friend request failed', error?.code || error);
    }
  }

  async function acceptRequest(request) {
    const dbi = db();
    if (!dbi) return;
    const me = uidNow();
    const pair = pairId(me, request.from);
    try {
      const batch = dbi.batch();
      batch.set(dbi.collection('fg_friends').doc(pair), { members: [me, request.from].sort(), at: Date.now() });
      batch.set(dbi.collection('fg_requests').doc(request.id), { status: 'accepted', at: Date.now() }, { merge: true });
      await batch.commit();
      window.FlashUI?.toast?.('Connected', `You and ${nameOf(request.from)} are now friends.`, 'success');
    } catch (error) {
      window.FlashUI?.toast?.('Could not accept', 'Firestore refused the write.', 'error');
    }
  }

  async function declineRequest(request) {
    const dbi = db();
    if (!dbi) return;
    try { await dbi.collection('fg_requests').doc(request.id).set({ status: 'declined', at: Date.now() }, { merge: true }); } catch {}
    S.requests = S.requests.filter((entry) => entry.id !== request.id);
    paintFriends();
  }

  async function searchMembers(query) {
    const dbi = db();
    const handle = cleanHandle(query);
    if (!dbi || !handle) { S.searchResults = []; paintFriends(); return; }
    let found = null;
    try {
      const handleSnap = await dbi.collection('fg_handles').doc(handle).get();
      if (handleSnap.exists) {
        const uid = handleSnap.data()?.uid;
        if (uid && uid !== uidNow()) {
          const snap = await dbi.collection('fg_profiles').doc(uid).get();
          if (snap.exists) found = { uid, ...snap.data() };
        }
      }
    } catch (error) { console.warn('Handle lookup failed', error?.code || error); }
    S.searchResults = found ? [found] : [];
    if (found) S.profiles.set(found.uid, found);
    paintFriends();
  }

  /* ───────────────────────── threads ───────────────────────── */

  function dmId(a, b) { return `dm_${[a, b].sort().join('_')}`; }

  function threadTitle(thread) {
    if (!thread) return '';
    if (thread.kind === 'group') return thread.title || 'Group';
    const other = (thread.members || []).find((uid) => uid !== uidNow());
    if (!other) return 'Saved messages';
    return threadPerson(thread, other).name || nameOf(other);
  }

  function threadAvatar(thread) {
    if (thread?.kind === 'group') return avatarOf({ photo: thread.photo }, thread.title || 'G');
    const other = (thread?.members || []).find((uid) => uid !== uidNow());
    return avatarOf({ photo: memberCard(other).photo }, nameOf(other));
  }

  function openThread(thread) {
    if (!thread?.id) return;
    S.threadId = thread.id;
    S.messages = [];
    S.digest = null;
    S.messagesHtml = '';
    S.tab = 'messages';
    S.viewing = 'thread';
    markPane('messages');
    showPane('messages');
    $$('.social-tabs button').forEach((button) => button.classList.toggle('active', button.dataset.socialTab === 'messages'));
    paintThread();
    paintRail();
    watchThread(thread.id);
    if (!thread.names?.[uidNow()]?.name) rememberOwnName(thread.id);
    const seenAt = Date.now(), seenUid = uidNow();
    thread.seen = { ...(thread.seen || {}), [seenUid]: seenAt };
    try {
      db().collection('fg_threads').doc(thread.id)
        .update({ [`seen.${seenUid}`]: seenAt })
        .catch(() => {});
    } catch {}
  }

  function watchThread(threadId) {
    // A separate slot from the global listeners: one thread at a time.
    if (S.threadUnsub) { try { S.threadUnsub(); } catch {} }
    const dbi = db();
    if (!dbi) return;
    S.threadUnsub = watchRecentMessages(
      dbi.collection('fg_threads').doc(threadId).collection('messages'),
      (rows) => {
        S.messages = rows;
        if (S.tab === 'messages' && S.threadId === threadId) paintMessages();
        else markPane('messages');
      },
      'Thread listener'
    );
    dbi.collection('fg_digests').doc(threadId).get().then((snap) => {
      S.digest = snap.exists ? snap.data() : null;
      if (S.tab === 'messages' && S.threadId === threadId) paintMessages();
      else markPane('messages');
    }).catch(() => {});
  }

  async function ensureDm(friendUid) {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return null;
    const id = dmId(me, friendUid);
    const ref = dbi.collection('fg_threads').doc(id);
    const snap = await ref.get().catch(() => null);
    if (!snap?.exists) {
      const meCard = identityCard();
      const friendCard = threadPerson(null, friendUid);
      const names = { [me]: meCard };
      if (friendCard.name || friendCard.handle) names[friendUid] = { ...friendCard, at: Date.now() };
      const data = { id, kind: 'dm', members: [me, friendUid].sort(), title: '', createdBy: me, at: Date.now(), lastAt: Date.now(), lastText: '', seen: {}, names };
      try { await ref.set(data); } catch (error) { window.FlashUI?.toast?.('Could not open chat', 'Firestore refused the write.', 'error'); return null; }
      return data;
    }
    const data = snap.data() || {};
    // Threads created before names were stored get ours on first open. Keep
    // the existing map: a shallow Firestore merge with only our key would
    // erase the other members of a group.
    if (!data.names?.[me]?.name) {
      const meCard = identityCard();
      try { await ref.update({ [`names.${me}`]: meCard }); } catch {}
      data.names = { ...(data.names || {}), [me]: meCard };
    }
    return data;
  }

  async function openDm(friendUid) {
    const thread = await ensureDm(friendUid);
    if (!thread) return;
    if (!S.threads.some((entry) => entry.id === thread.id)) S.threads.push(thread);
    setTab('messages');
    openThread(thread);
    paintRail();
  }

  async function sendMessage(text) {
    const body = clampText(text);
    const threadId = S.threadId;
    const dbi = db();
    const me = uidNow();
    if (!body || !threadId || !dbi || !me) return false;
    try {
      const threadRef = dbi.collection('fg_threads').doc(threadId);
      const messageRef = threadRef.collection('messages').doc();
      const at = Date.now();
      const meCard = identityCard();
      const thread = S.threads.find((entry) => entry.id === threadId);
      const batch = dbi.batch();
      // Each message carries its author's name, and the thread carries a copy
      // of everyone's, so history renders with real names even when profile
      // documents are not readable by the other side. The dotted paths update
      // only this member's entries, preserving other people's seen/name data.
      batch.set(messageRef, { from: me, fromName: meCard.name, fromPhoto: meCard.photo, text: body, at, kind: 'text' });
      batch.update(threadRef, {
        lastText: body.slice(0, 140), lastAt: at, lastFrom: me, at: Date.now(),
        [`seen.${me}`]: at, [`names.${me}`]: meCard
      });
      await batch.commit();
      if (thread) {
        thread.seen = { ...(thread.seen || {}), [me]: at };
        thread.names = { ...(thread.names || {}), [me]: meCard };
      }
      return true;
    } catch (error) {
      window.FlashUI?.toast?.('Message not sent', 'Firestore refused the write — check your connection.', 'error');
      console.warn('Message write failed', error?.code || error);
      return false;
    }
  }

  function watchThreads() {
    const dbi = db();
    const me = uidNow();
    if (!dbi || !me) return;
    pushUnsub(dbi.collection('fg_threads').where('members', 'array-contains', me).onSnapshot(async (snap) => {
      const firstLoad = !S.threadsBooted;
      S.threadsBooted = true;
      const before = new Map(S.threads.map((thread) => [thread.id, thread.lastAt]));
      S.threads = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }))
        .sort((a, b) => ms(b.lastAt || b.at) - ms(a.lastAt || a.at));
      const uids = [];
      S.threads.forEach((thread) => (thread.members || []).forEach((uid) => uids.push(uid)));
      await loadProfiles(uids);
      // Publish our own name into any thread that predates name denormalization
      // (a small, one-time write per thread) so the other side sees a person.
      let claims = 0;
      S.threads.forEach((thread) => {
        if (thread.names?.[me]?.name || claims >= 20 || S.nameBackfill.has(thread.id)) return;
        claims += 1;
        rememberOwnName(thread.id);
      });
      // Old DMs whose counterpart cannot be read yet: recover their name from
      // the friend request that created the friendship.
      const unresolved = S.threads
        .filter((thread) => thread.kind !== 'group')
        .map((thread) => ({ thread, other: (thread.members || []).find((uid) => uid !== me) }))
        .filter((entry) => entry.other && !threadPerson(entry.thread, entry.other).name)
        .slice(0, 8);
      if (unresolved.length) {
        Promise.all(unresolved.map(async ({ thread, other }) => {
          const card = await nameFromRequest(me, other);
          if (!card) return;
          const cached = S.profiles.get(other) || {};
          S.profiles.set(other, { ...cached, name: card.name, photo: cached.photo || card.photo });
          if (!thread.names?.[other]?.name) thread.names = { ...(thread.names || {}), [other]: { ...card, at: 0 } };
        })).then(() => { paintRail(); refreshThreadPane(); }).catch(() => {});
      }
      paintRail();
      refreshThreadPane();
      // The first snapshot is history, not news. Only later changes should
      // expand the island, otherwise signing in replays every old message.
      if (firstLoad) return;
      S.threads.forEach((thread) => {
        const previous = before.get(thread.id);
        const fresh = ms(thread.lastAt) > ms(previous) && thread.lastFrom && thread.lastFrom !== me;
        if (!fresh || thread.id === S.threadId) return;
        if (S.lastNotified === `${thread.id}:${thread.lastAt}`) return;
        S.lastNotified = `${thread.id}:${thread.lastAt}`;
        const sender = nameOf(thread.lastFrom);
        window.FlashIsland?.notify({
          id: `msg-${thread.id}`,
          title: sender,
          text: thread.lastText || 'New message',
          avatar: avatarOf(profileOf(thread.lastFrom), sender),
          icon: 'message-circle',
          timeout: 6000,
          actions: [{ label: 'Open', icon: 'arrow-up-right', onClick: () => { window.FlashRoutes?.go?.('social'); openThread(thread); } }]
        });
      });
    }, (error) => console.warn('Threads listener', error?.code || error)));
  }

  /* ───────────────────────── calls ───────────────────────── */

  function ringId(uid) { return `ring_${uid}`; }

  // The avatar overlay over the game is outside this module. It must hear
  // every ring change, not only a started call: otherwise an incoming call is
  // hidden behind the player and cannot be answered.
  function announceCallState() {
    try { window.dispatchEvent(new CustomEvent('flash:social-call')); } catch {}
  }

  function dropPeer() {
    if (S.peer) { try { S.peer.destroy(); } catch {} }
    S.peer = null;
    S.peerReady = false;
    S.peerRetryAt = 0;
  }

  // PeerJS is only needed for calls and chat rooms, so the page loads it the
  // first time a call starts (or in the background after sign-in) instead of
  // blocking the first screen on a remote script.
  let peerLibPromise = null;
  function loadPeerLibrary() {
    if (window.Peer) return Promise.resolve(window.Peer);
    if (peerLibPromise) return peerLibPromise;
    peerLibPromise = (async () => {
      const sources = [
        'https://cdn.jsdelivr.net/npm/peerjs@1.5.5/dist/peerjs.min.js',
        'https://unpkg.com/peerjs@1.5.5/dist/peerjs.min.js'
      ];
      for (const src of sources) {
        try {
          await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = src;
            script.async = true;
            let timer = 0;
            const finish = (error) => {
              clearTimeout(timer);
              script.onload = script.onerror = null;
              if (error) { try { script.remove(); } catch {} reject(error); }
              else resolve();
            };
            script.onload = () => finish();
            script.onerror = () => finish(new Error('script load failed'));
            timer = setTimeout(() => finish(new Error('script load timed out')), 8000);
            document.head.appendChild(script);
          });
          if (window.Peer) return window.Peer;
        } catch {}
      }
      throw new Error('PeerJS could not be loaded');
    })().catch((error) => { peerLibPromise = null; throw error; });
    return peerLibPromise;
  }

  function ensurePeer() {
    if (S.peer && !S.peer.destroyed) return S.peer;
    if (S.peer?.destroyed) S.peer = null;
    if (!window.Peer) return null;
    if (Date.now() < (S.peerRetryAt || 0)) return null;
    const me = uidNow();
    if (!me) return null;
    const peer = new window.Peer(`flash-${me}`, {
      debug: 0,
      config: { iceServers: ICE_SERVERS, iceCandidatePoolSize: 4 }
    });
    S.peer = peer;
    peer.on('open', () => {
      if (S.peer !== peer) return;
      S.peerReady = true;
      S.peerRetryAt = 0;
    });
    peer.on('call', async (call) => {
      try {
        // Do not answer a call after this session has already left it.
        if (!S.call) { try { call.close(); } catch {} return; }
        // The caller created a video call, so answer with video. Asking for an
        // audio-only stream here used to stop the caller's camera track.
        const wantsVideo = call.metadata?.video === true || S.call?.kind === 'video';
        const stream = await localStream(!!wantsVideo);
        if (!stream) { try { call.close(); } catch {} return; }
        call.answer(stream);
        attachCall(call);
      } catch (error) { console.warn('Peer answer failed', error); }
    });
    peer.on('disconnected', () => {
      S.peerReady = false;
      if (S.peer !== peer || peer.destroyed) return;
      setTimeout(() => {
        if (S.peer !== peer || peer.destroyed) return;
        try { peer.reconnect(); } catch {}
      }, 700);
    });
    peer.on('close', () => { if (S.peer === peer) S.peerReady = false; });
    peer.on('error', (error) => {
      if (error?.type === 'unavailable-id') {
        // A previous socket for this account is still registered. Drop this
        // attempt and let waitForPeer() create a fresh one shortly.
        if (S.peer === peer) S.peer = null;
        S.peerReady = false;
        S.peerRetryAt = Date.now() + 1600;
        try { peer.destroy(); } catch {}
        return;
      }
      if (['network', 'server-error', 'socket-error'].includes(error?.type)) {
        S.peerReady = false;
        S.peerRetryAt = Date.now() + 1200;
      }
      if (error?.type === 'peer-unavailable' && S.call && !S.calls.size) {
        window.FlashUI?.toast?.('Call not connected', 'The other device could not be reached. Try again in a moment.', 'error');
        leaveCall();
      }
      if (!['peer-unavailable', 'network', 'server-error', 'socket-error'].includes(error?.type)) {
        console.warn('Peer error', error?.type, error?.message);
      }
    });
    return peer;
  }

  async function waitForPeer(timeout = PEER_WAIT_MS) {
    if (!window.Peer) await loadPeerLibrary().catch(() => null);
    if (!window.Peer) {
      if (!S.peerMissing) {
        S.peerMissing = true;
        window.FlashUI?.toast?.('Calls unavailable', 'The call engine could not load. Check your connection and try again.', 'error');
      }
      return null;
    }
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const peer = ensurePeer();
      if (peer?.open && !peer.destroyed && !peer.disconnected) { S.peerReady = true; return peer; }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return null;
  }

  async function localStream(wantVideo) {
    if (!navigator.mediaDevices?.getUserMedia) {
      window.FlashUI?.toast?.('Calls unavailable', 'This browser does not expose camera or microphone access.', 'error');
      return null;
    }
    if (S.localStream) {
      const hasVideo = S.localStream.getVideoTracks().length > 0;
      if (wantVideo === hasVideo) return S.localStream;
      S.localStream.getTracks().forEach((track) => track.stop());
      S.localStream = null;
    }
    try {
      S.localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: wantVideo ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: { ideal: 'user' } } : false
      });
      S.cameraOff = false;
      return S.localStream;
    } catch (error) {
      const denied = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
      window.FlashUI?.toast?.(
        wantVideo ? 'Camera or microphone blocked' : 'Microphone blocked',
        denied ? 'Allow camera and microphone access in the browser, then try the call again.' : 'The browser could not start the call media. Try another microphone or camera.',
        'error'
      );
      console.warn('Media failed', error?.name || '', error?.message || error);
      return null;
    }
  }

  function unlockCallAudio() {
    if (S.audioUnlock) return;
    S.audioUnlock = true;
    const unlock = () => {
      document.removeEventListener('pointerdown', unlock, true);
      document.removeEventListener('keydown', unlock, true);
      S.audioUnlock = false;
      $$('audio[id^="call-audio-"]').forEach((audio) => audio.play?.()?.catch?.(() => {}));
    };
    document.addEventListener('pointerdown', unlock, true);
    document.addEventListener('keydown', unlock, true);
  }

  function playCallAudio(audio) {
    if (!audio) return;
    let attempt;
    try { attempt = audio.play?.(); } catch { unlockCallAudio(); return; }
    if (attempt?.catch) attempt.catch(() => unlockCallAudio());
  }

  function attachCall(call) {
    if (!call) return;
    S.calls.set(call.peer, call);
    call._flashHadStream = false;
    call.on('stream', (remote) => {
      call._flashHadStream = true;
      S.remoteStreams.set(call.peer, remote);
      let audio = document.getElementById(`call-audio-${call.peer}`);
      if (!audio) {
        audio = document.createElement('audio');
        audio.id = `call-audio-${call.peer}`;
        audio.autoplay = true;
        audio.setAttribute('playsinline', '');
        audio.style.display = 'none';
        document.body.appendChild(audio);
      }
      audio.srcObject = remote;
      audio.muted = false;
      audio.volume = 1;
      audio.addEventListener('loadedmetadata', () => playCallAudio(audio), { once: true });
      playCallAudio(audio);
      renderCallStage();
      islandCall();
    });
    call.on('close', () => {
      const wasConnected = call._flashHadStream;
      detachCall(call.peer);
      if (wasConnected && S.call && !S.calls.size) leaveCall();
    });
    call.on('error', (error) => {
      console.warn('Peer call error', call.peer, error?.type || error);
      const wasOnly = S.calls.size <= 1;
      detachCall(call.peer);
      if (wasOnly && S.call && !S.calls.size) {
        window.FlashUI?.toast?.('Call could not connect', 'The other device did not complete the media connection.', 'error');
        leaveCall();
      }
    });
  }

  function detachCall(peerId) {
    const call = S.calls.get(peerId);
    try { call?.close?.(); } catch {}
    S.calls.delete(peerId);
    S.remoteStreams.delete(peerId);
    const audio = document.getElementById(`call-audio-${peerId}`);
    if (audio) { audio.srcObject = null; audio.remove(); }
    renderCallStage();
    if (S.call) islandCall();
  }

  function callPeople() {
    const call = S.call;
    if (!call) return [];
    return Object.entries(call.participants || {}).map(([uid, entry]) => ({
      uid,
      name: uid === uidNow() ? `${S.profile.name || 'You'} (you)` : entry.name || nameOf(uid),
      photo: entry.photo || photoOf(uid)
    }));
  }

  function renderCallStage() {
    // The in-game call bar listens for this and mirrors the real call state.
    try { window.dispatchEvent(new CustomEvent('flash:social-call')); } catch {}
    const stage = $('#socialCallStage');
    if (!stage) return;
    if (!S.call) { stage.hidden = true; stage.innerHTML = ''; return; }
    stage.hidden = false;
    const people = callPeople();
    const video = S.call.kind === 'video';
    const connected = S.remoteStreams.size;
    const remoteVideos = video ? [...S.remoteStreams.keys()].map((peerId) => {
      const uid = peerId.replace(/^flash-/, '');
      return `<div class="call-video"><video data-call-remote="${esc(peerId)}" autoplay muted playsinline></video><span>${esc(nameOf(uid))}</span></div>`;
    }).join('') : '';
    const cameraButton = video
      ? `<button class="call-btn ${S.cameraOff ? 'active' : ''}" data-call-ctl="camera" title="${S.cameraOff ? 'Turn camera on' : 'Turn camera off'}">${icon(S.cameraOff ? 'video-off' : 'video')}</button>`
      : '';
    stage.innerHTML = `<div class="call-stage ${video ? 'is-video' : ''}">
      ${document.body.classList.contains('player-open') ? '<p class="call-hint">Close this window any time. The call bar stays over the game.</p>' : ''}
      ${video ? `<div class="call-media">
        <div class="call-video local"><video id="callLocalVideo" autoplay muted playsinline></video><span>${S.cameraOff ? 'Camera off' : 'You'}</span></div>
        ${remoteVideos}
      </div>` : ''}
      <h2>${esc(S.call.title || 'Call in progress')}</h2>
      <p>${connected ? `${connected} connected` : 'Connecting…'} · ${people.length} in the room · ${S.muted ? 'Muted' : 'Mic live'}${video ? ` · ${S.cameraOff ? 'Camera off' : 'Camera on'}` : ''}</p>
      <div class="call-people">${people.map((person) => `<span class="call-person"><span class="avatar"><img src="${esc(person.photo || avatarOf({}, person.name))}" alt=""></span>${esc(person.name)}</span>`).join('')}</div>
      <div class="call-controls">
        ${cameraButton}
        <button class="call-btn ${S.muted ? 'active' : ''}" data-call-ctl="mute" title="${S.muted ? 'Unmute' : 'Mute'}">${icon(S.muted ? 'mic-off' : 'mic')}</button>
        <button class="call-btn" data-call-ctl="add" title="Add people">${icon('user-plus')}</button>
        <button class="call-btn" data-call-ctl="game" title="Play a game">${icon('gamepad-2')}</button>
        <button class="call-btn hangup" data-call-ctl="hangup" title="Leave">${icon('phone-off')}</button>
      </div></div>`;
    const local = $('#callLocalVideo', stage);
    if (local) { local.srcObject = S.localStream; local.play?.()?.catch?.(() => {}); }
    stage.querySelectorAll('[data-call-remote]').forEach((element) => {
      element.srcObject = S.remoteStreams.get(element.dataset.callRemote) || null;
      element.play?.()?.catch?.(() => {});
    });
    refreshIcons(stage);
    stage.querySelector('[data-call-ctl="camera"]')?.addEventListener('click', () => toggleCamera());
    stage.querySelector('[data-call-ctl="mute"]')?.addEventListener('click', () => toggleMute());
    stage.querySelector('[data-call-ctl="add"]')?.addEventListener('click', addCallPeople);
    stage.querySelector('[data-call-ctl="game"]')?.addEventListener('click', () => { window.FlashRoutes?.go?.('games'); window.FlashUI?.toast?.('Game time', 'Your call stays live in the island.', 'info'); });
    stage.querySelector('[data-call-ctl="hangup"]')?.addEventListener('click', () => leaveCall());
  }

  function islandCall() {
    if (!S.call) return;
    window.FlashIsland?.activeCall({
      id: S.call.id,
      startedAt: S.call.startedAt || S.call.at || Date.now(),
      title: S.call.title || 'Call',
      subtitle: S.remoteStreams.size ? (S.call.kind === 'video' ? 'Video call' : 'Voice call') : 'Connecting…',
      people: callPeople(),
      muted: S.muted,
      video: S.call.kind === 'video',
      cameraOff: S.cameraOff,
      onToggleMute: () => toggleMute(),
      onToggleCamera: () => toggleCamera(),
      onAdd: () => addCallPeople(),
      onHangup: () => leaveCall()
    });
  }

  function toggleMute() {
    S.muted = !S.muted;
    S.localStream?.getAudioTracks().forEach((track) => { track.enabled = !S.muted; });
    renderCallStage();
    islandCall();
  }

  function toggleCamera() {
    if (!S.call || S.call.kind !== 'video') return;
    const tracks = S.localStream?.getVideoTracks() || [];
    if (!tracks.length) {
      window.FlashUI?.toast?.('Camera unavailable', 'No camera track is active on this call.', 'error');
      return;
    }
    S.cameraOff = !S.cameraOff;
    tracks.forEach((track) => { track.enabled = !S.cameraOff; });
    renderCallStage();
    islandCall();
  }

  async function startCall(kind = 'audio') {
    if (S.call) { window.FlashUI?.toast?.('Already in a call', 'Leave the current call before starting another.', 'info'); return; }
    kind = kind === 'video' ? 'video' : 'audio';
    const me = uidNow();
    const dbi = db();
    const thread = S.threads.find((entry) => entry.id === S.threadId);
    if (!me || !dbi || !thread) return;
    const targets = (thread.members || []).filter((uid) => uid !== me);
    if (!targets.length) { window.FlashUI?.toast?.('Nobody to call', 'Add a friend to this conversation first.', 'info'); return; }
    const id = `call_${me}_${Date.now().toString(36)}`;
    const meCard = identityCard();
    const call = {
      id, from: me, fromName: meCard.name, kind, threadId: thread.id,
      title: thread.kind === 'group' ? (thread.title || 'Group call') : `${nameOf(targets[0])}`,
      state: 'ringing', at: Date.now(), startedAt: Date.now(),
      participants: { [me]: { name: meCard.name, photo: meCard.photo, at: Date.now() } }
    };
    // Show the connecting call immediately so the prompt and PeerJS setup do
    // not look like a dead button. Ringing still waits until the socket is open.
    S.call = call;
    S.muted = false;
    S.cameraOff = false;
    S.leaving = false;
    renderCallStage();
    islandCall();
    refreshThreadPane();
    // Warm the PeerJS socket while the permission prompt is open. Ringing only
    // starts once the caller can actually receive the answer.
    const [stream, peer] = await Promise.all([localStream(kind === 'video'), waitForPeer()]);
    if (!S.call || S.call.id !== id) {
      stream?.getTracks().forEach((track) => track.stop());
      if (S.localStream === stream) S.localStream = null;
      return;
    }
    if (!stream) { endLocalCall(); return; }
    if (!peer) {
      endLocalCall();
      window.FlashUI?.toast?.('Call connection failed', 'Could not reach the call network. Check your connection and try again.', 'error');
      return;
    }
    renderCallStage();
    islandCall();
    try { await dbi.collection('fg_calls').doc(id).set(call); }
    catch (error) {
      endLocalCall();
      window.FlashUI?.toast?.('Call failed', 'Firestore refused the call record.', 'error');
      return;
    }
    if (!S.call || S.call.id !== id) {
      dbi.collection('fg_calls').doc(id).delete().catch(() => {});
      return;
    }
    targets.slice(0, MAX_CALL_PEOPLE - 1).forEach((uid) => {
      dbi.collection('fg_rings').doc(ringId(uid)).set({
        callId: id, from: me, fromName: meCard.name, fromPhoto: meCard.photo,
        threadId: thread.id, kind, title: call.title, at: Date.now(), state: 'ringing'
      }).catch(() => {});
    });
    watchCall(id);
    renderCallStage();
    islandCall();
    refreshThreadPane();
  }

  function watchCall(callId) {
    const dbi = db();
    if (!dbi || S.callWatch) { try { S.callWatch?.(); } catch {} }
    S.callWatch = dbi.collection('fg_calls').doc(callId).onSnapshot((snap) => {
      if (!snap.exists) { if (S.call?.id === callId) endLocalCall(); return; }
      const data = snap.data() || {};
      if (!S.call) return;
      S.call = { ...data, id: callId };
      if (!data.participants || !Object.keys(data.participants).length) { endLocalCall(); return; }
      renderCallStage();
      islandCall();
    }, () => {});
  }

  async function joinCall(callId) {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    const ref = dbi.collection('fg_calls').doc(callId);
    const snap = await ref.get().catch(() => null);
    if (!snap?.exists) { window.FlashUI?.toast?.('Call ended', 'That call is no longer available.', 'info'); return; }
    const data = snap.data() || {};
    const kind = data.kind === 'video' ? 'video' : 'audio';
    S.call = { ...data, id: callId };
    S.muted = false;
    S.cameraOff = false;
    S.leaving = false;
    // Clear the ring before painting, so the overlay switches straight from
    // the incoming face to the call faces.
    S.ringing = '';
    S.ringingData = null;
    watchCall(callId);
    renderCallStage();
    islandCall();
    dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {});
    const [stream, peer] = await Promise.all([localStream(kind === 'video'), waitForPeer()]);
    if (!S.call || S.call.id !== callId) {
      stream?.getTracks().forEach((track) => track.stop());
      if (S.localStream === stream) S.localStream = null;
      return;
    }
    if (!stream) { endLocalCall(); return; }
    if (!peer) {
      endLocalCall();
      window.FlashUI?.toast?.('Call connection failed', 'Could not reach the call network. Check your connection and try again.', 'error');
      return;
    }
    const existing = Object.entries(data.participants || {}).filter(([uid]) => uid !== me);
    // Merge a nested map. Writing the whole participants map would replace
    // everyone already in the room, and a dotted key would be stored literally.
    const meCard = identityCard();
    await ref.set({
      participants: { [me]: { name: meCard.name, photo: meCard.photo, at: Date.now() } },
      at: Date.now()
    }, { merge: true }).catch((error) => console.warn('Could not publish call participant', error?.code || error));
    if (!S.call || S.call.id !== callId) {
      // The user left while the participant write was in flight.
      try {
        const latest = await ref.get();
        const remove = window.firebase?.firestore?.FieldValue?.delete?.();
        if (latest.exists && remove) await ref.set({ participants: { [me]: remove } }, { merge: true });
      } catch {}
      return;
    }
    renderCallStage();
    islandCall();
    // The joiner dials everyone already in the room; they answer with the same
    // media kind, so a video call stays a video call on both sides.
    existing.forEach(([uid]) => {
      try {
        const call = peer.call(`flash-${uid}`, stream, { metadata: { callId, video: kind === 'video' } });
        if (call) attachCall(call);
      } catch (error) { console.warn('Dial failed', uid, error); }
    });
  }

  async function leaveCall() {
    if (S.leaving) return;
    S.leaving = true;
    const me = uidNow();
    const dbi = db();
    const call = S.call;
    // Cut local media first; Firestore cleanup must not keep the microphone on.
    endLocalCall();
    try {
      if (call?.id && dbi && me) {
        const ref = dbi.collection('fg_calls').doc(call.id);
        const snap = await ref.get();
        const data = snap.data() || {};
        const participants = { ...(data.participants || {}) };
        delete participants[me];
        await ref.set({ participants }, { merge: true });
        if (!Object.keys(participants).length) await ref.delete();
        if (call.from === me) {
          const thread = S.threads.find((entry) => entry.id === call.threadId);
          const targets = new Set([...(thread?.members || []), ...Object.keys(call.participants || {})]);
          targets.delete(me);
          targets.forEach((uid) => dbi.collection('fg_rings').doc(ringId(uid)).delete().catch(() => {}));
        }
      }
    } catch {}
    S.leaving = false;
  }

  function endLocalCall() {
    // Clear the call before closing peer connections: the close handler must
    // not try to leave a call that is already being torn down.
    S.call = null;
    S.muted = false;
    S.cameraOff = false;
    try { S.callWatch?.(); } catch {}
    S.callWatch = null;
    [...S.calls.keys()].forEach((peerId) => detachCall(peerId));
    S.remoteStreams.clear();
    S.localStream?.getTracks().forEach((track) => track.stop());
    S.localStream = null;
    window.FlashIsland?.endCall();
    renderCallStage();
    refreshThreadPane();
  }

  async function addCallPeople() {
    const call = S.call;
    const dbi = db();
    if (!call || !dbi) return;
    const inCall = new Set(Object.keys(call.participants || {}));
    const candidates = S.friends.filter((friend) => !inCall.has(friend.uid));
    if (!candidates.length) { window.FlashUI?.toast?.('No one to add', 'All of your friends are already here.', 'info'); return; }
    const picked = await pickFriends(candidates, 'Add to call');
    const me = uidNow();
    for (const uid of picked) {
      try {
        await dbi.collection('fg_calls').doc(call.id).set({
          participants: { [uid]: { name: nameOf(uid), photo: photoOf(uid), invitedBy: me, at: Date.now() } }
        }, { merge: true }).catch(() => {});
        await dbi.collection('fg_rings').doc(ringId(uid)).set({
          callId: call.id, from: me, fromName: identityCard().name, fromPhoto: identityCard().photo,
          threadId: call.threadId, kind: call.kind, title: call.title || 'Group call', at: Date.now(), state: 'ringing'
        });
      } catch (error) { console.warn('Invite failed', error?.code || error); }
    }
  }

  function notifyMissedCall(ring = {}) {
    if (!ring?.from) return;
    const caller = ring.fromName || nameOf(ring.from);
    window.FlashIsland?.notify({
      id: `missed-${ring.callId || ring.at || Date.now()}`,
      title: 'Missed call',
      text: `${caller} · ${ring.kind === 'video' ? 'video call' : 'voice call'}`,
      avatar: ring.fromPhoto || photoOf(ring.from) || '',
      icon: 'phone-missed',
      tone: 'bad',
      timeout: 9000,
      actions: [{ label: 'Call back', icon: 'phone', onClick: () => {
        const thread = S.threads.find((entry) => entry.id === ring.threadId);
        if (thread) { openThread(thread); startCall(ring.kind || 'audio'); }
        else window.FlashRoutes?.go?.('social');
      } }]
    });
  }

  function watchRings() {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    if (S.ringUnsub) { try { S.ringUnsub(); } catch {} }
    S.ringUnsub = dbi.collection('fg_rings').doc(ringId(me)).onSnapshot(async (snap) => {
      if (!snap.exists) {
        const previous = S.ringingData;
        S.ringingData = null;
        if (S.ringing && previous?.callId === S.ringing) {
          S.ringing = '';
          notifyMissedCall(previous);
        }
        announceCallState();
        return;
      }
      const ring = snap.data() || {};
      if (!ring.callId || ring.state !== 'ringing') {
        if (S.ringing && S.ringing === ring.callId) {
          S.ringing = '';
          S.ringingData = null;
          announceCallState();
        }
        return;
      }
      if (Date.now() - ms(ring.at) > CALL_STALE) {
        dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {});
        S.ringing = '';
        S.ringingData = null;
        announceCallState();
        notifyMissedCall(ring);
        return;
      }
      if (S.call || S.ringing === ring.callId) return;
      S.ringing = ring.callId;
      S.ringingData = ring;
      announceCallState();
      const callSnap = await dbi.collection('fg_calls').doc(ring.callId).get().catch(() => null);
      if (callSnap && !callSnap.exists) {
        dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {});
        S.ringing = '';
        S.ringingData = null;
        announceCallState();
        notifyMissedCall(ring);
        return;
      }
      const call = callSnap?.exists ? callSnap.data() : null;
      window.FlashIsland?.incomingCall({
        id: ring.callId,
        from: { name: ring.fromName || nameOf(ring.from), photo: ring.fromPhoto || photoOf(ring.from) },
        kind: ring.kind,
        onAccept: () => {
          S.ringing = '';
          S.ringingData = null;
          announceCallState();
          dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {});
          window.FlashIsland?.endCall();
          joinCall(ring.callId);
        },
        onDecline: () => {
          S.ringing = '';
          S.ringingData = null;
          announceCallState();
          dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {});
          if (call?.from) dbi.collection('fg_calls').doc(ring.callId).set({ declined: { [me]: Date.now() } }, { merge: true }).catch(() => {});
        }
      });
    }, () => {});
  }

  /* ───────────────────────── mod mail ───────────────────────── */

  function watchRecentMessages(ref, onRows, label) {
    let query;
    try {
      // Some older cached shells exposed a collection without orderBy. Read
      // the collection and keep the last 80 rows; limit(80) would return the
      // oldest page instead of the latest one.
      query = typeof ref.orderBy === 'function' ? ref.orderBy('at', 'asc').limitToLast(80) : ref;
    } catch (error) {
      console.warn(label, error?.code || error);
      return () => {};
    }
    return query.onSnapshot((snap) => {
      const rows = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) })).sort((a, b) => ms(a.at) - ms(b.at));
      onRows(rows.slice(-80));
    }, (error) => console.warn(label, error?.code || error));
  }

  async function openModmail(keepView = false) {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    S.tab = 'modmail';
    if (!keepView) S.viewing = 'modmail';
    const ref = dbi.collection('fg_modmail').doc(me);
    const snap = await ref.get().catch(() => null);
    if (!snap?.exists) {
      const meCard = identityCard();
      const fresh = { uid: me, name: meCard.name, photo: meCard.photo, at: Date.now(), lastAt: Date.now(), lastText: '', lastFrom: '', unreadForUser: 0, unreadForMods: 0 };
      S.modThread = fresh;
      try { await ref.set(fresh); } catch {}
    } else {
      S.modThread = snap.data() || {};
    }
    if (S.modUnsub) { try { S.modUnsub(); } catch {} }
    S.modUnsub = watchRecentMessages(ref.collection('messages'), (rows) => {
      S.modMessages = rows;
      paintModmail();
    }, 'Mod mail listener');
    paintModmail();
    paintRail();
  }

  async function sendModmail(text) {
    const body = clampText(text);
    const me = uidNow();
    const dbi = db();
    if (!body || !me || !dbi) return false;
    const user = auth()?.currentUser;
    const ref = dbi.collection('fg_modmail').doc(me);
    const now = Date.now();
    const meCard = identityCard();
    const summary = {
      uid: me,
      name: meCard.name,
      photo: meCard.photo,
      lastText: body.slice(0, 120), lastAt: now, lastFrom: me,
      unreadForMods: (S.modThread?.unreadForMods || 0) + 1, at: now
    };
    try {
      // Save the message first. If this fails, the thread header must stay
      // untouched so the inbox never advertises a reply that isn't there.
      await ref.collection('messages').add({ from: me, role: 'user', text: body, at: now });
    } catch (error) {
      console.warn('Mod mail write failed', error?.code || error);
      window.FlashUI?.toast?.('Message not sent', error?.code === 'permission-denied' ? 'The staff inbox refused the write. Check the fg_modmail rules.' : 'Firestore refused the write. Try again.', 'error');
      return false;
    }
    await ref.set(summary, { merge: true }).catch((error) => console.warn('Mod mail header write blocked', error?.code || error));
    S.modThread = { ...(S.modThread || {}), ...summary };
    return true;
  }

  async function loadModInbox() {
    const dbi = db();
    if (!dbi || !S.admin) return;
    const col = dbi.collection('fg_modmail');
    try {
      // A few older cached shells exposed a collection without orderBy. Use
      // it when present, but fall back to a plain read and sort in memory so
      // the staff inbox never disappears because of the query shape.
      const snap = typeof col.orderBy === 'function'
        ? await col.orderBy('lastAt', 'desc').limit(40).get()
        : await col.get();
      S.modThreads = snap.docs
        .map((doc) => ({ id: doc.id, ...(doc.data() || {}) }))
        .sort((a, b) => ms(b.lastAt) - ms(a.lastAt))
        .slice(0, 40);
      paintModmail();
    } catch (error) {
      try {
        const snap = await col.get();
        S.modThreads = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) })).sort((a, b) => ms(b.lastAt) - ms(a.lastAt)).slice(0, 40);
        paintModmail();
      } catch (fallbackError) { console.warn('Mod inbox failed', error?.code || fallbackError?.code || error); }
    }
  }

  async function openModThread(uid) {
    const dbi = db();
    if (!dbi || !S.admin) return;
    const known = modmailThreadFor(uid);
    S.modNew = false;
    S.viewing = 'inbox';
    S.modOpen = uid;
    S.modThread = { ...known, id: uid, uid: known.uid || uid, name: known.name || nameOf(uid), photo: known.photo || photoOf(uid) };
    if (S.modAdminUnsub) { try { S.modAdminUnsub(); } catch {} }
    const ref = dbi.collection('fg_modmail').doc(uid);
    S.modAdminUnsub = watchRecentMessages(ref.collection('messages'), (rows) => {
      S.modInboxMessages = rows;
      paintModmail();
    }, 'Mod inbox listener');
    paintModmail();
  }

  async function sendModReply(text) {
    const body = clampText(text);
    const me = uidNow();
    const dbi = db();
    if (!body || !me || !dbi || !S.modOpen || !S.admin) return false;
    const ref = dbi.collection('fg_modmail').doc(S.modOpen);
    const now = Date.now();
    try {
      // Message first: a failed reply must not move the thread header.
      await ref.collection('messages').add({ from: me, role: 'mod', text: body, at: now });
    } catch (error) {
      console.warn('Mod reply write failed', error?.code || error);
      window.FlashUI?.toast?.('Reply not sent', error?.code === 'permission-denied' ? 'The staff inbox refused the write. Check the fg_modmail rules.' : 'Firestore refused the write. Try again.', 'error');
      return false;
    }
    await ref.set({ lastText: body.slice(0, 120), lastAt: now, lastFrom: me, unreadForUser: 1, unreadForMods: 0 }, { merge: true }).catch((error) => console.warn('Mod reply header write blocked', error?.code || error));
    return true;
  }

  const MOD_NOTIFIED_KEY = 'flashgames.modmail.notified.v1';
  function watchModmail() {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    pushUnsub(dbi.collection('fg_modmail').doc(me).onSnapshot((snap) => {
      if (!snap.exists) return;
      const data = snap.data() || {};
      if (data.lastFrom && data.lastFrom !== me && ms(data.lastAt) > 0) {
        const at = ms(data.lastAt);
        let already = 0;
        try { already = Number(localStorage.getItem(MOD_NOTIFIED_KEY) || 0); } catch {}
        if (already >= at) return;
        try { localStorage.setItem(MOD_NOTIFIED_KEY, String(at)); } catch {}
        window.FlashIsland?.notify({
          id: `modmail-${data.lastAt}`,
          title: 'Mod mail',
          text: data.lastText || 'A moderator replied',
          icon: 'shield',
          size: 'large',
          timeout: 9000,
          actions: [{ label: 'Open', icon: 'arrow-up-right', onClick: () => { window.FlashRoutes?.go?.('social'); setTab('modmail'); } }]
        });
      }
    }, () => {}));
  }

  function openModmailModal(onClose) {
    const user = auth()?.currentUser;
    if (!user) {
      window.FlashUI?.toast?.('Sign in to message the moderators', 'Open Profile and sign in first.', 'info');
      document.getElementById('openProfile')?.click();
      return;
    }
    const dbi = db();
    if (!dbi) {
      window.FlashUI?.toast?.('Mod mail unavailable', 'The account service is not connected right now.', 'error');
      return;
    }
    document.getElementById('modmailBackdrop')?.remove();
    const meCard = identityCard();
    const name = meCard.name;
    const photo = meCard.photo;
    const wrap = document.createElement('div');
    wrap.id = 'modmailBackdrop';
    wrap.className = 'modal-backdrop modmail-backdrop';
    wrap.innerHTML = `<section class="modal-card modmail-sheet" role="dialog" aria-modal="true" aria-labelledby="modmailTitle">
      <div class="panel-head"><div><span class="eyebrow">Private staff line</span><h2 id="modmailTitle">Message the moderators</h2><p class="panel-note">Any moderator can read and reply. This stays available while an account is restricted.</p></div><button class="icon-btn" type="button" data-modmail-close aria-label="Close mod mail">${icon('x')}</button></div>
      <div class="modmail-person"><span class="avatar">${photo ? `<img src="${esc(photo)}" alt="">` : esc(initial(name))}</span><span><strong>${esc(name)}</strong><small>Only you and the moderation team</small></span><span class="modmail-lock">${icon('shield-check')} Staff-read</span></div>
      <div class="mod-thread modmail-modal-thread" id="modmailModalThread" aria-live="polite"></div>
      <form class="modmail-composer" id="modmailModalForm"><textarea id="modmailModalInput" rows="3" maxlength="1200" placeholder="Write to the moderators — reports, appeals, account questions…" required></textarea><button class="btn primary" id="modmailModalSend" type="submit">${icon('send')} Send</button></form>
    </section>`;
    document.body.appendChild(wrap);
    refreshIcons(wrap);
    const thread = $('#modmailModalThread', wrap);
    const form = $('#modmailModalForm', wrap);
    const input = $('#modmailModalInput', wrap);
    const send = $('#modmailModalSend', wrap);
    let unsub = null;
    let closed = false;

    const paint = (messages = []) => {
      if (closed || !thread) return;
      thread.innerHTML = messages.length ? messages.map((message) => {
        const mine = message.from === user.uid;
        const mod = message.role === 'mod';
        return modmailMessageHTML(message, { mine, mod, label: mod ? 'Moderator' : mine ? 'You' : 'Moderator' });
      }).join('') : `<div class="social-empty">${icon('shield')}<div><strong>No messages yet.</strong><br>Say what happened and a moderator will reply here.</div></div>`;
      thread.scrollTop = thread.scrollHeight;
    };
    const close = () => {
      if (closed) return;
      closed = true;
      try { unsub?.(); } catch {}
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      try { onClose?.(); } catch {}
    };
    const onKey = (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } };
    document.addEventListener('keydown', onKey, true);
    wrap.addEventListener('click', (event) => {
      if (event.target === wrap || event.target.closest('[data-modmail-close]')) close();
    });
    const ref = dbi.collection('fg_modmail').doc(user.uid);
    (async () => {
      const snap = await ref.get().catch(() => null);
      if (!snap?.exists) {
        await ref.set({ uid: user.uid, name, photo, at: Date.now(), lastAt: Date.now(), lastText: '', lastFrom: '', unreadForUser: 0, unreadForMods: 0 }).catch(() => {});
      }
      if (closed) return;
      unsub = watchRecentMessages(ref.collection('messages'), (rows) => paint(rows), 'Mod mail modal listener');
    })();
    paint([]);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const body = clampText(input.value);
      if (!body) return;
      send.disabled = true;
      const ok = await sendModmail(body);
      if (ok) {
        input.value = '';
        window.FlashUI?.toast?.('Message sent', 'A moderator will see it in the staff inbox.', 'success');
      }
      send.disabled = false;
      if (!closed) input.focus({ preventScroll: true });
    });
    requestAnimationFrame(() => input.focus({ preventScroll: true }));
  }

  /* ───────────────────────── retention ───────────────────────── */

  function digestLine(message) {
    const who = message.from === uidNow() ? 'You' : nameOf(message.from);
    return `${who}: ${String(message.text || '').slice(0, 200)}`;
  }

  async function compactThread(thread) {
    const dbi = db();
    if (!dbi) return 0;
    const cutoff = Date.now() - KEEP_DAYS * DAY;
    let removed = 0;
    for (let pass = 0; pass < 3; pass++) {
      const snap = await dbi.collection('fg_threads').doc(thread.id).collection('messages')
        .orderBy('at', 'asc').limit(120).get().catch(() => null);
      if (!snap) break;
      const old = snap.docs.filter((doc) => ms(doc.data()?.at) > 0 && ms(doc.data()?.at) < cutoff);
      if (!old.length) break;
      const lines = old.map((doc) => digestLine(doc.data() || {})).filter(Boolean);
      const digestRef = dbi.collection('fg_digests').doc(thread.id);
      const current = await digestRef.get().catch(() => null);
      const previous = current?.exists ? String(current.data()?.text || '') : '';
      const text = [previous, ...lines].filter(Boolean).join('\n').slice(-12000);
      const batch = dbi.batch();
      batch.set(digestRef, { threadId: thread.id, text, count: (current?.data()?.count || 0) + old.length, at: Date.now() }, { merge: true });
      old.forEach((doc) => batch.delete(doc.ref));
      try { await batch.commit(); removed += old.length; } catch (error) { console.warn('Compaction blocked', error?.code || error); break; }
    }
    // Media: attachments older than a week lose their payload, text stays.
    const mediaCutoff = Date.now() - MEDIA_DAYS * DAY;
    const recent = await dbi.collection('fg_threads').doc(thread.id).collection('messages')
      .orderBy('at', 'desc').limit(60).get().catch(() => null);
    if (recent) {
      const stale = recent.docs.filter((doc) => doc.data()?.media && ms(doc.data()?.at) < mediaCutoff);
      for (const doc of stale) {
        try { await doc.ref.set({ media: null, mediaRemovedAt: Date.now() }, { merge: true }); } catch {}
      }
    }
    return removed;
  }

  async function runRetention() {
    if (!S.threads.length) return;
    const stamp = Number(localStorage.getItem('flashgames.social.compact') || 0);
    if (Date.now() - stamp < 6 * 3600000) return;
    localStorage.setItem('flashgames.social.compact', String(Date.now()));
    let total = 0;
    for (const thread of S.threads.slice(0, 12)) total += await compactThread(thread);
    if (total) console.info(`[Flash Social] compacted ${total} messages into digests`);
  }

  /* ───────────────────────── rendering ───────────────────────── */

  function paintRail() {
    const rail = $('#socialList');
    if (!rail) return;
    let html;
    if (S.tab === 'messages') {
      html = S.threads.length
        ? S.threads.map((thread) => {
          const unread = ms(thread.seen?.[uidNow()]) < ms(thread.lastAt) && thread.lastFrom !== uidNow();
          return `<button class="social-row ${thread.id === S.threadId ? 'active' : ''}" data-thread="${esc(thread.id)}">
            <span class="avatar"><img src="${esc(threadAvatar(thread))}" alt=""></span>
            <span class="social-row-copy"><strong>${esc(threadTitle(thread))}</strong><span>${esc(thread.lastText || 'No messages yet')}</span></span>
            ${unread ? '<span class="social-unread">•</span>' : `<time>${esc(timeShort(thread.lastAt))}</time>`}
          </button>`;
        }).join('')
        : `<div class="social-empty">${icon('messages-square')}<div>No conversations yet.<br>Open Friends to start one.</div></div>`;
    } else if (S.tab === 'friends') {
      const pending = S.requests.length + S.friends.length;
      html = `<div class="social-row" style="cursor:default"><span class="social-row-copy"><strong>${S.friends.length} friends</strong><span>${S.requests.length ? `${S.requests.length} requests waiting` : 'All caught up'}</span></span></div>`;
      if (!pending) html += `<div class="social-empty">${icon('users')}<div>Find people by handle above.</div></div>`;
    } else {
      html = `<div class="social-row" style="cursor:default"><span class="social-row-copy"><strong>Moderators</strong><span>Private, staff-read inbox</span></span></div>`;
    }
    if (S.railHtml === html) return;
    S.railHtml = html;
    rail.innerHTML = html;
    refreshIcons(rail);
  }

  function paintThread() {
    const main = pane('messages') || $('#socialMain');
    if (!main) return;
    const thread = S.threads.find((entry) => entry.id === S.threadId);
    if (!thread) {
      main.innerHTML = `<div class="social-main-head"><strong>Messages</strong><span class="spacer"></span><button class="icon-btn" data-social-action="new-group" title="New group" aria-label="New group">${icon('users')}</button></div>
        <div class="social-body"><div class="social-empty">${icon('message-circle')}<div>Pick a conversation on the left, or start a group with friends.<br><button class="btn primary" type="button" data-social-action="new-group" style="margin-top:12px">${icon('users')} Start a group</button></div></div></div>`;
      bindMain(main);
      refreshIcons(main);
      S.paneDirty.delete('messages');
      return;
    }
    const people = (thread.members || []).filter((uid) => uid !== uidNow());
    const online = people.filter((uid) => Date.now() - ms(S.presence.get(uid)?.at) < 120000).length;
    S.messagesHtml = '';
    main.innerHTML = `<div class="social-main-head">
      <span class="avatar"><img src="${esc(threadAvatar(thread))}" alt=""></span>
      <div><strong>${esc(threadTitle(thread))}</strong><br><span>${thread.kind === 'group' ? `${people.length + 1} members` : online ? 'Online' : 'Offline'}</span></div>
      <span class="spacer"></span>
      <button class="icon-btn" data-call-start="audio" title="Voice call" aria-label="Voice call">${icon('phone')}</button>
      <button class="icon-btn" data-call-start="video" title="Video call" aria-label="Video call">${icon('video')}</button>
      <button class="icon-btn" data-social-action="new-group" title="New group" aria-label="New group">${icon('users')}</button>
    </div>
    <div id="socialCallStage" hidden></div>
    <div class="social-body" id="socialMessages"></div>
    <div class="social-composer">
      <textarea id="socialComposer" rows="1" placeholder="Message ${esc(threadTitle(thread))}" maxlength="1200"></textarea>
      <button class="icon-btn solid" id="socialSend" aria-label="Send">${icon('arrow-up')}</button>
    </div>`;
    bindMain(main);
    paintMessages();
    renderCallStage();
    refreshIcons(main);
    S.paneDirty.delete('messages');
    const composer = $('#socialComposer');
    if (composer) {
      composer.value = S.composerDraft || '';
      const size = () => { composer.style.height = '38px'; composer.style.height = `${Math.min(140, composer.scrollHeight)}px`; };
      composer.addEventListener('input', () => { S.composerDraft = composer.value; size(); });
      composer.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submitComposer(); }
      });
      size();
      composer.focus({ preventScroll: true });
    }
    $('#socialSend')?.addEventListener('click', submitComposer);
  }

  async function submitComposer() {
    const composer = $('#socialComposer');
    if (!composer) return;
    const text = composer.value;
    if (!clampText(text)) return;
    composer.value = '';
    composer.style.height = '38px';
    S.composerDraft = '';
    await sendMessage(text);
  }

  function paintMessages() {
    const box = $('#socialMessages');
    if (!box) return;
    const me = uidNow();
    const thread = S.threads.find((entry) => entry.id === S.threadId);
    const digest = S.digest?.text ? `<div class="msg-event">Older messages archived · ${esc(String(S.digest.count || '') )} folded</div>` : '';
    const rows = S.messages.map((message) => {
      if (message.kind === 'call') return `<div class="msg-event">${esc(message.text || 'Call')}</div>`;
      const mine = message.from === me;
      const author = message.fromName || threadPerson(thread, message.from).name || nameOf(message.from);
      return `<div class="msg ${mine ? 'mine' : 'them'}">
        ${mine ? '' : `<span class="msg-author">${esc(author)}</span>`}
        <div class="msg-text">${esc(message.text || '')}</div>
        <time>${esc(stamp(message.at))}</time>
      </div>`;
    }).join('');
    const html = digest + rows || `<div class="social-empty">${icon('message-circle')}<div>Say hello. Messages here stay private to the thread.</div></div>`;
    if (S.messagesHtml === html) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 56;
    S.messagesHtml = html;
    box.innerHTML = html;
    refreshIcons(box);
    if (nearBottom || !box.scrollTop) box.scrollTop = box.scrollHeight;
  }

  function paintFriends() {
    const main = pane('friends');
    if (!main) return;
    const me = uidNow();
    const rows = (list, kind) => list.map((entry) => {
      const uid = entry.uid || entry.from;
      const online = Date.now() - ms(S.presence.get(uid)?.at) < 120000;
      const label = (kind === 'request' && entry.fromName) || nameOf(uid);
      const handle = memberCard(uid).handle;
      return `<div class="friend-card">
        <span class="avatar"><img src="${esc((kind === 'request' && entry.fromPhoto) || avatarOf({ photo: memberCard(uid).photo }, label))}" alt=""></span>
        <span class="friend-card-copy"><strong>${esc(label)}</strong><span>${handle ? `@${esc(handle)} · ` : ''}${online ? 'online' : 'offline'}</span></span>
        <span class="friend-actions">${kind === 'request'
          ? `<button class="btn primary" data-accept="${esc(entry.id)}">Accept</button><button class="btn" data-decline="${esc(entry.id)}">Ignore</button>`
          : kind === 'out'
            ? `<span class="social-note">Requested</span>`
            : `<button class="btn" data-dm="${esc(uid)}">Message</button><button class="btn" data-call-dm="${esc(uid)}">Call</button>`}</span>
      </div>`;
    }).join('');
    const results = S.searchResults.map((profile) => {
      const label = profile.name || profile.displayName || profile.username || profile.handle || 'Member';
      return `<div class="friend-card">
        <span class="avatar"><img src="${esc(avatarOf(profile, label))}" alt=""></span>
        <span class="friend-card-copy"><strong>${esc(label)}</strong><span>@${esc(profile.handle || '')}</span></span>
        <span class="friend-actions">${
          S.friends.some((friend) => friend.uid === profile.uid)
            ? '<span class="social-note">Friends</span>'
            : S.requestsOut.some((request) => request.to === profile.uid)
              ? '<span class="social-note">Requested</span>'
              : `<button class="btn primary" data-add-friend="${esc(profile.uid)}">Add friend</button>`
        }</span></div>`;
    }).join('');
    main.innerHTML = `<div class="social-main-head"><strong>Friends</strong><span class="spacer"></span><span class="social-note">${S.friends.length} connected</span></div>
      <div class="social-side">
        <div class="social-panel">
          <form class="social-search" id="friendSearchForm"><input id="friendSearch" placeholder="Find someone by @handle" autocomplete="off" spellcheck="false" maxlength="20"><button class="btn" type="submit">Search</button></form>
          ${results ? `<div class="social-note">Search result</div>${results}` : ''}
          ${S.requests.length ? `<div class="social-note">Requests</div>${rows(S.requests, 'request')}` : ''}
          ${S.requestsOut.length ? `<div class="social-note">Sent</div>${rows(S.requestsOut, 'out')}` : ''}
          <div class="social-note">Friends</div>
          ${S.friends.length ? rows(S.friends, 'friend') : `<div class="friend-card"><span class="friend-card-copy"><strong>No friends yet</strong><span>Search a handle to send your first request.</span></span></div>`}
        </div>
      </div>`;
    refreshIcons(main);
    $('#friendSearchForm')?.addEventListener('submit', (event) => { event.preventDefault(); searchMembers($('#friendSearch').value); });
    $$('[data-accept]', main).forEach((button) => button.addEventListener('click', () => {
      const request = S.requests.find((entry) => entry.id === button.dataset.accept);
      if (request) acceptRequest(request);
    }));
    $$('[data-decline]', main).forEach((button) => button.addEventListener('click', () => {
      const request = S.requests.find((entry) => entry.id === button.dataset.decline);
      if (request) declineRequest(request);
    }));
    $$('[data-dm]', main).forEach((button) => button.addEventListener('click', () => openDm(button.dataset.dm)));
    $$('[data-call-dm]', main).forEach((button) => button.addEventListener('click', async () => {
      const thread = await ensureDm(button.dataset.callDm);
      if (!thread) return;
      if (!S.threads.some((entry) => entry.id === thread.id)) S.threads.push(thread);
      S.threadId = thread.id;
      startCall('audio');
    }));
    $$('[data-add-friend]', main).forEach((button) => button.addEventListener('click', () => sendFriendRequest(button.dataset.addFriend)));
    S.paneDirty.delete('friends');
  }

  function bindModComposer(main, sendFn) {
    const input = $('#modComposer', main);
    const button = $('#modSend', main);
    if (!input || !button) return;
    let busy = false;
    const send = async () => {
      const text = clampText(input.value);
      if (!text || busy) return;
      busy = true;
      button.disabled = true;
      const ok = await sendFn(text);
      if (ok) input.value = '';
      busy = false;
      button.disabled = false;
      if (!ok) input.focus({ preventScroll: true });
    };
    button.addEventListener('click', send);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); }
    });
  }

  function modmailMessageHTML(message, { mine = false, mod = false, label = 'Moderator' } = {}) {
    const subject = String(message?.subject || message?.title || '').trim();
    const text = String(message?.text || message?.body || message?.message || message?.content || '').trim();
    const classes = mod ? ' mod' : mine ? ' mine' : '';
    return `<div class="mod-bubble${classes}">
      ${subject ? `<strong class="modmail-subject">${esc(subject)}</strong>` : ''}
      ${text ? `<p class="modmail-text">${esc(text)}</p>` : ''}
      <span class="modmail-stamp">${esc(label)}${message?.at ? ` · ${esc(stamp(message.at))}` : ''}</span>
    </div>`;
  }

  function modmailThreadFor(uid) {
    const key = String(uid || '');
    const found = S.modThreads.find((thread) => String(thread.id) === key);
    if (found) return found;
    if (String(S.modThread?.id || '') === key) return S.modThread;
    return { id: key, uid: key, name: nameOf(key), photo: photoOf(key) };
  }

  function modmailMemberName(member) {
    return String(member?.displayName || member?.username || member?.name || member?.email || member?.id || '').trim();
  }

  function setModmailFocus(on) {
    const app = $('#socialView .social-app');
    if (app) app.classList.toggle('modmail-focus', !!on);
  }

  function paintNewModThread(main) {
    const me = uidNow(), seen = new Set();
    const people = S.modMembers.map((member) => {
      const uid = String(member?.uid || member?.id || '');
      if (!uid || uid === me || seen.has(uid)) return null;
      seen.add(uid);
      const name = modmailMemberName(member) || nameOf(uid) || uid;
      const email = String(member?.email || '').trim();
      return {
        uid, name, email,
        photo: member?.pfp || member?.photoURL || member?.photo || member?.avatar || '',
        search: `${name} ${email} ${uid}`.toLowerCase()
      };
    }).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
    main.innerHTML = `<div class="modmail-new">
      <div class="social-main-head modmail-thread-head">
        <button class="modmail-back" type="button" data-social-action="inbox">${icon('arrow-left')} Inbox</button>
        <strong>New thread</strong><span class="spacer"></span><span class="social-note">Moderator-started</span>
      </div>
      <div class="social-side"><div class="social-panel">
        <p class="social-note">Start a private thread with any member. They will see it in their Mod mail.</p>
        <div class="social-search"><input id="modmailMemberSearch" type="search" autocomplete="off" spellcheck="false" placeholder="Search members by name, handle, or email"></div>
        <div class="modmail-member-list" data-modmail-members>${people.length ? people.map((person) => `<button class="modmail-member" type="button" data-modmail-start="${esc(person.uid)}" data-modmail-search="${esc(person.search)}">
          <span class="avatar"><img src="${esc(avatarOf({ photo: person.photo }, person.name))}" alt=""></span>
          <span class="modmail-member-copy"><strong>${esc(person.name)}</strong><small>${esc(person.email || person.uid)}</small></span>
          <span class="modmail-member-go">${icon('arrow-up-right')}</span>
        </button>`).join('') : `<div class="social-empty">${icon('users')}<div><strong>No members available</strong><br>The member index could not be loaded for a new thread.</div></div>`}</div>
      </div></div>
    </div>`;
    refreshIcons(main);
    const search = $('#modmailMemberSearch', main);
    search?.addEventListener('input', () => {
      const query = search.value.trim().toLowerCase();
      $$('[data-modmail-start]', main).forEach((button) => {
        button.hidden = !!query && !String(button.dataset.modmailSearch || '').includes(query);
      });
    });
    $$('[data-modmail-start]', main).forEach((button) => button.addEventListener('click', () => startModThread(button.dataset.modmailStart)));
    requestAnimationFrame(() => search?.focus({ preventScroll: true }));
  }

  function paintOpenModThread(main) {
    const thread = modmailThreadFor(S.modOpen);
    const uid = String(thread.uid || S.modOpen || '');
    const name = thread.name || nameOf(uid) || uid;
    const photo = thread.photo || photoOf(uid);
    main.innerHTML = `<div class="modmail-thread-page">
      <div class="social-main-head modmail-thread-head">
        <button class="modmail-back" type="button" data-social-action="inbox">${icon('arrow-left')} Inbox</button>
        <span class="avatar"><img src="${esc(avatarOf({ photo }, name))}" alt=""></span>
        <span class="modmail-thread-person"><strong>${esc(name)}</strong><small>Private Mod mail thread</small></span>
        <span class="spacer"></span><span class="social-note">Staff only</span>
      </div>
      <div class="mod-thread modmail-thread-body" aria-live="polite">${S.modInboxMessages.length ? S.modInboxMessages.map((message) => {
        const fromMod = message.role === 'mod';
        return modmailMessageHTML(message, { mod: fromMod, mine: !fromMod, label: fromMod ? 'Moderator' : 'Member' });
      }).join('') : `<div class="social-empty">${icon('messages-square')}<div>No messages yet. Say what the member needs to know.</div></div>`}</div>
      <div class="social-composer modmail-thread-composer"><textarea id="modComposer" rows="1" maxlength="1200" placeholder="Reply to ${esc(name)}"></textarea><button class="icon-btn solid" id="modSend" aria-label="Send reply">${icon('arrow-up')}</button></div>
    </div>`;
    refreshIcons(main);
    bindModComposer(main, sendModReply);
  }

  async function openNewModThread() {
    if (!S.admin) return;
    S.modNew = true;
    S.modOpen = '';
    S.modInboxMessages = [];
    if (S.modAdminUnsub) { try { S.modAdminUnsub(); } catch {} S.modAdminUnsub = null; }
    if (!S.modMembers.length) {
      try { S.modMembers = await window.FlashAdmin?.loadUsers?.() || []; }
      catch { S.modMembers = []; }
    }
    paintModmail();
  }

  async function startModThread(uid) {
    const dbi = db();
    if (!dbi || !uid || !S.admin) return;
    const member = S.modMembers.find((entry) => String(entry.uid || entry.id) === String(uid)) || {};
    const name = modmailMemberName(member) || nameOf(uid) || uid;
    const photo = member.pfp || member.photoURL || member.photo || member.avatar || photoOf(uid) || '';
    const ref = dbi.collection('fg_modmail').doc(uid);
    const now = Date.now();
    try {
      const snap = await ref.get().catch(() => null);
      if (!snap?.exists) {
        await ref.set({ uid, name, photo, at: now, lastAt: now, lastText: '', lastFrom: '', unreadForUser: 0, unreadForMods: 0 });
      }
    } catch (error) {
      window.FlashUI?.toast?.('Thread not created', error?.code === 'permission-denied' ? 'The staff inbox refused the thread write.' : 'Firestore could not create this thread.', 'error');
      return;
    }
    S.modNew = false;
    S.modOpen = uid;
    S.modInboxMessages = [];
    S.viewing = 'inbox';
    S.tab = 'modmail';
    S.modThread = { ...modmailThreadFor(uid), id: uid, uid, name, photo };
    openModThread(uid);
  }

  function paintModmail() {
    const main = pane('modmail') || $('#socialMain');
    if (!main) return;
    if (S.admin && S.viewing === 'inbox') {
      if (S.modNew) { setModmailFocus(true); paintNewModThread(main); S.paneDirty.delete('modmail'); return; }
      if (S.modOpen) { setModmailFocus(true); paintOpenModThread(main); S.paneDirty.delete('modmail'); return; }
      setModmailFocus(false);
      main.innerHTML = `<div class="modmail-inbox">
        <div class="social-main-head">
          <strong>Moderator inbox</strong><span class="spacer"></span><span class="social-note">${S.modThreads.length} threads</span>
          <button class="btn primary" type="button" data-social-action="new-modmail">${icon('plus')} New thread</button>
          <button class="btn" type="button" data-social-action="my-modmail">${icon('user-round')} My thread</button>
        </div>
        <div class="social-side"><div class="social-panel">
          ${S.modThreads.length ? S.modThreads.map((thread) => `<button class="social-row" data-mod-thread="${esc(thread.id)}">
            <span class="avatar"><img src="${esc(avatarOf({ photo: thread.photo || photoOf(thread.uid || thread.id) }, thread.name || nameOf(thread.uid || thread.id)))}" alt=""></span>
            <span class="social-row-copy"><strong>${esc(thread.name || nameOf(thread.uid || thread.id))}</strong><span>${esc(thread.lastText || 'No messages yet')}</span></span>
            ${thread.unreadForMods ? '<span class="social-unread">•</span>' : `<time>${esc(timeShort(thread.lastAt))}</time>`}
          </button>`).join('') : `<div class="social-empty">${icon('inbox')}<div>No mod mail yet.<br>Start a thread with any member.</div></div>`}
        </div></div>
      </div>`;
      refreshIcons(main);
      $$('[data-mod-thread]', main).forEach((button) => button.addEventListener('click', () => openModThread(button.dataset.modThread)));
      S.paneDirty.delete('modmail');
      return;
    }
    setModmailFocus(false);
    const me = uidNow();
    main.innerHTML = `<div class="social-main-head"><strong>Mod mail</strong><span class="spacer"></span>${S.admin ? `<button class="btn" data-social-action="inbox">${icon('inbox')} Inbox</button>` : '<span class="social-note">Private to you and the staff</span>'}</div>
      <div class="social-side"><div class="social-panel">
        <p class="social-note">This is a private line to the moderators. Reports, appeals and account questions all go here — no thread is ever deleted. Replies arrive in the island and in this thread.</p>
        <div class="mod-thread">${S.modMessages.length ? S.modMessages.map((message) => {
          const mine = message.from === me;
          const fromMod = message.role === 'mod';
          return modmailMessageHTML(message, { mine, mod: fromMod, label: fromMod ? 'Moderator' : mine ? 'You' : 'Moderator' });
        }).join('') : `<div class="social-empty">${icon('shield')}<div>No messages yet. Say what you need.</div></div>`}</div>
        <div class="social-composer"><textarea id="modComposer" rows="1" maxlength="1200" placeholder="Message the moderators"></textarea><button class="icon-btn solid" id="modSend">${icon('arrow-up')}</button></div>
      </div></div>`;
    refreshIcons(main);
    bindModComposer(main, sendModmail);
    S.paneDirty.delete('modmail');
  }

  function paintSocial(force = false) {
    paintRail();
    paintActivePane(force);
  }

  function bindMain(root = pane('messages') || $('#socialMain')) {
    const main = root;
    if (!main) return;
    $$('[data-call-start]', main).forEach((button) => button.addEventListener('click', () => startCall(button.dataset.callStart)));
  }

  async function pickFriends(candidates, title) {
    return new Promise((resolve) => {
      const opener = document.activeElement;
      const titleId = `pick-friends-title-${Date.now()}`;
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<section class="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="${esc(titleId)}">
        <div class="panel-head"><div><h2 id="${esc(titleId)}">${esc(title)}</h2><p class="panel-note">Pick the friends to add.</p></div><button class="icon-btn" data-pick-close aria-label="Close">${icon('x')}</button></div>
        <div style="display:flex;flex-direction:column;gap:8px">${candidates.map((friend) => `<label class="friend-card" style="cursor:pointer"><input type="checkbox" value="${esc(friend.uid)}"><span class="avatar"><img src="${esc(avatarOf(profileOf(friend.uid), nameOf(friend.uid)))}" alt=""></span><span class="friend-card-copy"><strong>${esc(nameOf(friend.uid))}</strong><span>@${esc(profileOf(friend.uid).handle || '')}</span></span></label>`).join('')}</div>
        <div class="dialog-actions"><button class="btn" data-pick-close>Cancel</button><button class="btn primary" data-pick-ok>Add</button></div>
      </section>`;
      document.body.appendChild(wrap);
      refreshIcons(wrap);
      let settled = false;
      let onKeyDown = null;
      const done = (value) => {
        if (settled) return;
        settled = true;
        if (onKeyDown) document.removeEventListener('keydown', onKeyDown, true);
        wrap.remove();
        try { opener?.focus?.({ preventScroll: true }); } catch {}
        resolve(value);
      };
      const focusables = () => $$('button, input, [href], select, textarea, [tabindex]:not([tabindex="-1"])', wrap)
        .filter((element) => !element.disabled && element.getClientRects().length);
      onKeyDown = (event) => {
        if (event.key === 'Escape') { event.preventDefault(); done([]); return; }
        if (event.key !== 'Tab') return;
        const items = focusables();
        if (!items.length) return;
        const first = items[0], last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      };
      document.addEventListener('keydown', onKeyDown, true);
      wrap.addEventListener('click', (event) => { if (event.target === wrap) done([]); });
      wrap.querySelectorAll('[data-pick-close]').forEach((button) => button.addEventListener('click', () => done([])));
      wrap.querySelector('[data-pick-ok]').addEventListener('click', () => done([...wrap.querySelectorAll('input:checked')].map((input) => input.value)));
      const focusFirst = () => {
        const first = wrap.querySelector('input[type="checkbox"]');
        (first || wrap.querySelector('[data-pick-close]') || wrap.querySelector('button'))?.focus({ preventScroll: true });
      };
      requestAnimationFrame(focusFirst);
      setTimeout(focusFirst, 0);
    });
  }

  async function newGroup() {
    if (S.groupBusy) return;
    const candidates = S.friends;
    if (!candidates.length) { window.FlashUI?.toast?.('No friends yet', 'Add friends before creating a group.', 'info'); return; }
    S.groupBusy = true;
    try {
      const picked = await pickFriends(candidates, 'New group');
      if (!picked.length) return;
      const me = uidNow();
      const dbi = db();
      if (!me || !dbi) return;
      const id = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      const title = picked.map((uid) => nameOf(uid)).join(', ').slice(0, 48) || 'Group';
      const names = { [me]: identityCard() };
      picked.forEach((uid) => {
        const card = memberCard(uid);
        names[uid] = { name: card.name || nameOf(uid), photo: card.photo || '', handle: card.handle || '', at: Date.now() };
      });
      const data = { id, kind: 'group', members: [me, ...picked], title, createdBy: me, names, at: Date.now(), lastAt: Date.now(), lastText: '', seen: {} };
      try {
        await dbi.collection('fg_threads').doc(id).set(data);
      } catch (error) {
        window.FlashUI?.toast?.('Group not created', 'Firestore refused the write.', 'error');
        return;
      }
      // The write succeeded. Keep a rendering problem from looking like a
      // failed create, which would invite a duplicate retry.
      try {
        // The threads listener can deliver the new document before set()
        // resolves. Reuse that row instead of pushing a duplicate.
        const existing = S.threads.find((entry) => entry.id === data.id);
        if (!existing) S.threads.push(data);
        openThread(existing || data);
        paintRail();
      } catch (error) { console.warn('Group created but could not open', error?.code || error); }
    } finally {
      S.groupBusy = false;
    }
  }

  function setTab(tab) {
    const next = ['messages', 'friends', 'modmail'].includes(tab) ? tab : 'messages';
    S.tab = next;
    $$('.social-tabs button').forEach((button) => button.classList.toggle('active', button.dataset.socialTab === next));
    showPane(paneName(next));
    paintRail();
    if (next === 'modmail') {
      if (!S.modBooted) {
        S.modBooted = true;
        if (S.admin && S.viewing !== 'modmail') S.viewing = 'inbox';
        paintModmail();
        if (S.admin) {
          loadModInbox();
          openModmail(S.viewing === 'modmail');
        } else {
          openModmail();
        }
      } else {
        paintActivePane();
      }
      return;
    }
    paintActivePane();
  }

  function buildShell() {
    const target = $('#socialView');
    if (!target) return;
    if (target.dataset.shell === '3' && target.querySelector('[data-social-pane]')) return;
    target.dataset.shell = '3';
    try { S.uiAbort?.abort(); } catch {}
    S.uiAbort = new AbortController();
    const uiOpts = { signal: S.uiAbort.signal };
    S.railHtml = '';
    S.messagesHtml = '';
    S.paneDirty = new Set(['messages', 'friends', 'modmail']);
    target.innerHTML = `<div class="social-app">
      <aside class="social-rail">
        <div class="social-rail-head"><strong>Social</strong><button class="icon-btn" data-social-action="refresh" aria-label="Refresh">${icon('refresh-cw')}</button></div>
        <div class="social-tabs" role="tablist">
          <button data-social-tab="messages" class="active">${icon('message-circle')} Messages</button>
          <button data-social-tab="friends">${icon('users')} Friends</button>
          <button data-social-tab="modmail">${icon('shield')} Mod mail</button>
        </div>
        <button class="social-new-group" type="button" data-social-action="new-group">${icon('users')} New group</button>
        <div class="social-list" id="socialList"></div>
      </aside>
      <section class="social-main" id="socialMain">
        <div class="social-pane" data-social-pane="messages"></div>
        <div class="social-pane" data-social-pane="friends" hidden></div>
        <div class="social-pane" data-social-pane="modmail" hidden></div>
      </section>
    </div>`;
    refreshIcons(target);
    $$('.social-tabs button', target).forEach((button) => button.addEventListener('click', () => setTab(button.dataset.socialTab)));
    target.querySelector('[data-social-action="refresh"]')?.addEventListener('click', () => { paintSocial(true); loadPresence().then(() => paintSocial(true)); });
    target.addEventListener('click', (event) => {
      const thread = event.target.closest('[data-thread]');
      if (thread) {
        const found = S.threads.find((entry) => entry.id === thread.dataset.thread);
        if (found) openThread(found);
        return;
      }
      const inbox = event.target.closest('[data-social-action="inbox"]');
      if (inbox) {
        S.viewing = 'inbox';
        S.tab = 'modmail';
        S.modNew = false;
        S.modOpen = '';
        S.modInboxMessages = [];
        if (S.modAdminUnsub) { try { S.modAdminUnsub(); } catch {} S.modAdminUnsub = null; }
        loadModInbox();
        paintModmail();
        return;
      }
      const newThread = event.target.closest('[data-social-action="new-modmail"]');
      if (newThread) { openNewModThread(); return; }
      const myThread = event.target.closest('[data-social-action="my-modmail"]');
      if (myThread) {
        S.viewing = 'modmail';
        S.tab = 'modmail';
        S.modNew = false;
        S.modOpen = '';
        S.modInboxMessages = [];
        if (S.modAdminUnsub) { try { S.modAdminUnsub(); } catch {} S.modAdminUnsub = null; }
        openModmail();
        return;
      }
      const group = event.target.closest('[data-social-action="new-group"]');
      if (group) { newGroup(); return; }
    }, uiOpts);
  }

  function gateHtml() {
    return `<div class="social-app"><div class="social-main" style="grid-column:1/-1">
      <div class="social-body"><div class="social-empty">${icon('users')}<div><strong>Sign in to use Social</strong><br>Friends, messages and calls are tied to your Flash account.</div>
      <button class="btn primary" style="margin-top:14px" data-social-signin>Open sign in</button></div></div>
    </div></div>`;
  }

  async function bootForUser(user) {
    clearListeners();
    S.user = user;
    S.paneDirty = new Set(['messages', 'friends', 'modmail']);
    S.railHtml = '';
    S.messagesHtml = '';
    S.modBooted = false;
    S.threadsBooted = false;
    if (!user) return;
    if (S.peer && S.peer.id !== `flash-${user.uid}`) dropPeer();
    await ensureProfile(user);
    // Warm the signalling socket in the background so the first call does not
    // spend its ring-up time waiting for PeerJS.
    if (S.peerWarmTimer) clearTimeout(S.peerWarmTimer);
    S.peerWarmTimer = setTimeout(() => {
      S.peerWarmTimer = null;
      if (S.call) return;
      loadPeerLibrary().then(() => { if (!S.call) ensurePeer(); }).catch(() => {});
    }, 900);
    watchFriends();
    watchThreads();
    watchRings();
    watchModmail();
    heartbeat();
    if (!S.presenceTimer) S.presenceTimer = setInterval(() => { heartbeat(); if (S.tab === 'friends') loadPresence().then(paintFriends); }, 60000);
    if (S.retentionTimer) clearTimeout(S.retentionTimer);
    S.retentionTimer = setTimeout(() => { S.retentionTimer = null; runRetention().catch(() => {}); }, 6000);
  }

  function mount(root) {
    const target = root || $('#socialView');
    if (!target) return;
    if (!auth()?.currentUser) {
      target.dataset.shell = '';
      target.innerHTML = gateHtml();
      refreshIcons(target);
      target.querySelector('[data-social-signin]')?.addEventListener('click', () => document.getElementById('openProfile')?.click());
      return;
    }
    buildShell();
    showPane(paneName());
    if (!S.mounted) {
      S.mounted = true;
      bootForUser(auth().currentUser).then(() => { paintSocial(true); });
    } else {
      paintSocial();
    }
  }

  /* ───────────────────────── boot ───────────────────────── */

  let authBound = false;
  let authUnsub = null;
  function bindAuth() {
    const a = auth();
    if (!a || authBound) return;
    authBound = true;
    const unsub = a.onAuthStateChanged(async (user) => {
      if (!user) {
        clearListeners();
        if (S.call) endLocalCall();
        dropPeer();
        S.user = null;
        S.threads = [];
        S.friends = [];
        S.requests = [];
        S.threadId = '';
        S.mounted = false;
        S.modBooted = false;
        S.threadsBooted = false;
        S.messagesHtml = '';
        S.railHtml = '';
        if ($('#socialView')) mount();
        return;
      }
      if ($('#socialView')) mount();
      else bootForUser(user);
    });
    if (typeof unsub === 'function') authUnsub = unsub;
  }

  // Leaving the Social page closes every live listener, timer, call track and
  // PeerJS socket, clears the view markup, and detaches the module so the next
  // visit starts clean. The app removes the script tag and global after this.
  function unmount() {
    try { clearListeners(); } catch {}
    try {
      if (S.call) leaveCall();
      else endLocalCall();
    } catch {}
    try { dropPeer(); } catch {}
    try { S.uiAbort?.abort(); } catch {}
    S.uiAbort = null;
    S.ringing = '';
    S.ringingData = null;
    announceCallState();
    window.FlashIsland?.endCall?.();
    try { document.querySelector('#modmailBackdrop [data-modmail-close]')?.click(); } catch {}
    document.getElementById('modmailBackdrop')?.remove();
    document.querySelectorAll('audio[id^="call-audio-"]').forEach((audio) => {
      try { audio.pause(); audio.srcObject = null; audio.src = ''; audio.remove(); } catch {}
    });
    if (authUnsub) { try { authUnsub(); } catch {} authUnsub = null; }
    authBound = false;
    S.mounted = false;
    S.user = null;
    S.threads = [];
    S.friends = [];
    S.requests = [];
    S.threadId = '';
    S.messages = [];
    S.profiles.clear();
    S.presence.clear();
    S.threadsBooted = false;
    S.modBooted = false;
    S.messagesHtml = '';
    S.railHtml = '';
    S.call = null;
    S.calls.clear();
    S.remoteStreams.clear();
    const view = document.getElementById('socialView');
    if (view) { view.innerHTML = ''; delete view.dataset.shell; }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindAuth, { once: true });
  } else {
    bindAuth();
  }


  window.FlashSocial = Object.freeze({
    mount,
    unmount,
    init: () => { bindAuth(); if (auth()?.currentUser) mount(); },
    refreshProfile,
    openThread,
    openDm,
    openModmail: openModmailModal,
    startCall,
    hangup: () => leaveCall(),
    toggleMute: () => toggleMute(),
    toggleCamera: () => toggleCamera(),
    state: () => S
  });
})();
