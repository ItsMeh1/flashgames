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

  const api = { inspect, binaryInfo, search, fuzzyScore, zoneOk, decodeBody, decodeText };
  if (typeof window !== 'undefined') window.FlashHeavyCore = api;
  else self.FlashHeavyCore = api;
})();
