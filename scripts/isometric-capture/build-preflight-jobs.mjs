// Build a FLUX jobs file for a city's preflight stage.
//
// The jobs file is what the renderer consumes and what the preflight gates
// measure against. Every entry names one native z14 cell of the city:
//
//   { city, style, ref, satFile, tileId, saveAs }
//
// The cell set is the city's own satellite archive, read from the archive's
// directory when --from-satellite is given. That matters: the archive's bbox
// rectangle is larger than its tile set (the city is a ragged shape inside a
// square), and a cell with no imagery would fail the extraction step.
//
// Usage:
//   node scripts/isometric-capture/build-preflight-jobs.mjs --city newyork --from-satellite work/pmtiles/newyork-satellite.pmtiles --out work/jobs.json
//   node scripts/isometric-capture/build-preflight-jobs.mjs --city tokyo --scope block --cols 4 --rows 4 --out work/jobs.json
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { tileIdToZxy } = require("pmtiles");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const CITY = (arg("city", "") || "").trim().toLowerCase();
const STYLE = (arg("style", "isometric") || "isometric").toLowerCase();
const REF = arg("ref", STYLE + "_ref_16x9.jpg");
const SCOPE = (arg("scope", "archive") || "archive").toLowerCase();
const COLS = Math.max(1, parseInt(arg("cols", "26"), 10));
const ROWS = Math.max(1, parseInt(arg("rows", "28"), 10));
const SAT = arg("from-satellite", "");
const OUT = path.resolve(arg("out", path.join(process.cwd(), "jobs.json")));

if (!CITY) { console.error("--city is required"); process.exit(2); }

// ---------------------------------------------------------------- pmtiles v3
// The v3 directory is COLUMNAR: numEntries, then tileId deltas, then
// runLength, then length, then offset (0 => previous offset + previous length).
function readVarint(buf, state) {
  let b = buf[state.pos++];
  let r = b & 0x7f;
  if ((b & 0x80) === 0) return r;
  b = buf[state.pos++]; r |= (b & 0x7f) << 7;
  if ((b & 0x80) === 0) return r;
  b = buf[state.pos++]; r |= (b & 0x7f) << 14;
  if ((b & 0x80) === 0) return r;
  b = buf[state.pos++]; r |= (b & 0x7f) << 21;
  if ((b & 0x80) === 0) return r;
  b = buf[state.pos++]; r |= (b & 0x7f) << 28;
  return r;
}
function deserializeIndex(buf) {
  const state = { pos: 0 };
  const n = readVarint(buf, state);
  const entries = [];
  let tileId = 0;
  for (let i = 0; i < n; i++) {
    tileId += readVarint(buf, state);
    entries.push({ tileId, offset: 0, length: 0, runLength: 1 });
  }
  for (let i = 0; i < n; i++) entries[i].runLength = readVarint(buf, state);
  for (let i = 0; i < n; i++) entries[i].length = readVarint(buf, state);
  for (let i = 0; i < n; i++) {
    const v = readVarint(buf, state);
    entries[i].offset = v === 0 && i > 0 ? entries[i - 1].offset + entries[i - 1].length : v - 1;
  }
  return entries;
}
export function enumerateZ14(file) {
  const fd = fs.openSync(file, "r");
  const head = Buffer.alloc(127);
  fs.readSync(fd, head, 0, 127, 0);
  if (head.subarray(0, 7).toString() !== "PMTiles") throw new Error("not a PMTiles archive: " + file);
  const u64 = (o) => Number(head.readBigUInt64LE(o));
  const rootOff = u64(8), rootLen = u64(16), leafOff = u64(40);
  const internalCompression = head[97];
  const read = (off, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, off); return b; };
  const gunzip = (b) => (internalCompression === 2 ? zlib.gunzipSync(b) : b);

  const root = deserializeIndex(gunzip(read(rootOff, rootLen)));
  const ids = [];
  for (const e of root) {
    if (e.runLength > 0) { for (let i = 0; i < e.runLength; i++) ids.push(e.tileId + i); continue; }
    if (!e.length) continue;
    const leaf = deserializeIndex(gunzip(read(leafOff + e.offset, e.length)));
    for (const le of leaf) for (let i = 0; i < le.runLength; i++) ids.push(le.tileId + i);
  }
  fs.closeSync(fd);
  return ids.map((t) => tileIdToZxy(t)).filter(([z]) => z === 14).map(([, x, y]) => ({ x, y }));
}

// ---------------------------------------------------------------- scope
const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
function tile2lat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}
const lonToX = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
function latToY(lat, z) {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
}

let cells;
let source;
if (SAT) {
  cells = enumerateZ14(path.resolve(SAT));
  source = "archive tile set: " + SAT;
} else {
  const scopes = JSON.parse(fs.readFileSync(path.join(HERE, "..", "satellite-city-scopes.json"), "utf8"));
  const rec = scopes.find((c) => c.slug === CITY);
  if (!rec) { console.error("no satellite scope for city: " + CITY); process.exit(2); }
  if (SCOPE === "block") {
    const cx = lonToX(rec.lng, 14), cy = latToY(rec.lat, 14);
    const x0 = cx - Math.floor(COLS / 2), y0 = cy - Math.floor(ROWS / 2);
    cells = [];
    for (let y = y0; y < y0 + ROWS; y++) for (let x = x0; x < x0 + COLS; x++) cells.push({ x, y });
  } else {
    const x0 = lonToX(rec.minLon, 14), x1 = lonToX(rec.maxLon, 14);
    const y0 = latToY(rec.maxLat, 14), y1 = latToY(rec.minLat, 14);
    cells = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) cells.push({ x, y });
  }
  source = SCOPE === "block" ? COLS + "x" + ROWS + " block" : "archive bbox rectangle";
}
cells.sort((a, b) => a.y - b.y || a.x - b.x);

const jobs = cells.map((c) => ({
  city: CITY,
  style: STYLE,
  ref: REF,
  satFile: `${CITY}-z14-${c.x}-${c.y}-satellite-ref.jpg`,
  tileId: `z14/${c.x}/${c.y}`,
  saveAs: `${CITY}-z14-${c.x}-${c.y}-${STYLE}.jpg`,
}));

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(jobs, null, 1));
console.log(`${CITY} [${source}]: ${jobs.length} cell(s) -> ${OUT}`);
