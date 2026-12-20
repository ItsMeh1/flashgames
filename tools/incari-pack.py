#!/usr/bin/env python3
"""Pack the Incari single-file HTML build into a fast page plus a parts folder.

`./incari build --html` writes one HTML page that holds the whole web build as
5,300+ `<script type="application/x-incari-file">` elements, each with base64
(gzipped where that helps). The page is ~140 MB, above GitHub's 100 MB file
limit, and it parses slowly because every payload is inline text.

The fast page keeps the loader screen, the styles and the single-file shim
script, and moves every payload into `<parts>/` as the bytes the base64 held
(the gzip stream for gzip payloads, the plain bytes for the rest). The shim's
`embeddedFiles()` reads a small JSON table of the files and `decodeFile()`
fetches the part by URL instead of reading inline text, so the game's code and
workers see the same files, fetched when first asked for. The page streams
its parts the same way the other Speed Edition pages do. The external
Cloudflare beacon that incariclient.org adds to its page is dropped: the
packed page is served from this site, which has no Cloudflare endpoint.

Usage:
  tools/incari-pack.py ~/Downloads/offline.html offline/incari-fast.html
"""
import base64
import hashlib
import json
import os
import re
import sys

# The file types the single file uses, as short codes in the page's table.
TYPES = [
    "application/octet-stream",
    "text/javascript",
    "application/json",
    "application/wasm",
    "application/java-archive",
]

PAYLOAD_RE = re.compile(
    rb'<script type="application/x-incari-file" data-path="([^"]*)" data-type="([^"]*)"'
    rb'(?: data-encoding="([^"]*)")?>(.*?)</script>',
    re.S,
)
PAYLOAD_OPEN = b'<script type="application/x-incari-file"'
MODULE_OPEN = '<script type="module">'
META_ID = "incari-parts-meta"
BASE_ANCHOR = "base: pageBase(page.location.href),"
BEACON_RE = re.compile(
    r'<script\b[^>]*\bsrc="https://static\.cloudflareinsights\.com/[^"]*"[^>]*>\s*</script>\s*'
)


def parts_folder(out_path):
    """offline/incari-fast.html -> offline/incari-parts: one folder per build."""
    stem = os.path.splitext(os.path.basename(out_path))[0]
    if stem.endswith("-fast"):
        stem = stem[: -len("-fast")]
    return os.path.join(os.path.dirname(out_path), stem + "-parts")


def replace_function(text, marker, new_text):
    start = text.find(marker)
    if start < 0:
        raise SystemExit("shim function not found: " + marker)
    end = text.find("\n}\n", start)
    if end < 0:
        raise SystemExit("shim function end not found: " + marker)
    return text[:start] + new_text + text[end + 3:]


NEW_DECODE = '''export async function decodeFile(file, realFetch) {
  const response = await realFetch(file.url);
  if (!response.ok) {
    throw new Error(`${file.path}: ${response.status} ${response.statusText}`);
  }
  const bytes = new Blob([await response.arrayBuffer()]);
  const body = file.gzip
    ? await new Response(bytes.stream().pipeThrough(new DecompressionStream("gzip"))).blob()
    : bytes;
  return new Blob([body], { type: file.type });
}
'''

NEW_EMBEDDED = '''export const PART_TYPES = ''' + json.dumps(TYPES) + ''';

/** The files listed in the page's parts table, each fetched from `<parts>/` when asked for. */
export function embeddedFiles(document) {
  const meta = document.getElementById("''' + META_ID + '''");
  if (meta === null) {
    return [];
  }
  const data = JSON.parse(meta.textContent || "{}");
  const root = new URL((data.dir || "incari-parts") + "/", document.baseURI || document.URL);
  const version = data.version ? "?v=" + encodeURIComponent(data.version) : "";
  return (data.files || []).map((entry) => ({
    path: entry[0],
    type: PART_TYPES[entry[1]] || PART_TYPES[0],
    gzip: entry[2] === 1,
    url: new URL(entry[0].split("/").map(encodeURIComponent).join("/") + version, root).href,
  }));
}
'''


def pack(src_path, out_path):
    src = open(src_path, "rb").read()
    if b"x-incari-file" not in src[:400000] and b"single-file build" not in src[:400]:
        raise SystemExit(src_path + ": not an Incari single-file build")
    matches = list(PAYLOAD_RE.finditer(src))
    opens = src.count(PAYLOAD_OPEN)
    if len(matches) != opens:
        raise SystemExit(f"{src_path}: {opens} payload tags but {len(matches)} parsed")
    if not matches:
        raise SystemExit(src_path + ": no embedded files found")

    parts_dir = parts_folder(out_path)
    os.makedirs(parts_dir, exist_ok=True)
    files = []
    written = {}
    total = 0

    def keep(match):
        nonlocal total
        path = match.group(1).decode("utf-8")
        kind = match.group(2).decode("utf-8")
        encoding = (match.group(3) or b"").decode("utf-8")
        text = b"".join(match.group(4).split())
        data = base64.b64decode(text, validate=True)
        if encoding == "gzip":
            if data[:2] != b"\x1f\x8b":
                raise SystemExit(f"{path}: gzip payload does not start with a gzip header")
            gzip = 1
        elif encoding == "":
            gzip = 0
        else:
            raise SystemExit(f"{path}: unknown encoding {encoding!r}")
        if kind not in TYPES:
            raise SystemExit(f"{path}: unknown type {kind!r}")
        if not path or path.startswith("/") or ".." in path.split("/") or "\\" in path:
            raise SystemExit(f"unsafe path: {path!r}")
        target = os.path.join(parts_dir, *path.split("/"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as handle:
            handle.write(data)
        written[path] = len(data)
        total += len(data)
        files.append([path, TYPES.index(kind), gzip])
        return b""

    page = PAYLOAD_RE.sub(keep, src)
    shell = len(page)

    text = page.decode("utf-8")
    if text.find(MODULE_OPEN) < 0:
        raise SystemExit(src_path + ": module script not found")
    if text.count(BASE_ANCHOR) != 1:
        raise SystemExit(f"{src_path}: base anchor found {text.count(BASE_ANCHOR)} times")
    version = hashlib.sha256(src).hexdigest()[:12]
    table = json.dumps(
        {"dir": os.path.basename(parts_dir), "version": version, "files": files},
        separators=(",", ":"),
    ).replace("</", "<\\/")
    meta = f'<script type="application/json" id="{META_ID}">{table}</script>\n'

    text = replace_function(text, "export async function decodeFile(", NEW_DECODE)
    text = replace_function(text, "export function embeddedFiles(", NEW_EMBEDDED)
    text = text.replace(
        BASE_ANCHOR,
        'base: new URL("./", page.document.baseURI || page.location.href).href,',
        1,
    )
    text = text.replace(MODULE_OPEN, meta + MODULE_OPEN, 1)
    text, dropped = BEACON_RE.subn("", text)
    if dropped > 1:
        raise SystemExit(f"{src_path}: dropped {dropped} beacon scripts")

    with open(out_path, "wb") as handle:
        handle.write(text.encode("utf-8"))
    return {
        "page": os.path.getsize(out_path),
        "shell": shell,
        "parts_dir": parts_dir,
        "count": len(files),
        "total": total,
        "written": written,
        "version": version,
    }


def main(argv):
    if len(argv) < 3:
        raise SystemExit(__doc__)
    src_path, out_path = argv[1], argv[2]
    result = pack(src_path, out_path)
    biggest = sorted(result["written"].items(), key=lambda item: -item[1])[:8]
    print(f"{out_path}: {result['page']:,} bytes, {result['count']} parts in {result['parts_dir']}/ ({result['total']:,} bytes, version {result['version']})")
    for name, length in biggest:
        print(f"  {name}: {length:,} bytes")


if __name__ == "__main__":
    main(sys.argv)
