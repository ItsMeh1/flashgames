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
Both modes are detected from the source: inline payload scripts, or one
`eaglercraftXOpts.assetsURI` data: URL.
"""
import base64
import gzip
import os
import re
import sys

# A cache-buster for the part URLs: the service worker answers a cached part
# first, so a renamed or rebuilt payload must never come from an older copy.
PART_VERSION = "20261209-se1"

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

    def swap(match):
        nonlocal moved
        payload_id = match.group(1).decode()
        declared = int(match.group(2))
        name = PARTS.get(payload_id)
        if not name:
            return match.group(0)  # the decoder stays inline
        data = b64(match.group(3))
        if len(data) != declared:
            raise SystemExit(f"{src_path}: {payload_id} decoded to {len(data)} bytes, declared {declared}")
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
    page, gates = gate_boot(page)
    if not gates:
        raise SystemExit(f"{src_path}: boot module not found")

    with open(out_path, "w", encoding="utf-8", errors="surrogateescape") as handle:
        handle.write(page)
    return os.path.getsize(out_path), parts_dir, written, moved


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
    fallback = os.path.basename(src_path)
    source = open(src_path, "rb")
    head = source.read(4096)
    source.close()
    if b"eag-inline-" in head:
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
