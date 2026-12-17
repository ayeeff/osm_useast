// Audit a merged base-tile tree against the capture plan.
//
// Counts the tiles per directory, runs the blank audit, and - the part the
// plain blank test cannot do - separates a genuinely empty render from a
// tile that is legitimately flat (open water is a uniform gradient and its
// standard deviation sits just above the blank threshold).
//
//   node scripts/isometric-capture/verify-3d-tiles.mjs --in out-final --plan plan.json
//
// Exit 0 = every tile present and no render is empty, 3 = a tile is
// missing or extra, 2 = an empty render.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const sharp = require("sharp");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const IN = path.resolve(arg("in", "out-final"));
const PLAN = path.resolve(arg("plan", "plan.json"));
const BLANK_STDDEV = Number(arg("blank-stddev", "6"));
const DARK_MEAN = Number(arg("dark-mean", "45"));

const plan = JSON.parse(fs.readFileSync(PLAN, "utf8"));
const expected = {};
for (const t of plan.tasks) {
  for (const o of t.outputs) {
    const d = o.file.includes("/") ? o.file.split("/")[0] : "_root";
    expected[d] = (expected[d] || 0) + 1;
  }
}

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

const files = walk(IN).filter((f) => f.endsWith(".png"));
const byDir = {};
for (const f of files) {
  const d = f.includes("/") ? f.split("/")[0] : "_root";
  byDir[d] = (byDir[d] || 0) + 1;
}

console.log("expected " + JSON.stringify(expected));
console.log("actual   " + JSON.stringify(byDir));

const missing = Object.keys(expected).filter((d) => (byDir[d] || 0) !== expected[d]);
const extra = Object.keys(byDir).filter((d) => !(d in expected));

// the blank audit, plus the flat-water discriminator
const empty = [];
const flat = [];
const low = [];
for (const f of files) {
  const st = await sharp(path.join(IN, f)).stats();
  const sd = st.channels.reduce((a, c) => a + c.stdev, 0) / st.channels.length;
  const mean = st.channels.slice(0, 3).reduce((a, c) => a + c.mean, 0) / 3;
  const r = st.channels[0].mean, g = st.channels[1].mean, b = st.channels[2].mean;
  const rec = { file: f, stddev: +sd.toFixed(2), mean: +mean.toFixed(1), rgb: [Math.round(r), Math.round(g), Math.round(b)] };
  low.push(rec);
  if (sd < BLANK_STDDEV) {
    if (mean < DARK_MEAN) empty.push(rec);
    else flat.push(rec);
  }
}
low.sort((a, b) => a.stddev - b.stddev);

console.log("tiles    " + files.length);
console.log("lowest standard deviations:");
for (const r of low.slice(0, 12)) console.log("  " + r.file + "  stddev=" + r.stddev + "  mean=" + r.mean + "  rgb=" + r.rgb.join("/"));
console.log("empty renders (dark and flat): " + empty.length);
for (const r of empty.slice(0, 20)) console.log("  " + r.file + "  stddev=" + r.stddev + "  rgb=" + r.rgb.join("/"));
console.log("flat but not empty (flat water): " + flat.length);
for (const r of flat.slice(0, 20)) console.log("  " + r.file + "  stddev=" + r.stddev + "  rgb=" + r.rgb.join("/"));

const report = {
  dir: IN,
  plan: PLAN,
  counts: { expected, actual: byDir, tiles: files.length },
  audit: { blankStddev: BLANK_STDDEV, emptyRenders: empty.length, flatNotEmpty: flat.length },
  emptyRenders: empty,
  lowestStddev: low.slice(0, 40),
};
fs.writeFileSync(path.join(IN, "verify.json"), JSON.stringify(report, null, 1));

if (missing.length || extra.length) {
  console.error("COUNT MISMATCH  missing: " + missing.join(", ") + "  extra: " + extra.join(", "));
  process.exit(3);
}
if (empty.length) {
  console.error("EMPTY RENDERS: " + empty.length);
  process.exit(2);
}
console.log("PASS  " + files.length + " tiles, no empty renders");
