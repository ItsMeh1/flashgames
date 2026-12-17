// Loads the game, installs the prepared resources and the player's saved
// files in its virtual filesystem, then starts it and keeps saving the
// player's files in the browser's storage (OPFS). A service worker (sw.js)
// keeps the large files for later visits.
import "./audio.js"; // before the game's glue, which keeps the AudioContext it finds

const ROOT = ".local/horizon-client/26.3";
const status = document.getElementById("status");

// Whether this browser can draw the game; says why not on the page.
async function webgpu() {
    if (!navigator.gpu) {
        status.textContent = window.isSecureContext
            ? "Horizon needs WebGPU, which this browser doesn't offer. Use a current Chrome or Edge."
            : "Horizon needs WebGPU, which this page can't use because it is not on a secure (https) address.";
        return false;
    }
    const gpu = navigator.gpu;
    // A browser can expose the WebGPU API and still return no adapter: the
    // first request can come back empty with hardware acceleration off, a
    // blocked driver, a remote desktop session, or the dual-GPU quirk.
    // Retry with each preference before deciding there is no GPU.
    const tries = [
        undefined,
        { powerPreference: "high-performance" },
        { powerPreference: "low-power" },
        { forceFallbackAdapter: true }
    ];
    let adapter = null;
    for (const options of tries) {
        try {
            adapter = options === undefined
                ? await gpu.requestAdapter()
                : await gpu.requestAdapter(options);
        } catch (e) {
            adapter = null;
        }
        if (adapter) break;
    }
    if (!adapter) {
        status.textContent = "This browser exposes WebGPU, but it did not give Horizon a GPU adapter.\n" +
            "That usually means hardware acceleration is off or blocked for this browser " +
            "(a graphics driver, a blocklist entry, remote desktop or a virtual machine), " +
            "not that the computer has no GPU.\n\n" +
            "To fix it:\n" +
            "1. Turn on \"Use graphics acceleration when available\" in browser settings, then fully restart the browser.\n" +
            "2. Update the browser, the operating system and the graphics driver.\n" +
            "3. Open chrome://gpu (or edge://gpu) and check that WebGPU is not disabled there.\n" +
            "4. In a remote desktop or virtual machine, run Horizon on the local computer instead.";
        return false;
    }
    // The game asks for its own adapter later. Give it the one this check
    // found, so a request that failed once cannot leave the game empty-handed.
    try {
        const original = gpu.requestAdapter.bind(gpu);
        const wrapper = async function (options) {
            if (adapter) return adapter;
            return original(options);
        };
        const targets = [gpu, Object.getPrototypeOf(gpu)];
        for (const target of targets) {
            if (!target) continue;
            try {
                Object.defineProperty(target, "requestAdapter", { configurable: true, writable: true, value: wrapper });
                break;
            } catch (e) {
                try { target.requestAdapter = wrapper; break; } catch (e2) {}
            }
        }
    } catch (e) {}
    return true;
}

// Starts the service worker and, on a first visit, waits briefly for it to
// take over the page, so the large files it fetches are kept.
// A host that sends no isolation headers (a static host) gets them from the
// service worker: once it is active, a reload through it makes the page
// isolated. That also covers a first install slower than the wait and a hard
// reload, which skips the worker (it never takes over that page).
async function cacheWorker() {
    const workers = navigator.serviceWorker;
    if (!workers) return;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let active = false;
    try {
        // The app's worker, at the site root: it serves the gzipped wasm and
        // adds the isolation headers. A page-relative "sw.js" would 404.
        await workers.register("../../sw.js");
        if (!workers.controller) {
            await Promise.race([
                new Promise((resolve) => workers.addEventListener("controllerchange", resolve, { once: true })),
                wait(3000),
            ]);
        }
        active = !!workers.controller ||
            (!window.crossOriginIsolated && !!(await Promise.race([workers.ready, wait(30000)]))?.active);
    } catch (e) {
        console.warn(`Horizon: no service worker, files won't be kept for later visits: ${e}`);
        return;
    }
    if (!window.crossOriginIsolated) {
        // The page's own script may already have started the reload through
        // the worker. Give it a moment; if it does not arrive, say why.
        if (sessionStorage.getItem("horizon-isolating")) {
            await wait(8000);
            if (!window.crossOriginIsolated) {
                throw new Error("the page can't share memory with the game's threads");
            }
        }
        if (active) {
            sessionStorage.setItem("horizon-isolating", "1");
            location.reload();
            await new Promise(() => {});
        }
    }
    sessionStorage.removeItem("horizon-isolating");
}

// The large files' and the page's scripts' addresses with their content hash
// (build.json), which the service worker keeps them by. Every file that must
// match the WebAssembly is asked for by its hash, so a browser or CDN cache
// that kept an older one (only the wasm's address changed) can't pair it with
// this build's module.
async function versioned() {
    const files = await fetch("build.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({}));
    const at = (path) => (files[path] ? `${path}?v=${files[path]}` : path);
    // The workers load the same glue as the page (horizon-os's workers.rs).
    const glue = files["pkg/horizon-client.js"];
    globalThis.horizonWorkerScript = glue ? `worker.js?v=${files["worker.js"] ?? ""}&glue=${glue}` : "worker.js";
    return { wasm: at("pkg/horizon-client_bg.wasm"), boot: at("fs/boot.tar.gz"), glue: `./${at("pkg/horizon-client.js")}`,
        manifest: at("fs/manifest.txt") };
}

async function download(url, label) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
    const total = Number(response.headers.get("Content-Length")) || 0;
    let received = 0;
    const counted = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
            received += chunk.length;
            if (total) status.textContent = `${label} ${Math.round((received / total) * 100)}%`;
            controller.enqueue(chunk);
        },
    }));
    return counted;
}

// The player's files (options, saves) live under this folder of the
// origin's private file system, laid out as in the virtual filesystem. Where
// that is refused, in IndexedDB instead, one record per path.
async function savedRoot() {
    try {
        return await (await navigator.storage.getDirectory()).getDirectoryHandle("horizon", { create: true });
    } catch (e) {
        try {
            return await idbOpen();
        } catch (e2) {
            console.warn(`Horizon: no browser storage, nothing will be saved: ${e}; ${e2}`);
            return null;
        }
    }
}

function idbRequest(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function idbOpen() {
    const request = indexedDB.open("horizon", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("files");
    return idbRequest(request);
}

// A path's record: { data, modified } for a file, { data: null } for a folder.
async function idbLoad(glue, db) {
    const files = db.transaction("files").objectStore("files");
    const [paths, records] = await Promise.all([idbRequest(files.getAllKeys()), idbRequest(files.getAll())]);
    // In key order: a folder before what it holds.
    paths.forEach((path, i) => {
        const { data, modified } = records[i];
        if (data) glue.horizon_install_saved_file(path, data, modified);
        else glue.horizon_install_saved_dir(path);
    });
    return records.filter((r) => r.data).length;
}

async function idbApply(db, path, kind, data) {
    const transaction = db.transaction("files", "readwrite");
    const files = transaction.objectStore("files");
    if (kind !== "dir") files.delete(IDBKeyRange.bound(`${path}/`, `${path}/\uffff`));
    if (kind === "gone") files.delete(path);
    else files.put(kind === "file" ? { data, modified: Date.now() } : { data: null }, path);
    await new Promise((resolve, reject) => {
        transaction.oncomplete = resolve;
        transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
}

async function loadSaved(glue, dir, path) {
    if (dir instanceof IDBDatabase) return idbLoad(glue, dir);
    let files = 0;
    for await (const [name, handle] of dir.entries()) {
        const at = `${path}/${name}`;
        if (handle.kind === "directory") {
            glue.horizon_install_saved_dir(at);
            files += await loadSaved(glue, handle, at);
        } else {
            const file = await handle.getFile();
            glue.horizon_install_saved_file(at, new Uint8Array(await file.arrayBuffer()), file.lastModified);
            files += 1;
        }
    }
    return files;
}

// The folder holding `parts`, made when `create`; null when it's missing.
async function folder(root, parts, create) {
    let dir = root;
    for (const part of parts) {
        try {
            dir = await dir.getDirectoryHandle(part, { create });
        } catch (e) {
            if (create && e.name === "TypeMismatchError") {
                // A file where a folder goes now.
                await dir.removeEntry(part);
                dir = await dir.getDirectoryHandle(part, { create });
            } else if (e.name === "NotFoundError") {
                return null;
            } else {
                throw e;
            }
        }
    }
    return dir;
}

async function apply(root, path, kind, data) {
    if (root instanceof IDBDatabase) return idbApply(root, path, kind, data);
    const parts = path.split("/").filter(Boolean);
    if (kind === "gone") {
        const dir = await folder(root, parts.slice(0, -1), false);
        await dir?.removeEntry(parts.at(-1), { recursive: true }).catch((e) => {
            if (e.name !== "NotFoundError") throw e;
        });
    } else if (kind === "file") {
        const dir = await folder(root, parts.slice(0, -1), true);
        const name = parts.at(-1);
        let handle;
        try {
            handle = await dir.getFileHandle(name, { create: true });
        } catch (e) {
            if (e.name !== "TypeMismatchError") throw e;
            // A folder where a file goes now.
            await dir.removeEntry(name, { recursive: true });
            handle = await dir.getFileHandle(name, { create: true });
        }
        // Written to a scratch file and swapped in on close: never half a file.
        const writable = await handle.createWritable();
        await writable.write(data);
        await writable.close();
    } else {
        if (kind === "cleardir") {
            const dir = await folder(root, parts.slice(0, -1), false);
            await dir?.removeEntry(parts.at(-1), { recursive: true }).catch(() => {});
        }
        await folder(root, parts, true);
    }
}

// Saves what the game changed since the last time, one batch at a time.
let saving = null;
function saveChanges(glue, root) {
    saving ??= (async () => {
        for (const [path, kind, data] of glue.horizon_take_changes()) {
            try {
                await apply(root, path, kind, data);
            } catch (e) {
                console.error(`Horizon: could not save ${path}: ${e}`);
            }
        }
    })().finally(() => {
        saving = null;
    });
    return saving;
}

// The game's glue, its module and the resources, from the server.
async function served() {
    await cacheWorker();
    // The game's threads share memory, which browsers allow only on a
    // cross-origin isolated page.
    if (!window.crossOriginIsolated) throw new Error("the page can't share memory with the game's threads");
    const files = await versioned();
    status.textContent = "Loading the game…";
    // The module and the resource archive travel together: the archive is as
    // large as the module, and neither is useful before the other is here.
    const boot = download(files.boot, "Downloading resources");
    const manifest = fetch(files.manifest).then((r) => r.text());
    const glue = await import(files.glue);
    // Runs the game's main, which only registers the game to start.
    await glue.default({ module_or_path: files.wasm });
    const gz = await boot;
    const tar = new Uint8Array(
        await new Response(gz.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    return { glue, tar, manifest: await manifest, base: "fs/res/" };
}

// The game reads some resources later, on its own, from tarballs the manifest
// lists outside the boot archive (`../worldgen.tar.gz`). A prepared pack can
// lack one: the launcher's worldgen bundle is optional. Ask once, here, so a
// pack that is missing a bundle says so on this screen instead of failing
// inside a world with three console errors.
function externalBundles(manifest) {
    const targets = new Set();
    for (const line of manifest.split("\n")) {
        const target = line.split("\t")[2];
        if (target) targets.add(target.split("?")[0]);
    }
    return [...targets];
}

async function missingBundles(manifest) {
    const missing = [];
    await Promise.all(externalBundles(manifest).map(async (target) => {
        const url = new URL(target, new URL("fs/res/", location.href));
        const ok = await fetch(url, { method: "HEAD", cache: "no-store" })
            .then((response) => response.ok)
            .catch(() => false);
        if (!ok) missing.push(target.replace(/^\.\.\//, ""));
    }));
    return missing;
}

// One line, kept on screen: a missing bundle is a fact about this copy of the
// game, not a fault in the browser, so it must not look like a crash later.
function showNotice(text) {
    let notice = document.getElementById("notice");
    if (!notice) {
        notice = document.createElement("div");
        notice.id = "notice";
        document.body.appendChild(notice);
    }
    notice.textContent = text;
    notice.hidden = false;
}

async function main() {
    if (!(await webgpu())) return;
    const { glue, tar, manifest, base } = await served();
    const missing = await missingBundles(manifest);
    if (missing.length) {
        showNotice("Single-player worlds are off in this copy: the game needs " +
            `${missing.join(" and ")} in fs/, which is missing. Everything else runs. ` +
            "The launcher makes it with `horizon-prepare`.");
    }
    status.textContent = "Installing resources…";
    const t0 = performance.now();
    const installed = glue.horizon_install_tar(ROOT, tar);
    glue.horizon_install_manifest(ROOT, base, manifest);
    console.log(`Horizon: ${installed} files installed in ${Math.round(performance.now() - t0)} ms`);

    const root = await savedRoot();
    if (root) {
        const t1 = performance.now();
        const saved = await loadSaved(glue, root, "");
        console.log(`Horizon: ${saved} saved files loaded in ${Math.round(performance.now() - t1)} ms`);
        setInterval(() => saveChanges(glue, root), 2000);
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) saveChanges(glue, root);
        });
        addEventListener("pagehide", () => saveChanges(glue, root));
    }

    status.textContent = "Loading resources…";
    // Let the status paint before the game blocks the page while it loads.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    status.textContent = "";
    // The game's command-line arguments, from the address: ?args=--world%20T
    const args = (new URLSearchParams(location.search).get("args") ?? "").split(" ").filter(Boolean);
    try {
        glue.horizon_start(args);
    } catch (e) {
        // winit leaves Rust's stack by throwing once its event loop is set up.
        if (!String(e).includes("Using exceptions for control flow")) throw e;
    }
}

main().catch((e) => {
    console.error(e);
    // The game's workers share memory, which browsers allow only on a
    // cross-origin isolated page.
    const isolation = window.crossOriginIsolated ? "" :
        "\n\nThe page isn't cross-origin isolated: it must be served with " +
        "Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp or credentialless.";
    status.textContent = `Horizon could not start:\n${e}${isolation}`;
});
