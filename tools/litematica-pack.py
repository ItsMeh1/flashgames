#!/usr/bin/env python3
"""Build the Litematica 26.4 page from the 26.4 Speed Edition client.

Eaglercraft Litematica
(https://github.com/mark-c-maker/Litematica-for-Eaglercraft-26.4) is a Lua mod
for Eaglercraft 26.4's Zeus mod system, not a client of its own. The site
ships it as 26.4 SE plus the mod:

  offline/26.4-fast.html  ->  offline/litematica-26.4-fast.html

The copy gets one script before the boot module. Before the game starts, the
script saves the mod in the game's own mods folder and lists it in
zeus/mods.json inside the worlds IndexedDB database, so the Mods menu already
shows "Eagler Litematica 1.9.3" enabled. The boot module waits for that script
(`await window.__litematicaReady`), which never rejects: if storage or the
fetch fails, the client still starts. A mod that is already listed (installed,
updated or turned off by the player) is left alone.

The zip next to the page, offline/litematica/eagler-litematica-1.9.3.zip, is
upstream's release zip in the form the game keeps after Mods -> Import mod
(entries stored with method 0, no compression, 1980 dates). The upstream
deflate zip is not listed by the Mods menu when it is dropped in unchanged.

The page streams its payloads from offline/26.4-parts/, the same files 26.4 SE
reads. Run this tool again if 26.4 SE is repacked.

Usage:
  tools/litematica-pack.py
"""
import sys

SOURCE = "offline/26.4-fast.html"
TARGET = "offline/litematica-26.4-fast.html"

PREINSTALL = '''<script type="text/javascript">
\t/*
\t * Eaglercraft Litematica preinstall.
\t *
\t * Eaglercraft 26.4 (Zeus) keeps its mods in the same IndexedDB filesystem
\t * as its worlds: zeus/mods/<id>.zip plus the list in zeus/mods.json. This
\t * bundled client installs Eagler Litematica once, before the game boots,
\t * so the Mods menu lists it already enabled. If the mod is already listed
\t * (installed, updated or turned off by the player), it is left alone with
\t * its settings and saved data. Every failure is ignored so the client
\t * still starts even when storage is unavailable.
\t */
\twindow.__litematicaReady = (async function () {
\t\t"use strict";
\t\tvar DB = "_net_lax1dude_eaglercraft_v1_8_internal_PlatformFilesystem_1_8_8_worlds";
\t\tvar STORE = "filesystem";
\t\tvar ID = "eagler-litematica";
\t\tvar MOD = "zeus/mods/" + ID + ".zip";
\t\tvar LIST = "zeus/mods.json";
\t\ttry {
\t\t\tvar zipUrl = new URL("litematica/eagler-litematica-1.9.3.zip", window.__flashGameBase || document.baseURI).href;
\t\t\tvar res = await fetch(zipUrl);
\t\t\tif (!res.ok) return;
\t\t\tvar zip = await res.arrayBuffer();
\t\t\tvar db = await new Promise(function (resolve, reject) {
\t\t\t\tvar req = indexedDB.open(DB);
\t\t\t\t// A new database: the game's filesystem store is keyed by the full path.
\t\t\t\treq.onupgradeneeded = function () {
\t\t\t\t\tvar d = req.result;
\t\t\t\t\tif (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: ["path"] });
\t\t\t\t};
\t\t\t\treq.onsuccess = function () { resolve(req.result); };
\t\t\t\treq.onerror = function () { reject(req.error || new Error("open failed")); };
\t\t\t\treq.onblocked = function () { reject(new Error("open blocked")); };
\t\t\t});
\t\t\ttry {
\t\t\t\tif (!db.objectStoreNames.contains(STORE)) return;
\t\t\t\tawait new Promise(function (resolve, reject) {
\t\t\t\t\tvar tx = db.transaction(STORE, "readwrite");
\t\t\t\t\tvar store = tx.objectStore(STORE);
\t\t\t\t\t// The store key is the full path array, not a plain string.
\t\t\t\t\tvar read = store.get([LIST]);
\t\t\t\t\tread.onsuccess = function () {
\t\t\t\t\t\tvar rec = read.result;
\t\t\t\t\t\tvar next = null;
\t\t\t\t\t\tif (rec && rec.data) {
\t\t\t\t\t\t\ttry { next = JSON.parse(new TextDecoder().decode(rec.data)); } catch (e) { next = null; }
\t\t\t\t\t\t}
\t\t\t\t\t\t// Already listed (or turned off by the player): leave the copy,
\t\t\t\t\t\t// its settings and its saved schematics alone.
\t\t\t\t\t\tif (next && Array.isArray(next.mods) && next.mods.some(function (mod) { return mod && mod.id === ID; })) return;
\t\t\t\t\t\tif (!next || typeof next !== "object" || Array.isArray(next)) next = {};
\t\t\t\t\t\tvar mods = Array.isArray(next.mods) ? next.mods.slice() : [];
\t\t\t\t\t\tmods.push({ enabled: true, id: ID });
\t\t\t\t\t\t// Keep every other installed mod and its on/off state; the game
\t\t\t\t\t\t// writes this file as {"format": 1, "mods": [...]}.
\t\t\t\t\t\tvar out = { format: next.format === undefined ? 1 : next.format, mods: mods };
\t\t\t\t\t\tfor (var key in next) if (key !== "format" && key !== "mods") out[key] = next[key];
\t\t\t\t\t\t// Directory markers the game writes for its own folders.
\t\t\t\t\t\tstore.put({ path: "zeus/.eaglerfsdir", data: new ArrayBuffer(0) });
\t\t\t\t\t\tstore.put({ path: "zeus/mods/.eaglerfsdir", data: new ArrayBuffer(0) });
\t\t\t\t\t\tstore.put({ path: MOD, data: zip });
\t\t\t\t\t\tstore.put({ path: LIST, data: new TextEncoder().encode(JSON.stringify(out, null, 2)).buffer });
\t\t\t\t\t};
\t\t\t\t\ttx.oncomplete = function () { resolve(); };
\t\t\t\t\ttx.onerror = function () { reject(tx.error || new Error("write failed")); };
\t\t\t\t\ttx.onabort = function () { reject(tx.error || new Error("write aborted")); };
\t\t\t\t});
\t\t\t} finally {
\t\t\t\ttry { db.close(); } catch (e) {}
\t\t\t}
\t\t} catch (e) {}
\t})();
</script>
'''

BOOT_OPEN = b'<script type="module">\n\t\t(async () => {\n\t\t\ttry {\n\t\t\t\twindow.__eagPrepareInlineAssets();'
BOOT_AWAIT = (b'\t\t\t\t// Wait for the bundled Eagler Litematica mod before the game reads its mods.\n'
              b'\t\t\t\tawait window.__litematicaReady;\n')


def main():
    src = open(SOURCE, 'rb').read()
    assert b'__litematicaReady' not in src, SOURCE + ': already carries the preinstall'
    assert src.count(BOOT_OPEN) == 1, SOURCE + ': boot module not found'
    marker = b'<script type="module">'
    at = src.find(marker)
    assert at > 0, SOURCE + ': no module script'
    boot = src[at:].replace(
        BOOT_OPEN,
        b'<script type="module">\n\t\t(async () => {\n\t\t\ttry {\n' + BOOT_AWAIT +
        b'\t\t\t\twindow.__eagPrepareInlineAssets();', 1)
    # Keep everything before the module, add the preinstall, then the boot module.
    out = src[:at] + PREINSTALL.encode('utf-8') + boot
    assert out.replace(PREINSTALL.encode('utf-8'), b'', 1).replace(BOOT_AWAIT, b'', 1) == src
    open(TARGET, 'wb').write(out)
    print('wrote %s (%d bytes)' % (TARGET, len(out)))


if __name__ == '__main__':
    sys.exit(main())
