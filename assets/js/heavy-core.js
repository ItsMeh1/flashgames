/* Flash Games — shared heavy-lifting code.
 *
 * One implementation of the catalogue scorer and the save-data decoder, used
 * both by the page (window.FlashHeavyCore) and by heavy-worker.js
 * (self.FlashHeavyCore via importScripts). Keeping it in one file is what
 * stops the two copies from drifting: the worker answers must match the
 * inline fallback exactly, or search results would change depending on
 * whether the worker was available.
 *
 * Nothing here touches the DOM, storage or the network.
 */
(() => {
  'use strict';

  const INSPECT_LIMIT = 200000;
  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
    copy: '\u00a9', reg: '\u00ae', trade: '\u2122', hellip: '\u2026',
    mdash: '\u2014', ndash: '\u2013', laquo: '\u00ab', raquo: '\u00bb'
  };

  function bytesFromBinary(binary) {
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 255;
    return bytes;
  }

  function utf8(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return ''; }
  }

  function printable(text) {
    if (!text) return 0;
    let good = 0, total = 0;
    for (const char of text) {
      const code = char.codePointAt(0);
      total += 1;
      if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) good += 1;
    }
    return total ? good / total : 0;
  }

  function hexPreview(bytes) {
    return Array.from(bytes.slice(0, 160)).map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
  }

  function readableStrings(bytes) {
    const out = [];
    let run = '';
    const push = () => { if (run.length >= 4) out.push(run); run = ''; };
    for (const byte of bytes) {
      if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127)) run += String.fromCharCode(byte);
      else push();
      if (out.length >= 80) break;
    }
    push();
    return out;
  }

  function binaryInfo(bytes) {
    if (bytes.length > 2000000) {
      return {
        kind: 'Binary', chain: ['Binary'],
        preview: `Binary value \u00b7 ${bytes.length.toLocaleString()} bytes\nPreview skipped to keep DevTools responsive.`,
        note: 'Large binary value.'
      };
    }
    const text = utf8(bytes);
    const clean = text && printable(text) > .9 ? text : '';
    const runs = clean ? [] : readableStrings(bytes);
    const preview = clean || (runs.length
      ? `Readable strings\n${runs.join('\n')}\n\nHex preview\n${hexPreview(bytes)}`
      : `Hex preview\n${hexPreview(bytes)}`);
    return {
      kind: clean ? 'Text' : 'Binary',
      chain: clean ? ['Text'] : ['Binary'],
      preview: preview.slice(0, 14000),
      note: clean
        ? `Decoded UTF-8 \u00b7 ${bytes.length.toLocaleString()} bytes`
        : `${bytes.length.toLocaleString()} bytes \u00b7 readable strings and hex preview`
    };
  }

  function b64Bytes(text) {
    const clean = String(text).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = clean + '='.repeat((4 - clean.length % 4) % 4);
    return bytesFromBinary(atob(padded));
  }

  function hexBytes(text) {
    const clean = text.replace(/^0x/i, '');
    const bytes = new Uint8Array(clean.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return bytes;
  }

  function decodeEntities(text) {
    return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/gi, (match, body) => {
      if (body[0] === '#') {
        const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        try { return String.fromCodePoint(code); } catch { return match; }
      }
      const named = NAMED_ENTITIES[body.toLowerCase()];
      return named === undefined ? match : named;
    });
  }

  function readJwt(text) {
    const match = /^([A-Za-z0-9_-]{8,})\.([A-Za-z0-9_-]{8,})\.([A-Za-z0-9_-]*)$/.exec(text);
    if (!match) return null;
    try {
      const decode = (part) => JSON.parse(utf8(b64Bytes(part)));
      const header = decode(match[1]);
      const payload = decode(match[2]);
      return {
        kind: 'JWT', chain: ['JWT', 'JSON'],
        preview: `Header\n${JSON.stringify(header, null, 2)}\n\nPayload\n${JSON.stringify(payload, null, 2)}`,
        note: 'JWT header and payload decoded. The signature is not verified.'
      };
    } catch { return null; }
  }

  function readHex(text) {
    const match = /^(?:0x)?([0-9a-f]{8,})$/i.exec(text);
    if (!match || match[1].length % 2) return null;
    const bytes = hexBytes(match[1]);
    const decoded = utf8(bytes);
    if (decoded && printable(decoded) > .85) {
      return { kind: 'Hex', chain: ['Hex'], preview: decoded, note: 'Decoded hexadecimal bytes to text.' };
    }
    return { kind: 'Hex', chain: ['Hex', 'Binary'], preview: hexPreview(bytes), note: 'Hexadecimal bytes; no readable text encoding.' };
  }

  function readBase64(text, depth) {
    if (text.length < 8 || text.length % 4 === 1 || /[^A-Za-z0-9+/=_-]/.test(text)) return null;
    if (/^[0-9a-f]+$/i.test(text)) return null;
    if (text.length < 16 && !text.includes('=')) return null;
    let bytes;
    try { bytes = b64Bytes(text); } catch { return null; }
    if (!bytes.length) return null;
    const decoded = utf8(bytes);
    if (decoded && printable(decoded) > .85) {
      const inner = inspect(decoded, depth + 1);
      const nested = inner.kind !== 'Text' && inner.kind !== 'Empty' && inner.kind !== 'Opaque';
      return {
        kind: 'Base64',
        chain: ['Base64', ...(nested ? inner.chain : [])],
        preview: nested ? inner.preview : decoded,
        note: `Decoded Base64 to UTF-8.${nested ? ` Nested format: ${inner.chain.join(' \u2192 ')}.` : ''}`
      };
    }
    const hasRange = /[A-Z]/.test(text) && /[a-z]/.test(text) && /\d/.test(text);
    if (text.includes('=') || hasRange) {
      return {
        kind: 'Base64', chain: ['Base64', 'Binary'], preview: hexPreview(bytes),
        note: 'Base64 decoded to binary data. It may be compressed or encrypted; no decryption key is available here.'
      };
    }
    return null;
  }

  function inspect(raw, depth = 0) {
    const text = String(raw ?? '');
    if (!text) return { kind: 'Empty', chain: ['Empty'], preview: '(empty value)', note: '' };
    if (text.length > INSPECT_LIMIT) {
      return {
        kind: 'Large', chain: ['Large'], preview: text.slice(0, 12000),
        note: `Value is ${text.length.toLocaleString()} characters; auto-decoding is paused for very large values.`
      };
    }
    const trimmed = text.trim();
    if (!trimmed) return { kind: 'Text', chain: ['Text'], preview: text, note: '' };
    if (depth > 2) return { kind: 'Text', chain: ['Text'], preview: text, note: '' };

    if (/^[\[{]/.test(trimmed)) {
      try {
        const parsed = JSON.parse(trimmed);
        return { kind: 'JSON', chain: ['JSON'], preview: JSON.stringify(parsed, null, 2), note: 'Valid JSON, pretty-printed.' };
      } catch {}
    }
    if (/^"/.test(trimmed)) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string' && parsed !== trimmed) {
          const inner = inspect(parsed, depth + 1);
          if (inner.kind !== 'Text' && inner.kind !== 'Empty') {
            return { kind: inner.kind, chain: ['JSON string', ...inner.chain], preview: inner.preview, note: inner.note };
          }
        }
      } catch {}
    }

    const jwt = readJwt(trimmed);
    if (jwt) return jwt;

    if (/%[0-9a-f]{2}/i.test(trimmed)) {
      try {
        const decoded = decodeURIComponent(trimmed.replace(/\+/g, ' '));
        if (decoded && decoded !== trimmed) {
          const inner = inspect(decoded, depth + 1);
          const nested = inner.kind !== 'Text' && inner.kind !== 'Empty' && inner.kind !== 'Opaque';
          return {
            kind: 'URL', chain: ['URL', ...(nested ? inner.chain : [])],
            preview: nested ? inner.preview : decoded,
            note: `Decoded URL encoding.${nested ? ` Nested format: ${inner.chain.join(' \u2192 ')}.` : ''}`
          };
        }
      } catch {}
    }

    if (/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]+);/i.test(trimmed)) {
      const decoded = decodeEntities(trimmed);
      if (decoded !== trimmed) return { kind: 'HTML', chain: ['HTML entities'], preview: decoded, note: 'Decoded HTML entities.' };
    }

    const hex = readHex(trimmed);
    if (hex) return hex;

    const base64 = readBase64(trimmed, depth);
    if (base64) return base64;

    if (text.length >= 32 && !/\s/.test(text) && /^[A-Za-z0-9+/=_-]+$/.test(text)) {
      return {
        kind: 'Opaque', chain: ['Opaque'], preview: text,
        note: 'No supported encoding detected; this looks high-entropy. It may be encrypted or a random token.'
      };
    }
    return { kind: 'Text', chain: ['Text'], preview: text, note: '' };
  }

  /* ───────────────────────── catalogue search ───────────────────────── */

  function fuzzyScore(query, name) {
    const haystack = String(name || '').toLowerCase();
    if (!query) return 1;
    if (haystack === query) return 1000;
    if (haystack.startsWith(query)) return 900 - Math.min(200, haystack.length);
    const direct = haystack.indexOf(query);
    if (direct >= 0) return 700 - Math.min(400, direct) + (direct === 0 || /[\s\-_:.!]/.test(haystack[direct - 1]) ? 40 : 0);
    // Subsequence walk with a continuity bonus (maRetc -> "Mario Kart"-ish).
    let score = 0, cursor = -1, streak = 0, hit = 0;
    for (const ch of query) {
      const at = haystack.indexOf(ch, cursor + 1);
      if (at < 0) return 0;
      score += at === cursor + 1 ? 6 + streak : 3;
      streak = at === cursor + 1 ? Math.min(12, streak + 1) : 0;
      if (at === 0 || /[\s\-_:.!]/.test(haystack[at - 1] || '')) score += 12;
      cursor = at; hit += 1;
    }
    return Math.min(320, score + hit) - Math.min(160, (haystack.length - cursor) / 4);
  }

  function zoneOk(game, zone, installed) {
    if (zone === 'all') return true;
    if (zone === 'mine') return installed.has(game.id);
    if (zone === 'offline') return game.zone !== 'LUMIN' && game.source !== 'Flash Exclusive';
    if (zone === 'exclusive') return game.source === 'Flash Exclusive' || game.zone === 'FLASH EXCLUSIVE';
    if (zone === 'eagler') return game.zone === 'EAGLECRAFT' || /eagler/i.test(`${game.name} ${game.category} ${(game.tags || []).join(' ')}`);
    if (zone === 'online') return game.zone === 'LUMIN';
    if (zone === 'custom') return game.zone === 'CUSTOM' || !!game.custom;
    return true;
  }

  // Takes plain game records and returns the ordered ids of the best matches.
  // The page maps those ids back to its live objects; the worker just returns
  // them. Keeping the scorer here is what makes both paths identical.
  function search(payload = {}) {
    const query = String(payload.query || '').trim().toLowerCase();
    const zone = payload.zone || 'all';
    const installed = new Set(payload.installed || []);
    const games = Array.isArray(payload.games) ? payload.games : [];
    const scored = [];
    for (const game of games) {
      if (!zoneOk(game, zone, installed)) continue;
      const nameScore = fuzzyScore(query, game.name || '');
      const tagScore = fuzzyScore(query, game.category || '');
      const zoneScore = fuzzyScore(query, game.zone || '');
      const extra = query && `${(game.tags || []).join(' ')}`.toLowerCase().includes(query) ? 120 : 0;
      const best = Math.max(nameScore, tagScore * 0.6, zoneScore * 0.5, extra);
      if (best <= 0) continue;
      scored.push({ id: game.id, name: game.name || '', score: best + (installed.has(game.id) ? 45 : 0) });
    }
    scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return scored.slice(0, 48).map((entry) => entry.id);
  }

  /* ───────────────────────── stream decoding ───────────────────────── */

  // gzip/deflate bodies from the tunnel and UTF-8 decoding of large files are
  // the two jobs that used to freeze the page for a moment. Both are pure, so
  // the worker runs them and the page keeps painting.
  async function decodeBody(bytes, encoding) {
    const enc = String(encoding || '').toLowerCase().trim();
    if (!enc || enc === 'identity' || !bytes || !bytes.length) return { bytes, decoded: false };
    if (typeof DecompressionStream !== 'function' || typeof Blob !== 'function') return { bytes, decoded: false };
    const formats = enc === 'gzip' ? ['gzip'] : enc === 'deflate' ? ['deflate', 'deflate-raw'] : [];
    for (const fmt of formats) {
      try {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(fmt));
        const buf = await new Response(stream).arrayBuffer();
        return { bytes: new Uint8Array(buf), decoded: true };
      } catch (e) {}
    }
    return { bytes, decoded: false };
  }

  function decodeText(bytes) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  /* ───────────────────── prepared game documents ───────────────────── */

  const PERF_CLIENT_FILE = /\/offline\/26\.3-stable(?:-fast)?\.html(?:$|[?#])/i;
  // Every Minecraft client in ./offline/ is a heavy Wasm build. Flash Games
  // prepares their pages, so they can all get the same pixel budget and the
  // memory-saving flags before their boot scripts run.
  function looksEagler(source, game, doc) {
    const file = String(source || '');
    // The document itself is the reliable marker: every Eaglercraft build
    // (SE, Lunar, Dawn, Astra, WurstX, PixelClient, Bedrock, older clients)
    // carries its name in the page. Names and URLs are only a fallback.
    if (/eaglercraft|__eagler|__eagFastParts/i.test(String(doc || ''))) return true;
    if (/\/offline\/bedrock\//i.test(file)) return true;
    const label = [game?.zone, game?.category, game?.name, game?.rawUrl, game?.url, file].filter(Boolean).join(' ');
    return /eaglercraft|eagler|oneclient|flashclient|pixelclient|astraclient|wurstx|shadownet|tuff[ _-]?client|resent[ _-]?client|lunar[-_ ]?26|dawn[-_ ]?26/i.test(label)
      || /\/offline\/(?:26\.[234]|1\.\d+|oneclient|astra\d*|wurstx|lunar-|dawn-)[^/]*\.html?(?:$|[?#])/i.test(file);
  }
  const EAGLER_WISP_RELAYS = [
    'wss://relay.deev.is/',
    'wss://relay.lax1dude.net/',
    'wss://relay.shhnowisnottheti.me/'
  ];

  function perfBootScript() {
    return '<script>(function(){try{if(/[?&]hd=1(?:&|$)/.test(location.search))return;var d=window.devicePixelRatio||1,P=1500000,R=1.5,N=1;function r(){var p=Math.max(1,window.innerWidth)*Math.max(1,window.innerHeight);return Math.min(d,R,Math.max(N,Math.sqrt(P/p)));}if(r()<d-0.01)Object.defineProperty(window,"devicePixelRatio",{configurable:true,get:r});}catch(e){}})</script>';
  }

  function eaglerMemoryBootScript() {
    // A cached copy of an older Eaglercraft page assigns the hard-cap flag
    // from its own URL parameter after this script runs. Make the window
    // property return true unless the launch explicitly contains chunkunload=,
    // so the cap also applies to pages cached before this release.
    return '<script>window.__flashMemorySaver=true;(function(){try{if(!/[?&]chunkunload=/.test(location.search))Object.defineProperty(window,"__eaglerChunkUnloadHardCap",{configurable:true,get:function(){return true;},set:function(){}});}catch(e){window.__eaglerChunkUnloadHardCap=true;}})();</script>';
  }

  function applyEaglerRepairs(doc) {
    // Launch-time repairs for cached copies of older Eaglercraft pages. They
    // run on the cached text, so no large re-download is needed.
    if (doc.includes('function chooseMeshWorkerCount')) {
      doc = doc.replace(/(function chooseMeshWorkerCount\(\)\s*\{[\s\S]{0,500}?)return\s+-1;/, (match, head) => head + 'var mem=Number((window.navigator&&window.navigator.deviceMemory)||0);return mem>0&&mem<=4?0:1;');
    }
    if (doc.includes('var compressed = (function () { var x = new XMLHttpRequest(); x.open(')) {
      doc = doc.replace('var compressed = (function () { var x = new XMLHttpRequest(); x.open(', 'var compressed = (function () { var x = new OriginalXHR(); x.open(');
    }
    return doc;
  }

  function webgpuBootScript() {
    return '<script>(function(){try{if(!(navigator.gpu&&typeof navigator.gpu.requestAdapter==="function"))return;if(/[?&](?:webgl|webgl2)=1(?:&|$)/.test(location.search))return;var P=URLSearchParams.prototype,has=P.has;P.has=function(k){if(String(k)==="webgpu"&&!has.call(this,"webgpu"))return !(has.call(this,"webgl")||has.call(this,"webgl2"));return has.call(this,k);};}catch(e){}})</script>';
  }

  function tunnelLogBootScript() {
    return '<script>(function(){try{var Native=window.WebSocket;if(!Native||Native.__flashTunnelLog)return;function Wrapped(url,protocols){var ws=protocols===undefined?new Native(url):new Native(url,protocols);if(!/^wss:\\/\\//i.test(String(url)))return ws;var started=Date.now();var rec={url:String(url),at:started,opened:0,closed:0,code:null,reason:""};(window.__flashTunnels=window.__flashTunnels||[]).push(rec);ws.addEventListener("open",function(){rec.opened=Date.now();});ws.addEventListener("close",function(e){var lived=Math.round((Date.now()-started)/1000);rec.closed=Date.now();rec.code=e.code;rec.reason=e.reason||"";try{console.warn("[flash tunnel] closed",String(url),"code",e.code,"reason",e.reason||"(none)","after",lived+"s");}catch(x){}});return ws;}Wrapped.prototype=Native.prototype;try{Object.assign(Wrapped,Native);}catch(x){}Wrapped.__flashTunnelLog=true;window.WebSocket=Wrapped;}catch(e){}})()</script>';
  }

  function egAudioBootScript() {
    return '<script>(function(){try{if(localStorage.getItem("flashgames.eagler.music")!=="off")return;var mute=function(el){try{el.muted=true;el.volume=0;}catch(e){}};var play=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){mute(this);return play.apply(this,arguments);};document.addEventListener("DOMContentLoaded",function(){var list=document.querySelectorAll("audio");for(var i=0;i<list.length;i++)mute(list[i]);},{once:true});new MutationObserver(function(records){records.forEach(function(record){var nodes=record.addedNodes;for(var i=0;i<nodes.length;i++){var node=nodes[i];if(node&&node.nodeType===1&&String(node.tagName).toUpperCase()==="AUDIO")mute(node);}});}).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}})</script>';
  }

  // The pure HTML repair pass for a cached game document. The page runs it
  // inline as a fallback; heavy-worker runs the same function so a large
  // cached page is read and rebuilt without blocking the main thread.
  function prepareDocument(html, source, game, opts, baseURI) {
    let doc = String(html || '');
    if (!doc) return doc;
    let base = '';
    try { base = new URL(String(source || ''), baseURI || 'about:blank').href; } catch {}
    const boot = [];
    if (opts && opts.server) {
      boot.push(`<script>window.__flashJoinServer=${JSON.stringify(String(opts.server)).replace(/</g, '\\u003c')};</script>`);
      boot.push(tunnelLogBootScript());
    }
    if (opts && Number.isInteger(opts.relayIndex) && opts.relayIndex >= 0 && opts.relayIndex <= 2) {
      const relayUrl = EAGLER_WISP_RELAYS[opts.relayIndex];
      if (relayUrl && doc.includes(relayUrl)) {
        boot.push(`<script>window.__flashRelayIndex=${opts.relayIndex};</script>`);
        doc = doc.replace(
          'var relayId = Math.floor(Math.random() * 3);',
          'var relayId = (typeof window.__flashRelayIndex === "number" ? window.__flashRelayIndex : Math.floor(Math.random() * 3));'
        );
      }
    }
    if (base && !/<base\b/i.test(doc)) boot.push(`<base href="${base.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`);
    if (base) boot.push(`<script>window.__flashGameBase=${JSON.stringify(base).replace(/</g, '\\u003c')};</script>`);
    if (base) {
      doc = doc.replace(/(<base\b[^>]*?href\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i, (match, lead, dq, sq, bare) => {
        const href = dq ?? sq ?? bare ?? '';
        if (!href || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(href)) return match;
        const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
        try { return lead + quote + new URL(href, base).href.split('"').join('%22') + quote; } catch { return match; }
      });
    }
    const eagler = looksEagler(source, game, doc);
    if (eagler) doc = applyEaglerRepairs(doc);
    // Eaglercraft builds draw at the device's full pixel ratio and keep large
    // worlds in memory. Cap the canvas near 1.5 MP and turn on the client's
    // hard chunk-unload cap so one client does not grow to many gigabytes in
    // the site tab. ?hd=1 and ?chunkunload=off still opt out for a launch.
    if ((eagler || game?.perf || PERF_CLIENT_FILE.test(String(source || ''))) && !/P=1500000/.test(doc)) boot.push(perfBootScript());
    if (eagler) boot.push(eaglerMemoryBootScript());
    if (!/flashgames\.eagler\.music/.test(doc)) boot.push(egAudioBootScript());
    if ((/\/offline\/26\.[23](?:[^/]*)\.html(?:$|[?#])/i.test(String(source || ''))
      || /\/minecraft-web\.html(?:$|[?#])/i.test(String(source || '')))
      && !/URLSearchParams\.prototype/.test(doc)) boot.push(webgpuBootScript());
    doc = doc.replace(
      'T.base = new URL(".", location.href).href;',
      'T.base = (function(){try{return new URL(".", document.baseURI || location.href).href;}catch(e){return String(location.href||"").replace(/[#?].*$/,"");}})();'
    );
    doc = doc.replace(
      'var socket = protocols === undefined ? new NativeWebSocket(url) : new NativeWebSocket(url, protocols);',
      'var __h = String(url).replace(/^wss?:\\/\\//i, "").split(/[\\/:?#]/)[0].toLowerCase(); var __pl = [].concat(protocols == null ? [] : protocols).filter(function (p) { return !(p === "socket-v1" && (__h === "arch.mc" || /\\.arch\\.mc$/.test(__h))); }); var socket = __pl.length === 0 ? new NativeWebSocket(url) : new NativeWebSocket(url, __pl);'
    );
    if (PERF_CLIENT_FILE.test(String(source || '')) && doc.includes('Multi-server build switch')) {
      doc = doc.replace(/<script>\s*\/\* Multi-server build switch:[\s\S]*?<\/script>\s*/, '');
    }
    if (boot.length) {
      const block = '\n' + boot.join('\n');
      if (/<head(\s[^>]*)?>/i.test(doc)) doc = doc.replace(/<head(\s[^>]*)?>/i, (m) => m + block);
      else if (/<html(\s[^>]*)?>/i.test(doc)) doc = doc.replace(/<html(\s[^>]*)?>/i, (m) => m + block);
      else doc = block + '\n' + doc;
    }
    if (/RufflePlayer|ruffle-rs|\bruffle\b/i.test(doc) && !/allowScriptAccess/i.test(doc)) {
      const ruffleBoot = '<script>window.RufflePlayer=window.RufflePlayer||{};window.RufflePlayer.config=Object.assign({allowScriptAccess:true,autoplay:"on",unmuteOverlay:"hidden"},window.RufflePlayer.config||{});</script>';
      if (/<head(\s[^>]*)?>/i.test(doc)) doc = doc.replace(/<head(\s[^>]*)?>/i, (m) => m + '\n' + ruffleBoot);
      else doc = ruffleBoot + '\n' + doc;
    }
    return doc;
  }

  const api = { inspect, binaryInfo, search, fuzzyScore, zoneOk, decodeBody, decodeText, prepareDocument };
  if (typeof window !== 'undefined') window.FlashHeavyCore = api;
  else self.FlashHeavyCore = api;
})();
