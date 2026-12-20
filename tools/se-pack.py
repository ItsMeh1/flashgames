#!/usr/bin/env python3
"""Pack an Eaglercraft single-file build into a Speed Edition (SE) page.

An SE page keeps only the small inline scripts and streams the heavy payloads
from `<parts>/` next to it, so the page parses in a moment instead of decoding
a 75 MB document, starts sooner, and holds far less memory.

The part bytes are exactly the bytes the inline payload decoded to, so the page
decompresses them the same way it did before:

  eag-inline-*-wasm-br  ->  <name>.wasm.gz   (gzip of the Brotli payload)
  eag-inline-assets     ->  assets.epk        (raw)
  eag-inline-sounds     ->  sounds.epk        (raw)
  eag-inline-decoder    ->  stays inline     (small, and needed first)

The page gets:
  * a `__eagFastParts` loader that fetches, caches and gunzips every part,
  * a guard at the top of decodePayload()/decodePayloadAsync(),
  * a boot gate: the client's module script is held back until every part is
    ready and the document is parsed, then injected as a live module. The boot
    therefore never races a part download.

Usage:
  tools/se-pack.py offline/26.2.html offline/26.2-fast.html
  tools/se-pack.py offline/1.21.html offline/1.21-fast.html
  tools/se-pack.py Chromium-Client-vanilla.html offline/chromium-26.2-fast.html chromium-packs.js
All modes are detected from the source: inline payload scripts, a
`chromium-boot-v1` marker, or one `eaglercraftXOpts.assetsURI` data: URL.

Chromium Client uses the raw-Brotli mode: its wasm payloads stay raw Brotli
streams (no extra gzip pass), a payload over 60 MB is split into chunks below
GitHub's 100 MB file limit, and the page boots as soon as the wasm parts are in
memory while the big pack keeps loading in parallel. Chromium also needs a
`chromium-packs.js` file (3rd argument) next to the parts so the built-in
resource packs still install.
"""
import base64
import gzip
import json
import math
import os
import re
import sys

# A cache-buster for the part URLs: the service worker answers a cached part
# first, so a renamed or rebuilt payload must never come from an older copy.
PART_VERSION = "20261209-se1"

# 26.4 stores every heavy payload as a Brotli stream (`data-raw-size`), and the
# client decodes it off the thread itself. The part is that stream byte for
# byte: no extra gzip pass to undo on the way in, which is one 60 MB decode the
# 26.3 pages used to pay for a 0.5% smaller download.
BR_VERSION = "20261212-se1"
BR_PARTS = {
    "eag-inline-wasm-br": ("classes.wasm.br", "126866980"),
    "eag-inline-mesh-wasm-br": ("mesh-worker.wasm.br", "22793369"),
    "eag-inline-server-wasm-br": ("server-worker.wasm.br", "46885237"),
    "eag-inline-assets-br": ("assets.epk.br", "18870796"),
    "eag-inline-sounds": ("sounds.epk", "25921893"),
}
# Everything the title screen builds its asset registry from (client module,
# asset pack, sounds) starts at once. Only the mesh and server modules, which
# are compiled later, wait behind them.
BR_FIRST = ["eag-inline-wasm-br", "eag-inline-assets-br", "eag-inline-sounds"]

BR_PAYLOAD_RE = re.compile(
    rb'<script type="application/octet-stream" id="(eag-inline-[a-z0-9-]+)"'
    rb' data-size="(\d+)"( data-raw-size="\d+")?>(.*?)</script>',
    re.S,
)

# The 1.21 client reads joinServer but stays on the menu. After the player
# finishes the username screen, open Multiplayer, pass the caution screen,
# select the named server and join it.
AUTO_JOIN = b"""<script>
(function(){
  var join = window.eaglercraftXOpts && window.eaglercraftXOpts.joinServer;
  if (!join || typeof join !== 'string') return;
  var canvas = null, armed = false, started = false;
  function point(el, nx, ny) { var r = el.getBoundingClientRect(); return { x: r.left + r.width * nx, y: r.top + r.height * ny }; }
  function click(el, nx, ny) {
    var p = point(el, nx, ny);
    var base = { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, button: 0 };
    el.dispatchEvent(new MouseEvent('mousedown', Object.assign({ buttons: 1 }, base)));
    el.dispatchEvent(new MouseEvent('mouseup', Object.assign({ buttons: 0 }, base)));
    el.dispatchEvent(new MouseEvent('click', base));
  }
  function inside(e, el, x1, x2, y1, y2) {
    var r = el.getBoundingClientRect();
    var nx = (e.clientX - r.left) / r.width, ny = (e.clientY - r.top) / r.height;
    return nx >= x1 && nx <= x2 && ny >= y1 && ny <= y2;
  }
  function arm() {
    if (armed) return;
    armed = true;
    canvas.addEventListener('mousedown', function(e){
      if (started) return;
      if (inside(e, canvas, .38, .61, .55, .63)) {
        setTimeout(function(){ click(canvas, .49, .528); }, 700);
        setTimeout(function(){ click(canvas, .49, .443); }, 1500);
        return;
      }
      if (inside(e, canvas, .38, .61, .42, .47)) {
        started = true;
        setTimeout(function(){ click(canvas, .397, .627); }, 1200);
        setTimeout(function(){ click(canvas, .397, .213); }, 2400);
        setTimeout(function(){ click(canvas, .357, .901); }, 2900);
      }
    }, true);
  }
  var timer = setInterval(function(){
    canvas = document.querySelector('#game_frame canvas') || document.querySelector('canvas');
    if (canvas) { arm(); clearInterval(timer); }
  }, 400);
  setTimeout(function(){ clearInterval(timer); }, 180000);
})();
</script>"""

PAYLOAD_RE = re.compile(
    rb'<script type="application/octet-stream" id="(eag-inline-[a-z0-9-]+)"'
    rb' data-size="(\d+)">(.*?)</script>',
    re.S,
)
PARTS = {
    "eag-inline-wasm-br": "classes.wasm",
    "eag-inline-mesh-wasm-br": "mesh-worker.wasm",
    "eag-inline-server-wasm-br": "server-worker.wasm",
    "eag-inline-assets": "assets.epk",
    "eag-inline-sounds": "sounds.epk",
}
GZIP_NAMES = {name for name in PARTS.values() if name.endswith(".wasm")}


def gz(data):
    # mtime=0 keeps a rebuild byte-identical to the previous one.
    return gzip.compress(data, compresslevel=9, mtime=0)


def b64(text):
    return base64.b64decode(b"".join(text.split()), validate=False)


def loader_script(parts_dir, fallback):
    """The `__eagFastParts` block: fetch, verify, gunzip, warm."""
    mapping = ",\n\t\t\t".join(
        f'"{payload_id}": "{name}.gz"' if name in GZIP_NAMES else f'"{payload_id}": "{name}"'
        for payload_id, name in PARTS.items()
    )
    return f'''<script type="text/javascript">
	// Speed Edition: the heavy payloads are files in `{parts_dir}/`, not inline
	// base64 in this document, so the page parses in a moment and the browser
	// never holds a copy of the 75 MB document. Each part holds exactly the
	// bytes its inline payload decoded to, and the client boot waits for all of
	// them (below), so this can only change when the game starts, never how.
	(function () {{
		"use strict";
		var PARTS = {{
			{mapping}
		}};
		var VERSION = "{PART_VERSION}";
		var FALLBACK = "{fallback}";
		// The launcher injects the build's absolute URL. document.baseURI is the
		// fallback for a page opened directly, or one with no <base> tag.
		var BASE = window.__flashGameBase || document.baseURI;
		var raw = Object.create(null);
		var requests = Object.create(null);
		var total = 0, done = 0;
		function report(name, loaded, size) {{
			if (!size) return;
			total += size;
			done += Math.min(loaded, size);
			var stage = document.getElementById("stage");
			if (!stage) return;
			var text = stage.textContent || "";
			if (!/^(?:Loading|Still unpacking|Starting)/.test(text)) return;
			var pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0;
			stage.textContent = "Starting the Speed Edition client \\u2014 " + (name ? "loading " + name + " " : "") + pct + "%";
		}}
		// XHR, not fetch: the page wraps window.fetch for the inline payloads,
		// and fetching from inside that wrapper would recurse into it.
		function request(url, name) {{
			return new Promise(function (resolve, reject) {{
				var xhr = new XMLHttpRequest();
				xhr.open("GET", url);
				xhr.responseType = "arraybuffer";
				xhr.onprogress = function (event) {{ report(name, event.loaded, event.total); }};
				xhr.onload = function () {{
					if (xhr.status < 200 || xhr.status >= 300) return reject(new Error("part " + name + ": HTTP " + xhr.status));
					report(name, xhr.response.byteLength, xhr.response.byteLength);
					resolve(xhr.response);
				}};
				xhr.onerror = function () {{ reject(new Error("part " + name + ": network error")); }};
				xhr.send();
			}});
		}}
		function load(name) {{
			if (requests[name]) return requests[name];
			var url = new URL("{parts_dir}/" + name + "?v=" + VERSION, BASE).href;
			requests[name] = request(url, name).then(function (buffer) {{
				if (name.slice(-3) !== ".gz") return buffer;
				if (typeof DecompressionStream !== "function") throw new Error("no DecompressionStream");
				return new Response(new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
			}}).then(function (buffer) {{
				raw[name] = new Uint8Array(buffer);
				return raw[name];
			}}, function (error) {{
				requests[name] = null;
				throw error;
			}});
			return requests[name];
		}}
		window.__eagFastParts = {{ load: load, raw: raw, names: PARTS }};
		var warm = [];
		for (var id in PARTS) warm.push(load(PARTS[id]));
		window.__eagFastParts.ready = Promise.all(warm).catch(function (error) {{
			try {{ console.error("[shell] SE parts unavailable; opening " + FALLBACK + ": " + error); }} catch (x) {{}}
			location.replace(new URL(FALLBACK, BASE).href);
			return new Promise(function () {{}});
		}});
	}})();
	</script>
'''


def patch_decode(page):
    """Read a finished part first; fall back to the inline node."""
    guards = {
        # The sync reader hands back the bytes; the async reader hands back a
        # promise of the same ArrayBuffer the inline path resolved with.
        "function decodePayload(id) {":
            "\n    if (window.__eagFastParts) {\n"
            "      var part = window.__eagFastParts.raw[window.__eagFastParts.names[id]];\n"
            "      if (part) return part;\n"
            "    }",
        "function decodePayloadAsync(id) {":
            "\n    if (window.__eagFastParts) {\n"
            "      var part = window.__eagFastParts.raw[window.__eagFastParts.names[id]];\n"
            "      if (part) return Promise.resolve(part.buffer);\n"
            "    }",
    }
    changed = 0
    for name, guard in guards.items():
        if name not in page:
            continue
        page = page.replace(name, name + guard, 1)
        changed += 1
    return page, changed


def gate_boot(page):
    """Hold the client's module script until every part is loaded."""
    match = re.search(r'<script type="module">', page)
    if not match:
        return page, 0
    start = match.start()
    end = page.find("</script>", start)
    if end < 0:
        return page, 0
    body = page[match.end():end]
    held = (
        '<script type="application/x-eagler-se-boot" id="eaglerSeBoot">' + body + "</script>\n" +
        '<script type="text/javascript">\n'
        "\t// The client starts only after every part is in memory and the\n"
        "\t// document is parsed, so nothing can request a part too early.\n"
        "\t(function () {\n"
        "\t\tfunction start() {\n"
        "\t\t\tvar held = document.getElementById(\"eaglerSeBoot\");\n"
        "\t\t\tif (!held) return;\n"
        "\t\t\tvar live = document.createElement(\"script\");\n"
        "\t\t\tlive.type = \"module\";\n"
        "\t\t\tlive.textContent = held.textContent;\n"
        "\t\t\theld.parentNode.replaceChild(live, held);\n"
        "\t\t}\n"
        "\t\tfunction whenReady() {\n"
        "\t\t\tvar parts = window.__eagFastParts;\n"
        "\t\t\tif (!parts) return setTimeout(start, 0);\n"
        "\t\t\tparts.ready.then(function () {\n"
        "\t\t\t\tif (document.readyState === \"loading\") document.addEventListener(\"DOMContentLoaded\", start);\n"
        "\t\t\t\telse start();\n"
        "\t\t\t});\n"
        "\t\t}\n"
        "\t\twhenReady();\n"
        "\t})();\n"
        "</script>"
    )
    return page[:start] + held + page[end + len("</script>"):], 1


def parts_folder(out_path):
    """offline/26.2-fast.html -> offline/26.2-parts: one folder per version."""
    stem = os.path.splitext(os.path.basename(out_path))[0]
    if stem.endswith("-fast"):
        stem = stem[: -len("-fast")]
    return os.path.join(os.path.dirname(out_path), stem + "-parts")


def existing_fallback(out_path, fallback):
    """Use a fallback page that exists next to the packed page, not a 404."""
    folder = os.path.dirname(out_path) or "."
    if os.path.exists(os.path.join(folder, fallback)):
        return fallback
    stem = os.path.splitext(os.path.basename(out_path))[0]
    if stem.endswith("-fast"):
        stem = stem[:-5]
    candidates = [stem + ".html"]
    version = stem.split("-")[0]
    if version and version != stem:
        candidates.append(version + ".html")
    for name in candidates:
        if name != fallback and os.path.exists(os.path.join(folder, name)):
            return name
    return fallback


def write_part(parts_dir, name, data):
    path = os.path.join(parts_dir, name)
    with open(path, "wb") as handle:
        handle.write(data)
    return len(data)


def pack_inline(src_path, out_path, fallback):
    src = open(src_path, "rb").read()
    parts_dir = parts_folder(out_path)
    os.makedirs(parts_dir, exist_ok=True)
    written = {}
    moved = 0
    asset_size = 0

    def swap(match):
        nonlocal moved, asset_size
        payload_id = match.group(1).decode()
        declared = int(match.group(2))
        name = PARTS.get(payload_id)
        if not name:
            return match.group(0)  # the decoder stays inline
        data = b64(match.group(3))
        if len(data) != declared:
            raise SystemExit(f"{src_path}: {payload_id} decoded to {len(data)} bytes, declared {declared}")
        if payload_id == "eag-inline-assets":
            asset_size = len(data)
        part = gz(data) if name in GZIP_NAMES else data
        part_name = name + ".gz" if name in GZIP_NAMES else name
        written[part_name] = write_part(parts_dir, part_name, part)
        moved += 1
        # Keep an empty node: decodePayload() falls back to it only after the
        # part itself failed, and that then reports a size mismatch instead of
        # a missing element.
        return f'<script type="application/octet-stream" id="{payload_id}" data-size="{declared}"></script>'.encode()

    page = PAYLOAD_RE.sub(swap, src)
    if not moved:
        raise SystemExit(f"{src_path}: no inline payloads found")

    # The payload reader sits in the script that wraps window.fetch; the loader
    # goes immediately before that tag, so it is ready when the reader runs.
    reader = b"var originalFetch = window.fetch.bind(window);"
    at = page.find(reader)
    if at < 0:
        raise SystemExit(f"{src_path}: payload reader script not found")
    script_start = page.rfind(b"<script", 0, at)
    page = page[:script_start] + loader_script(os.path.basename(parts_dir), fallback).encode() + page[script_start:]

    page, guards = patch_decode(page.decode("utf-8", "surrogateescape"))
    if not guards:
        raise SystemExit(f"{src_path}: decodePayload not found")
    if asset_size:
        page, worker = patch_262_server_worker(page, os.path.basename(parts_dir), asset_size)
        if not worker:
            raise SystemExit(f"{src_path}: 26.2 server worker asset patch not found")
    page, gates = gate_boot(page)
    if not gates:
        raise SystemExit(f"{src_path}: boot module not found")

    with open(out_path, "w", encoding="utf-8", errors="surrogateescape") as handle:
        handle.write(page)
    return os.path.getsize(out_path), parts_dir, written, moved


def patch_262_server_worker(page, parts_dir, asset_size):
    """Let the singleplayer server worker read the split asset part.

    The page normally pastes the base64 assets into the worker Blob.  A Speed
    Edition page has an empty node and the bytes live in `parts_dir`, so give
    the worker the part URL and load it with a sync XHR instead.  This is the
    26.2 (and 26.2 Fabric) bootstrap shape; older clients keep their own.
    """
    old_node = '    serverAssetNode ? serverAssetNode.textContent : "",'
    at = page.find(old_node)
    if at < 0:
        return page, 0
    page = page[:at] + f'    new URL("{parts_dir}/assets.epk?v={PART_VERSION}", window.__flashGameBase || document.baseURI).href,' + page[at + len(old_node):]
    start = page.find('`;\\n  var assetBuffer = null;\\n  function decodeAsset() {')
    if start < 0:
        return page, 0
    stop = page.find('  self.fetch = function (input, init) {', start)
    if stop < 0:
        raise SystemExit("26.2 server worker: fetch wrapper not found")
    worker = (
        '`;\n'
        '  var assetBuffer = null;\n'
        '  function decodeAsset() {\n'
        '    if (assetBuffer) return assetBuffer;\n'
        '    // Speed Edition: the assets are a part file, not base64 in this document.\n'
        '    // Read it in this worker (a sync request) instead of decoding empty text.\n'
        '    var bytes = (function () {\n'
        '      var request = new OriginalXHR();\n'
        '      request.open("GET", encoded, false);\n'
        '      request.responseType = "arraybuffer";\n'
        '      request.send(null);\n'
        '      if (request.status !== 200 && request.status !== 0) throw new Error("SE asset part: HTTP " + request.status);\n'
        '      return new Uint8Array(request.response);\n'
        '    })();\n'
        '    encoded = "";\n'
        f'    if (bytes.length !== {asset_size}) throw new Error("inline server asset size mismatch");\n'
        '    assetBuffer = bytes.buffer;\n'
        '    return assetBuffer;\n'
        '  }\n'
    )
    escaped = worker.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n')
    return page[:start] + escaped + page[stop:], 1


# Chromium Client's inline payloads share one set of ids and names, so one
# Speed Edition mode handles them.
FAST_PARTS = {
    "eag-inline-wasm-br": "classes.wasm.br",
    "eag-inline-mesh-wasm-br": "mesh-worker.wasm.br",
    "eag-inline-server-wasm-br": "server-worker.wasm.br",
    "eag-inline-assets": "assets.epk",
    "eag-inline-sounds": "sounds.epk",
}
FAST_WASM = ["eag-inline-wasm-br", "eag-inline-mesh-wasm-br", "eag-inline-server-wasm-br"]
CHROMIUM_VERSION = "20261217-chr1"
# GitHub rejects files over 100 MB, so a payload over this is split into equal
# chunks under that limit and streamed into one buffer in the browser.
FAST_CHUNK_LIMIT = 60 * 1000 * 1000

FAST_LOADER = '''<script type="text/javascript">
	// Speed Edition: the heavy payloads are files in `__PARTS_DIR__/`, not inline
	// base64 in this document, so the page parses in a moment and the browser
	// never holds a copy of the single-file build. The wasm images stay the raw
	// Brotli streams the client already decodes (no extra gzip pass), and a big
	// asset pack is split into chunks under GitHub's 100 MB file limit. The
	// client starts as soon as the wasm parts are in memory; the asset pack and
	// sounds keep loading in parallel and are awaited by the client's own fetch
	// wrapper when it asks for them.
	(function () {
		"use strict";
		var PARTS = __PARTS__;
		var CHUNKS = __CHUNKS__;
		var SIZES = __SIZES__;
		var WASM = __WASM__;
		var VERSION = "__VERSION__";
		var DIR = "__PARTS_DIR__";
		var BASE = window.__flashGameBase || document.baseURI;
		var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
		var raw = Object.create(null);
		var loads = Object.create(null);
		var total = 0, done = 0, shown = -1, failed = false;
		for (var id in SIZES) total += SIZES[id];
		function status(text) {
			var el = document.getElementById("boot_status");
			if (!el) return false;
			if (arguments.length) { el.textContent = text; return true; }
			if (!/^Loading/.test(el.textContent || "")) return false;
			var pct = total > 0 ? Math.min(100, Math.round(done / total * 100)) : 0;
			if (pct === shown) return true;
			shown = pct;
			el.textContent = "Loading __LABEL__\\u2026 " + pct + "%";
			return true;
		}
		function report(bytes) { done += bytes; status(); }
		function fail(id, error) {
			if (loads[id]) loads[id] = null;
			if (failed) return;
			failed = true;
			try { console.error("[shell] __LABEL__ part " + (PARTS[id] || id) + " unavailable: " + error); } catch (x) {}
			function show() { status("Could not load __LABEL__ files. Check your connection, then reload."); }
			if (!show()) document.addEventListener("DOMContentLoaded", show, { once: true });
		}
		function urlOf(file) { return new URL(DIR + "/" + file + "?v=" + VERSION, BASE).href; }
		function retryable(url, priority, left) {
			return nativeFetch(url, { priority: priority }).then(function (res) {
				if (!res.ok) throw new Error("HTTP " + res.status);
				return res;
			}).catch(function (error) {
				if (left > 0) return new Promise(function (resolve) { setTimeout(resolve, 700); }).then(function () { return retryable(url, priority, left - 1); });
				throw error;
			});
		}
		// Stream each chunk straight into its slice of the final buffer: holding
		// all chunks and the joined copy at once would double 158 MB at startup.
		function fetchInto(url, target, at, size, priority) {
			return retryable(url, priority, 1).then(function (res) {
				var reader = res.body.getReader(), pos = 0;
				function pump() {
					return reader.read().then(function (step) {
						if (step.done) {
							if (pos !== size) throw new Error("chunk size mismatch (" + pos + " of " + size + ")");
							return;
						}
						var value = step.value;
						target.set(value, at + pos);
						pos += value.length;
						report(value.length);
						return pump();
					});
				}
				return pump();
			});
		}
		function fetchChunks(info, priority) {
			var target = new Uint8Array(info.total), at = 0, jobs = [];
			for (var i = 0; i < info.files.length; i++) {
				jobs.push(fetchInto(urlOf(info.files[i]), target, at, info.sizes[i], priority));
				at += info.sizes[i];
			}
			return Promise.all(jobs).then(function () { return target; });
		}
		function fetchWhole(id, priority) {
			return retryable(urlOf(PARTS[id]), priority, 1).then(function (res) { return res.arrayBuffer(); }).then(function (buffer) {
				var bytes = new Uint8Array(buffer);
				if (SIZES[id] && bytes.length !== SIZES[id]) throw new Error("size mismatch (" + bytes.length + " of " + SIZES[id] + ")");
				report(bytes.length);
				return bytes;
			});
		}
		function load(id) {
			if (loads[id]) return loads[id];
			if (!PARTS[id] && !CHUNKS[id]) return Promise.reject(new Error("unknown part " + id));
			var priority = WASM.indexOf(id) < 0 ? "low" : "high";
			var task = CHUNKS[id] ? fetchChunks(CHUNKS[id], priority) : fetchWhole(id, priority);
			loads[id] = task.then(function (bytes) {
				raw[id] = bytes;
				return bytes;
			}, function (error) {
				fail(id, error);
				throw error;
			});
			return loads[id];
		}
		window.__eagFastParts = { load: load, raw: raw, parts: PARTS, sizes: SIZES };
		// Start every fetch at once. wasmReady only waits for the three wasm
		// images so compile can begin while the asset pack is still arriving.
		for (var startId in PARTS) load(startId).catch(function () {});
		window.__eagFastParts.wasmReady = Promise.all(WASM.map(function (id) { return load(id); }));
		window.__eagFastParts.wasmReady.catch(function () {});
	})();
	</script>
'''


def fast_loader(parts_dir, chunks, sizes, wasm, version, label):
    mapping = ",\n\t\t\t".join(f'"{pid}": "{name}"' for pid, name in FAST_PARTS.items())
    size_map = ",\n\t\t\t".join(f'"{pid}": {sizes[pid]}' for pid in FAST_PARTS)
    chunk_map = ",\n\t\t\t".join(
        f'"{pid}": {{ total: {info["total"]}, files: {info["files"]!r}, sizes: {info["sizes"]!r} }}'.replace("'", '"')
        for pid, info in chunks.items()
    ) or ""
    return (FAST_LOADER
            .replace("__PARTS__", "{\n\t\t\t" + mapping + "\n\t\t}")
            .replace("__CHUNKS__", "{" + ("\n\t\t\t" + chunk_map + "\n\t\t" if chunk_map else "") + "}")
            .replace("__SIZES__", "{\n\t\t\t" + size_map + "\n\t\t}")
            .replace("__WASM__", "[" + ", ".join(f'"{pid}"' for pid in wasm) + "]")
            .replace("__PARTS_DIR__", parts_dir)
            .replace("__VERSION__", version)
            .replace("__LABEL__", label))


def patch_fast_decode(page):
    """Parts answer first; the async reader waits for a part still arriving."""
    guards = [
        (
            "function decodePayload(id) {",
            "\n    if (window.__eagFastParts) {\n"
            "      var part = window.__eagFastParts.raw[id];\n"
            "      if (part) return part;\n"
            "    }",
        ),
        (
            "function decodePayloadAsync(id) {",
            "\n    if (window.__eagFastParts) {\n"
            "      var fast = window.__eagFastParts;\n"
            "      if (fast.raw[id]) return Promise.resolve(fast.raw[id].buffer);\n"
            "      if (fast.parts[id]) return fast.load(id).then(function (bytes) { return bytes.buffer; });\n"
            "    }",
        ),
    ]
    changed = 0
    for name, guard in guards:
        at = page.find(name)
        if at < 0:
            continue
        page = page[: at + len(name)] + guard + page[at + len(name):]
        changed += 1
    if changed != 2:
        raise SystemExit(f"chromium: decode patches found {changed} of 2 readers")
    return page


def patch_server_worker(text, parts_dir, version, asset_files, asset_sizes, label):
    """Point the singleplayer server worker at the asset part files.

    The page normally copies the inline assets base64 into the server worker's
    Bootstrap Blob. The Speed Edition page has no inline bytes, so the worker
    reads the same part files (already in the service worker cache) with a
    synchronous request when it needs them.
    """
    anchor = '    serverAssetNode ? serverAssetNode.textContent : "",'
    at = text.find(anchor)
    if at < 0:
        raise SystemExit(f"{label}: server worker asset node not found")
    files_json = json.dumps(asset_files)
    sizes_json = json.dumps(asset_sizes)
    expr = (
        '(function () {\n'
        '      var base = window.__flashGameBase || document.baseURI;\n'
        f'      var files = {files_json}, sizes = {sizes_json};\n'
        f'      var urls = files.map(function (f) {{ return new URL("{parts_dir}/" + f + "?v={version}", base).href; }});\n'
        '      return "`; var seAssetParts = " + JSON.stringify({ urls: urls, sizes: sizes }) + "; var seUnused = `";\n'
        '    })(),'
    )
    text = text[:at] + expr + text[at + len(anchor):]
    quote = text.find('"', at + len(expr))
    if quote < 0:
        raise SystemExit(f"{label}: server worker bootstrap string not found")
    end = quote + 1
    while end < len(text):
        if text[end] == "\\":
            end += 2
            continue
        if text[end] == '"':
            break
        end += 1
    try:
        worker = json.loads(text[quote:end + 1])
    except ValueError as error:
        raise SystemExit(f"{label}: server worker bootstrap is not a plain string: {error}")
    start = worker.find("  function decodeAsset() {")
    stop = worker.find("  self.fetch = function (input, init) {")
    if start < 0 or stop < start or not worker.startswith("`;"):
        raise SystemExit(f"{label}: server worker decodeAsset not found")
    decode = (
        "  function decodeAsset() {\n"
        "    if (assetBuffer) return assetBuffer;\n"
        "    var size = 0;\n"
        "    for (var c = 0; c < seAssetParts.sizes.length; ++c) size += seAssetParts.sizes[c];\n"
        "    var out = new Uint8Array(size);\n"
        "    var at = 0;\n"
        "    for (var c = 0; c < seAssetParts.urls.length; ++c) {\n"
        "      var xhr = new OriginalXHR();\n"
        "      xhr.open(\"GET\", seAssetParts.urls[c], false);\n"
        "      xhr.responseType = \"arraybuffer\";\n"
        "      xhr.send(null);\n"
        "      var chunk = new Uint8Array(xhr.response);\n"
        "      if (chunk.length !== seAssetParts.sizes[c]) throw new Error(\"server asset chunk size mismatch\");\n"
        "      out.set(chunk, at);\n"
        "      at += chunk.length;\n"
        "    }\n"
        "    if (at !== size) throw new Error(\"inline server asset size mismatch\");\n"
        "    assetBuffer = out.buffer;\n"
        "    return assetBuffer;\n"
        "  }\n"
    )
    worker = worker[:start] + decode + worker[stop:]
    return text[:quote] + json.dumps(worker) + text[end + 1:]


def gate_fast_boot(page):
    """Hold the module boot until the three wasm images are in memory."""
    match = re.search(r'<script type="module">', page)
    if not match:
        return page, 0
    start = match.start()
    end = page.find("</script>", start)
    if end < 0:
        return page, 0
    body = page[match.end():end]
    held = (
        '<script type="application/x-eagler-se-boot" id="eaglerSeBoot">' + body + "</script>\n" +
        '<script type="text/javascript">\n'
        "\t// The client starts once the wasm images are in memory and the page is\n"
        "\t// parsed, so compile overlaps the still-loading asset pack.\n"
        "\t(function () {\n"
        "\t\tfunction start() {\n"
        "\t\t\tvar held = document.getElementById(\"eaglerSeBoot\");\n"
        "\t\t\tif (!held) return;\n"
        "\t\t\tvar live = document.createElement(\"script\");\n"
        "\t\t\tlive.type = \"module\";\n"
        "\t\t\tlive.textContent = held.textContent;\n"
        "\t\t\theld.parentNode.replaceChild(live, held);\n"
        "\t\t}\n"
        "\t\tfunction whenReady() {\n"
        "\t\t\tvar parts = window.__eagFastParts;\n"
        "\t\t\tif (!parts) return setTimeout(whenReady, 0);\n"
        "\t\t\tparts.wasmReady.then(function () {\n"
        "\t\t\t\tif (document.readyState === \"loading\") document.addEventListener(\"DOMContentLoaded\", start);\n"
        "\t\t\t\telse start();\n"
        "\t\t\t}, function () { /* the loader already shows the error */ });\n"
        "\t\t}\n"
        "\t\twhenReady();\n"
        "\t})();\n"
        "</script>"
    )
    return page[:start] + held + page[end + len("</script>"):], 1


def patch_chromium_boot(text):
    """Keep the boot overlay alive through harmless login-tunnel errors and show real progress."""
    swaps = [
        (
            '\t\t\t\twindow.__err = "ERROR: " + (ev && ev.message) + " @ " + (ev && ev.filename) + ":" + (ev && ev.lineno);',
            '\t\t\t\tvar __em = String((ev && ev.message) || "") + " " + String((ev && ev.filename) || "") + " " + String((ev && ev.error && (ev.error.stack || ev.error.message)) || "");\n'
            '\t\t\t\tif (/epoxy|closure invoked recursively|after being dropped|wbindgen/i.test(__em)) { try { window.__log.push("W:ignored tunnel error"); } catch (x) {} return; }\n'
            '\t\t\t\twindow.__err = "ERROR: " + (ev && ev.message) + " @ " + (ev && ev.filename) + ":" + (ev && ev.lineno);',
        ),
        (
            '  if (window.__eaglerGameReady === true && !readyAt) { readyAt = Date.now(); cap = 0.7; setTarget(0.64, "Loading resources\\u2026"); }\n'
            '  /* older builds without the bridge: reveal the game shortly after it is ready */\n'
            '  if (readyAt && !lastBridge && Date.now() - readyAt > 6000) finish();',
            '  if (window.__eaglerGameReady === true && !readyAt) { readyAt = Date.now(); cap = 0.99; setTarget(0.92, "Opening the title screen\\u2026"); }\n'
            '  /* older builds without the bridge: reveal the game shortly after it is ready */\n'
            '  if (readyAt && !lastBridge && Date.now() - readyAt > 2000) finish();',
        ),
        (
            ' function bootWrap(pct, text) {\n'
            '  try { if (bootFn) bootFn(pct, text); } catch (e) {}\n'
            '  if (typeof pct === "number") {\n'
            '   var t = String(text || "");\n'
            '   if (/^Downloading assets|^Decompressing/i.test(t)) t = "Loading textures and sounds\\u2026";\n'
            '   else if (/^Initializing filesystem|filesystem/i.test(t)) t = "Opening your worlds\\u2026";\n'
            '   else if (!t || /Chromium Client|^Starting Minecraft/i.test(t)) t = "Starting Minecraft 26.2\\u2026";\n'
            '   setTarget(0.5 + Math.max(0, Math.min(100, pct)) / 100 * 0.1, t); cap = 0.63;\n'
            '  }\n'
            ' }',
            ' function bootWrap(pct, text) {\n'
            '  try { if (bootFn) bootFn(pct, text); } catch (e) {}\n'
            '  if (typeof pct === "number") {\n'
            '   var n = Math.max(0, Math.min(100, pct));\n'
            '   var raw = String(text || "");\n'
            '   var t = raw;\n'
            '   if (/^Downloading assets/i.test(raw)) t = raw.replace(/^Downloading assets/, "Downloading textures and sounds");\n'
            '   else if (/^Decompressing/i.test(raw)) t = "Loading textures and sounds\\u2026";\n'
            '   else if (/^Initializing filesystem|filesystem/i.test(raw)) t = "Opening your worlds\\u2026";\n'
            '   else if (!raw || /Chromium Client/i.test(raw)) t = "Starting Minecraft 26.2\\u2026";\n'
            '   var v = n <= 30 ? 0.30 + (n / 30) * 0.18 : n <= 60 ? 0.48 + ((n - 30) / 30) * 0.15 : 0.63 + ((n - 60) / 40) * 0.01;\n'
            '   setTarget(v, t); cap = 0.64;\n'
            '  }\n'
            ' }',
        ),
        (
            '  if (m.indexOf("compileStreaming path OK") >= 0) setTarget(0.44, "Starting the engine\\u2026");\n'
            '  else if (m.indexOf("Wasm compiled") >= 0 || m.indexOf("Wasm + shared") >= 0) setTarget(0.48, "Starting the engine\\u2026");\n'
            '  else if (m.indexOf("wasm compiled + instantiated") >= 0) setTarget(0.5, "Starting Minecraft 26.2\\u2026");',
            '  if (m.indexOf("compileStreaming path OK") >= 0) setTarget(0.36, "Starting the engine\\u2026");\n'
            '  else if (m.indexOf("Wasm compiled") >= 0 || m.indexOf("Wasm + shared") >= 0) setTarget(0.40, "Starting the engine\\u2026");\n'
            '  else if (m.indexOf("wasm compiled + instantiated") >= 0) setTarget(0.44, "Starting Minecraft 26.2\\u2026");',
        ),
        (
            '\t\t\t\tif (!ready) ready = new Promise(function (resolve) {\n'
            '\t\t\t\t\tvar finished = false;\n'
            '\t\t\t\t\tfunction done(ok) {\n'
            '\t\t\t\t\t\tif (finished) return;\n'
            '\t\t\t\t\t\tfinished = true;\n'
            '\t\t\t\t\t\tvar v = window.__chromiumPackData && window.__chromiumPackData.version;\n'
            '\t\t\t\t\t\tif (ok && v) { try { localStorage.setItem(KEY, v); } catch (e) { } }\n'
            '\t\t\t\t\t\twindow.__chromiumPackData = null;\n'
            '\t\t\t\t\t\tresolve();\n'
            '\t\t\t\t\t}\n'
            '\t\t\t\t\tsetTimeout(function () { done(false); }, 45000); // never hold the game back for long',
            '\t\t\t\tif (!ready) ready = new Promise(function (resolve) {\n'
            '\t\t\t\t\tvar released = false, finished = false;\n'
            '\t\t\t\t\tfunction release() { if (!released) { released = true; resolve(); } }\n'
            '\t\t\t\t\tfunction done(ok) {\n'
            '\t\t\t\t\t\tif (finished) return;\n'
            '\t\t\t\t\t\tfinished = true;\n'
            '\t\t\t\t\t\tvar v = window.__chromiumPackData && window.__chromiumPackData.version;\n'
            '\t\t\t\t\t\tif (ok && v) { try { localStorage.setItem(KEY, v); } catch (e) { } }\n'
            '\t\t\t\t\t\twindow.__chromiumPackData = null;\n'
            '\t\t\t\t\t\trelease();\n'
            '\t\t\t\t\t}\n'
            '\t\t\t\t\tsetTimeout(release, 6000); // start the game even if the packs are still arriving',
        ),
    ]
    for old, new in swaps:
        if new in text:
            continue
        if old not in text:
            raise SystemExit("chromium boot patch anchor not found: " + old[:70])
        text = text.replace(old, new, 1)
    return text


def pack_inline_fast(src_path, out_path, *, version, label, packs_path=None):
    """Raw Brotli parts, chunked asset pack, early wasm start for inline-payload clients."""
    src = open(src_path, "rb").read()
    parts_dir = parts_folder(out_path)
    os.makedirs(parts_dir, exist_ok=True)
    parts_dir_name = os.path.basename(parts_dir)
    written = {}
    sizes = {}
    chunks = {}
    moved = 0

    def swap(match):
        nonlocal moved
        payload_id = match.group(1).decode()
        declared = int(match.group(2))
        name = FAST_PARTS.get(payload_id)
        if not name:
            return match.group(0)  # the Janino/decoder payload stays inline
        data = b64(match.group(3))
        if len(data) != declared:
            raise SystemExit(f"{src_path}: {payload_id} decoded to {len(data)} bytes, declared {declared}")
        sizes[payload_id] = len(data)
        if len(data) > FAST_CHUNK_LIMIT:
            count = math.ceil(len(data) / FAST_CHUNK_LIMIT)
            step = math.ceil(len(data) / count)
            files, part_sizes = [], []
            for index, start in enumerate(range(0, len(data), step)):
                chunk = data[start:start + step]
                chunk_name = f"{name}.{index}"
                written[chunk_name] = write_part(parts_dir, chunk_name, chunk)
                files.append(chunk_name)
                part_sizes.append(len(chunk))
            chunks[payload_id] = {"total": len(data), "files": files, "sizes": part_sizes}
        else:
            written[name] = write_part(parts_dir, name, data)
        moved += 1
        return f'<script type="application/octet-stream" id="{payload_id}" data-size="{declared}"></script>'.encode()

    page = PAYLOAD_RE.sub(swap, src)
    if moved != len(FAST_PARTS):
        raise SystemExit(f"{src_path}: moved {moved} of {len(FAST_PARTS)} {label} payloads")

    reader = b"var originalFetch = window.fetch.bind(window);"
    at = page.find(reader)
    if at < 0:
        raise SystemExit(f"{src_path}: payload reader script not found")
    script_start = page.rfind(b"<script", 0, at)
    loader = fast_loader(parts_dir_name, chunks, sizes, FAST_WASM, version, label).encode()
    page = page[:script_start] + loader + page[script_start:]

    text = page.decode("utf-8", "surrogateescape")
    text = patch_fast_decode(text)
    asset_id = "eag-inline-assets"
    if asset_id in chunks:
        asset_files, asset_sizes = chunks[asset_id]["files"], chunks[asset_id]["sizes"]
    else:
        asset_files, asset_sizes = [FAST_PARTS[asset_id]], [sizes[asset_id]]
    text = patch_server_worker(text, parts_dir_name, version, asset_files, asset_sizes, label)

    boot_node = 's.src = "chromium-packs.js";'
    if packs_path:
        with open(packs_path, "rb") as handle:
            packs = handle.read()
        written["chromium-packs.js"] = write_part(parts_dir, "chromium-packs.js", packs)
        packs_url = f'new URL("{parts_dir_name}/chromium-packs.js?v={version}", window.__flashGameBase || document.baseURI).href'
        if boot_node not in text:
            raise SystemExit(f"{src_path}: chromium-packs loader line not found")
        text = text.replace(boot_node, 's.src = ' + packs_url + ';', 1)
    text, gates = gate_fast_boot(text)
    if not gates:
        raise SystemExit(f"{src_path}: boot module not found")
    if label == "Chromium Client":
        text = patch_chromium_boot(text)

    with open(out_path, "w", encoding="utf-8", errors="surrogateescape") as handle:
        handle.write(text)
    return os.path.getsize(out_path), parts_dir, written, moved


def pack_inline_chromium(src_path, out_path, packs_path=None):
    if not packs_path:
        raise SystemExit(f"{src_path}: Chromium needs the built-in resource packs script (3rd argument)")
    return pack_inline_fast(src_path, out_path, version=CHROMIUM_VERSION, label="Chromium Client", packs_path=packs_path)



BR_LOADER = '''<script type="text/javascript">
	// Speed Edition: the heavy payloads are files in `{parts_dir}/`, in the exact
	// Brotli bytes the inline nodes held, so the page parses at once and keeps
	// none of them. The client starts straight away: each fetch of a payload
	// waits for its own part, so a slow part delays only what needs it.
	(function () {{
		"use strict";
		var PARTS = {{
			{mapping}
		}};
		var SIZES = {{
			{sizes}
		}};
		var FIRST = [{first}];
		var VERSION = "{version}";
		var FALLBACK = "{fallback}";
		var BASE = window.__flashGameBase || document.baseURI;
		// Saved before the page wraps window.fetch for its inline payloads.
		var nativeFetch = window.fetch.bind(window);
		var raw = Object.create(null);
		var loads = Object.create(null);
		function load(id) {{
			if (loads[id]) return loads[id];
			var url = new URL("{parts_dir}/" + PARTS[id] + "?v=" + VERSION, BASE).href;
			// The client module is what the title screen waits for; Chrome keeps
			// the low requests off its stream until the client module is done.
			var priority = FIRST.indexOf(id) < 0 ? "low" : "high";
			function attempt(left) {{
				return nativeFetch(url, {{ priority: priority }}).then(function (res) {{
					if (!res.ok) throw new Error("HTTP " + res.status);
					return res.arrayBuffer();
				}}).catch(function (error) {{
					if (left > 0) return new Promise(function (resolve) {{ setTimeout(resolve, 700); }}).then(function () {{ return attempt(left - 1); }});
					throw error;
				}});
			}}
			loads[id] = attempt(1).then(function (buffer) {{
				raw[id] = new Uint8Array(buffer);
				return raw[id];
			}}, function (error) {{
				loads[id] = null;
				// A missing client module or asset pack cannot be worked around, so
				// open the single-file build instead. A missing side part can.
				if (FIRST.indexOf(id) < 0) throw error;
				try {{ console.error("[shell] SE part " + PARTS[id] + " failed (" + error + "); opening " + FALLBACK); }} catch (x) {{}}
				location.replace(new URL(FALLBACK, BASE).href);
				return new Promise(function () {{}});
			}});
			return loads[id];
		}}
		window.__eagFastParts = {{ load: load, raw: raw, parts: PARTS, sizes: SIZES }};
		for (var i = 0; i < FIRST.length; ++i) load(FIRST[i]);
		Promise.all(FIRST.map(function (id) {{ return load(id); }})).then(function () {{
			for (var id in PARTS) if (FIRST.indexOf(id) < 0) load(id);
		}}, function () {{}});
	}})();
	</script>
'''


def loader_br(parts_dir, fallback, raw_sizes):
    mapping = ",\n\t\t\t".join(f'"{pid}": "{BR_PARTS[pid][0]}"' for pid in BR_PARTS)
    sizes = ",\n\t\t\t".join(f'"{pid}": {raw_sizes.get(pid, BR_PARTS[pid][1])}' for pid in BR_PARTS)
    first = ", ".join(f'"{pid}"' for pid in BR_FIRST)
    return BR_LOADER.format(
        parts_dir=parts_dir,
        fallback=fallback,
        mapping=mapping,
        sizes=sizes,
        first=first,
        version=BR_VERSION,
    )


def pack_inline_br(src_path, out_path, fallback):
    """26.4: parts are the inline Brotli bytes, and no boot gate."""
    src = open(src_path, "rb").read()
    parts_dir = parts_folder(out_path)
    os.makedirs(parts_dir, exist_ok=True)
    written = {}
    raw_sizes = {}
    moved = 0

    def swap(match):
        nonlocal moved
        payload_id = match.group(1).decode()
        declared = int(match.group(2))
        raw_attr = match.group(3) or b""
        name = BR_PARTS.get(payload_id, (None, None))[0]
        if not name:
            return match.group(0)  # the decoder stays inline
        # The decoded size the client will check against. A Brotli payload
        # states it; a raw one (sounds.epk) is the part's own size.
        raw_sizes[payload_id] = int(raw_attr.split(b'"')[1]) if raw_attr else declared
        data = b64(match.group(4))
        if len(data) != declared:
            raise SystemExit(f"{src_path}: {payload_id} decoded to {len(data)} bytes, declared {declared}")
        written[name] = write_part(parts_dir, name, data)
        moved += 1
        # Keep the node and its sizes: the client reads data-raw-size before it
        # asks for a part, and checks the decoded length against it.
        return (
            f'<script type="application/octet-stream" id="{payload_id}" data-size="{declared}"'
            f'{raw_attr.decode()}></script>'
        ).encode()

    page = BR_PAYLOAD_RE.sub(swap, src)
    if not moved:
        raise SystemExit(f"{src_path}: no inline payloads found")

    # The payload reader sits in the script that wraps window.fetch; the loader
    # goes immediately before that tag, so it is ready when the reader runs.
    reader = b"var originalFetch = window.fetch.bind(window);"
    at = page.find(reader)
    if at < 0:
        raise SystemExit(f"{src_path}: payload reader script not found")
    script_start = page.rfind(b"<script", 0, at)
    page_text = page[:script_start].decode("utf-8", "surrogateescape")
    rest = page[script_start:].decode("utf-8", "surrogateescape")
    page_text += loader_br(os.path.basename(parts_dir), fallback, raw_sizes) + rest

    page_text = patch_br_decode(page_text)
    page_text = patch_br_server_worker(page_text, os.path.basename(parts_dir))

    with open(out_path, "w", encoding="utf-8", errors="surrogateescape") as handle:
        handle.write(page_text)
    return os.path.getsize(out_path), parts_dir, written, moved


def patch_br_decode(page):
    """Every reader of a moved payload asks the loader for it."""
    guards = [
        (
            "function decodePayload(id) {",
            "\n    if (window.__eagFastParts) {\n"
            "      var part = window.__eagFastParts.raw[id];\n"
            "      if (part) return part;\n"
            "    }",
        ),
        (
            "function decodePayloadAsync(id) {",
            "\n    if (window.__eagFastParts) {\n"
            "      var fast = window.__eagFastParts;\n"
            "      if (fast.raw[id]) return Promise.resolve(fast.raw[id].buffer);\n"
            "      if (fast.parts[id]) return fast.load(id).then(function (bytes) { return bytes.buffer; });\n"
            "    }",
        ),
        (
            "function compressedPayload(id) {",
            "\n    if (window.__eagFastParts && window.__eagFastParts.parts[id]) {\n"
            "      return window.__eagFastParts.load(id).then(function (bytes) {\n"
            "        return { bytes: bytes, size: window.__eagFastParts.sizes[id], again: false };\n"
            "      });\n"
            "    }",
        ),
    ]
    changed = 0
    for name, guard in guards:
        at = page.find(name)
        if at < 0:
            continue
        page = page[: at + len(name)] + guard + page[at + len(name):]
        changed += 1
    if changed != 3:
        raise SystemExit(f"decode patches: found {changed} of 3 readers")
    # Keep the single-file behaviour: sounds.epk is loaded in the foreground.
    # A background pack misses the asset registry the title screen builds, so
    # the game is silent and the registry burns seconds on missing files.
    if "      delete entries[i].background;" not in page:
        raise SystemExit("assetsURI background patch: pattern not found")
    return page


def patch_br_server_worker(page, parts_dir):
    """The server worker carries the asset pack inline; give it the part URL."""
    old_node = 'serverAssetNode ? serverAssetNode.textContent : ""'
    if old_node not in page:
        raise SystemExit("server worker: asset node expression not found")
    page = page.replace(
        old_node,
        f'new URL("{parts_dir}/assets.epk.br?v={BR_VERSION}", window.__flashGameBase || document.baseURI).href',
        1,
    )
    # `encoded` is now that URL, so the worker fetches the part itself. Sync XHR
    # is allowed in a worker, and decodeAsset() already runs inside a promise.
    old_decode = r'var compressed = base64Bytes(encoded, 6445062, \"asset\");'
    if old_decode not in page:
        raise SystemExit("server worker: asset decode line not found")
    new_decode = (
        "var compressed = (function () { var x = new XMLHttpRequest(); "
        r'x.open(\"GET\", encoded, false); x.responseType = \"arraybuffer\"; x.send(); '
        r'if (x.status !== 200 && x.status !== 0) throw new Error(\"SE asset part: HTTP \" + x.status); '
        "return new Uint8Array(x.response); })();"
    )
    page = page.replace(old_decode, new_decode, 1)
    return page


def pack_assets_uri(src_path, out_path, fallback):
    src = open(src_path, "rb").read()
    parts_dir = parts_folder(out_path)
    os.makedirs(parts_dir, exist_ok=True)
    match = re.search(rb'window\.eaglercraftXOpts\.assetsURI = "data:application/octet-stream;base64,([^"]*)"', src)
    if not match:
        raise SystemExit(f"{src_path}: assetsURI data: URL not found")
    data = b64(match.group(1))
    written = {"assets.epk": write_part(parts_dir, "assets.epk", data)}
    # `fetch(a, {cache:"force-cache"})` reads this URL as an EPK byte range, so a
    # plain part path is what the loader already knows how to read.
    replacement = (
        f'window.eaglercraftXOpts.assetsURI = new URL("{os.path.basename(parts_dir)}/assets.epk?v={PART_VERSION}",'
        f' window.__flashGameBase || document.baseURI).href'
    ).encode()
    page = src[:match.start()] + replacement + src[match.end():]
    # The 1.21 SE page can join a server named by the launcher. The app
    # injects window.__flashJoinServer; a direct ?server= also works.
    page = re.sub(
        rb'window\.eaglercraftXOpts = \{\s*container: "game_frame",\s*worldsDB: "worlds",\s*relays: \[',
        b'window.eaglercraftXOpts = { container: "game_frame", worldsDB: "worlds", '
        b'servers: [{ addr: "bayside.mcsh.gg", name: "Bayside SMP" }], '
        b'joinServer: (function(){try{var s=new URLSearchParams(location.search).get("server");'
        b'if(s)return s;}catch(e){}return window.__flashJoinServer||undefined;})(), relays: [',
        page,
        count=1,
    )
    if b'</body>' in page:
        page = page.replace(b'</body>', AUTO_JOIN + b'</body>', 1)
    with open(out_path, "wb") as handle:
        handle.write(page)
    return os.path.getsize(out_path), parts_dir, written, 1


def pack_assets_array(src_path, out_path, fallback, limit=None):
    """Older single-file builds list their assets as data: URLs in an array."""
    src = open(src_path, "rb").read()
    parts_dir = parts_folder(out_path)
    os.makedirs(parts_dir, exist_ok=True)
    names = ["assets.epk", "languages.epk"]
    written = {}
    state = {"index": 0}

    def swap(match):
        index = state["index"]
        state["index"] += 1
        if limit is not None and index >= limit:
            return match.group(0)
        data = b64(match.group(1))
        name = names[index] if index < len(names) else f"asset-{index}.epk"
        written[name] = write_part(parts_dir, name, data)
        url = f'{os.path.basename(parts_dir)}/{name}?v={PART_VERSION}'
        return b'url: "' + url.encode() + b'"'

    page, count = re.subn(
        rb'url: "data:application/octet-stream;base64,([^"]*)"',
        swap,
        src,
    )
    if not count:
        raise SystemExit(f"{src_path}: no assetsURI data: URLs found")
    with open(out_path, "wb") as handle:
        handle.write(page)
    return os.path.getsize(out_path), parts_dir, written, count


def main(argv):
    if len(argv) < 3:
        raise SystemExit(__doc__)
    src_path, out_path = argv[1], argv[2]
    packs_path = argv[3] if len(argv) > 3 else None
    fallback = os.path.basename(src_path)
    source = open(src_path, "rb")
    head = source.read(1 << 20)
    # 26.4 marks each Brotli payload with data-raw-size, but that attribute sits
    # after the 278 KB decoder payload, not in the first block of the file.
    if b"eag-inline-" in head and b"data-raw-size" not in head and b"<!-- chromium-boot-v1 -->" not in head:
        head += source.read(400000)
    source.close()
    if b"<!-- chromium-boot-v1 -->" in head:
        size, parts_dir, written, moved = pack_inline_chromium(src_path, out_path, packs_path)
    elif b"eag-inline-" in head and b"data-raw-size" in head:
        size, parts_dir, written, moved = pack_inline_br(src_path, out_path, fallback)
    elif b"eag-inline-" in head:
        fallback = existing_fallback(out_path, fallback)
        size, parts_dir, written, moved = pack_inline(src_path, out_path, fallback)
    elif b"assetsURI = [" in open(src_path, "rb").read(64 * 1024 * 1024):
        limit = 1 if os.environ.get("SE_FIRST_ONLY") == "1" else None
        size, parts_dir, written, moved = pack_assets_array(src_path, out_path, fallback, limit)
    else:
        size, parts_dir, written, moved = pack_assets_uri(src_path, out_path, fallback)
    print(f"{out_path}: {size:,} bytes, {moved} payloads moved")
    for name, length in sorted(written.items()):
        print(f"  {parts_dir}/{name}: {length:,} bytes")


if __name__ == "__main__":
    main(sys.argv)
