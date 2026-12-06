/* Flash Island — the one place flash messages, downloads and calls live.
 * A capsule at the top of the screen that grows only when it has something
 * to say. One item at a time; calls jump the queue and stay until they end.
 */
(() => {
  'use strict';

  const root = () => document.getElementById('island');
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const icon = (name) => `<i data-lucide="${name}"></i>`;

  const state = {
    queue: [],
    item: null,
    timer: 0,
    call: null,
    minimized: false,
    durationTimer: 0,
    closeTimer: 0,
    heightTimer: 0,
    swapTimer: 0,
    paintedId: ''
  };

  const ISLAND_MS = 420;
  const reducedMotion = () => document.body.classList.contains('reduce-motion')
    || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  function paintIcons(node) {
    try { window.lucide?.createIcons?.({ root: node, attrs: { 'stroke-width': 1.9, width: 15, height: 15 } }); } catch {}
  }

  function clearTimer() { if (state.timer) { clearTimeout(state.timer); state.timer = 0; } }

  function animateOpen(node) {
    if (!node) return;
    clearTimeout(state.closeTimer); state.closeTimer = 0;
    clearTimeout(state.swapTimer); state.swapTimer = 0;
    node.dataset.swapping = 'false';
    const reduced = reducedMotion();
    const current = Math.ceil(node.getBoundingClientRect().height) || 0;
    node.dataset.idle = 'false';
    node.dataset.open = 'true';
    node.style.height = 'auto';
    const target = Math.ceil(node.getBoundingClientRect().height);
    if (!target) { node.style.height = ''; return; }
    if (!reduced) {
      node.style.height = `${current || 34}px`;
      void node.offsetHeight;
      node.style.height = `${target}px`;
    } else {
      node.style.height = `${target}px`;
    }
    clearTimeout(state.heightTimer);
    state.heightTimer = setTimeout(() => {
      if (node.dataset.open === 'true' && node.dataset.idle !== 'true') node.style.height = '';
    }, reduced ? 0 : ISLAND_MS);
  }

  function closeIsland(node) {
    if (!node) return;
    clearTimeout(state.heightTimer); state.heightTimer = 0;
    clearTimeout(state.swapTimer); state.swapTimer = 0;
    node.dataset.swapping = 'false';
    state.paintedId = '';
    const reduced = reducedMotion();
    const current = Math.ceil(node.getBoundingClientRect().height) || 0;
    node.style.height = `${current}px`;
    node.dataset.open = 'false';
    node.dataset.idle = 'true';
    node.dataset.min = 'false';
    void node.offsetHeight;
    node.style.height = '0px';
    clearTimeout(state.closeTimer);
    state.closeTimer = setTimeout(() => {
      if (node.dataset.idle !== 'true') return;
      node.innerHTML = '';
      node.style.height = '';
      node.style.width = '';
      node.removeAttribute('data-size');
      node.removeAttribute('title');
      node.dataset.kind = 'idle';
    }, reduced ? 0 : ISLAND_MS);
  }

  function swapToNext() {
    const node = root();
    if (!node) { pump(); return; }
    const reduced = reducedMotion();
    node.dataset.swapping = 'true';
    clearTimeout(state.swapTimer);
    state.swapTimer = setTimeout(() => {
      node.dataset.swapping = 'false';
      pump();
    }, reduced ? 0 : 140);
  }

  function schedule(item) {
    clearTimer();
    if (!item || !item.timeout) return;
    state.timer = setTimeout(() => dismiss(item.id), item.timeout);
  }

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }

  function renderCall() {
    const node = root();
    const call = state.call;
    if (!node || !call) return;
    if (state.durationTimer) { clearInterval(state.durationTimer); state.durationTimer = 0; }
    node.dataset.kind = 'call';
    node.dataset.idle = 'false';
    node.dataset.size = '';
    const paintedKey = `call:${call.id}:${state.minimized ? 'min' : 'open'}`;
    const entering = state.paintedId !== paintedKey;
    state.paintedId = paintedKey;
    if (state.minimized) {
      node.dataset.min = 'true';
      node.dataset.open = 'true';
      node.style.width = '96px';
      node.innerHTML = `<div class="island-body${entering ? ' is-entering' : ''}" style="gap:6px"><span class="social-dot"></span><span class="island-copy"><strong style="font-size:11px">${esc(formatDuration(Date.now() - call.startedAt))}</strong></span></div>`;
      paintIcons(node);
      animateOpen(node);
      return;
    }
    node.dataset.min = 'false';
    node.dataset.open = 'true';
    node.style.width = '';
    const camera = call.video
      ? `<button class="island-btn only-icon${call.cameraOff ? ' is-off' : ''}" data-call="camera" title="${call.cameraOff ? 'Turn camera on' : 'Turn camera off'}" aria-label="${call.cameraOff ? 'Turn camera on' : 'Turn camera off'}">${icon(call.cameraOff ? 'video-off' : 'video')}</button>`
      : '';
    const count = (call.people || []).length;
    const suffix = count > 1 ? ` · ${count} on call` : '';
    const subline = `${call.subtitle || formatDuration(Date.now() - call.startedAt)}${suffix}`;
    node.innerHTML = `<div class="island-body${entering ? ' is-entering' : ''}">
      <span class="island-mark tone-call">${icon('phone-call')}</span>
      <span class="island-copy"><strong>${esc(call.title || 'Call in progress')}</strong><small data-count-suffix="${esc(suffix)}">${esc(subline)}</small></span>
      <span class="island-actions">
        ${camera}
        <button class="island-btn only-icon" data-call="mute" title="${call.muted ? 'Unmute' : 'Mute'}" aria-label="${call.muted ? 'Unmute' : 'Mute'}">${icon(call.muted ? 'mic-off' : 'mic')}</button>
        <button class="island-btn only-icon" data-call="add" title="Add people" aria-label="Add people">${icon('user-plus')}</button>
        <button class="island-btn bad only-icon" data-call="hangup" title="Leave call" aria-label="Leave call">${icon('phone-off')}</button>
      </span></div>`;
    paintIcons(node);
    animateOpen(node);
    const timer = setInterval(() => {
      if (!state.call) { clearInterval(timer); return; }
      const sub = node.querySelector('.island-copy small');
      if (sub && !state.call.subtitle) sub.textContent = `${formatDuration(Date.now() - state.call.startedAt)}${sub.dataset.countSuffix || ''}`;
    }, 1000);
    state.durationTimer = timer;
  }

  /* ---------- markdown ---------- */
  // A small, safe subset: headings, lists, quotes, code fences, inline code,
  // bold, italics, links and rules. Everything is escaped first, so text in a
  // message can never inject markup.
  const mdEscape = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const mdHref = (href) => (/^(?:https?:\/\/|mailto:|#)/i.test(href) ? href : '');
  function mdInline(text) {
    const codes = [];
    let out = String(text ?? '').replace(/`([^`]+)`/g, (_, code) => {
      codes.push(`<code>${mdEscape(code)}</code>`);
      return `\u0000${codes.length - 1}\u0000`;
    });
    out = mdEscape(out);
    out = out.replace(/\[([^\]]+)\]\(([^()\s]+)\)/g, (whole, label, href) => {
      const safe = mdHref(href);
      return safe ? `<a href="${safe.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
    });
    // Emphasis inside bold (`**bold *and em***`) is rendered before the bold
    // wrapper, and the wrapper is parked in a placeholder so the italic pass
    // cannot reach inside it and cross the tags.
    const italics = (text) => text
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>');
    const strongs = [];
    const park = (inner) => {
      strongs.push(italics(inner));
      return `\u0001${strongs.length - 1}\u0001`;
    };
    out = out.replace(/\*\*([\s\S]+?)\*\*/g, (whole, inner) => park(inner));
    out = out.replace(/__([\s\S]+?)__/g, (whole, inner) => park(inner));
    out = italics(out);
    out = out.replace(/\u0001(\d+)\u0001/g, (whole, index) => `<strong>${strongs[Number(index)]}</strong>`);
    return out.replace(/\u0000(\d+)\u0000/g, (_, index) => codes[Number(index)]);
  }
  function mdHTML(source) {
    const text = String(source ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) return '';
    const out = [];
    let list = '';
    let quote = '';
    let fence = '';
    let open = false;
    const flushList = () => { if (list) { out.push(`<ul>${list}</ul>`); list = ''; } };
    const flushQuote = () => { if (quote) { out.push(`<blockquote>${mdInline(quote.replace(/\n+$/, ''))}</blockquote>`); quote = ''; } };
    const closeFence = () => {
      if (!open) return;
      out.push(`<pre><code>${mdEscape(fence.replace(/\n+$/, ''))}</code></pre>`);
      fence = '';
      open = false;
    };
    for (const line of text.split('\n')) {
      if (open) {
        if (/^```/.test(line.trim())) closeFence();
        else fence += `${line}\n`;
        continue;
      }
      if (/^```/.test(line.trim())) { flushList(); flushQuote(); open = true; fence = ''; continue; }
      if (!line.trim()) { flushList(); flushQuote(); continue; }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        flushList(); flushQuote();
        const level = Math.min(6, heading[1].length + 2);
        out.push(`<h${level}>${mdInline(heading[2])}</h${level}>`);
        continue;
      }
      if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
        flushQuote();
        list += `<li>${mdInline(line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''))}</li>`;
        continue;
      }
      if (/^\s*>\s?/.test(line)) {
        flushList();
        quote += `${line.replace(/^\s*>\s?/, '')}\n`;
        continue;
      }
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) { flushList(); flushQuote(); out.push('<hr>'); continue; }
      flushList(); flushQuote();
      out.push(`<p>${mdInline(line)}</p>`);
    }
    closeFence(); flushList(); flushQuote();
    return out.join('');
  }

  // A markdown message grows out of the island: the close button sits in the
  // top-right corner without overlapping the text, and any buttons a moderator
  // attached sit in one row at the bottom.
  function renderNote(item) {
    const node = root();
    if (!node) return;
    const entering = state.paintedId !== item.id;
    state.paintedId = item.id;
    node.dataset.kind = 'note';
    node.dataset.size = 'large';
    node.dataset.min = 'false';
    node.style.width = '';
    node.dataset.idle = 'false';
    node.dataset.open = 'true';
    node.title = '';
    const tone = item.tone ? `tone-${esc(item.tone)}` : '';
    const buttons = (item.buttons || []).map((button, index) => {
      const glyph = button.icon ? icon(button.icon) : '';
      const label = `<span>${esc(button.label || '')}</span>`;
      if (button.url && /^https?:/i.test(button.url)) {
        return `<a class="island-btn island-note-btn" href="${esc(button.url)}" target="_blank" rel="noopener noreferrer">${glyph}${label}</a>`;
      }
      return `<button class="island-btn island-note-btn" type="button" data-island-note-action="${index}">${glyph}${label}</button>`;
    }).join('');
    clearTimeout(state.swapTimer); state.swapTimer = 0;
    node.innerHTML = `<div class="island-body${entering ? ' is-entering' : ''}">
      <div class="island-note">
        <button class="island-note-close" type="button" data-island-close aria-label="Dismiss this message" title="Dismiss">${icon('x')}</button>
        <div class="island-note-head">
          <span class="island-mark ${tone}">${icon(item.icon || 'megaphone')}</span>
          <span class="island-copy"><strong>${esc(item.title || '')}</strong><small>${esc(item.caption || 'Global message')}</small></span>
        </div>
        <div class="island-note-md">${mdHTML(item.markdown)}</div>
        ${buttons ? `<div class="island-note-actions">${buttons}</div>` : ''}
      </div></div>`;
    node.querySelector('[data-island-close]')?.addEventListener('click', () => closeItem(item.id));
    node.querySelectorAll('[data-island-note-action]').forEach((button) => {
      button.addEventListener('click', () => {
        const action = (state.item?.buttons || [])[Number(button.dataset.islandNoteAction)];
        if (!action) return;
        try { action.onClick?.(); } catch (error) { console.warn('Island note action failed', error); }
      });
    });
    paintIcons(node);
    animateOpen(node);
  }

  function closeItem(id) {
    const item = state.item?.id === id ? state.item : state.queue.find((entry) => entry.id === id);
    dismiss(id);
    try { item?.onDismiss?.(); } catch (error) { console.warn('Island dismiss failed', error); }
  }

  function renderItem() {
    const node = root();
    if (!node) return;
    if (state.call) { renderCall(); return; }
    if (!state.item) { closeIsland(node); return; }
    const item = state.item;
    if (item.markdown) { renderNote(item); return; }
    const entering = state.paintedId !== item.id;
    state.paintedId = item.id;
    node.dataset.kind = item.kind || 'notice';
    node.dataset.size = item.size || '';
    node.dataset.min = 'false';
    node.style.width = '';
    node.title = item.text ? `${item.title || 'Flash Games'} — ${item.text}` : (item.title || '');
    node.dataset.idle = 'false';
    node.dataset.open = 'true';
    const tone = item.tone ? `tone-${esc(item.tone)}` : '';
    const mark = item.avatar
      ? `<span class="island-avatar"><img src="${esc(item.avatar)}" alt=""></span>`
      : `<span class="island-mark ${tone}">${icon(item.icon || 'sparkles')}</span>`;
    const actions = (item.actions || []).map((action, index) =>
      `<button class="island-btn ${action.tone === 'good' ? 'good' : action.tone === 'bad' ? 'bad' : ''}" data-island-action="${index}">${action.icon ? icon(action.icon) : ''}${action.label ? `<span>${esc(action.label)}</span>` : ''}</button>`
    ).join('');
    const progress = Number.isFinite(item.progress)
      ? `<div class="island-progress"><i style="width:${Math.max(0, Math.min(100, item.progress))}%"></i></div>`
      : '';
    clearTimeout(state.swapTimer); state.swapTimer = 0;
    node.innerHTML = `<div class="island-body${entering ? ' is-entering' : ''}">
      ${mark}
      <span class="island-copy"><strong>${esc(item.title || '')}</strong>${item.text ? `<small>${esc(item.text)}</small>` : ''}${progress}</span>
      ${actions ? `<span class="island-actions">${actions}</span>` : ''}
    </div>`;
    node.querySelectorAll('[data-island-action]').forEach((button) => {
      button.addEventListener('click', () => {
        const action = (state.item?.actions || [])[Number(button.dataset.islandAction)];
        if (!action) return;
        if (action.keepOpen !== true) dismiss(state.item.id);
        try { action.onClick?.(); } catch (error) { console.warn('Island action failed', error); }
      });
    });
    paintIcons(node);
    animateOpen(node);
  }

  function pump() {
    if (state.call) { renderCall(); return; }
    if (state.item || !state.queue.length) { renderItem(); return; }
    state.item = state.queue.shift();
    renderItem();
    schedule(state.item);
  }

  function notify(options = {}) {
    const item = {
      id: options.id || `island-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: options.title || 'Flash Games',
      text: options.text || '',
      icon: options.icon || 'sparkles',
      tone: options.tone || '',
      avatar: options.avatar || '',
      actions: Array.isArray(options.actions) ? options.actions.slice(0, 2) : [],
      markdown: options.markdown || '',
      caption: options.caption || '',
      buttons: Array.isArray(options.buttons) ? options.buttons.slice(0, 4) : [],
      onDismiss: typeof options.onDismiss === 'function' ? options.onDismiss : null,
      size: options.size || '',
      timeout: options.timeout ?? 5200,
      progress: Number.isFinite(options.progress) ? options.progress : undefined
    };
    const existing = state.item?.id === item.id ? state.item : state.queue.find((entry) => entry.id === item.id);
    if (existing) return update(item.id, item);
    if (state.call) { state.queue.push(item); return item.id; }
    state.queue.push(item);
    pump();
    return item.id;
  }

  function update(id, patch = {}) {
    if (state.item?.id === id) {
      state.item = { ...state.item, ...patch, id };
      renderItem();
      if (patch.timeout !== undefined) schedule(state.item);
    } else {
      const queued = state.queue.find((entry) => entry.id === id);
      if (queued) Object.assign(queued, patch);
    }
  }

  function dismiss(id) {
    if (state.call?.id === id) return endCall();
    if (state.item?.id === id) {
      clearTimer();
      state.item = null;
      if (state.queue.length) { swapToNext(); return; }
      pump();
      return;
    }
    state.queue = state.queue.filter((entry) => entry.id !== id);
  }

  function progress(id, data = {}) {
    const patch = { id, title: data.title, text: data.text, progress: data.percent, icon: 'download', timeout: 0 };
    if (state.item?.id === id || state.queue.some((entry) => entry.id === id)) return update(id, patch);
    return notify(patch);
  }

  function incomingCall(options = {}) {
    if (state.durationTimer) { clearInterval(state.durationTimer); state.durationTimer = 0; }
    const call = {
      id: options.id || `call-${Date.now()}`,
      incoming: true,
      from: options.from || {},
      kind: options.kind || 'audio',
      title: `${options.from?.name || 'Someone'} is calling`,
      subtitle: options.kind === 'video' ? 'Incoming video call' : 'Incoming voice call',
      avatar: options.from?.photo || '',
      onAccept: options.onAccept,
      onDecline: options.onDecline,
      timeout: 0
    };
    if (state.call) {
      state.call = null;
      state.minimized = false;
      clearTimeout(state.timer);
    }
    state.call = call;
    state.minimized = false;
    const node = root();
    if (!node) return;
    const entering = state.paintedId !== `call:${call.id}:incoming`;
    state.paintedId = `call:${call.id}:incoming`;
    node.dataset.kind = 'call';
    node.dataset.idle = 'false';
    node.dataset.min = 'false';
    node.dataset.open = 'true';
    node.dataset.size = '';
    node.style.width = '';
    node.innerHTML = `<div class="island-body${entering ? ' is-entering' : ''}">
      <span class="island-avatar"><img src="${esc(call.avatar || './offline/logo.png')}" alt=""></span>
      <span class="island-copy"><strong>${esc(call.title)}</strong><small>${esc(call.subtitle)}</small></span>
      <span class="island-actions">
        <button class="island-btn bad only-icon" data-call="decline" aria-label="Decline">${icon('phone-off')}</button>
        <button class="island-btn good only-icon" data-call="accept" aria-label="Accept">${icon('phone')}</button>
      </span></div>`;
    paintIcons(node);
    animateOpen(node);
  }

  function activeCall(options = {}) {
    const id = options.id || state.call?.id || `call-${Date.now()}`;
    const keepMinimized = state.call?.id === id && !state.call?.incoming && state.minimized;
    state.call = {
      id,
      incoming: false,
      startedAt: options.startedAt || Date.now(),
      title: options.title || 'Call in progress',
      subtitle: options.subtitle || '',
      people: options.people || [],
      muted: !!options.muted,
      video: options.video === true,
      cameraOff: !!options.cameraOff,
      onToggleMute: options.onToggleMute,
      onToggleCamera: options.onToggleCamera,
      onAdd: options.onAdd,
      onHangup: options.onHangup
    };
    state.minimized = keepMinimized;
    renderCall();
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (!state.call || state.call.incoming) return;
      state.minimized = true;
      renderCall();
    }, 6000);
  }

  function endCall() {
    if (!state.call) return;
    if (state.durationTimer) { clearInterval(state.durationTimer); state.durationTimer = 0; }
    state.call = null;
    state.minimized = false;
    clearTimer();
    setTimeout(() => {
      const node = root();
      if (node) { node.dataset.min = 'false'; node.style.width = ''; }
      pump();
    }, 200);
  }

  function reset() {
    clearTimer();
    clearTimeout(state.closeTimer);
    clearTimeout(state.heightTimer);
    clearTimeout(state.swapTimer);
    if (state.durationTimer) clearInterval(state.durationTimer);
    state.queue = [];
    state.item = null;
    state.call = null;
    state.minimized = false;
    state.paintedId = '';
    renderItem();
  }

  // Call controls are delegated: the island's DOM is rebuilt on every state
  // change, so per-render listeners would die with their nodes.
  document.addEventListener('click', (event) => {
    const node = event.target.closest('#island');
    if (!node) return;
    const control = event.target.closest('[data-call]');
    if (!control) {
      if (state.call && state.minimized) {
        state.minimized = false;
        renderCall();
        clearTimeout(state.timer);
        state.timer = setTimeout(() => { if (state.call && !state.call.incoming) { state.minimized = true; renderCall(); } }, 6000);
      }
      return;
    }
    const action = control.dataset.call;
    if (action === 'accept') {
      const accept = state.call?.onAccept;
      if (state.call) state.call.incoming = false;
      try { accept?.(); } catch (error) { console.warn('Accept failed', error); }
      return;
    }
    if (action === 'decline') {
      const decline = state.call?.onDecline;
      endCall();
      try { decline?.(); } catch (error) { console.warn('Decline failed', error); }
      return;
    }
    if (!state.call) return;
    if (action === 'camera') { try { state.call.onToggleCamera?.(); } catch {} return; }
    if (action === 'mute') {
      state.call.muted = !state.call.muted;
      try { state.call.onToggleMute?.(state.call.muted); } catch (error) { console.warn('Mute failed', error); }
      renderCall();
      return;
    }
    if (action === 'add') { try { state.call.onAdd?.(); } catch (error) { console.warn('Add failed', error); } return; }
    if (action === 'hangup') { try { state.call.onHangup?.(); } catch {} endCall(); }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderItem, { once: true });
  } else {
    renderItem();
  }

  window.FlashIsland = Object.freeze({ notify, update, dismiss, progress, incomingCall, activeCall, endCall, reset, current: () => state.item || state.call });
})();
