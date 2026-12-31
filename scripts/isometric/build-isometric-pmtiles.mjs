#!/usr/bin/env node
// scripts/isometric/build-isometric-pmtiles.mjs
// Rebuilds R2 globe `data/<slug>-2d/<slug>-isometric.pmtiles` from
// `data/<slug>-2d/<slug>-whitebox-topdown.pmtiles` using iso-exterior-svg.mjs (48-color palette
// + isometric pitched roofs with ridges, shingle seams, dormers, and chimneys on non-skyscrapers < 35m).
// Automatically backs up existing R2 target to backups/pmtiles/<YYYYMMDD>/ before overwriting.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { gzipSync, gunzipSync } from "node:zlib";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { PMTiles, zxyToTileId, tileIdToZxy } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import Pbf from "pbf";
import polygonClipping from "polygon-clipping";
import { S3Client, GetObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { makeExteriorSvg } from "./iso-exterior-svg.mjs";
import { makeParklandVoxelTreesSvg } from "./iso-voxel-decor.mjs";
import { STYLE_VERSIONS, extractWhiteboxStamp, fluxStyleVersion, cleanEtag } from "../lib/style_versions.mjs";
import { loadNeighborhoodIndex, pixelToLonLat, getDistrictTheme } from "../lib/neighborhood_themes.mjs";
import { combineLineLayers } from "../lib/world_layout.mjs";
import { classifyBuildingUse } from "../lib/building_use.mjs";
import { writePmtilesV3 } from "../lib/whitebox_diff.mjs";
import { gradeBaseGround, gradeFluxGround } from "../lib/style_ground_grade.mjs";
import { makeShadowLayerSvg, applyPhotoGrade } from "../lib/photoreal_light.mjs";
import { FLUX_GROUND_SCHEMA, openFluxGround, headFluxGround, fluxBaseForCell, whiteboxWaterMask, blendWaterLock } from "../lib/flux_ground_base.mjs";
import { buildStyleRoadMotifsSvg } from "../lib/style_road_motifs_svg.mjs";
import { computeCellQa } from "../lib/render_quality.mjs";

sharp.concurrency(2);

const BUCKET = process.env.R2_BUCKET || "globe";
const OVERTURE_URL = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/2026-12-16.0/buildings.pmtiles";
const OVERTURE_TRANS_URL = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/2026-12-16.0/transportation.pmtiles";

function parseArgs(argv) {
  const a = { slug: "newyork", part: -1, parts: 16, runId: "local", seed: 11, quality: 74, tileSize: 384, worker: false, assemble: false, chunk: 3, limitCells: 0, concurrency: Math.max(2, Math.floor(os.cpus().length / 2)), cellsFile: "", shardKey: "", qa: true, qaStrict: false, fluxGround: false, fluxGroundPath: "", parkTreesOnFlux: false, force: false, sampleDir: "", noUpload: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--slug") { a.slug = v.toLowerCase(); i++; }
    else if (k === "--part") { a.part = Number(v); i++; }
    else if (k === "--parts") { a.parts = Number(v); i++; }
    else if (k === "--run-id") { a.runId = v; i++; }
    else if (k === "--seed") { a.seed = Number(v); i++; }
    else if (k === "--quality") { a.quality = Number(v); i++; }
    else if (k === "--tile-size") { a.tileSize = Math.max(256, Math.min(512, Number(v) || 384)); i++; }
    else if (k === "--chunk") { a.chunk = Number(v); i++; }
    else if (k === "--concurrency") { a.concurrency = Math.max(1, Number(v) || Math.max(2, Math.floor(os.cpus().length / 2))); i++; }
    else if (k === "--cells-file") { a.cellsFile = v; i++; }
    else if (k === "--shard-key") { a.shardKey = v; i++; }
    else if (k === "--limit-cells") { a.limitCells = Math.max(0, Number(v) || 0); i++; }
    else if (k === "--flux-ground") { a.fluxGround = true; if (v && !v.startsWith("-")) { a.fluxGroundPath = v; i++; } }
    else if (k === "--ground-pmtiles") { a.fluxGround = true; a.fluxGroundPath = v; i++; }
    else if (k === "--no-park-trees-on-flux") a.parkTreesOnFlux = false;
    else if (k === "--park-trees-on-flux") a.parkTreesOnFlux = true;
    else if (k === "--force") a.force = true;
    else if (k === "--sample-dir") { a.sampleDir = v; i++; }
    else if (k === "--no-upload") a.noUpload = true;
    else if (k === "--no-qa") a.qa = false;
    else if (k === "--qa-strict") a.qaStrict = true;
    else if (k === "--worker") a.worker = true;
    else if (k === "--assemble") a.assemble = true;
  }
  return a;
}

const stripSvg = (s) => { const i0 = s.indexOf(">") + 1, i1 = s.lastIndexOf("</svg>"); return i0 > 0 && i1 > i0 ? s.slice(i0, i1) : ""; };

function makeS3() {
  const accountId = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) throw new Error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  return new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
}

async function downloadR2(s3, key, destPath) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  await pipeline(res.Body, fs.createWriteStream(destPath));
  return fs.statSync(destPath).size;
}

async function uploadR2File(s3, key, filePath, contentType = "application/octet-stream", metadata = undefined) {
  const up = new Upload({
    client: s3,
    params: { Bucket: BUCKET, Key: key, Body: fs.createReadStream(filePath), ContentType: contentType, ...(metadata ? { Metadata: metadata } : {}) },
    queueSize: 4,
    partSize: 16 * 1024 * 1024,
  });
  await up.done();
}

async function headOrNull(s3, key) {
  try { return await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); }
  catch { return null; }
}
async function headExists(s3, key) { return Boolean(await headOrNull(s3, key)); }

class FdSource {
  constructor(p) { this.p = p; this.fd = fs.openSync(p, "r"); }
  getKey() { return this.p; }
  async getBytes(o, l) { const b = Buffer.alloc(l); const n = fs.readSync(this.fd, b, 0, l, o); return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) }; }
  close() { fs.closeSync(this.fd); }
}

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 12 });
class HttpsSource {
  constructor(url) { this.url = url; }
  getKey() { return this.url; }
  getBytes(offset, length) {
    return new Promise((resolve, reject) => {
      const attempt = (n) => {
        const req = https.get(this.url, { agent: httpsAgent, headers: { Range: `bytes=${offset}-${offset + length - 1}` }, timeout: 30000 }, (res) => {
          if (res.statusCode >= 500 || res.statusCode === 429) { res.resume(); if (n < 6) return setTimeout(() => attempt(n + 1), 700 * (n + 1)); return reject(new Error("http " + res.statusCode)); }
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
  for (let i = 0; i < n; i++) {
    const v = readVarint(buf, st);
    offs[i] = (i > 0 && v === 0) ? (offs[i - 1] + lens[i - 1]) : (v - 1);
  }
  return ids.map((tileId, i) => ({ tileId, runLength: runs[i], length: lens[i], offset: offs[i] }));
}

async function enumerateSourceTiles(filePath) {
  const src = new FdSource(filePath);
  const pm = new PMTiles(src);
  const h = await pm.getHeader();
  const rootBuf = Buffer.from((await src.getBytes(h.rootDirectoryOffset, h.rootDirectoryLength)).data);
  const rootEntries = parseDir(rootBuf);
  const z15 = [], otherTiles = [];
  const collect = (entries) => {
    for (const e of entries) {
      if (e.runLength === 0) continue;
      for (let r = 0; r < e.runLength; r++) {
        const [z, x, y] = tileIdToZxy(e.tileId + r);
        if (z === 15) z15.push([x, y]);
        else otherTiles.push({ z, x, y, tileId: e.tileId + r, offset: h.tileDataOffset + e.offset, length: e.length });
      }
    }
  };
  for (const e of rootEntries) {
    if (e.runLength === 0) {
      const leafBuf = Buffer.from((await src.getBytes(h.leafDirectoryOffset + e.offset, e.length)).data);
      collect(parseDir(leafBuf));
    } else collect([e]);
  }
  const cellSet = new Set(), cells = [];
  for (const [x, y] of z15) {
    const x14 = x >> 1, y14 = y >> 1, key = `${x14}_${y14}`;
    if (!cellSet.has(key)) { cellSet.add(key); cells.push([x14, y14]); }
  }
  cells.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  src.close();
  return { header: h, z15, cells, otherTiles };
}

const footprintM = (z, lat) => (360 / 2 ** z) * 111320 * Math.cos((lat * Math.PI) / 180);
const tileLat = (y, z) => { const n = Math.PI - (2 * Math.PI * y) / 2 ** z; return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); };
const hash2 = (x, y) => { let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) >>> 0; h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
const pseudoHeight = (areaM2, elong, hv) => { let hh = 4.5 + 0.38 * Math.sqrt(areaM2); if (elong > 3) hh /= 1 + 0.22 * (elong - 3); return Math.max(5, Math.min(70, hh)) * (0.9 + hv * 0.22); };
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
  const out = [], n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[(i + n - 1) % n], b = pts[i], c = pts[(i + 1) % n];
    const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
    if (Math.abs(ux * vy - uy * vx) <= 1e-6 * Math.max(1, Math.hypot(ux, uy) * Math.hypot(vx, vy)) && (ux * vx + uy * vy) >= 0) continue;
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
  try { merged = polygonClipping.union(polys[0], ...polys.slice(1)); } catch { return null; }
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
  let outerArea = 0, bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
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

class LruMap {
  constructor(max) { this.max = max; this.m = new Map(); }
  get(k) { if (!this.m.has(k)) return undefined; const v = this.m.get(k); this.m.delete(k); this.m.set(k, v); return v; }
  set(k, v) { if (this.m.has(k)) this.m.delete(k); this.m.set(k, v); while (this.m.size > this.max) this.m.delete(this.m.keys().next().value); }
}

async function runWorker(A) {
  const s3 = makeS3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ext48-${A.slug}-p${A.part}-`));
  const wbPath = path.join(tmpDir, "whitebox.pmtiles");
  const srcKey = `data/${A.slug}-2d/${A.slug}-whitebox-topdown.pmtiles`;
  console.log(`[part ${A.part}/${A.parts}] downloading r2:${BUCKET}/${srcKey}...`);
  const sz = (process.env.WB_LOCAL && fs.existsSync(process.env.WB_LOCAL)) ? (fs.copyFileSync(process.env.WB_LOCAL, wbPath), fs.statSync(wbPath).size) : await downloadR2(s3, srcKey, wbPath);
  console.log(`[part ${A.part}/${A.parts}] downloaded ${(sz / 1e6).toFixed(1)} MB`);

  const { cells: allCells } = await enumerateSourceTiles(wbPath);
  const cells = A.cellsFile ? JSON.parse(fs.readFileSync(A.cellsFile, "utf8")) : allCells;
  const myCells = [];
  for (let i = 0; i < cells.length; i++) if (Math.floor(i / A.chunk) % A.parts === A.part) myCells.push(cells[i]);
  console.log(`[part ${A.part}/${A.parts}] total cells=${cells.length}${A.cellsFile ? " (filtered)" : ""}, assigned=${myCells.length}`);

  const wbSrc = new FdSource(wbPath);
  const pmWB = new PMTiles(wbSrc);
  const pmB = new PMTiles(new HttpsSource(OVERTURE_URL));
  const pmT = new PMTiles(new HttpsSource(OVERTURE_TRANS_URL));
  const flux = A.fluxGround ? await openFluxGround(A.slug, s3, { localPath: A.fluxGroundPath, tmpDir }) : null;
  if (A.fluxGround) console.log(flux ? `[flux] using FLUX ground ${flux.etag || flux.file}` : `[flux] WARNING: ${A.slug}-flux-ground.pmtiles unavailable - falling back to whitebox ground`);
  const neighIdx = await loadNeighborhoodIndex(s3, BUCKET, A.slug);
  const ovCache = new LruMap(36);
  const transCache = new LruMap(64);
  const getTransLayer = (cx, cy) => {
    const key = `${cx}_${cy}`;
    let p = transCache.get(key);
    if (p !== undefined) return p;
    p = (async () => {
      try {
        const tt = await pmT.getZxy(14, cx, cy);
        if (tt) {
          const vt = new VectorTile(new Pbf(Buffer.from(tt.data)));
          return vt.layers.segment || null;
        }
      } catch (e) { console.log("  trans fetch error", cx, cy, e.message); }
      return null;
    })();
    transCache.set(key, p);
    return p;
  };
  const getLayer = (cx, cy) => {
    const key = `${cx}_${cy}`;
    let p = ovCache.get(key);
    if (p !== undefined) return p;
    p = (async () => {
      let layers = null;
      try {
        const bt = await pmB.getZxy(14, cx, cy);
        if (bt) {
          const vt = new VectorTile(new Pbf(Buffer.from(bt.data)));
          layers = { building: vt.layers.building || null, building_part: vt.layers.building_part || null };
        }
      } catch (e) { console.log("  overture fetch error", cx, cy, e.message); }
      return layers;
    })();
    ovCache.set(key, p);
    return p;
  };

  const shardPath = path.join(tmpDir, `part-${A.part}.bin`);
  const sfd = fs.openSync(shardPath, "w");
  const hdr = Buffer.alloc(4);
  fs.writeSync(sfd, hdr);
  let tilesWritten = 0;
  const tStart = Date.now();

  const appendTile = (x, y, dataBuf) => {
    const rec = Buffer.alloc(12);
    rec.writeUInt32LE(x, 0); rec.writeUInt32LE(y, 4); rec.writeUInt32LE(dataBuf.length, 8);
    fs.writeSync(sfd, rec); fs.writeSync(sfd, dataBuf);
    tilesWritten++;
  };

  let nextCell = 0, doneCells = 0, qaCells = 0, qaFlagged = 0;
  const qaIssueCounts = new Map();
  const runQa = (x14, y14, rgb, paintedMask, feats, waterMask) => {
    if (!A.qa) return;
    let qa;
    try { qa = computeCellQa({ rgb, paintedMask, feats, waterMask, size: 1024 }); }
    catch (e) { console.log("  [qa] error", x14, y14, e.message); return; }
    qaCells++;
    const all = [...qa.fatal, ...qa.issues];
    if (all.length) qaFlagged++;
    for (const s of all) { const k = s.split(":")[0]; qaIssueCounts.set(k, (qaIssueCounts.get(k) || 0) + 1); }
    if (qa.fatal.length) throw new Error(`QA gate failed ${x14}/${y14}: ${qa.fatal.join(",")} ${JSON.stringify(qa.metrics)}`);
    if (A.qaStrict && qa.issues.length) throw new Error(`QA strict failed ${x14}/${y14}: ${qa.issues.join(",")} ${JSON.stringify(qa.metrics)}`);
  };
  const processCell = async (x14, y14) => {
    const t0 = Date.now();
    const base = Buffer.alloc(1024 * 1024 * 3);
    const srcTiles = [];
    for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
      const x = x14 * 2 + qx, y = y14 * 2 + qy;
      const t = await pmWB.getZxy(15, x, y);
      if (!t) continue;
      const buf = Buffer.from(t.data);
      srcTiles.push({ x, y, qx, qy, buf });
      const { data } = await sharp(buf).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
      for (let yy = 0; yy < 512; yy++) data.copy(base, ((qy * 512 + yy) * 1024 + qx * 512) * 3, yy * 512 * 3, (yy + 1) * 512 * 3);
    }
    if (srcTiles.length === 0) return;

    // Water-like mask of the (already water-cleaned) whitebox-topdown base: blue pixels are water
    // (deep blue after gradeV2, also catches darker shadowed water); every non-solid land patch
    // (painted boats/ships/piers/crossing lines on the water) is folded into the water region, so
    // Overture footprints that sit on the river are skipped instead of re-skinned onto the water.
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

    const lat = (tileLat(y14, 14) + tileLat(y14 + 1, 14)) / 2;
    const MPP = footprintM(14, lat) / 1024;
    const bldPieces = new Map(), partPieces = new Map();
    for (let gy = -1; gy <= 1; gy++) for (let gx = -1; gx <= 1; gx++) {
      const layers = await getLayer(x14 + gx, y14 + gy);
      if (!layers) continue;
      for (const [lname, targetMap] of [["building", bldPieces], ["building_part", partPieces]]) {
        const layer = layers[lname];
        if (!layer) continue;
        const sc = 1024 / layer.extent;
        for (let i = 0; i < layer.length; i++) {
          const ft = layer.feature(i);
          if (ft.type !== 3) continue;
          const p = ft.properties || {};
          if (p.is_underground === true || p.is_underground === "true") continue;
          const geom = ft.loadGeometry();
          if (!geom.length || geom[0].length < 3) continue;
          const rings = geom.map(r => r.map(pt => ({ x: pt.x * sc + gx * 1024, y: pt.y * sc + gy * 1024 })));
          const id = (typeof p.id === "string" && p.id) ? p.id : `${lname[0]}${x14 + gx}_${y14 + gy}_${i}`;
          let g = targetMap.get(id);
          if (!g) { g = { props: p, list: [] }; targetMap.set(id, g); }
          g.list.push(rings);
        }
      }
    }

    const ringSig = (rings) => rings.map(r => r.map(p => `${Math.round(p.x * 1000)},${Math.round(p.y * 1000)}`).join(";")).join("|");
    const feats = [];
    const buildingHeightById = new Map();
    const buildingUseById = new Map();
    const buildFeat = (bid, g) => {
      const uniq = [], seen = new Set();
      for (const rings of g.list) { const sg = ringSig(rings); if (seen.has(sg)) continue; seen.add(sg); uniq.push(rings); }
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
        if (!m) return null;
        rings = m.rings; outerArea = m.outerArea; [bx0, by0, bx1, by1] = m.bbox;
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
        if (skipW) return null;
      }
      const areaM2 = outerArea * MPP * MPP;
      const bw = bx1 - bx0, bh = by1 - by0;
      const p = g.props || {};
      let hgt = null;
      if (p.height != null && Number.isFinite(Number(p.height)) && Number(p.height) > 0) hgt = Number(p.height);
      else if (p.num_floors != null && Number.isFinite(Number(p.num_floors)) && Number(p.num_floors) > 0) hgt = Number(p.num_floors) * 3.2;
      else { const elong = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh)); hgt = pseudoHeight(areaM2, elong, hash2(Math.round(cx * 8), Math.round(cy * 8))); }
      hgt = Math.max(3, Math.min(450, hgt));
      const hpx = Math.max(8, Math.min(84, hgt * 0.55));
      const rdx = -0.20 * hpx, rdy = -hpx;
      const ix0 = Math.min(bx0, bx0 + rdx), ix1 = Math.max(bx1, bx1 + rdx);
      const iy0 = by0 + rdy - 24, iy1 = by1;
      if (ix1 < -4 || ix0 > 1028 || iy1 < -2 || iy0 > 1026) return null;
      const seed = hashStr(bid);
      const x0 = Math.max(0, Math.floor(ix0 - 5)), y0 = Math.max(0, Math.floor(iy0 - 4));
      const x1 = Math.min(1024, Math.ceil(ix1 + 5)), y1 = Math.min(1024, Math.ceil(iy1 + 3));
      if (x1 - x0 < 2 || y1 - y0 < 2) return null;
      const use = classifyBuildingUse(p, hgt, areaM2);
      return { rings, cx, cy, hgt, hpx, rdx, rdy, seed, use, box: [x0, y0, x1, y1], parentId: p.building_id || null };
    };
    for (const [bid, g] of bldPieces) { const rec = buildFeat(bid, g); if (rec) { buildingHeightById.set(bid, rec.hgt); buildingUseById.set(bid, rec.use); feats.push(rec); } }
    for (const [pid, g] of partPieces) {
      const rec = buildFeat(pid, g);
      if (!rec) continue;
      const parentH = rec.parentId ? buildingHeightById.get(rec.parentId) : undefined;
      if (rec.parentId && buildingUseById.get(rec.parentId) === "sporting") rec.use = "sporting";
      if (parentH === undefined || rec.hgt > parentH + 2) feats.push(rec);
    }
    feats.sort((a, b) => a.hgt - b.hgt);

    // FLUX photoreal ground: swap ONLY the base raster of this z14 cell. wmask and the building
    // footprints/heights above stay on the whitebox base, so footprints and water skipping are unchanged.
    let fluxUsed = false;
    if (flux) {
      const fluxRaw = await fluxBaseForCell(flux.pm, x14, y14);
      if (fluxRaw) {
        blendWaterLock(fluxRaw, base, wmask);
        fluxRaw.copy(base);
        gradeFluxGround(base, "isometric");
        fluxUsed = true;
      }
    }

    if (!fluxUsed && feats.length === 0) {
      for (const t of srcTiles) appendTile(t.x, t.y, t.buf);
    } else {
      // Chunk buildings so each rasterized SVG stays under librsvg's 1,000,000-element XML limit
      // (dense cells such as Bogota can exceed it in one document). Chunks are composited in the
      // original height-sorted order, so the rendered result matches a single document.
      const MAX_SVG_ELEMS = 250000;
      const bldChunkParts = [];
      let curParts = [], curElems = 0;
      for (const f of feats) {
        const [lon, lat] = pixelToLonLat(x14, y14, f.cx, f.cy);
        const theme = getDistrictTheme("isometric", neighIdx ? neighIdx.lookup(lon, lat) : null, lon, lat);
        const one = stripSvg(makeExteriorSvg((f.seed ^ Math.imul(A.seed, 2654435761)) >>> 0, {
          w: 1024, h: 1024, ox: 0, oy: 0, rings: f.rings, rdx: f.rdx, rdy: f.rdy, hpx: f.hpx, hMeters: f.hgt, theme, use: f.use,
        }));
        const elems = (one.match(/</g) || []).length;
        if (curParts.length && curElems + elems > MAX_SVG_ELEMS) { bldChunkParts.push(curParts); curParts = []; curElems = 0; }
        curParts.push(one); curElems += elems;
      }
      if (curParts.length) bldChunkParts.push(curParts);
      const SVG_OPEN = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">';
      const bldSvgBufs = bldChunkParts.map((parts) => Buffer.from(SVG_OPEN + parts.join("") + "</svg>"));
      // Rasterize buildings to build paintedMask so parkland voxel trees only grow on open green ground
      const paintedMask = new Uint8Array(1024 * 1024);
      for (const buf of bldSvgBufs) {
        const { data: bldRgba } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        for (let i = 0; i < 1024 * 1024; i++) if (bldRgba[i * 4 + 3] > 24) paintedMask[i] = 1;
      }
      const originX = x14 * 1024, originY = y14 * 1024;
      // FLUX parks already show tree canopy: voxel trees are skipped on FLUX cells unless --park-trees-on-flux is passed.
      const parkTreeSvg = fluxUsed && !A.parkTreesOnFlux ? null : makeParklandVoxelTreesSvg(base, paintedMask, 1024, 1024, A.seed, { originX, originY });
      if (!fluxUsed) gradeBaseGround(base, "isometric");
      const layers = [];
      if (parkTreeSvg) layers.push({ input: Buffer.from(parkTreeSvg) });
      // Photoreal lighting pass: soft projected cast shadows + contact AO under the buildings.
      const photoReal = process.env.PHOTOREAL !== "off";
      if (photoReal) {
        try {
          const shadowSvg = makeShadowLayerSvg(feats, { width: 1024, height: 1024 });
          if (shadowSvg) {
            const rawShadow = await sharp(Buffer.from(shadowSvg)).png().toBuffer();
            const shadowBuf = await sharp(rawShadow).blur(1.5).png().toBuffer();
            layers.push({ input: shadowBuf });
          }
        } catch (e) { console.log("[shadow] skipped:", e.message); }
      }
      for (const buf of bldSvgBufs) layers.push({ input: buf });
      try {
        const transEntries = [];
        const transLayers = await Promise.all(
          [-1, 0, 1].flatMap((gy) => [-1, 0, 1].map(async (gx) => ({ layer: await getTransLayer(x14 + gx, y14 + gy), gx, gy })))
        );
        for (const e of transLayers) if (e.layer) transEntries.push(e);
        if (transEntries.length) {
          const combinedTrans = combineLineLayers(transEntries, 1024);
          const motifSvg = buildStyleRoadMotifsSvg("isometric", combinedTrans, feats, { cellPx: 1024, originX, originY });
          if (motifSvg) layers.push({ input: Buffer.from(motifSvg) });
        }
      } catch {}
      const compBase = await sharp(base, { raw: { width: 1024, height: 1024, channels: 3 } })
        .composite(layers)
        .removeAlpha()
        .raw()
        .toBuffer();
      runQa(x14, y14, compBase, paintedMask, feats, wmask);
      if (photoReal) applyPhotoGrade(compBase, 1024, 1024, "isometric", originX, originY);
      const encoded = await Promise.all(srcTiles.map(async (t) => {
        const tbuf = Buffer.alloc(512 * 512 * 3);
        for (let yy = 0; yy < 512; yy++) compBase.copy(tbuf, yy * 512 * 3, ((t.qy * 512 + yy) * 1024 + t.qx * 512) * 3, ((t.qy * 512 + yy) * 1024 + t.qx * 512 + 512) * 3);
        let img = sharp(tbuf, { raw: { width: 512, height: 512, channels: 3 } });
        if (A.tileSize < 512) img = img.resize(A.tileSize, A.tileSize);
        const webp = await img.webp({ quality: A.quality, effort: 2 }).toBuffer();
        return { x: t.x, y: t.y, webp };
      }));
      if (A.sampleDir) {
        fs.mkdirSync(A.sampleDir, { recursive: true });
        for (const e of encoded) fs.writeFileSync(path.join(A.sampleDir, `${A.slug}-z15-${e.x}-${e.y}.webp`), e.webp);
        console.log(`[sample] ${A.slug} ${x14}/${y14} flux=${fluxUsed} feats=${feats.length} -> ${encoded.length} tiles in ${A.sampleDir}`);
      }
      for (const e of encoded) appendTile(e.x, e.y, e.webp);
    }
    doneCells++;
    if (doneCells % 10 === 0 || doneCells === myCells.length) {
      console.log(`[part ${A.part}] ${doneCells}/${myCells.length} (${x14}/${y14}) feats=${feats.length} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(A.concurrency, Math.max(1, myCells.length)) }, async () => {
    while (nextCell < myCells.length) {
      const [x14, y14] = myCells[nextCell++];
      await processCell(x14, y14);
    }
  }));

  if (A.qa) {
    const detail = [...qaIssueCounts.entries()].map(([k, v]) => k + "=" + v).join(" ") || "none";
    console.log(`[qa] cells=${qaCells} flagged=${qaFlagged} issues: ${detail}`);
  }

  hdr.writeUInt32LE(tilesWritten, 0);
  fs.writeSync(sfd, hdr, 0, 4, 0);
  fs.closeSync(sfd);
  wbSrc.close();
  if (flux) flux.close();

  const shardKey = A.shardKey || `tmp/isometric-build/${A.slug}/${A.runId}/part-${A.part}.bin`;
  if (A.noUpload) { console.log(`[part ${A.part}] --no-upload: ${tilesWritten} tiles kept local (job done, flux=${Boolean(flux)})`); return; }
  console.log(`[part ${A.part}] uploading ${tilesWritten} tiles (${(fs.statSync(shardPath).size / 1e6).toFixed(1)} MB) -> r2:${BUCKET}/${shardKey} (${((Date.now() - tStart) / 1000).toFixed(0)}s)`);
  await uploadR2File(s3, shardKey, shardPath);
}

const writeVarint = (buf, n) => { let v = n; while (v >= 0x80) { buf.push((v % 0x80) | 0x80); v = Math.floor(v / 0x80); } buf.push(v); };
function serializeDirectory(entries) {
  const bytes = [];
  writeVarint(bytes, entries.length);
  let lastId = 0;
  for (const e of entries) { writeVarint(bytes, e.tileId - lastId); lastId = e.tileId; }
  for (const e of entries) writeVarint(bytes, e.runLength);
  for (const e of entries) writeVarint(bytes, e.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i > 0 && e.offset === entries[i - 1].offset + entries[i - 1].length) writeVarint(bytes, 0);
    else writeVarint(bytes, e.offset + 1);
  }
  return Buffer.from(bytes);
}

async function runAssemble(A) {
  const s3 = makeS3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `iso-asm-${A.slug}-`));
  const wbPath = path.join(tmpDir, "whitebox.pmtiles");
  const srcKey = `data/${A.slug}-2d/${A.slug}-whitebox-topdown.pmtiles`;
  const wbStamp = extractWhiteboxStamp(await headOrNull(s3, srcKey)) || { version: "", etag: "" };
  const styleVer = A.fluxGround ? fluxStyleVersion("isometric") : STYLE_VERSIONS.isometric;
  const suffix = A.fluxGround ? "-flux" : "";
  const destKey = `data/${A.slug}-2d/${A.slug}-isometric${suffix}.pmtiles`;
  let fluxHead = null;
  if (A.fluxGround) {
    fluxHead = await headFluxGround(s3, A.slug, BUCKET);
    if (!fluxHead) throw new Error(`FLUX ground archive missing/invalid for ${A.slug} (data/${A.slug}-2d/${A.slug}-flux-ground.pmtiles)`);
    const cur = await headOrNull(s3, destKey);
    const cm = cur?.Metadata || {};
    if (!A.force && cm["flux-ground-etag"] === fluxHead.etag && cleanEtag(cm["source-whitebox-etag"]) === wbStamp.etag && String(cm["style-version"] || "") === styleVer) {
      console.log(`[assemble] skip ${destKey}: already built for flux_ground_etag=${fluxHead.etag} source_whitebox_etag=${wbStamp.etag}`);
      return;
    }
  }
  await downloadR2(s3, srcKey, wbPath);
  const { header: srcH, z15, otherTiles } = await enumerateSourceTiles(wbPath);

  const tileIndex = new Map(), shardPaths = [];
  for (let p = 0; p < A.parts; p++) {
    const skey = `tmp/isometric-build/${A.slug}/${A.runId}/part-${p}.bin`;
    const spath = path.join(tmpDir, `part-${p}.bin`);
    await downloadR2(s3, skey, spath);
    shardPaths.push({ p, skey, spath });
    const fd = fs.openSync(spath, "r");
    const hbuf = Buffer.alloc(4);
    fs.readSync(fd, hbuf, 0, 4, 0);
    const count = hbuf.readUInt32LE(0);
    let pos = 4;
    const rec = Buffer.alloc(12);
    for (let i = 0; i < count; i++) {
      fs.readSync(fd, rec, 0, 12, pos);
      const x = rec.readUInt32LE(0), y = rec.readUInt32LE(4), len = rec.readUInt32LE(8);
      pos += 12;
      const tileId = zxyToTileId(15, x, y);
      tileIndex.set(tileId, { tileId, file: spath, offset: pos, length: len });
      pos += len;
    }
    fs.closeSync(fd);
    console.log(`[assemble] indexed part ${p}: ${count} tiles`);
  }

  for (const ot of otherTiles) if (!tileIndex.has(ot.tileId)) tileIndex.set(ot.tileId, { tileId: ot.tileId, file: wbPath, offset: ot.offset, length: ot.length });
  const missing = z15.filter(([x, y]) => !tileIndex.has(zxyToTileId(15, x, y)));
  if (missing.length > 0) throw new Error(`Missing ${missing.length} z15 tiles (e.g. ${missing[0].join("/")})`);

  const sorted = [...tileIndex.values()].sort((a, b) => a.tileId - b.tileId);
  const entries = sorted.map(t => ({ tileId: t.tileId, length: t.length, file: t.file, srcOffset: t.offset }));
  const meta = {
    name: `${A.slug}-isometric${suffix}`, format: "webp", type: "baselayer",
    minzoom: String(srcH.minZoom), maxzoom: String(srcH.maxZoom),
    version: styleVer,
    style_version: styleVer,
    source_whitebox_version: wbStamp.version,
    source_whitebox_etag: wbStamp.etag,
    ...(A.fluxGround ? { ground_source: FLUX_GROUND_SCHEMA, flux_ground_etag: fluxHead.etag } : {}),
    description: A.fluxGround
      ? `${A.slug} hybrid: FLUX photoreal ground (z14 flux-ground-2x2-v1, upsampled 2x) + isometric.nyc 48-color 3D buildings, roofs and road motifs from whitebox-topdown (seed ${A.seed})`
      : `${A.slug}-whitebox-topdown re-skinned in isometric.nyc 48-color SVG palette with isometric pitched roofs (ridges, shingle seams, dormers, chimneys) on non-skyscrapers (<35m) and flat parapet/penthouse roofs on tall towers (seed ${A.seed})`,
  };
  const outPath = path.join(tmpDir, `${A.slug}-isometric${suffix}.pmtiles`);
  const dStats = writePmtilesV3(outPath, srcH, entries, meta);
  console.log(`[assemble] wrote ${outPath} (${(fs.statSync(outPath).size / 1e6).toFixed(1)} MB, ${dStats.totalTiles} tiles, ${dStats.uniqueTiles} unique, dedup saved ${(dStats.savedBytes / 1e6).toFixed(1)} MB)`);

  // Verify assembled PMTiles
  const vSrc = new FdSource(outPath);
  const vPm = new PMTiles(vSrc);
  const vh = await vPm.getHeader();
  for (let i = 0; i < Math.min(10, z15.length); i++) {
    const [x, y] = z15[Math.floor((i / 10) * z15.length)];
    const t = await vPm.getZxy(15, x, y);
    if (!t || !t.data || t.data.byteLength < 64) throw new Error(`verification failed on 15/${x}/${y}`);
  }
  vSrc.close();
  console.log(`[assemble] verified PMTiles v3: tiles=${vh.numAddressedTiles}`);

  // Mandatory pre-patch backup before overwriting live R2 target
  if (await headExists(s3, destKey)) {
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const backupKey = `backups/pmtiles/${ymd}/${A.slug}-isometric.pmtiles`;
    console.log(`[assemble] backing up r2:${BUCKET}/${destKey} -> r2:${BUCKET}/${backupKey}`);
    await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${destKey}`, Key: backupKey }));
  }

  console.log(`[assemble] uploading r2:${BUCKET}/${destKey}...`);
  await uploadR2File(s3, destKey, outPath, "application/vnd.pmtiles", {
    "style-version": styleVer,
    "source-whitebox-version": wbStamp.version,
    "source-whitebox-etag": wbStamp.etag,
    ...(A.fluxGround ? { "ground-source": FLUX_GROUND_SCHEMA, "flux-ground-etag": fluxHead.etag } : {}),
  });
  console.log(`[assemble] uploaded r2:${BUCKET}/${destKey}`);

  for (const s of shardPaths) {
    try { await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: s.skey })); } catch {}
  }
  console.log(`[assemble] cleaned up ${shardPaths.length} temp shards. DONE!`);
}

async function main() {
  const A = parseArgs(process.argv.slice(2));
  // Local sampling mode: `--slug <s> --flux-ground --limit-cells N [--sample-dir out]` without
  // --worker/--assemble runs shard 0/1 in-process and never uploads.
  if (!A.worker && !A.assemble && (A.limitCells > 0 || A.sampleDir || A.fluxGround)) { A.worker = true; A.part = 0; A.parts = 1; A.noUpload = true; }
  if (A.worker) await runWorker(A);
  else if (A.assemble) await runAssemble(A);
  else { console.error("Specify --worker or --assemble"); process.exit(1); }
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
