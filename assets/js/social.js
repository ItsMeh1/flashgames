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
    modThreads: [],
    modOpen: '',
    viewing: 'inbox',
    composerDraft: '',
    peer: null,
    peerReady: false,
    localStream: null,
    call: null,
    calls: new Map(),
    ringUnsub: null,
    ringing: '',
    listeners: [],
    lastNotified: '',
    searchResults: []
  };

  const profileOf = (uid) => S.profiles.get(uid) || {};
  const nameOf = (uid) => profileOf(uid).name || (uid === uidNow() ? (S.profile.name || 'You') : 'Member');
  const photoOf = (uid) => profileOf(uid).photo || '';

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

  async function loadProfiles(uids) {
    const dbi = db();
    if (!dbi) return;
    const wanted = [...new Set(uids)].filter((uid) => uid && !S.profiles.has(uid));
    if (!wanted.length) return;
    try {
      const snaps = await dbi.getAll(...wanted.map((uid) => dbi.collection('fg_profiles').doc(uid)));
      snaps.forEach((snap) => { if (snap.exists) S.profiles.set(snap.id, snap.data()); });
    } catch {}
    wanted.forEach((uid) => { if (!S.profiles.has(uid) && uid !== uidNow()) S.profiles.set(uid, { name: 'Member', photo: '' }); });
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
      const snaps = await dbi.getAll(...uids.map((uid) => dbi.collection('fg_presence').doc(uid)));
      snaps.forEach((snap) => S.presence.set(snap.id, snap.exists ? snap.data() : null));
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
      if (S.tab === 'friends') renderFriends();
      paintRail();
    }, (error) => console.warn('Social friends listener', error?.code || error)));

    pushUnsub(dbi.collection('fg_requests').where('to', '==', me).onSnapshot((snap) => {
      const before = new Set(S.requests.map((request) => request.id));
      S.requests = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) })).filter((request) => request.status === 'pending');
      S.requests.forEach((request) => {
        if (before.has(request.id)) return;
        loadProfiles([request.from]).then(() => {
          if (S.tab === 'friends') renderFriends();
          const name = nameOf(request.from);
          window.FlashIsland?.notify({
            id: `friend-${request.id}`,
            title: 'Friend request',
            text: `${name} wants to connect`,
            avatar: avatarOf(profileOf(request.from), name),
            icon: 'user-plus',
            timeout: 8000,
            actions: [{ label: 'View', icon: 'users', onClick: () => { window.FlashRoutes?.go?.('social'); setTab('friends'); } }]
          });
        });
      });
      if (S.tab === 'friends') renderFriends();
      paintRail();
    }, (error) => console.warn('Social request listener', error?.code || error)));

    pushUnsub(dbi.collection('fg_requests').where('from', '==', me).onSnapshot((snap) => {
      S.requestsOut = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) })).filter((request) => request.status === 'pending');
      if (S.tab === 'friends') renderFriends();
    }, () => {}));
  }

  async function sendFriendRequest(targetUid) {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi || !targetUid || targetUid === me) return;
    if (S.friends.some((friend) => friend.uid === targetUid)) { window.FlashUI?.toast?.('Already friends', 'You two are already connected.', 'info'); return; }
    try {
      await dbi.collection('fg_requests').doc(requestId(me, targetUid)).set({ from: me, to: targetUid, status: 'pending', at: Date.now() });
      window.FlashUI?.toast?.('Request sent', `We asked ${nameOf(targetUid)} to connect.`, 'success');
      S.searchResults = [];
      renderFriends();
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
    renderFriends();
  }

  async function searchMembers(query) {
    const dbi = db();
    const handle = cleanHandle(query);
    if (!dbi || !handle) { S.searchResults = []; renderFriends(); return; }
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
    renderFriends();
  }

  /* ───────────────────────── threads ───────────────────────── */

  function dmId(a, b) { return `dm_${[a, b].sort().join('_')}`; }

  function threadTitle(thread) {
    if (!thread) return '';
    if (thread.kind === 'group') return thread.title || 'Group';
    const other = (thread.members || []).find((uid) => uid !== uidNow());
    return other ? nameOf(other) : 'Saved messages';
  }

  function threadAvatar(thread) {
    if (thread?.kind === 'group') return avatarOf({ photo: thread.photo }, thread.title || 'G');
    const other = (thread?.members || []).find((uid) => uid !== uidNow());
    return avatarOf(profileOf(other), nameOf(other));
  }

  function openThread(thread) {
    if (!thread?.id) return;
    S.threadId = thread.id;
    S.messages = [];
    S.digest = null;
    S.tab = 'messages';
    S.viewing = 'thread';
    paintThread();
    watchThread(thread.id);
    try { db().collection('fg_threads').doc(thread.id).set({ [`seen.${uidNow()}`]: Date.now() }, { merge: true }); } catch {}
  }

  function watchThread(threadId) {
    // A separate slot from the global listeners: one thread at a time.
    if (S.threadUnsub) { try { S.threadUnsub(); } catch {} }
    const dbi = db();
    if (!dbi) return;
    S.threadUnsub = dbi.collection('fg_threads').doc(threadId).collection('messages')
      .orderBy('at', 'asc').limitToLast(80)
      .onSnapshot((snap) => {
        S.messages = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
        paintMessages();
      }, (error) => console.warn('Thread listener', error?.code || error));
    dbi.collection('fg_digests').doc(threadId).get().then((snap) => {
      S.digest = snap.exists ? snap.data() : null;
      paintMessages();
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
      const data = { id, kind: 'dm', members: [me, friendUid].sort(), title: '', createdBy: me, at: Date.now(), lastAt: Date.now(), lastText: '', seen: {} };
      try { await ref.set(data); } catch (error) { window.FlashUI?.toast?.('Could not open chat', 'Firestore refused the write.', 'error'); return null; }
      return data;
    }
    return snap.data();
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
      const batch = dbi.batch();
      batch.set(messageRef, { from: me, text: body, at, kind: 'text' });
      batch.set(threadRef, { lastText: body.slice(0, 140), lastAt: at, lastFrom: me, seen: { [me]: at }, at: Date.now() }, { merge: true });
      await batch.commit();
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
      const before = new Map(S.threads.map((thread) => [thread.id, thread.lastAt]));
      S.threads = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }))
        .sort((a, b) => ms(b.lastAt || b.at) - ms(a.lastAt || a.at));
      const uids = [];
      S.threads.forEach((thread) => (thread.members || []).forEach((uid) => uids.push(uid)));
      await loadProfiles(uids);
      paintRail();
      paintThread();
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

  function ensurePeer() {
    if (S.peer) return S.peer;
    if (!window.Peer) { window.FlashUI?.toast?.('Calls unavailable', 'The call engine could not load. Check your connection and try again.', 'error'); return null; }
    const me = uidNow();
    if (!me) return null;
    S.peer = new window.Peer(`flash-${me}`, { debug: 0 });
    S.peer.on('open', () => { S.peerReady = true; });
    S.peer.on('call', async (call) => {
      try {
        const stream = await localStream(false);
        if (!stream) { call.close(); return; }
        call.answer(stream);
        attachCall(call);
      } catch (error) { console.warn('Peer answer failed', error); }
    });
    S.peer.on('error', (error) => {
      if (error?.type === 'unavailable-id') { try { S.peer.destroy(); } catch {} S.peer = null; S.peerReady = false; setTimeout(() => { try { ensurePeer(); } catch {} }, 2500); return; }
      if (!['peer-unavailable', 'network', 'server-error', 'socket-error'].includes(error?.type)) console.warn('Peer error', error?.type, error?.message);
    });
    return S.peer;
  }

  async function localStream(wantVideo) {
    if (S.localStream) {
      const hasVideo = S.localStream.getVideoTracks().length > 0;
      if (wantVideo === hasVideo) return S.localStream;
      S.localStream.getTracks().forEach((track) => track.stop());
      S.localStream = null;
    }
    try {
      S.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: wantVideo });
      return S.localStream;
    } catch (error) {
      window.FlashUI?.toast?.('Microphone blocked', 'Allow microphone access to make calls.', 'error');
      console.warn('Media failed', error?.message || error);
      return null;
    }
  }

  function attachCall(call) {
    if (!call) return;
    S.calls.set(call.peer, call);
    call.on('stream', (remote) => {
      let audio = document.getElementById(`call-audio-${call.peer}`);
      if (!audio) {
        audio = document.createElement('audio');
        audio.id = `call-audio-${call.peer}`;
        audio.autoplay = true;
        audio.style.display = 'none';
        document.body.appendChild(audio);
      }
      audio.srcObject = remote;
      audio.play?.().catch(() => {});
      renderCallStage();
    });
    call.on('close', () => detachCall(call.peer));
    call.on('error', () => detachCall(call.peer));
  }

  function detachCall(peerId) {
    const call = S.calls.get(peerId);
    try { call?.close?.(); } catch {}
    S.calls.delete(peerId);
    const audio = document.getElementById(`call-audio-${peerId}`);
    if (audio) { audio.srcObject = null; audio.remove(); }
    renderCallStage();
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
    const stage = $('#socialCallStage');
    if (!stage) return;
    if (!S.call) { stage.hidden = true; stage.innerHTML = ''; return; }
    stage.hidden = false;
    const people = callPeople();
    stage.innerHTML = `<div class="call-stage">
      <h2>${esc(S.call.title || 'Call in progress')}</h2>
      <p>${S.calls.size ? `${S.calls.size} connected` : 'Connecting…'} · ${people.length} in the room</p>
      <div class="call-people">${people.map((person) => `<span class="call-person"><span class="avatar"><img src="${esc(person.photo || avatarOf({}, person.name))}" alt=""></span>${esc(person.name)}</span>`).join('')}</div>
      <div class="call-controls">
        <button class="call-btn ${S.muted ? 'active' : ''}" data-call-ctl="mute" title="Mute">${icon(S.muted ? 'mic-off' : 'mic')}</button>
        <button class="call-btn" data-call-ctl="add" title="Add people">${icon('user-plus')}</button>
        <button class="call-btn" data-call-ctl="game" title="Play a game">${icon('gamepad-2')}</button>
        <button class="call-btn hangup" data-call-ctl="hangup" title="Leave">${icon('phone-off')}</button>
      </div></div>`;
    refreshIcons(stage);
    stage.querySelector('[data-call-ctl="mute"]')?.addEventListener('click', () => toggleMute());
    stage.querySelector('[data-call-ctl="add"]')?.addEventListener('click', addCallPeople);
    stage.querySelector('[data-call-ctl="game"]')?.addEventListener('click', () => { window.FlashRoutes?.go?.('games'); window.FlashUI?.toast?.('Game time', 'Your call stays live in the island.', 'info'); });
    stage.querySelector('[data-call-ctl="hangup"]')?.addEventListener('click', () => leaveCall());
  }

  function islandCall() {
    if (!S.call) return;
    window.FlashIsland?.activeCall({
      id: S.call.id,
      startedAt: S.call.at || Date.now(),
      title: S.call.title || 'Call',
      subtitle: S.call.kind === 'video' ? 'Video call' : 'Voice call',
      people: callPeople(),
      muted: S.muted,
      onToggleMute: () => toggleMute(),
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

  async function startCall(kind = 'audio') {
    const me = uidNow();
    const dbi = db();
    const thread = S.threads.find((entry) => entry.id === S.threadId);
    if (!me || !dbi || !thread) return;
    const targets = (thread.members || []).filter((uid) => uid !== me);
    if (!targets.length) { window.FlashUI?.toast?.('Nobody to call', 'Add a friend to this conversation first.', 'info'); return; }
    const stream = await localStream(kind === 'video');
    if (!stream) return;
    ensurePeer();
    const id = `call_${me}_${Date.now().toString(36)}`;
    const call = {
      id, from: me, fromName: S.profile.name || 'Member', kind, threadId: thread.id,
      title: thread.kind === 'group' ? (thread.title || 'Group call') : `${nameOf(targets[0])}`,
      state: 'ringing', at: Date.now(),
      participants: { [me]: { name: S.profile.name || 'Member', photo: S.profile.photo || '', at: Date.now() } }
    };
    S.call = call;
    S.muted = false;
    try { await dbi.collection('fg_calls').doc(id).set(call); } catch (error) { window.FlashUI?.toast?.('Call failed', 'Firestore refused the call record.', 'error'); S.call = null; return; }
    targets.slice(0, MAX_CALL_PEOPLE - 1).forEach((uid) => {
      dbi.collection('fg_rings').doc(ringId(uid)).set({
        callId: id, from: me, fromName: S.profile.name || 'Member', fromPhoto: S.profile.photo || '',
        threadId: thread.id, kind, title: call.title, at: Date.now(), state: 'ringing'
      }).catch(() => {});
    });
    watchCall(id);
    renderCallStage();
    islandCall();
    paintThread();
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

  async function joinCall(callId, meta) {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    const ref = dbi.collection('fg_calls').doc(callId);
    const snap = await ref.get().catch(() => null);
    if (!snap?.exists) { window.FlashUI?.toast?.('Call ended', 'That call is no longer available.', 'info'); return; }
    const data = snap.data() || {};
    const stream = await localStream(data.kind === 'video');
    if (!stream) return;
    ensurePeer();
    S.call = { ...data, id: callId };
    S.muted = false;
    const existing = Object.entries(data.participants || {}).filter(([uid]) => uid !== me);
    await ref.set({ participants: { [me]: { name: S.profile.name || 'Member', photo: S.profile.photo || '', at: Date.now() } }, at: Date.now() }, { merge: true }).catch(() => {});
    watchCall(callId);
    S.ringing = '';
    dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {});
    window.FlashIsland?.endCall();
    renderCallStage();
    islandCall();
    // The joiner dials everyone already in the room; they answer.
    const waitForPeer = () => new Promise((resolve) => {
      if (S.peerReady || !S.peer) return resolve();
      const timer = setTimeout(resolve, 4000);
      S.peer?.once?.('open', () => { clearTimeout(timer); resolve(); });
      S.peer?.on?.('open', () => { clearTimeout(timer); resolve(); });
    });
    await waitForPeer();
    existing.forEach(([uid, entry]) => {
      try {
        const call = S.peer?.call(`flash-${uid}`, stream, { metadata: { callId } });
        if (call) attachCall(call);
      } catch (error) { console.warn('Dial failed', uid, error); }
      if (!entry) return;
    });
  }

  async function leaveCall() {
    const me = uidNow();
    const dbi = db();
    const call = S.call;
    if (call?.id && dbi && me) {
      const ref = dbi.collection('fg_calls').doc(call.id);
      try {
        const snap = await ref.get();
        const data = snap.data() || {};
        const participants = { ...(data.participants || {}) };
        delete participants[me];
        await ref.set({ participants }, { merge: true });
        if (!Object.keys(participants).length) await ref.delete();
      } catch {}
    }
    endLocalCall();
  }

  function endLocalCall() {
    try { S.callWatch?.(); } catch {}
    S.callWatch = null;
    [...S.calls.keys()].forEach((peerId) => detachCall(peerId));
    S.localStream?.getTracks().forEach((track) => track.stop());
    S.localStream = null;
    S.call = null;
    S.muted = false;
    window.FlashIsland?.endCall();
    renderCallStage();
    paintThread();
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
        await dbi.collection('fg_calls').doc(call.id).set({ participants: { [uid]: { name: nameOf(uid), photo: photoOf(uid), invitedBy: me, at: Date.now() } } }, { merge: true }).catch(() => {});
        await dbi.collection('fg_rings').doc(ringId(uid)).set({
          callId: call.id, from: me, fromName: S.profile.name || 'Member', fromPhoto: S.profile.photo || '',
          threadId: call.threadId, kind: call.kind, title: call.title || 'Group call', at: Date.now(), state: 'ringing'
        });
      } catch (error) { console.warn('Invite failed', error?.code || error); }
    }
  }

  function watchRings() {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    if (S.ringUnsub) { try { S.ringUnsub(); } catch {} }
    S.ringUnsub = dbi.collection('fg_rings').doc(ringId(me)).onSnapshot(async (snap) => {
      if (!snap.exists) return;
      const ring = snap.data() || {};
      if (!ring.callId || ring.state !== 'ringing') return;
      if (Date.now() - ms(ring.at) > CALL_STALE) { dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {}); return; }
      if (S.call || S.ringing === ring.callId) return;
      S.ringing = ring.callId;
      const callSnap = await dbi.collection('fg_calls').doc(ring.callId).get().catch(() => null);
      const call = callSnap?.exists ? callSnap.data() : null;
      window.FlashIsland?.incomingCall({
        id: ring.callId,
        from: { name: ring.fromName || nameOf(ring.from), photo: ring.fromPhoto || photoOf(ring.from) },
        kind: ring.kind,
        onAccept: () => { S.ringing = ''; joinCall(ring.callId, ring); },
        onDecline: () => {
          S.ringing = '';
          dbi.collection('fg_rings').doc(ringId(me)).delete().catch(() => {});
          if (call?.from) dbi.collection('fg_calls').doc(ring.callId).set({ declined: { [me]: Date.now() } }, { merge: true }).catch(() => {});
        }
      });
    }, () => {});
  }

  /* ───────────────────────── mod mail ───────────────────────── */

  async function openModmail() {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    S.tab = 'modmail';
    S.viewing = 'modmail';
    const ref = dbi.collection('fg_modmail').doc(me);
    const snap = await ref.get().catch(() => null);
    if (!snap?.exists) {
      try {
        await ref.set({ uid: me, name: S.profile.name || 'Member', photo: S.profile.photo || '', at: Date.now(), lastAt: Date.now(), lastText: '', lastFrom: '', unreadForUser: 0, unreadForMods: 0 });
      } catch {}
    }
    if (S.modUnsub) { try { S.modUnsub(); } catch {} }
    S.modUnsub = ref.collection('messages').orderBy('at', 'asc').limitToLast(80).onSnapshot((messages) => {
      S.modMessages = messages.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
      renderModmail();
    }, (error) => console.warn('Mod mail listener', error?.code || error));
    renderModmail();
    paintRail();
  }

  async function sendModmail(text) {
    const body = clampText(text);
    const me = uidNow();
    const dbi = db();
    if (!body || !me || !dbi) return false;
    try {
      const ref = dbi.collection('fg_modmail').doc(me);
      const batch = dbi.batch();
      batch.set(ref.collection('messages').doc(), { from: me, role: 'user', text: body, at: Date.now() });
      batch.set(ref, { uid: me, name: S.profile.name || 'Member', photo: S.profile.photo || '', lastText: body.slice(0, 120), lastAt: Date.now(), lastFrom: me, unreadForMods: (S.modThread?.unreadForMods || 0) + 1, at: Date.now() }, { merge: true });
      await batch.commit();
      return true;
    } catch (error) { window.FlashUI?.toast?.('Message not sent', 'Firestore refused the write.', 'error'); return false; }
  }

  async function loadModInbox() {
    const dbi = db();
    if (!dbi) return;
    try {
      const snap = await dbi.collection('fg_modmail').orderBy('lastAt', 'desc').limit(40).get();
      S.modThreads = snap.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
      renderModmail();
    } catch (error) { console.warn('Mod inbox failed', error?.code || error); }
  }

  async function openModThread(uid) {
    const dbi = db();
    if (!dbi) return;
    S.modOpen = uid;
    if (S.modAdminUnsub) { try { S.modAdminUnsub(); } catch {} }
    const ref = dbi.collection('fg_modmail').doc(uid);
    S.modAdminUnsub = ref.collection('messages').orderBy('at', 'asc').limitToLast(80).onSnapshot((messages) => {
      S.modMessages = messages.docs.map((doc) => ({ id: doc.id, ...(doc.data() || {}) }));
      renderModmail();
    });
    renderModmail();
  }

  async function sendModReply(text) {
    const body = clampText(text);
    const me = uidNow();
    const dbi = db();
    if (!body || !me || !dbi || !S.modOpen) return false;
    try {
      const ref = dbi.collection('fg_modmail').doc(S.modOpen);
      const batch = dbi.batch();
      batch.set(ref.collection('messages').doc(), { from: me, role: 'mod', text: body, at: Date.now() });
      batch.set(ref, { lastText: body.slice(0, 120), lastAt: Date.now(), lastFrom: me, unreadForUser: 1, unreadForMods: 0 }, { merge: true });
      await batch.commit();
      return true;
    } catch { return false; }
  }

  function watchModmail() {
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    pushUnsub(dbi.collection('fg_modmail').doc(me).onSnapshot((snap) => {
      if (!snap.exists) return;
      const data = snap.data() || {};
      if (data.lastFrom && data.lastFrom !== me && ms(data.lastAt) > 0) {
        if (S.lastNotified === `mod:${data.lastAt}`) return;
        S.lastNotified = `mod:${data.lastAt}`;
        window.FlashIsland?.notify({
          id: `modmail-${data.lastAt}`,
          title: 'Mod mail',
          text: data.lastText || 'A moderator replied',
          icon: 'shield',
          timeout: 7000,
          actions: [{ label: 'Open', icon: 'arrow-up-right', onClick: () => { window.FlashRoutes?.go?.('social'); setTab('modmail'); } }]
        });
      }
    }, () => {}));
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
    if (S.tab === 'messages') {
      rail.innerHTML = S.threads.length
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
      rail.innerHTML = `<div class="social-row" style="cursor:default"><span class="social-row-copy"><strong>${S.friends.length} friends</strong><span>${S.requests.length ? `${S.requests.length} requests waiting` : 'All caught up'}</span></span></div>`;
      if (!pending) rail.innerHTML += `<div class="social-empty">${icon('users')}<div>Find people by handle above.</div></div>`;
    } else {
      rail.innerHTML = `<div class="social-row" style="cursor:default"><span class="social-row-copy"><strong>Moderators</strong><span>Private, staff-read inbox</span></span></div>`;
    }
    refreshIcons(rail);
  }

  function paintThread() {
    const main = $('#socialMain');
    if (!main) return;
    const thread = S.threads.find((entry) => entry.id === S.threadId);
    if (!thread) {
      main.innerHTML = `<div class="social-main-head"><strong>Messages</strong><span class="spacer"></span><button class="icon-btn" data-social-action="new-group" aria-label="New group">${icon('users')}</button></div>
        <div class="social-body"><div class="social-empty">${icon('message-circle')}<div>Pick a conversation on the left, or start one from Friends.</div></div></div>`;
      bindMain();
      refreshIcons(main);
      return;
    }
    const people = (thread.members || []).filter((uid) => uid !== uidNow());
    const online = people.filter((uid) => Date.now() - ms(S.presence.get(uid)?.at) < 120000).length;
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
    bindMain();
    paintMessages();
    refreshIcons(main);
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
    const digest = S.digest?.text ? `<div class="msg-event">Older messages archived · ${esc(String(S.digest.count || '') )} folded</div>` : '';
    const rows = S.messages.map((message) => {
      if (message.kind === 'call') return `<div class="msg-event">${esc(message.text || 'Call')}</div>`;
      const mine = message.from === me;
      return `<div class="msg ${mine ? 'mine' : 'them'}">
        ${mine ? '' : `<span class="msg-author">${esc(nameOf(message.from))}</span>`}
        <div class="msg-text">${esc(message.text || '')}</div>
        <time>${esc(stamp(message.at))}</time>
      </div>`;
    }).join('');
    box.innerHTML = digest + rows || `<div class="social-empty">${icon('message-circle')}<div>Say hello. Messages here stay private to the thread.</div></div>`;
    box.scrollTop = box.scrollHeight;
  }

  function paintFriends() {
    const main = $('#socialMain');
    if (!main) return;
    const me = uidNow();
    const rows = (list, kind) => list.map((entry) => {
      const uid = entry.uid || entry.from;
      const online = Date.now() - ms(S.presence.get(uid)?.at) < 120000;
      return `<div class="friend-card">
        <span class="avatar"><img src="${esc(avatarOf(profileOf(uid), nameOf(uid)))}" alt=""></span>
        <span class="friend-card-copy"><strong>${esc(nameOf(uid))}</strong><span>@${esc(profileOf(uid).handle || 'member')} · ${online ? 'online' : 'offline'}</span></span>
        <span class="friend-actions">${kind === 'request'
          ? `<button class="btn primary" data-accept="${esc(entry.id)}">Accept</button><button class="btn" data-decline="${esc(entry.id)}">Ignore</button>`
          : kind === 'out'
            ? `<span class="social-note">Requested</span>`
            : `<button class="btn" data-dm="${esc(uid)}">Message</button><button class="btn" data-call-dm="${esc(uid)}">Call</button>`}</span>
      </div>`;
    }).join('');
    const results = S.searchResults.map((profile) => `<div class="friend-card">
        <span class="avatar"><img src="${esc(avatarOf(profile, profile.name))}" alt=""></span>
        <span class="friend-card-copy"><strong>${esc(profile.name || 'Member')}</strong><span>@${esc(profile.handle || '')}</span></span>
        <span class="friend-actions">${
          S.friends.some((friend) => friend.uid === profile.uid)
            ? '<span class="social-note">Friends</span>'
            : S.requestsOut.some((request) => request.to === profile.uid)
              ? '<span class="social-note">Requested</span>'
              : `<button class="btn primary" data-add-friend="${esc(profile.uid)}">Add friend</button>`
        }</span></div>`).join('');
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
  }

  function paintModmail() {
    const main = $('#socialMain');
    if (!main) return;
    if (S.admin && S.viewing === 'inbox') {
      main.innerHTML = `<div class="social-main-head"><strong>Mod mail</strong><span class="spacer"></span><span class="social-note">${S.modThreads.length} threads</span></div>
        <div class="social-side"><div class="social-panel">
          ${S.modThreads.length ? S.modThreads.map((thread) => `<button class="social-row ${thread.id === S.modOpen ? 'active' : ''}" data-mod-thread="${esc(thread.id)}">
            <span class="avatar"><img src="${esc(avatarOf({ photo: thread.photo }, thread.name))}" alt=""></span>
            <span class="social-row-copy"><strong>${esc(thread.name || 'Member')}</strong><span>${esc(thread.lastText || 'No messages yet')}</span></span>
            ${thread.unreadForMods ? '<span class="social-unread">•</span>' : `<time>${esc(timeShort(thread.lastAt))}</time>`}
          </button>`).join('') : `<div class="social-empty">${icon('inbox')}<div>No mod mail yet.</div></div>`}
          ${S.modOpen ? `<div class="mod-thread">${S.modMessages.map((message) => {
            const mine = message.role === 'mod';
            return `<div class="mod-bubble ${mine ? 'mod' : 'mine'}">${esc(message.text)}</div>`;
          }).join('')}</div>
          <div class="social-composer"><textarea id="modComposer" rows="1" maxlength="1200" placeholder="Reply as a moderator"></textarea><button class="icon-btn solid" id="modSend">${icon('arrow-up')}</button></div>` : ''}
        </div></div>`;
      refreshIcons(main);
      $$('[data-mod-thread]', main).forEach((button) => button.addEventListener('click', () => openModThread(button.dataset.modThread)));
      $('#modSend')?.addEventListener('click', async () => { const input = $('#modComposer'); if (!input || !clampText(input.value)) return; const ok = await sendModReply(input.value); if (ok) input.value = ''; });
      return;
    }
    const me = uidNow();
    main.innerHTML = `<div class="social-main-head"><strong>Mod mail</strong><span class="spacer"></span>${S.admin ? `<button class="btn" data-social-action="inbox">${icon('inbox')} Inbox</button>` : '<span class="social-note">Private to you and the staff</span>'}</div>
      <div class="social-side"><div class="social-panel">
        <p class="social-note">This is a private line to the moderators. Reports, appeals and account questions all go here — no thread is ever deleted. Replies arrive in the island and in this thread.</p>
        <div class="mod-thread">${S.modMessages.length ? S.modMessages.map((message) => {
          const mine = message.from === me;
          return `<div class="mod-bubble ${message.role === 'mod' ? 'mod' : mine ? 'mine' : ''}">${esc(message.text)}<br><span class="social-note">${esc(message.role === 'mod' ? 'Moderator' : mine ? 'You' : 'Moderator')} · ${esc(stamp(message.at))}</span></div>`;
        }).join('') : `<div class="social-empty">${icon('shield')}<div>No messages yet. Say what you need.</div></div>`}</div>
        <div class="social-composer"><textarea id="modComposer" rows="1" maxlength="1200" placeholder="Message the moderators"></textarea><button class="icon-btn solid" id="modSend">${icon('arrow-up')}</button></div>
      </div></div>`;
    refreshIcons(main);
    $('#modSend')?.addEventListener('click', async () => { const input = $('#modComposer'); if (!input || !clampText(input.value)) return; const ok = await sendModmail(input.value); if (ok) input.value = ''; });
  }

  function paintSocial() {
    paintRail();
    if (S.tab === 'friends') paintFriends();
    else if (S.tab === 'modmail') paintModmail();
    else paintThread();
  }

  function bindMain() {
    const main = $('#socialMain');
    if (!main) return;
    $$('[data-call-start]', main).forEach((button) => button.addEventListener('click', () => startCall(button.dataset.callStart)));
    $$('[data-social-action="new-group"]', main).forEach((button) => button.addEventListener('click', newGroup));
  }

  async function pickFriends(candidates, title) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      wrap.innerHTML = `<section class="confirm-dialog" role="dialog" aria-modal="true">
        <div class="panel-head"><div><h2>${esc(title)}</h2><p class="panel-note">Pick the friends to add.</p></div><button class="icon-btn" data-pick-close aria-label="Close">${icon('x')}</button></div>
        <div style="display:flex;flex-direction:column;gap:8px">${candidates.map((friend) => `<label class="friend-card" style="cursor:pointer"><input type="checkbox" value="${esc(friend.uid)}"><span class="avatar"><img src="${esc(avatarOf(profileOf(friend.uid), nameOf(friend.uid)))}" alt=""></span><span class="friend-card-copy"><strong>${esc(nameOf(friend.uid))}</strong><span>@${esc(profileOf(friend.uid).handle || '')}</span></span></label>`).join('')}</div>
        <div class="dialog-actions"><button class="btn" data-pick-close>Cancel</button><button class="btn primary" data-pick-ok>Add</button></div>
      </section>`;
      document.body.appendChild(wrap);
      refreshIcons(wrap);
      const done = (value) => { wrap.remove(); resolve(value); };
      wrap.querySelectorAll('[data-pick-close]').forEach((button) => button.addEventListener('click', () => done([])));
      wrap.querySelector('[data-pick-ok]').addEventListener('click', () => done([...wrap.querySelectorAll('input:checked')].map((input) => input.value)));
    });
  }

  async function newGroup() {
    const candidates = S.friends;
    if (!candidates.length) { window.FlashUI?.toast?.('No friends yet', 'Add friends before creating a group.', 'info'); return; }
    const picked = await pickFriends(candidates, 'New group');
    if (!picked.length) return;
    const me = uidNow();
    const dbi = db();
    if (!me || !dbi) return;
    const id = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    const title = picked.map((uid) => nameOf(uid)).join(', ').slice(0, 48) || 'Group';
    const data = { id, kind: 'group', members: [me, ...picked], title, createdBy: me, at: Date.now(), lastAt: Date.now(), lastText: '', seen: {} };
    try {
      await dbi.collection('fg_threads').doc(id).set(data);
      S.threads.push(data);
      openThread(data);
      paintRail();
    } catch (error) { window.FlashUI?.toast?.('Group not created', 'Firestore refused the write.', 'error'); }
  }

  function setTab(tab) {
    S.tab = tab;
    S.viewing = tab === 'modmail' ? 'modmail' : S.viewing;
    $$('.social-tabs button').forEach((button) => button.classList.toggle('active', button.dataset.socialTab === tab));
    if (tab === 'modmail') {
      if (S.admin) { S.viewing = S.modOpen ? 'inbox' : 'modmail'; loadModInbox(); }
      openModmail();
    } else {
      paintSocial();
    }
    paintRail();
  }

  function buildShell() {
    const target = $('#socialView');
    if (!target || target.dataset.shell === '2') return;
    target.dataset.shell = '2';
    target.innerHTML = `<div class="social-app">
      <aside class="social-rail">
        <div class="social-rail-head"><strong>Social</strong><button class="icon-btn" data-social-action="refresh" aria-label="Refresh">${icon('refresh-cw')}</button></div>
        <div class="social-tabs" role="tablist">
          <button data-social-tab="messages" class="active">${icon('message-circle')} Messages</button>
          <button data-social-tab="friends">${icon('users')} Friends</button>
          <button data-social-tab="modmail">${icon('shield')} Mod mail</button>
        </div>
        <div class="social-list" id="socialList"></div>
      </aside>
      <section class="social-main" id="socialMain"></section>
    </div>`;
    refreshIcons(target);
    $$('.social-tabs button', target).forEach((button) => button.addEventListener('click', () => setTab(button.dataset.socialTab)));
    target.querySelector('[data-social-action="refresh"]')?.addEventListener('click', () => { paintSocial(); loadPresence().then(() => paintSocial()); });
    target.addEventListener('click', (event) => {
      const thread = event.target.closest('[data-thread]');
      if (thread) {
        const found = S.threads.find((entry) => entry.id === thread.dataset.thread);
        if (found) openThread(found);
        return;
      }
      const inbox = event.target.closest('[data-social-action="inbox"]');
      if (inbox) { S.viewing = 'inbox'; S.tab = 'modmail'; loadModInbox(); paintModmail(); return; }
      const group = event.target.closest('[data-social-action="new-group"]');
      if (group) { newGroup(); return; }
    });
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
    if (!user) return;
    await ensureProfile(user);
    watchFriends();
    watchThreads();
    watchRings();
    watchModmail();
    heartbeat();
    S.presenceTimer = S.presenceTimer || setInterval(() => { heartbeat(); if (S.tab === 'friends') loadPresence().then(paintFriends); }, 60000);
    setTimeout(() => runRetention().catch(() => {}), 6000);
  }

  function mount(root) {
    const target = root || $('#socialView');
    if (!target) return;
    if (!auth()?.currentUser) {
      target.innerHTML = gateHtml();
      refreshIcons(target);
      target.querySelector('[data-social-signin]')?.addEventListener('click', () => document.getElementById('openProfile')?.click());
      return;
    }
    buildShell();
    if (!S.mounted) {
      S.mounted = true;
      bootForUser(auth().currentUser).then(() => { paintSocial(); });
    } else {
      paintSocial();
    }
  }

  /* ───────────────────────── boot ───────────────────────── */

  let authBound = false;
  function bindAuth() {
    const a = auth();
    if (!a || authBound) return;
    authBound = true;
    a.onAuthStateChanged(async (user) => {
      if (!user) {
        clearListeners();
        S.user = null;
        S.threads = [];
        S.friends = [];
        S.requests = [];
        S.threadId = '';
        if ($('#socialView')) mount();
        return;
      }
      bootForUser(user);
      if ($('#socialView')?.dataset.shell === '2') mount();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindAuth, { once: true });
  } else {
    bindAuth();
  }


  window.FlashSocial = Object.freeze({
    mount,
    init: () => { bindAuth(); if (auth()?.currentUser) bootForUser(auth().currentUser); },
    openThread,
    openDm,
    startCall,
    state: () => S
  });
})();
