/* Checks the Horizon resource pack against its own manifest.
 * Run it after touching `offline/horizon/fs/`: it fails (exit 1) when a file
 * the game will ask for is missing, including the tarballs listed outside the
 * boot archive (worldgen, biome parameters). A pack that passes this check
 * cannot fail later with "could not fetch fs/res/...".
 *
 *   node tools/check-horizon-fs.mjs
 */
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve("offline/horizon/fs");
const manifestPath = join(root, "manifest.txt");
if (!existsSync(manifestPath)) {
    console.error(`missing ${manifestPath}`);
    process.exit(1);
}

const bundles = new Set();
const missing = [];
let files = 0;
let soundFiles = 0;

for (const line of readFileSync(manifestPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const [rel, , target] = line.split("\t");
    if (!rel) continue;
    files += 1;
    if (/\/sounds\//.test(rel)) soundFiles += 1;
    if (target) {
        bundles.add(target.split("?")[0].replace(/^\.\.\//, ""));
        continue;
    }
    if (!existsSync(join(root, "res", rel))) missing.push(`res/${rel}`);
}

for (const bundle of bundles) {
    if (!existsSync(join(root, bundle))) missing.push(bundle);
}

const bundlesMissing = [...bundles].filter((b) => !existsSync(join(root, b)));
// Language files are optional: the game falls back to English. Everything
// else, and every bundle, is fatal for the feature that reads it.
const fatal = missing.filter((file) => !/\/lang\/[^/]+\.json$/.test(file));
const optional = missing.filter((file) => /\/lang\/[^/]+\.json$/.test(file));

console.log(`Horizon fs: ${files} manifest files (${soundFiles} sounds), ${bundles.size} resource bundles`);
if (bundlesMissing.length) {
    console.log(`\nBundles missing (single-player worlds and growth features need them):`);
    for (const bundle of bundlesMissing) console.log(`  - fs/${bundle}`);
}
if (fatal.length) {
    const shown = fatal.slice(0, 25);
    console.log(`\nMissing files: ${fatal.length}`);
    for (const file of shown) console.log(`  - ${file}`);
    if (fatal.length > shown.length) console.log(`  … and ${fatal.length - shown.length} more`);
}
if (optional.length) console.log(`\nOptional: ${optional.length} non-English language files are absent (English still works).`);
if (fatal.length || bundlesMissing.length) process.exit(1);
console.log("Every required file the manifest lists is present.");
