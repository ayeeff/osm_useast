#!/usr/bin/env node
// scripts/check-style-divergence.mjs
// Style-divergence gate: compares two local style PMTiles archives (or two directories
// of rendered tile images) and fails when the styles converge on the same look.
// Metric: 0.65 * L1 color-histogram distance + 0.35 * mean downsampled RGB difference,
// averaged over up to `--max` matching z15 tiles.
//
// Usage: node scripts/check-style-divergence.mjs --a a.pmtiles --b b.pmtiles [--min 0.12]
//        node scripts/check-style-divergence.mjs --dir-a dirA --dir-b dirB [--min 0.12]
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { PMTiles, tileIdToZxy } from "pmtiles";

const strip = (n) => n.replace(/\/_/g, "_");

function readVarint(buf, st) {
  let res = 0, shift = 0;
  while (true) {
    const b = buf[st.pos++];
    res += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) return res;
    shift += 7;
  }
}
function parseDir(gzBuf) {
  const buf = gunzipSync(gzBuf);
  const st = { pos: 0 };
  const n = readVarint(buf, st);
  const ids = new Array(n), runs = new Array(n), lens = new Array(n), offs = new Array(n);
  let last = 0;
  for (let i = 0; i < n; i++) { last += readVarint(buf, st); ids[i] = last; }
  for (let i = 0; i < n; i++) runs[i] = readVarint(buf, st);
  for (let i = 0; i < n; i++) lens[i] = readVarint(buf, st);
  for (let i = 0; i < n; i++) { const v = readVarint(buf, st); offs[i] = (i > 0 && v === 0) ? (offs[i - 1] + lens[i - 1]) : (v - 1); }
  return ids.map((tileId, i) => ({ tileId, runLength: runs[i], length: lens[i], offset: offs[i] }));
}
class FdSource {
  constructor(p) { this.p = p; this.fd = fs.openSync(p, "r"); }
  getKey() { return this.p; }
  async getBytes(o, l) { const b = Buffer.alloc(l); const n = fs.readSync(this.fd, b, 0, l, o); return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) }; }
  close() { fs.closeSync(this.fd); }
}

async function listTiles(pmPath) {
  const src = new FdSource(pmPath), pm = new PMTiles(src), h = await pm.getHeader();
  const root = Buffer.from((await src.getBytes(h.rootDirectoryOffset, h.rootDirectoryLength)).data);
  const entries = parseDir(root);
  const ids = [];
  const collect = (es) => { for (const e of es) { if (!e.runLength) continue; for (let r = 0; r < e.runLength; r++) ids.push(e.tileId + r); } };
  for (const e of entries) {
    if (e.runLength === 0) {
      const leaf = Buffer.from((await src.getBytes(h.leafDirectoryOffset + e.offset, e.length)).data);
      collect(parseDir(leaf));
    } else collect([e]);
  }
  const zooms = new Map();
  for (const id of ids) { const [z] = tileIdToZxy(id); if (!zooms.has(z)) zooms.set(z, []); zooms.get(z).push(id); }
  const prefer = zooms.has(15) ? 15 : Math.max(...zooms.keys());
  return { pm, src, ids: zooms.get(prefer) || [], zoom: prefer };
}

function histogram(rgb, size, bins = 6) {
  const h = new Float64Array(bins ** 3);
  for (let i = 0; i < size * size; i++) {
    const r = Math.min(bins - 1, Math.floor((rgb[i * 4] * bins) / 256));
    const g = Math.min(bins - 1, Math.floor((rgb[i * 4 + 1] * bins) / 256));
    const b = Math.min(bins - 1, Math.floor((rgb[i * 4 + 2] * bins) / 256));
    h[(r * bins + g) * bins + b]++;
  }
  const n = size * size;
  for (let i = 0; i < h.length; i++) h[i] /= n;
  return h;
}

async function downsampleRgb(buf, w = 24, hgt = 24) {
  const { data } = await sharp(buf).ensureAlpha().removeAlpha().resize(w, hgt, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
  return data;
}

export function styleDistance(hA, hB, pxA, pxB) {
  let l1 = 0;
  for (let i = 0; i < hA.length; i++) l1 += Math.abs(hA[i] - hB[i]);
  l1 *= 0.5;
  let px = 0;
  for (let i = 0; i < pxA.length; i++) px += Math.abs(pxA[i] - pxB[i]);
  px /= pxA.length * 255;
  return { distance: 0.65 * l1 + 0.35 * px, histDistance: l1, pixelDistance: px };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = { min: 0.12, max: 64 };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--a") opt.a = args[++i];
    else if (args[i] === "--b") opt.b = args[++i];
    else if (args[i] === "--min") opt.min = Number(args[++i]) || 0.12;
    else if (args[i] === "--max") opt.max = Number(args[++i]) || 64;
    else if (args[i] === "--help") { console.log("Usage: check-style-divergence.mjs --a a.pmtiles --b b.pmtiles [--min 0.12] [--max 64]"); return; }
  }
  if (!opt.a || !opt.b) throw new Error("--a and --b PMTiles paths are required");

  const A = await listTiles(opt.a), B = await listTiles(opt.b);
  if (A.zoom !== B.zoom) throw new Error(`Zoom mismatch: ${A.zoom} vs ${B.zoom}`);
  const shared = new Set(A.ids);
  const common = B.ids.filter((id) => shared.has(id));
  if (!common.length) throw new Error("No overlapping tiles between style archives");
  const step = Math.max(1, Math.floor(common.length / opt.max));
  let total = 0, n = 0, minD = 1, maxD = 0;
  for (let i = 0; i < common.length; i += step) {
    const id = common[i];
    const [z, x, y] = tileIdToZxy(id);
    const ta = await A.pm.getZxy(z, x, y).catch(() => null);
    const tb = await B.pm.getZxy(z, x, y).catch(() => null);
    if (!ta || !tb || !ta.data || !tb.data) continue;
    const crop = (buf) => sharp(Buffer.from(buf)).extract({ left: 0, top: 0, width: Math.min(64, 512), height: Math.min(64, 512) }).toBuffer();
    const ca = await crop(ta.data), cb = await crop(tb.data);
    const ra = await sharp(ca).ensureAlpha().resize(24, 24, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
    const rb = await sharp(cb).ensureAlpha().resize(24, 24, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
    const hA = histogram(ra.data, 24), hB = histogram(rb.data, 24);
    const { distance } = styleDistance(hA, hB, ra.data, rb.data);
    total += distance; n++;
    if (distance < minD) minD = distance;
    if (distance > maxD) maxD = distance;
  }
  A.src.close(); B.src.close();
  if (!n) throw new Error("No decodable overlapping tiles");
  const mean = total / n;
  console.log(`[style-divergence] tiles=${n} zoom=${A.zoom} mean=${mean.toFixed(4)} min=${minD.toFixed(4)} max=${maxD.toFixed(4)} threshold=${opt.min}`);
  if (mean < opt.min) {
    console.error(`FAIL: style divergence ${mean.toFixed(4)} < ${opt.min}`);
    process.exit(1);
  }
  console.log("PASS: styles are visually distinct");
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}`) {
  main().catch((e) => { console.error("FATAL", e); process.exit(1); });
}
