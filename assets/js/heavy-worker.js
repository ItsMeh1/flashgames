/* Flash Games — off-main-thread work.
 *
 * The catalogue search scores every game on each keystroke, the save-data
 * inspector decodes Base64/JWT/hex payloads that can be megabytes long, and
 * the tunnel gunzips every compressed body. All of them are pure functions,
 * so they run here instead of competing with rendering, input and streamed
 * model output on the main thread.
 *
 * The implementations live in heavy-core.js, which the page also loads: this
 * file is only the message boundary, so the two paths cannot drift apart.
 */
'use strict';

importScripts('heavy-core.js');

const core = self.FlashHeavyCore;

async function prepareCached(payload) {
  let html = typeof payload.html === 'string' ? payload.html : null;
  if (html == null) {
    if (!payload.source || typeof caches === 'undefined') return null;
    const cache = await caches.open(payload.cacheName || 'flash-games-cache');
    const hit = await cache.match(payload.source);
    if (!hit) return null;
    html = await hit.text();
  }
  const doc = core.prepareDocument(html, payload.source, payload.game || {}, payload.opts || null, payload.base);
  const blob = new Blob([doc], { type: 'text/html' });
  return { blob, bytes: blob.size };
}

self.onmessage = async (event) => {
  const { id, task, payload } = event.data || {};
  try {
    let result;
    if (task === 'search') result = core.search(payload || {});
    else if (task === 'inspect') result = core.inspect(payload?.text);
    else if (task === 'binary') result = core.binaryInfo(new Uint8Array(payload?.bytes || new ArrayBuffer(0)));
    else if (task === 'decode') result = await core.decodeBody(new Uint8Array(payload?.bytes || new ArrayBuffer(0)), payload?.encoding);
    else if (task === 'text') result = core.decodeText(new Uint8Array(payload?.bytes || new ArrayBuffer(0)));
    else if (task === 'prepare') result = await prepareCached(payload || {});
    else throw new Error(`Unknown task: ${task}`);
    self.postMessage({ id, ok: true, result });
  } catch (error) {
    self.postMessage({ id, ok: false, error: String(error?.message || error) });
  }
};
