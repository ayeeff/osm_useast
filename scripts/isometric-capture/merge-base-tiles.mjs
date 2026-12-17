// Merge the per-shard capture artifacts into one tile tree and audit it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const IN = path.resolve(arg("in", path.join(HERE, "../../merged")));
const OUT = path.resolve(arg("out", path.join(HERE, "../../out-final")));
const PLAN = path.resolve(arg("plan", path.join(HERE, "manhattan-base-tiles-plan.json")));

const plan = JSON.parse(fs.readFileSync(PLAN, "utf8"));

function walk(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out;
}

// shard artifacts land in <IN>/<shard-name>/<tile tree>; strip the shard level
const shardDirs = fs.existsSync(IN) ? fs.readdirSync(IN, { withFileTypes: true }).filter((e) => e.isDirectory()) : [];
const copied = [];
for (const sd of shardDirs) {
  for (const rel of walk(path.join(IN, sd.name))) {
    if (!rel.endsWith(".png")) continue;
    const src = path.join(IN, sd.name, rel);
    const dst = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    copied.push(rel);
  }
}

const byDir = {};
for (const rel of copied) {
  const d = rel.includes("/") ? rel.split("/")[0] : "_root";
  byDir[d] = (byDir[d] || 0) + 1;
}

// expected tile counts straight from the plan
const expected = {};
for (const t of plan.tasks) {
  for (const o of t.outputs) {
    const d = o.file.includes("/") ? o.file.split("/")[0] : "_root";
    expected[d] = (expected[d] || 0) + 1;
  }
}

// Same rule as the per-shard audit: an empty render is flat AND dark.
// Open water is flat but bright, so it must not fail the merge.
const BLANK_STDDEV = 6;
const BLANK_MEAN = 45;
const blanks = [];
let minStd = Infinity;
for (const rel of copied) {
  const st = await sharp(path.join(OUT, rel)).stats();
  const avg = st.channels.reduce((a, c) => a + c.stdev, 0) / st.channels.length;
  const mean = st.channels.slice(0, 3).reduce((a, c) => a + c.mean, 0) / 3;
  minStd = Math.min(minStd, avg);
  if (avg < BLANK_STDDEV && mean < BLANK_MEAN) {
    blanks.push({ file: rel, stddev: +avg.toFixed(2), mean: +mean.toFixed(1) });
  }
}

const manifest = {
  mergedAt: new Date().toISOString(),
  scope: plan.scope,
  grid: plan.grid,
  cameras: plan.cameras,
  counts: { actual: byDir, expected, tiles: copied.length },
  shards: shardDirs.map((d) => d.name),
  audit: { tilesAudited: copied.length, minStdDev: +minStd.toFixed(2), blanks: blanks.length, blankFiles: blanks.slice(0, 40) },
  plan: "scripts/isometric-capture/manhattan-base-tiles-plan.json",
};
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "manifest.json"), JSON.stringify(manifest, null, 1));

console.log("merged " + copied.length + " tiles into " + OUT);
console.log("actual  " + JSON.stringify(byDir));
console.log("expected " + JSON.stringify(expected));
console.log("audit: minStdDev=" + minStd.toFixed(2) + " blanks=" + blanks.length);
if (blanks.length) console.error("BLANK: " + JSON.stringify(blanks.slice(0, 20)));
const missing = Object.keys(expected).filter((d) => (byDir[d] || 0) !== expected[d]);
if (missing.length) {
  console.error("COUNT MISMATCH in: " + missing.join(", "));
  process.exit(3);
}
if (blanks.length) process.exit(2);
