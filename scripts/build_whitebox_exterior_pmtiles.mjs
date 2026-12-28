#!/usr/bin/env node
// build_whitebox_exterior_pmtiles.mjs
//
// Re-skins the exterior (walls + roof) of every <city>-whitebox-topdown.pmtiles building with the
// isometric.nyc-style 48-colour SVG palette while preserving footprints, heights, roof shifts,
// street/ground pixels, shadows and tower setbacks/spires.
//
// Seam-free: Overture building vector tiles clip footprints at the tile envelope (+64-unit buffer),
// so a building crossing a z14 cell border appears as separate clipped pieces in neighbouring tiles.
// Pieces are grouped by Overture building id, merged back into one polygon (polygon-clipping union)
// and skinned with a single seed derived from the building id, so every z15 tile that shows part of
// a building paints the exact same facade/roof - no seam at tile borders.
//
//   node scripts/build_whitebox_exterior_pmtiles.mjs --city newyork --upload
//   node scripts/build_whitebox_exterior_pmtiles.mjs --city newyork --parts 8 --part-index 0 --upload
//   node scripts/build_whitebox_exterior_pmtiles.mjs --city newyork --local-source newyork-whitebox-topdown.pmtiles --work-dir work/test --limit-cells 2
//
// Output: data/<city>-2d/<city>-whitebox-topdown-exterior48.pmtiles (or part files under
// data/<city>-2d/whitebox-topdown-exterior48-parts/ when sharded; merge with merge_whitebox_parts.mjs).
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { PMTiles, tileIdToZxy } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import Pbf from "pbf";
import polygonClipping from "polygon-clipping";
import {
  S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand,
  CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { makeExteriorSvg } from "./iso-exterior-svg.mjs";
import { PmtilesSpoolWriter } from "./lib/pmtiles_v3_spool_writer.mjs";

const BUCKET = process.env.R2_BUCKET || "globe";
const OVERTURE_RELEASE = process.env.OVERTURE_RELEASE || "2026-12-16.0";
const OVERTURE_BUILDINGS_URL = process.env.OVERTURE_BUILDINGS_PMTILES ||
  "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/" + OVERTURE_RELEASE + "/buildings.pmtiles";
const VARIANT = "whitebox-topdown-exterior48";
const SRC_VARIANT = "whitebox-topdown";
const PART_DIR = "whitebox-topdown-exterior48-parts";

function parseArgs(argv) {
  const a = {
    city: "", workDir: "work/whitebox-exterior", localSource: "", overtureUrl: OVERTURE_BUILDINGS_URL,
    seed: 11, quality: 84, concurrency: 4, upload: false, force: false, parts: 0, partIndex: -1, limitCells: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--city") { a.city = String(v).trim(); i++; }
    else if (k === "--work-dir") { a.workDir = v; i++; }
    else if (k === "--local-source") { a.localSource = v; i++; }
    else if (k === "--overture-url") { a.overtureUrl = v; i++; }
    else if (k === "--seed") { a.seed = Number(v); i++; }
    else if (k === "--quality") { a.quality = Number(v); i++; }
    else if (k === "--concurrency") { a.concurrency = Math.max(1, Number(v) || 4); i++; }
    else if (k === "--upload") a.upload = true;
    else if (k === "--force") a.force = true;
    else if (k === "--parts") { a.parts = Math.max(0, Number(v) || 0); i++; }
    else if (k === "--part-index") { a.partIndex = Number(v); i++; }
    else if (k === "--limit-cells") { a.limitCells = Math.max(0, Number(v) || 0); i++; }
  }
  if (!a.city) throw new Error("--city <slug> required");
  if (a.parts > 1 && !(a.partIndex >= 0 && a.partIndex < a.parts)) throw new Error("--parts N requires --part-index 0..N-1");
  return a;
}

function makeS3() {
  const g = (...k) => { for (const x of k) if (process.env[x]) return process.env[x].trim(); return ""; };
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY");
  if (!id || !ak || !sk) return null;
  return new S3Client({
    region: "auto",
    endpoint: "https://" + id + ".r2.cloudflarestorage.com",
    forcePathStyle: true,
    credentials: { accessKeyId: ak, secretAccessKey: sk },
  });
}
async function headObjectSize(s3, key) {
  try { const r = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return Number(r.ContentLength || 0); } catch { return 0; }
}
async function downloadR2(s3, key, localPath) {
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const tmp = localPath + ".part";
  await pipeline(r.Body, fs.createWriteStream(tmp));
  fs.renameSync(tmp, localPath);
  console.log("downloaded " + key + " (" + (fs.statSync(localPath).size / 1e6).toFixed(1) + " MB)");
  return localPath;
}
async function uploadFileR2(s3, filePath, key, contentType) {
  const stat = fs.statSync(filePath);
  const partSize = 16 * 1024 * 1024;
  if (stat.size <= partSize) {
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: fs.readFileSync(filePath), ContentType: contentType }));
    console.log("UPLOADED R2: " + BUCKET + "/" + key + " (" + (stat.size / 1e6).toFixed(1) + " MB)");
    return;
  }
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: key, ContentType: contentType }));
  const totalParts = Math.ceil(stat.size / partSize);
  const fd = fs.openSync(filePath, "r");
  const parts = new Array(totalParts);
  try {
    let nextPart = 0;
    async function upWorker() {
      while (nextPart < totalParts) {
        const pIdx = nextPart++;
        const offset = pIdx * partSize;
        const len = Math.min(partSize, stat.size - offset);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, offset);
        let res;
        for (let attempt = 0; attempt < 4; attempt++) {
          try { res = await s3.send(new UploadPartCommand({ Bucket: BUCKET, Key: key, UploadId, PartNumber: pIdx + 1, Body: buf })); break; }
          catch (err) { if (attempt === 3) throw err; await new Promise((r) => setTimeout(r, 600 * (attempt + 1))); }
        }
        parts[pIdx] = { ETag: res.ETag, PartNumber: pIdx + 1 };
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, totalParts) }, () => upWorker()));
    await s3.send(new CompleteMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId, MultipartUpload: { Parts: parts } }));
  } catch (err) {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId })).catch(() => {});
    throw err;
  } finally { fs.closeSync(fd); }
  console.log("UPLOADED R2: " + BUCKET + "/" + key + " (" + (stat.size / 1e6).toFixed(1) + " MB, " + totalParts + " parts)");
}

class FdSource {
  constructor(p) { this.p = p; this.fd = fs.openSync(p, "r"); }
  getKey() { return this.p; }
  async getBytes(o, l) {
    const b = Buffer.alloc(l);
    const n = fs.readSync(this.fd, b, 0, l, o);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) };
  }
}
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 10 });
class HttpsSource {
  constructor(url) { this.url = url; }
  getKey() { return this.url; }
  getBytes(offset, length) {
    return new Promise((resolve, reject) => {
      const attempt = (n) => {
        const req = https.get(this.url, { agent: httpsAgent, headers: { Range: "bytes=" + offset + "-" + (offset + length - 1) }, timeout: 45000 }, (res) => {
          if (res.statusCode >= 500 || res.statusCode === 429) { res.resume(); if (n < 6) return setTimeout(() => attempt(n + 1), 700 * (n + 1)); return reject(new Error("http " + res.statusCode)); }
          if (res.statusCode >= 400) { res.resume(); return reject(new Error("http " + res.statusCode)); }
          const chunks = [];
          res.on("data", (d) => chunks.push(d));
          res.on("end", () => { const b = Buffer.concat(chunks); resolve({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }); });
          res.on("error", (err) => (n < 6 ? setTimeout(() => attempt(n + 1), 700 * (n + 1)) : reject(err)));
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", (err) => (n < 6 ? setTimeout(() => attempt(n + 1), 700 * (n + 1)) : reject(err)));
      };
      attempt(0);
    });
  }
}

const footprintM = (z, lat) => (360 / 2 ** z) * 111320 * Math.cos((lat * Math.PI) / 180);
const tileLat = (y, z) => { const n = Math.PI - (2 * Math.PI * y) / 2 ** z; return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); };
const hashInt = (gx, gy) => { const qx = Math.round(gx / 8), qy = Math.round(gy / 8); return (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663)) >>> 0; };
const hash2 = (x, y) => { let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) >>> 0; h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
const pseudoHeight = (areaM2, elong, hv) => { let hh = 4.5 + 0.38 * Math.sqrt(areaM2); if (elong > 3) hh /= 1 + 0.22 * (elong - 3); return Math.max(5, Math.min(70, hh)) * (0.9 + hv * 0.22); };
// Stable 32-bit hash of a building id (FNV-1a + final avalanche).
const hashStr = (s) => {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 3266489917) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) || 1;
};
const ringArea = (r) => { let a = 0; for (let i = 0; i < r.length; i++) { const p = r[i], q = r[(i + 1) % r.length]; a += p.x * q.y - q.x * p.y; } return a / 2; };
const simplifyCollinear = (pts) => {
  if (pts.length < 4) return pts;
  const out = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[(i + n - 1) % n], b = pts[i], c = pts[(i + 1) % n];
    const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
    const cr = Math.abs(ux * vy - uy * vx);
    const dot = ux * vx + uy * vy;
    const scale = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    if (cr <= 1e-6 * Math.max(1, scale) && dot >= 0) continue;
    out.push(b);
  }
  return out.length >= 3 ? out : pts;
};
const canonicalRing = (pts) => {
  let best = 0;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].x < pts[best].x - 1e-9 || (Math.abs(pts[i].x - pts[best].x) <= 1e-9 && pts[i].y < pts[best].y - 1e-9)) best = i;
  }
  return pts.slice(best).concat(pts.slice(0, best));
};
// Merge the per-tile clipped pieces of ONE building back into whole polygon(s) in the cell's 1024px frame.
function mergeBuildingPieces(pieces) {
  const polys = [];
  for (const rings of pieces) {
    const outerSign = Math.sign(ringArea(rings[0])) || 1;
    for (const r of rings) {
      const a = ringArea(r);
      if (Math.abs(a) < 1e-6) continue;
      const pr = r.map(p => [p.x, p.y]);
      if (Math.sign(a) === outerSign) polys.push([pr]);
      else if (polys.length) polys[polys.length - 1].push(pr);
    }
  }
  if (!polys.length) return null;
  let merged;
  try { merged = polygonClipping.union(polys[0], ...polys.slice(1)); } catch (e) { return null; }
  if (!merged || !merged.length) return null;
  const outPolys = [];
  for (const poly of merged) {
    const pr = [];
    for (const ring of poly) {
      let pts = [];
      for (let i = 0; i < ring.length; i++) {
        const x = Math.round(ring[i][0] * 100) / 100, y = Math.round(ring[i][1] * 100) / 100;
        const prev = pts[pts.length - 1];
        if (prev && Math.abs(prev.x - x) < 1e-9 && Math.abs(prev.y - y) < 1e-9) continue;
        pts.push({ x, y });
      }
      if (pts.length > 1) { const a = pts[0], b = pts[pts.length - 1]; if (Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9) pts.pop(); }
      pts = simplifyCollinear(pts);
      if (pts.length < 3) continue;
      const area = ringArea(pts);
      if (Math.abs(area) < 1e-6) continue;
      pr.push({ pts: canonicalRing(pts), area });
    }
    if (pr.length) outPolys.push(pr);
  }
  if (!outPolys.length) return null;
  outPolys.sort((A, B) => { const a = A[0].pts[0], b = B[0].pts[0]; return a.x - b.x || a.y - b.y; });
  const rings = [];
  let outerArea = 0;
  let bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
  for (const poly of outPolys) {
    for (let ri = 0; ri < poly.length; ri++) {
      const pts = poly[ri].pts;
      rings.push(pts);
      if (ri === 0) outerArea += Math.abs(poly[ri].area);
      for (const p of pts) { if (p.x < bx0) bx0 = p.x; if (p.x > bx1) bx1 = p.x; if (p.y < by0) by0 = p.y; if (p.y > by1) by1 = p.y; }
    }
  }
  return { rings, outerArea, bbox: [bx0, by0, bx1, by1] };
}

async function listZ14Cells(pm, h) {
  const set = new Set();
  async function walk(off, len) {
    const dir = await pm.cache.getDirectory(pm.source, off, len, h);
    for (const e of dir) {
      if (e.runLength === 0) await walk(h.leafDirectoryOffset + e.offset, e.length);
      else for (let i = 0; i < e.runLength; i++) {
        const [z, x, y] = tileIdToZxy(e.tileId + i);
        if (z === 15) set.add(x + "_" + y);
      }
    }
  }
  await walk(h.rootDirectoryOffset, h.rootDirectoryLength);
  const cells = new Map();
  for (const k of set) {
    const [x, y] = k.split("_").map(Number);
    const key = (x >> 1) + "_" + (y >> 1);
    cells.set(key, (cells.get(key) || 0) + 1);
  }
  const out = [];
  for (const [key, n] of cells) if (n === 4) { const [x, y] = key.split("_").map(Number); out.push([x, y]); }
  out.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  return out;
}

class LruMap {
  constructor(max) { this.max = max; this.m = new Map(); }
  get(k) { if (!this.m.has(k)) return undefined; const v = this.m.get(k); this.m.delete(k); this.m.set(k, v); return v; }
  set(k, v) { if (this.m.has(k)) this.m.delete(k); this.m.set(k, v); while (this.m.size > this.max) this.m.delete(this.m.keys().next().value); }
}

async function main() {
  const A = parseArgs(process.argv.slice(2));
  const CITY = A.city;
  const WORK_DIR = path.resolve(A.workDir);
  const SHARDS = A.parts > 1 ? A.parts : 1;
  const SHARD = A.parts > 1 ? A.partIndex : 0;
  const PART_TAG = SHARDS > 1 ? "-part-" + SHARD + "of" + SHARDS : "";
  const FINAL_KEY = "data/" + CITY + "-2d/" + CITY + "-" + VARIANT + ".pmtiles";
  const OUT_KEY = SHARDS > 1 ? "data/" + CITY + "-2d/" + PART_DIR + "/" + CITY + "-part-" + SHARD + "of" + SHARDS + ".pmtiles" : FINAL_KEY;
  sharp.concurrency(A.concurrency);

  const s3 = (A.upload || !A.localSource) ? makeS3() : null;
  if (A.upload && !A.force && SHARDS === 1) {
    const existing = await headObjectSize(s3, OUT_KEY);
    if (existing > 1000) { console.log("SKIP build: " + OUT_KEY + " already exists in R2 (" + (existing / 1e6).toFixed(1) + " MB)"); process.exit(0); }
  }

  fs.mkdirSync(WORK_DIR, { recursive: true });
  let srcPath = A.localSource ? path.resolve(A.localSource) : path.join(WORK_DIR, CITY + "-" + SRC_VARIANT + ".pmtiles");
  if (!A.localSource) {
    const srcKey = "data/" + CITY + "-2d/" + CITY + "-" + SRC_VARIANT + ".pmtiles";
    const have = fs.existsSync(srcPath) ? fs.statSync(srcPath).size : 0;
    if (have < 1000) {
      if (!s3) throw new Error("R2 credentials missing (CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)");
      if ((await headObjectSize(s3, srcKey)) < 1000) { console.log("NO " + srcKey + " in R2; nothing to do for " + CITY); process.exit(0); }
      await downloadR2(s3, srcKey, srcPath);
    }
  }
  if (!fs.existsSync(srcPath)) throw new Error("source whitebox-topdown archive not found: " + srcPath);
  const pmWB = new PMTiles(new FdSource(srcPath));
  const hdr = await pmWB.getHeader();
  if (hdr.minZoom !== 15 || hdr.maxZoom !== 15) throw new Error("source must be z15-only whitebox-topdown, got z" + hdr.minZoom + "-" + hdr.maxZoom);

  let cells = await listZ14Cells(pmWB, hdr);
  console.log("[" + CITY + "] source " + hdr.numAddressedTiles + " z15 tiles, " + cells.length + " z14 cells");
  if (SHARDS > 1) cells = cells.filter((_, i) => i % SHARDS === SHARD);
  if (A.limitCells) cells = cells.slice(0, A.limitCells);
  if (!cells.length) throw new Error("no z14 cells assigned to part " + SHARD + "/" + SHARDS + " for " + CITY);
  console.log("[" + CITY + "] rendering " + cells.length + " z14 cells" + (SHARDS > 1 ? " (part " + (SHARD + 1) + "/" + SHARDS + ")" : ""));

  const pmB = new PMTiles(new HttpsSource(A.overtureUrl));
  const ovCache = new LruMap(16);
  const getLayer = async (cx, cy) => {
    const key = cx + "_" + cy;
    let v = ovCache.get(key);
    if (v !== undefined) return v;
    let layer = null;
    try {
      const bt = await pmB.getZxy(14, cx, cy);
      if (bt && bt.data && bt.data.byteLength) {
        const vt = new VectorTile(new Pbf(Buffer.from(bt.data)));
        layer = vt.layers.building || Object.values(vt.layers)[0] || null;
      }
    } catch (e) { console.log("  overture fetch error", cx, cy, e.message); layer = null; }
    ovCache.set(key, layer);
    return layer;
  };

  const spoolPath = path.join(WORK_DIR, CITY + "-" + VARIANT + PART_TAG + ".spool.bin");
  const spool = new PmtilesSpoolWriter(spoolPath);
  const tStart = Date.now();
  let k = 0, paintedTotal = 0, buildTotal = 0;
  for (const [x14, y14] of cells) {
    k++;
    const t0 = Date.now();
    // 1) source base tiles -> 1024x1024 raster
    const base = Buffer.alloc(1024 * 1024 * 3);
    for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
      const z = 15, x = x14 * 2 + qx, y = y14 * 2 + qy;
      const t = await pmWB.getZxy(z, x, y);
      if (!t || !t.data || !t.data.byteLength) throw new Error("missing whitebox tile " + [z, x, y].join("/"));
      const { data, info } = await sharp(Buffer.from(t.data)).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
      if (info.width !== 512 || info.height !== 512 || info.channels !== 3) throw new Error("unexpected tile dims " + JSON.stringify(info));
      for (let yy = 0; yy < 512; yy++) data.copy(base, ((qy * 512 + yy) * 1024 + qx * 512) * 3, yy * 512 * 3, (yy + 1) * 512 * 3);
    }

    // 1b) water-like mask of the (already water-cleaned) whitebox-topdown base.
    //     Blue pixels are water (deep blue after gradeV2, also catches darker shadowed water); every
    //     non-solid land patch (painted boats/ships/piers/crossing lines that sit on the water) is
    //     folded into the water region exactly like the whitebox cleanup does, so Overture footprints
    //     that sit on the river are skipped here too.
    const wmask = new Uint8Array(1024 * 1024);
    {
      const BW = 1024, BH = 1024, HH = BW * BH;
      const w0 = new Uint8Array(HH), land = new Uint8Array(HH);
      for (let i = 0; i < HH; i++) {
        const r0 = base[i * 3], g0 = base[i * 3 + 1], b0 = base[i * 3 + 2];
        if (b0 > r0 + 30 && b0 > g0 - 5 && b0 > 105) w0[i] = 1; else land[i] = 1;
      }
      const boxIntegral = (m) => {
        const I = new Uint32Array((BW + 1) * (BH + 1));
        for (let y = 0; y < BH; y++) { let row = 0; const o = (y + 1) * (BW + 1), op = y * (BW + 1); for (let x = 0; x < BW; x++) { row += m[y * BW + x]; I[o + x + 1] = I[op + x + 1] + row; } }
        return I;
      };
      const sumBox = (I, x0, y0, x1, y1) => I[(y1 + 1) * (BW + 1) + (x1 + 1)] - I[y0 * (BW + 1) + (x1 + 1)] - I[(y1 + 1) * (BW + 1) + x0] + I[y0 * (BW + 1) + x0];
      const K = 2;
      const IL = boxIntegral(land);
      const core = new Uint8Array(HH);
      for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
        const x0 = Math.max(0, x - K), x1 = Math.min(BW - 1, x + K), y0 = Math.max(0, y - K), y1 = Math.min(BH - 1, y + K);
        if (sumBox(IL, x0, y0, x1, y1) === (x1 - x0 + 1) * (y1 - y0 + 1)) core[y * BW + x] = 1;
      }
      const seenC = new Uint8Array(HH), keepCore = new Uint8Array(HH);
      const stack = new Int32Array(HH), comp = new Int32Array(HH);
      for (let i = 0; i < HH; i++) {
        if (!core[i] || seenC[i]) continue;
        let sp = 0, n = 0, touch = false;
        stack[sp++] = i; seenC[i] = 1;
        while (sp) {
          const p = stack[--sp]; comp[n++] = p;
          const x = p % BW, y = (p - x) / BW;
          if (x === 0 || x === BW - 1 || y === 0 || y === BH - 1) touch = true;
          if (x > 0) { const q = p - 1; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
          if (x < BW - 1) { const q = p + 1; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
          if (y > 0) { const q = p - BW; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
          if (y < BH - 1) { const q = p + BW; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
        }
        if (touch || n >= 20000) for (let j = 0; j < n; j++) keepCore[comp[j]] = 1;
      }
      const IK = boxIntegral(keepCore);
      const D = K + 1;
      const solid = new Uint8Array(HH);
      for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) {
        const x0 = Math.max(0, x - D), x1 = Math.min(BW - 1, x + D), y0 = Math.max(0, y - D), y1 = Math.min(BH - 1, y + D);
        if (sumBox(IK, x0, y0, x1, y1) > 0) solid[y * BW + x] = 1;
      }
      for (let i = 0; i < HH; i++) if (w0[i] || (land[i] && !solid[i])) wmask[i] = 1;
    }

    // 2) Overture footprints from the 3x3 neighbourhood, grouped per building id and merged back into
    //    one whole polygon (seam-free skinning across z14 cell borders).
    const lat = (tileLat(y14, 14) + tileLat(y14 + 1, 14)) / 2;
    const MPP = footprintM(14, lat) / 1024;
    const bldPieces = new Map();
    for (let gy = -1; gy <= 1; gy++) for (let gx = -1; gx <= 1; gx++) {
      const layer = await getLayer(x14 + gx, y14 + gy);
      if (!layer) continue;
      const sc = 1024 / layer.extent;
      for (let i = 0; i < layer.length; i++) {
        const ft = layer.feature(i);
        if (ft.type !== 3) continue;
        const geom = ft.loadGeometry();
        if (!geom.length || geom[0].length < 3) continue;
        const rings = geom.map(r => r.map(p => ({ x: p.x * sc + gx * 1024, y: p.y * sc + gy * 1024 })));
        const p = ft.properties || {};
        const id = (typeof p.id === "string" && p.id) ? p.id : "t" + (x14 + gx) + "_" + (y14 + gy) + "_" + i;
        let g = bldPieces.get(id);
        if (!g) { g = { props: p, list: [] }; bldPieces.set(id, g); }
        g.list.push(rings);
      }
    }
    const ringSig = (rings) => rings.map(r => r.map(p => Math.round(p.x * 1000) + "," + Math.round(p.y * 1000)).join(";")).join("|");
    const feats = [];
    for (const [bid, g] of bldPieces) {
      const uniq = [];
      const seenSig = new Set();
      for (const rings of g.list) { const sg = ringSig(rings); if (seenSig.has(sg)) continue; seenSig.add(sg); uniq.push(rings); }
      let rings, outerArea, bx0, bx1, by0, by1;
      if (uniq.length === 1) {
        rings = uniq[0];
        const outerSign = Math.sign(ringArea(rings[0])) || 1;
        outerArea = 0; bx0 = 1e9; bx1 = -1e9; by0 = 1e9; by1 = -1e9;
        for (const r of rings) {
          const a = ringArea(r);
          if (Math.sign(a) === outerSign) outerArea += Math.abs(a);
          for (const p of r) { if (p.x < bx0) bx0 = p.x; if (p.x > bx1) bx1 = p.x; if (p.y < by0) by0 = p.y; if (p.y > by1) by1 = p.y; }
        }
      } else {
        const m = mergeBuildingPieces(uniq);
        if (!m) continue;
        rings = m.rings; outerArea = m.outerArea;
        [bx0, by0, bx1, by1] = m.bbox;
      }
      const outer = rings[0];
      let sx = 0, sy = 0, area2 = 0;
      for (let k2 = 0; k2 < outer.length; k2++) {
        const pa = outer[k2], pb = outer[(k2 + 1) % outer.length];
        sx += pa.x; sy += pa.y; area2 += pa.x * pb.y - pb.x * pa.y;
      }
      const cx = sx / outer.length, cy = sy / outer.length;
      {
        const cix = Math.floor(cx), ciy = Math.floor(cy);
        let skipW = cix >= 0 && cix < 1024 && ciy >= 0 && ciy < 1024 && wmask[ciy * 1024 + cix] === 1;
        if (!skipW) {
          const wx0 = Math.max(0, Math.floor(bx0)), wx1 = Math.min(1023, Math.ceil(bx1));
          const wy0 = Math.max(0, Math.floor(by0)), wy1 = Math.min(1023, Math.ceil(by1));
          if (wx1 >= wx0 && wy1 >= wy0) {
            const px0 = Math.max(0, wx0 - 8), px1 = Math.min(1023, wx1 + 8), py0 = Math.max(0, wy0 - 8), py1 = Math.min(1023, wy1 + 8);
            let anyW = false;
            for (let yy = py0; yy <= py1 && !anyW; yy += 2) for (let xx = px0; xx <= px1; xx += 2) if (wmask[yy * 1024 + xx]) { anyW = true; break; }
            if (anyW) {
              let tot = 0, wc = 0;
              for (let yy = wy0; yy <= wy1; yy += 2) for (let xx = wx0; xx <= wx1; xx += 2) { tot++; if (wmask[yy * 1024 + xx]) wc++; }
              if (tot >= 6 && wc / tot > 0.5) skipW = true;
              if (!skipW) {
                let rTot = 0, rWater = 0;
                const ori = area2 > 0 ? 1 : -1;
                for (let k2 = 0; k2 < outer.length; k2++) {
                  const pa = outer[k2], pb = outer[(k2 + 1) % outer.length];
                  const ax = pa.x, ay = pa.y, bx2 = pb.x, by2 = pb.y;
                  const ex = bx2 - ax, ey = by2 - ay, el = Math.hypot(ex, ey);
                  if (el < 0.5) continue;
                  const nx = ori > 0 ? ey / el : -ey / el, ny = ori > 0 ? -ex / el : ex / el;
                  const nS = Math.max(1, Math.round(el / 4));
                  for (let j = 0; j < nS; j++) {
                    const t2 = (j + 0.5) / nS;
                    const mx2 = ax + ex * t2, my2 = ay + ey * t2;
                    for (let di = 0; di < 2; di++) {
                      const d = di === 0 ? 4 : 8;
                      const sxp = Math.round(mx2 + nx * d), syp = Math.round(my2 + ny * d);
                      if (sxp < 0 || sxp >= 1024 || syp < 0 || syp >= 1024) continue;
                      rTot++; if (wmask[syp * 1024 + sxp]) rWater++;
                    }
                  }
                }
                if (rTot >= 4 && rWater / rTot > 0.52) skipW = true;
              }
            }
          }
        }
        if (skipW) continue;
      }
      const areaM2 = outerArea * MPP * MPP;
      const bw = bx1 - bx0, bh = by1 - by0;
      const p = g.props || {};
      let hgt = null;
      if (p.height != null && Number.isFinite(Number(p.height)) && Number(p.height) > 0) hgt = Number(p.height);
      else if (p.num_floors != null && Number.isFinite(Number(p.num_floors)) && Number(p.num_floors) > 0) hgt = Number(p.num_floors) * 3.2;
      else { const elong = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh)); hgt = pseudoHeight(areaM2, elong, hash2(Math.round(cx * 8), Math.round(cy * 8))); }
      hgt = Math.max(3, Math.min(450, hgt));
      const hpx = Math.max(6, Math.min(64, hgt * 0.35));
      const rdx = -0.16 * hpx, rdy = -hpx;
      const ix0 = Math.min(bx0, bx0 + rdx), ix1 = Math.max(bx1, bx1 + rdx);
      const iy0 = by0 + rdy - 18, iy1 = by1;
      if (ix1 < -2 || ix0 > 1026 || iy1 < -2 || iy0 > 1026) continue;
      const seed = hashStr(bid);
      const x0 = Math.max(0, Math.floor(ix0 - 3)), y0 = Math.max(0, Math.floor(iy0 - 2));
      const x1 = Math.min(1024, Math.ceil(ix1 + 3)), y1 = Math.min(1024, Math.ceil(iy1 + 3));
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      feats.push({ rings, cx, cy, hgt, hpx, rdx, rdy, seed, box: [x0, y0, x1, y1] });
    }
    feats.sort((a, b) => a.hgt - b.hgt);

    // 3) re-skin each exterior in place
    let painted = 0;
    for (const f of feats) {
      const [x0, y0, x1, y1] = f.box;
      const w = x1 - x0, h = y1 - y0;
      const svg = makeExteriorSvg((f.seed ^ Math.imul(A.seed, 2654435761)) >>> 0, { w, h, ox: x0, oy: y0, rings: f.rings, rdx: f.rdx, rdy: f.rdy, hpx: f.hpx, hMeters: f.hgt });
      const { data: rast, info } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (info.width !== w || info.height !== h || info.channels !== 4) continue;
      let any = false;
      for (let yy = 0; yy < h; yy++) {
        let ti = yy * w * 4, bi = ((y0 + yy) * 1024 + x0) * 3;
        for (let xx = 0; xx < w; xx++, ti += 4, bi += 3) {
          const a = rast[ti + 3];
          if (a === 0) continue;
          const al = a / 255, ia = 1 - al;
          base[bi] = Math.round(base[bi] * ia + rast[ti] * al);
          base[bi + 1] = Math.round(base[bi + 1] * ia + rast[ti + 1] * al);
          base[bi + 2] = Math.round(base[bi + 2] * ia + rast[ti + 2] * al);
          any = true;
        }
      }
      if (any) painted++;
    }

    // 4) split into z15 webp tiles and spool
    for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
      const tbuf = Buffer.alloc(512 * 512 * 3);
      for (let yy = 0; yy < 512; yy++) base.copy(tbuf, yy * 512 * 3, ((qy * 512 + yy) * 1024 + qx * 512) * 3, ((qy * 512 + yy) * 1024 + qx * 512 + 512) * 3);
      const webp = await sharp(tbuf, { raw: { width: 512, height: 512, channels: 3 } }).webp({ quality: A.quality, effort: 4 }).toBuffer();
      spool.add(15, x14 * 2 + qx, y14 * 2 + qy, webp);
    }
    paintedTotal += painted; buildTotal += feats.length;
    const ms = Date.now() - t0;
    if (k % 5 === 0 || A.limitCells) console.log("[" + CITY + (SHARDS > 1 ? " part " + (SHARD + 1) + "/" + SHARDS : "") + "] " + k + "/" + cells.length + " " + x14 + "/" + y14 + " buildings=" + feats.length + " painted=" + painted + " " + (ms / 1000).toFixed(1) + "s");
  }

  const outPath = path.join(WORK_DIR, CITY + "-" + VARIANT + PART_TAG + ".pmtiles");
  const bounds = [hdr.minLon, hdr.minLat, hdr.maxLon, hdr.maxLat];
  const center = [hdr.centerLon || (bounds[0] + bounds[2]) / 2, hdr.centerLat || (bounds[1] + bounds[3]) / 2];
  const res = spool.finalize(outPath, {
    tileType: 4, minZoom: 15, maxZoom: 15, bounds, center, centerZoom: 15,
    metadata: {
      name: CITY + "-" + VARIANT, format: "webp", type: "baselayer", minzoom: "15", maxzoom: "15",
      version: "whitebox-topdown-exterior-v2-48c",
      description: CITY + "-" + SRC_VARIANT + " with building exteriors re-skinned in the isometric.nyc 48-colour SVG palette (exterior48); footprints, heights, roof shifts, ground and shadows preserved; buildings split across tile borders are merged per Overture building id and skinned with one seed so there are no exterior seams (seed " + A.seed + ", Overture " + OVERTURE_RELEASE + ")",
      source: "data/" + CITY + "-2d/" + CITY + "-" + SRC_VARIANT + ".pmtiles",
    },
  });
  console.log("WROTE " + outPath + ": " + (fs.statSync(outPath).size / 1e6).toFixed(1) + " MB, " + res.numTiles + " tiles, " + res.numLeaves + " leaves");

  // self-verify: reopen the archive, check counts and read a sample tile
  {
    const pmOut = new PMTiles(new FdSource(outPath));
    const h2 = await pmOut.getHeader();
    if (Number(h2.numAddressedTiles) !== spool.entries.length) throw new Error("tile count mismatch " + h2.numAddressedTiles + " vs " + spool.entries.length);
    if (h2.tileType !== 4 || h2.minZoom !== 15 || h2.maxZoom !== 15) throw new Error("unexpected header " + JSON.stringify({ t: h2.tileType, a: h2.minZoom, b: h2.maxZoom }));
    const sample = spool.entries[Math.floor(spool.entries.length / 2)];
    const [sz, sx, sy] = tileIdToZxy(sample.tileId);
    const st = await pmOut.getZxy(sz, sx, sy);
    if (!st || !st.data || st.data.byteLength < 100) throw new Error("sample tile unreadable");
    console.log("VERIFIED " + path.basename(outPath) + ": " + h2.numAddressedTiles + " tiles (" + cells.length + " z14 cells, " + buildTotal + " building skins painted), sample tile " + (st.data.byteLength / 1024).toFixed(0) + " KB");
  }
  try { fs.rmSync(spoolPath, { force: true }); } catch {}

  if (A.upload) {
    if (!s3) throw new Error("--upload requires R2 credentials");
    await uploadFileR2(s3, outPath, OUT_KEY, "application/vnd.pmtiles");
  }
  console.log("DONE " + CITY + (SHARDS > 1 ? " part " + (SHARD + 1) + "/" + SHARDS : "") + ": " + cells.length + " cells, " + spool.entries.length + " tiles in " + ((Date.now() - tStart) / 1000).toFixed(0) + "s");
}
main().catch((e) => { console.error("FATAL", e); process.exit(1); });
