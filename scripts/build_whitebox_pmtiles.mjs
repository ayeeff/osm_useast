#!/usr/bin/env node
/**
 * build_whitebox_pmtiles.mjs
 *
 * Deterministic axonometric "whitebox" PMTiles builder: for one city, reads
 * data/<city>-2d/<city>-proxyinput.pmtiles (z15 512px painted proxy raster) and
 * writes data/<city>-2d/<city>-whitebox.pmtiles with the same z14->2x2 z15 layout.
 * Every z14 quad of the proxy archive is rendered as a 1024px orthographic iso3d
 * view (bearing -15 deg, pitch 58 deg) and split into 4 z15 (512px) WebP quadrants:
 *   - ground: the proxy raster's cleaned top-down cells (roof-tone pixels outside
 *     Overture footprints scrubbed to earth, or extruded as infill boxes);
 *   - buildings: Overture 'building' footprints with height / num_floors / pseudo height,
 *     charcoal walls lit from WSW, painted roof colour sampled from the proxy raster
 *     (1:1 tone parity) or hash fallback, #1b1713 ink edges, and a narrow (--gap)
 *     ground-coloured seam around each footprint so dense neighbours read as separate.
 *
 *   node build_whitebox_pmtiles.mjs --city cairo --upload
 *     [--force] [--concurrency 6] [--quality 82] [--gap 2.2]
 *     [--work-dir work/whitebox] [--limit N] [--only z14_x_y]
 *     [--proxyinput local.pmtiles] [--local-buildings buildings.pmtiles]
 *     [--overture-url URL]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { PMTiles, tileIdToZxy } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import Pbf from "pbf";
import {
  S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, CopyObjectCommand,
  CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { PmtilesSpoolWriter } from "./lib/pmtiles_v3_spool_writer.mjs";
import { hashU32, hash01 } from "./lib/world_layout.mjs";
import { WHITEBOX_SCHEMA_VERSION, makeWhiteboxVersion } from "./lib/style_versions.mjs";

sharp.concurrency(2);

const WB_PROFILE = process.env.WB_PROFILE === "1";
const PROF = {};
const profAdd = (k, ms) => { PROF[k] = (PROF[k] || 0) + ms; };
const tnow = () => Number(process.hrtime.bigint() / 1000000n);

const BUCKET = process.env.R2_BUCKET || "globe";
const LINKED_STYLES = ["isometric", "sinosphere", "rainforest", "magical", "cyberpunk"];
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const OVERTURE_RELEASE = process.env.OVERTURE_RELEASE || "2026-12-16.0";
const OVERTURE_BUILDINGS_URL = process.env.OVERTURE_BUILDINGS_PMTILES ||
  `https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${OVERTURE_RELEASE}/buildings.pmtiles`;
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 24 });

function parseArgs(argv) {
  const out = {
    city: "", workDir: "work/whitebox", concurrency: Math.max(2, Math.floor(os.cpus().length / 2)), quality: 74, gap: 2.2,
    upload: false, force: false, limit: 0, only: "", z14box: null, proxyinput: "", satellite: "", localBuildings: "",
    overtureUrl: OVERTURE_BUILDINGS_URL, noInfills: false, parts: 0, partIndex: -1,
    view: "oblique", sunAz: 315, sunEl: 45, shadowOpacity: 0.32,
    wallPxPerM: 0.35, wallMinPx: 6, wallShift: 0.22, look: "v2",
    rebuildStyles: false, styleParts: 4, styleSeed: 11, styleQuality: 74,
    useFluxGround: false, fluxGroundPath: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--city") out.city = argv[++i];
    else if (a === "--work-dir") out.workDir = argv[++i];
    else if (a === "--concurrency") out.concurrency = Math.max(1, Number(argv[++i]) || Math.max(2, Math.floor(os.cpus().length / 2)));
    else if (a === "--quality") out.quality = Math.max(40, Math.min(100, Number(argv[++i]) || 74));
    else if (a === "--gap") out.gap = Math.max(0, Number(argv[++i]));
    else if (a === "--upload") out.upload = true;
    else if (a === "--force") out.force = true;
    else if (a === "--limit") out.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--only") out.only = argv[++i];
    else if (a === "--z14-box") out.z14box = argv[++i].split(",").map(Number);
    else if (a === "--proxyinput") out.proxyinput = argv[++i];
    else if (a === "--satellite") out.satellite = argv[++i];
    else if (a === "--local-buildings") out.localBuildings = argv[++i];
    else if (a === "--overture-url") out.overtureUrl = argv[++i];
    else if (a === "--parts") out.parts = Math.max(1, Number(argv[++i]) || 1);
    else if (a === "--part-index") out.partIndex = Number(argv[++i]);
    else if (a === "--view") out.view = String(argv[++i]).toLowerCase();
    else if (a === "--sun-az") out.sunAz = Number(argv[++i]);
    else if (a === "--sun-el") out.sunEl = Math.max(5, Math.min(89, Number(argv[++i]) || 45));
    else if (a === "--shadow-opacity") out.shadowOpacity = Math.max(0, Math.min(0.85, Number(argv[++i])));
    else if (a === "--wall-px-per-m") out.wallPxPerM = Math.max(0, Number(argv[++i]));
    else if (a === "--wall-min-px") out.wallMinPx = Math.max(0, Number(argv[++i]));
    else if (a === "--wall-shift") out.wallShift = Math.max(0, Number(argv[++i]));
    else if (a === "--look") out.look = String(argv[++i]).toLowerCase();
    else if (a === "--no-infills") out.noInfills = true;
    else if (a === "--rebuild-styles") out.rebuildStyles = true;
    else if (a === "--style-parts") out.styleParts = Math.max(1, Number(argv[++i]) || 4);
    else if (a === "--style-seed") out.styleSeed = Number(argv[++i]) || 11;
    else if (a === "--style-quality") out.styleQuality = Math.max(40, Math.min(100, Number(argv[++i]) || 74));
    else if (a === "--use-flux-ground") out.useFluxGround = true;
    else if (a === "--flux-ground") { out.fluxGroundPath = argv[++i]; out.useFluxGround = true; }
  }
  if (!out.city) throw new Error("--city <slug> required");
  if (out.parts > 1 && !(out.partIndex >= 0 && out.partIndex < out.parts)) throw new Error("--parts N requires --part-index 0..N-1");
  if (!["oblique", "topdown"].includes(out.view)) throw new Error("--view must be 'oblique' or 'topdown'");
  if (!["v1", "v2"].includes(out.look)) throw new Error("--look must be 'v1' or 'v2'");
  return out;
}

function makeS3() {
  const g = (...k) => { for (const x of k) if (process.env[x]) return process.env[x].trim(); return ""; };
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY");
  if (!id || !ak || !sk) throw new Error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  return new S3Client({
    region: "auto",
    endpoint: `https://${id}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId: ak, secretAccessKey: sk },
  });
}

async function headObjectSize(s3, key) {
  try { const r = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return Number(r.ContentLength || 0); } catch { return 0; }
}

async function tryDownloadR2(s3, key, localPath) {
  if (fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) return localPath;
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      const buf = Buffer.from(await r.Body.transformToByteArray());
      fs.writeFileSync(localPath, buf);
      console.log(`downloaded ${key} (${(buf.length / 1e6).toFixed(1)} MB)`);
      return localPath;
    } catch (err) {
      const status = err && err.$metadata ? err.$metadata.httpStatusCode : 0;
      const name = (err && err.name) || "";
      if (status === 404 || name === "NoSuchKey" || name === "NotFound") {
        console.log(`missing R2 ${key}: not found`);
        return null;
      }
      lastErr = err;
      console.log(`R2 download error for ${key} (attempt ${attempt + 1}/5): ${name || (err && err.message) || err}`);
      await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
    }
  }
  throw new Error(`failed to download R2 ${key} after 5 attempts: ${lastErr && (lastErr.name || lastErr.message)}`);
}

async function uploadFileR2(s3, filePath, key, contentType, metadata = undefined) {
  const stat = fs.statSync(filePath);
  const partSize = 16 * 1024 * 1024;
  if (stat.size <= partSize) {
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: fs.readFileSync(filePath), ContentType: contentType, ...(metadata ? { Metadata: metadata } : {}) }));
    console.log(`UPLOADED R2: ${BUCKET}/${key} (${(stat.size / 1e6).toFixed(1)} MB)`);
    return;
  }
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: key, ContentType: contentType, ...(metadata ? { Metadata: metadata } : {}) }));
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
  console.log(`UPLOADED R2: ${BUCKET}/${key} (${(stat.size / 1e6).toFixed(1)} MB, ${totalParts} parts)`);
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
class HttpsSource {
  constructor(url) { this.url = url; }
  getKey() { return this.url; }
  getBytes(offset, length) {
    return new Promise((resolve, reject) => {
      const attempt = (n) => {
        const req = https.get(this.url, { agent: httpsAgent, headers: { Range: `bytes=${offset}-${offset + length - 1}` }, timeout: 25000 }, (res) => {
          if ((res.statusCode >= 500 || res.statusCode === 429) && n < 5) { res.resume(); return setTimeout(() => attempt(n + 1), 600 * (n + 1)); }
          const chunks = [];
          res.on("data", (d) => chunks.push(d));
          res.on("end", () => { const b = Buffer.concat(chunks); resolve({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }); });
          res.on("error", (err) => (n < 5 ? setTimeout(() => attempt(n + 1), 600 * (n + 1)) : reject(err)));
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", (err) => (n < 5 ? setTimeout(() => attempt(n + 1), 600 * (n + 1)) : reject(err)));
      };
      attempt(0);
    });
  }
}

// ---------------- renderer constants (same as whitebox-proto v2) ----------------
const CAM = { azimuthDeg: -15, pitchDeg: 58, viewHeightFactor: 1.0352 };
const B = CAM.azimuthDeg * Math.PI / 180;
const TH = CAM.pitchDeg * Math.PI / 180;
const f = { x: Math.sin(B), y: Math.cos(B) };
const r = { x: Math.cos(B), y: -Math.sin(B) };
const camDir = { x: -f.x, y: -f.y };
const LIGHT = { x: -0.78, y: -0.62 };
{ const l = Math.hypot(LIGHT.x, LIGHT.y); LIGHT.x /= l; LIGHT.y /= l; }
const ROOF_SMALL = ["#d65c3a", "#4f5d73", "#d9a44e", "#b8524c"];
const ROOF_LARGE = ["#7c8694", "#5c6878", "#948c80", "#c28f52"];
const ROOF_PALETTE = [...ROOF_SMALL, ...ROOF_LARGE];
const INK = "#1b1713";
const BG = [185, 177, 160];
const EARTH = [200, 192, 176];
const GAP_COLOR = "rgb(" + EARTH.join(",") + ")";
const WALL_LEVELS = 8;
const ROOF_TONES = [[214, 92, 58], [79, 93, 115], [217, 164, 78], [184, 82, 76], [124, 134, 148], [92, 104, 120], [148, 140, 128], [194, 143, 82]];
const ROOF_TOL = 42;
const MIN_BLOB_PX = 28;
const wallRgb = (t) => { const lo = [48, 45, 41], hi = [104, 98, 88]; return lo.map((v, i) => Math.round(v + (hi[i] - v) * t)); };
const wallRgbTop = (t) => { const lo = [92, 85, 76], hi = [152, 138, 120]; return lo.map((v, i) => Math.round(v + (hi[i] - v) * t)); };
const footprintM = (z, lat) => (360 / 2 ** z) * 111320 * Math.cos((lat * Math.PI) / 180);
const tileLat = (y, z) => { const n = Math.PI - (2 * Math.PI * y) / 2 ** z; return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); };
const hashInt = (gx, gy) => { const qx = Math.round(gx / 8), qy = Math.round(gy / 8); return (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663)) >>> 0; };
const hash2 = (x, y) => { let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) >>> 0; h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
const pseudoHeight = (areaM2, elong, hv) => {
  let hh = 4.5 + 0.38 * Math.sqrt(areaM2);
  if (elong > 3) hh /= 1 + 0.22 * (elong - 3);
  return Math.max(5, Math.min(70, hh)) * (0.9 + hv * 0.22);
};

// ---------------- topdown look v2 (golden-hour architectural model) ----------------
const V2_SUN = { x: 0.548, y: 0.836 };
const V2_SHADOW_DIR = { x: -V2_SUN.x, y: -V2_SUN.y };
const V2_SHADOW_MAX = 64;
const V2_SHADOW_RGB = [42, 32, 24];
const V2_INK_RGB = [52, 42, 32];
const V2_EARTH = [205, 195, 175];
const V2_WALL_MASONRY = { lit: [208, 190, 159], shade: [80, 69, 57] };
const V2_WALL_GLASS = { lit: [150, 172, 182], shade: [74, 90, 102] };
const V2_ROOF_MAP = {
  "#d65c3a": [185, 87, 63], "#4f5d73": [125, 138, 147], "#d9a44e": [201, 149, 75], "#b8524c": [168, 80, 63],
  "#7c8694": [169, 163, 154], "#5c6878": [119, 129, 138], "#948c80": [179, 164, 143], "#c28f52": [201, 160, 106],
};
const V2_ROOF_EXTRAS = [[227, 214, 186], [201, 160, 106], [168, 80, 63], [179, 164, 143], [138, 148, 156], [94, 127, 133], [214, 196, 160], [150, 112, 86]];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pointInRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
function pointInRings(rings, x, y) {
  if (!rings.length || !pointInRing(rings[0], x, y)) return false;
  for (let h = 1; h < rings.length; h++) if (pointInRing(rings[h], x, y)) return false;
  return true;
}
function stampDisc(buf, cx, cy, rad, rgb, alpha) {
  const x0 = Math.max(0, Math.floor(cx - rad)), x1 = Math.min(1023, Math.ceil(cx + rad));
  const y0 = Math.max(0, Math.floor(cy - rad)), y1 = Math.min(1023, Math.ceil(cy + rad));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
    if (d > rad) continue;
    const a = alpha * Math.min(1, (rad - d) / Math.max(0.7, rad * 0.45));
    const o = (y * 1024 + x) * 3;
    buf[o] = Math.round(buf[o] + (rgb[0] - buf[o]) * a);
    buf[o + 1] = Math.round(buf[o + 1] + (rgb[1] - buf[o + 1]) * a);
    buf[o + 2] = Math.round(buf[o + 2] + (rgb[2] - buf[o + 2]) * a);
  }
}
function roofV2Color(baseHex, rnd, isLarge = false) {
  const base = V2_ROOF_MAP[baseHex] || V2_ROOF_EXTRAS[Math.floor(rnd() * V2_ROOF_EXTRAS.length)];
  const pickExtra = !isLarge && rnd() < 0.16;
  const src = pickExtra ? V2_ROOF_EXTRAS[Math.floor(rnd() * V2_ROOF_EXTRAS.length)] : base;
  const jitter = 0.84 + rnd() * 0.20;
  const warm = rnd() < 0.4 ? 1.04 : 1.0;
  const mean = (src[0] + src[1] + src[2]) / 3;
  const sat = 1.08;
  return [0, 1, 2].map((i) => Math.round((mean + (src[i] - mean) * sat) * jitter * (i === 0 ? warm : 1) * (i === 2 ? 0.96 : 1)));
}

function enhanceGroundV2(buf, x14, y14, satRaw = null) {
  const W = 1024, H = 1024, N = W * H;
  const cls = new Uint8Array(N);
  const water = new Float32Array(N), veg = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const r = buf[i * 3], g = buf[i * 3 + 1], b = buf[i * 3 + 2];
    if (b > r + 22 && b > g - 5 && b > 95) { cls[i] = 1; water[i] = 1; }
    else if (g > r + 12 && g > b + 20 && g > 90) { cls[i] = 2; veg[i] = 1; }
    else if (Math.min(r, g, b) > 175 && Math.max(r, g, b) - Math.min(r, g, b) < 40) cls[i] = 3;
  }
  const RA = 6, RB = 2 * RA + 1;
  const boxBlur = (src) => {
    const tmp = new Float32Array(N), out = new Float32Array(N);
    for (let y = 0; y < H; y++) {
      const row = y * W; let s = 0;
      for (let x = -RA; x <= RA; x++) if (x >= 0 && x < W) s += src[row + x];
      for (let x = 0; x < W; x++) { tmp[row + x] = s / RB; const xa = x - RA, xb = x + RA + 1; if (xa >= 0) s -= src[row + xa]; if (xb < W) s += src[row + xb]; }
    }
    for (let x = 0; x < W; x++) {
      let s = 0;
      for (let y = -RA; y <= RA; y++) if (y >= 0 && y < H) s += tmp[y * W + x];
      for (let y = 0; y < H; y++) { out[y * W + x] = s / RB; const ya = y - RA, yb = y + RA + 1; if (ya >= 0) s -= tmp[ya * W + x]; if (yb < H) s += tmp[yb * W + x]; }
    }
    return out;
  };
  const waterAvg = boxBlur(water);
  const vegAvg = boxBlur(veg);
  // Promote pitch-black / very-dark noise dots & dashed tunnel lines embedded in parks/woodland or water
  // so they render as natural shaded foliage / clean water instead of black holes or jagged lines.
  for (let i = 0; i < N; i++) {
    if (cls[i] !== 0) continue;
    const o = i * 3, r = buf[o], g = buf[o + 1], b = buf[o + 2];
    const mx = Math.max(r, g, b);
    if ((mx < 75 || (b > r + 10 && mx < 115)) && vegAvg[i] > 0.30) { cls[i] = 2; veg[i] = 1; }
    else if (mx < 65 && waterAvg[i] > 0.30) { cls[i] = 1; water[i] = 1; }
  }
  // World-coordinate noise: does not reset at z14 cell edges, so adjacent cells
  // sample one continuous texture field instead of producing a tone step.
  const hashNoise = (x, y) => {
    const wx = x14 * 1024 + x * 2;
    const wy = y14 * 1024 + y * 2;
    return hash01(wx, wy, 0x6e01) - 0.5;
  };
  for (let y = 0; y < H; y++) {
    const y2 = y >> 3;
    for (let x = 0; x < W; x++) {
      const i = y * W + x, o = i * 3;
      const r = buf[o], g = buf[o + 1], b = buf[o + 2];
      const c = cls[i];
      const n = hashNoise(x >> 1, y >> 1) * 7 + Math.sin(x * 0.043 + y * 0.027) * 2.2;
      if (c === 1) {
        const shore = Math.max(0, Math.min(1, (0.93 - waterAvg[i]) * 1.7));
        const ripple = Math.sin(x * 0.11 + y * 0.07) * 2.5 + Math.sin(x * 0.05 - y * 0.13) * 1.5;
        const deep = [72, 142, 196], shallow = [130, 188, 216];
        const orig = [r, g, b];
        for (let ch = 0; ch < 3; ch++) {
          const col = deep[ch] + (shallow[ch] - deep[ch]) * shore;
          buf[o + ch] = Math.max(0, Math.min(255, Math.round(col + ripple + (orig[ch] - 125) * 0.08)));
        }
      } else if (c === 2) {
        if (satRaw) {
          const sr = satRaw[o], sg = satRaw[o + 1], sb = satRaw[o + 2];
          const sLum = 0.299 * sr + 0.587 * sg + 0.114 * sb;
          // Map real satellite luminance (dark forest ~26 -> bright meadow ~104) to 3-stop stylized palette
          const t = Math.max(0, Math.min(1, (sLum - 26) / 78));
          const deep = [62, 92, 52], mid = [118, 148, 84], light = [174, 192, 118];
          const soil = [168, 152, 114];
          // Warm/tan dirt tracks, ploughed fields, dry heath & clearings
          const soilMix = Math.max(0, Math.min(0.72, ((sr - sg + 6) / 34) * Math.max(0, Math.min(1, (sLum - 45) / 55))));
          for (let ch = 0; ch < 3; ch++) {
            const base = t < 0.5
              ? deep[ch] + (mid[ch] - deep[ch]) * (t * 2)
              : mid[ch] + (light[ch] - mid[ch]) * ((t - 0.5) * 2);
            const col = base * (1 - soilMix) + soil[ch] * soilMix;
            buf[o + ch] = Math.max(0, Math.min(255, Math.round(col + n * 0.45)));
          }
        } else {
          const t = Math.max(0, Math.min(1, ((g - 135) / 90) + hashNoise(x >> 4, y >> 4) * 0.35 + 0.15));
          const dark = [104, 136, 80], light = [172, 192, 124];
          for (let ch = 0; ch < 3; ch++) buf[o + ch] = Math.max(0, Math.min(255, Math.round(dark[ch] + (light[ch] - dark[ch]) * t + n * 0.6)));
        }
      } else if (c === 3) {
        const lum = (r + g + b) / 765;
        const tgt = [196, 191, 179];
        const orig = [r, g, b];
        for (let ch = 0; ch < 3; ch++) buf[o + ch] = Math.max(0, Math.min(255, Math.round(orig[ch] * 0.35 + tgt[ch] * (0.65 * (0.9 + lum * 0.14)) + n * 0.4)));
      } else {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        buf[o] = Math.max(0, Math.min(255, Math.round(r * 0.70 + lum * 0.20 + 4 + n * 0.7)));
        buf[o + 1] = Math.max(0, Math.min(255, Math.round(g * 0.68 + lum * 0.19 + 2 + n * 0.6)));
        buf[o + 2] = Math.max(0, Math.min(255, Math.round(b * 0.62 + lum * 0.15 + n * 0.5)));
      }
    }
  }
  // Soften harsh 1-2px black/white dashed rail-track & bridge-deck static on cls===0 pixels
  // without blurring normal smooth roads, plazas, water, or vegetation.
  const snap = Buffer.from(buf);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (cls[i] !== 0) continue;
      const o = i * 3;
      const r0 = snap[o], g0 = snap[o + 1], b0 = snap[o + 2];
      const lum0 = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const j = (y + dy) * W + (x + dx);
          if (cls[j] !== 0) continue;
          const jo = j * 3;
          sr += snap[jo]; sg += snap[jo + 1]; sb += snap[jo + 2]; cnt++;
        }
      }
      if (cnt < 4) continue;
      const ar = sr / cnt, ag = sg / cnt, ab = sb / cnt;
      const alum = 0.299 * ar + 0.587 * ag + 0.114 * ab;
      if (Math.abs(lum0 - alum) > 32) {
        buf[o] = Math.round(r0 * 0.30 + ar * 0.70);
        buf[o + 1] = Math.round(g0 * 0.30 + ag * 0.70);
        buf[o + 2] = Math.round(b0 * 0.30 + ab * 0.70);
      }
    }
  }
  // World-grid tree canopies inside vegetation. Candidate positions and all
  // jitter/acceptance rolls are hashes of world coordinates rather than a
  // per-cell sequence, so tree density is uniform across cell boundaries.
  const step = satRaw ? 2.8 : 4.2;
  const worldX0 = x14 * 1024, worldY0 = y14 * 1024;
  const gxStart = Math.floor(worldX0 / step) * step;
  const gyStart = Math.floor(worldY0 / step) * step;
  for (let wy = gyStart; wy < worldY0 + H; wy += step) {
    const ly = wy - worldY0;
    if (ly < 1 || ly >= H - 1) continue;
    for (let wx = gxStart; wx < worldX0 + W; wx += step) {
      const lx = wx - worldX0;
      if (lx < 1 || lx >= W - 1) continue;
      const x = lx + (hash01(Math.round(wx), Math.round(wy), 0x7101) - 0.5) * step;
      const y = ly + (hash01(Math.round(wx), Math.round(wy), 0x7102) - 0.5) * step;
      const pi = Math.floor(y) * W + Math.floor(x);
      if (pi < 0 || pi >= N || cls[pi] !== 2) continue;
      const radRoll = hash01(Math.round(wx), Math.round(wy), 0x7103);
      const tint = hash01(Math.round(wx), Math.round(wy), 0x7104);
      if (satRaw) {
        const so = pi * 3;
        const sr = satRaw[so], sg = satRaw[so + 1], sb = satRaw[so + 2];
        const sLum = 0.299 * sr + 0.587 * sg + 0.114 * sb;
        const soilMix = Math.max(0, Math.min(1, ((sr - sg + 6) / 34) * Math.max(0, Math.min(1, (sLum - 45) / 55))));
        if (soilMix > 0.32) continue; // keep dirt tracks, clearings & ploughed fields open
        const forestProb = Math.max(0.015, Math.min(1, (78 - sLum) / 48));
        if (hash01(Math.round(wx), Math.round(wy), 0x7105) > forestProb * 0.55) continue;
        const deepness = Math.max(0, Math.min(1, (65 - sLum) / 40));
        const rad = 1.9 + radRoll * (2.4 + deepness * 1.4);
        stampDisc(buf, x - rad * 0.45, y - rad * 0.45, rad * 0.95, [36, 54, 30], 0.32);
        const cr = Math.round((56 + tint * 28) + (1 - deepness) * 24);
        const cg = Math.round((86 + tint * 28) + (1 - deepness) * 28);
        const cb = Math.round((46 + tint * 16) + (1 - deepness) * 14);
        stampDisc(buf, x, y, rad, [cr, cg, cb], 0.88);
        stampDisc(buf, x + rad * 0.25, y + rad * 0.25, rad * 0.45, [cr + 34, cg + 34, cb + 20], 0.30);
      } else {
        if (hash01(Math.round(wx), Math.round(wy), 0x7105) > 0.32) continue;
        const rad = 1.8 + radRoll * 2.6;
        stampDisc(buf, x - rad * 0.45, y - rad * 0.45, rad * 0.95, [50, 70, 38], 0.28);
        stampDisc(buf, x, y, rad, [84 + tint * 32, 118 + tint * 28, 60 + tint * 16], 0.86);
        stampDisc(buf, x + rad * 0.25, y + rad * 0.25, rad * 0.45, [144, 170, 100], 0.34);
      }
    }
  }
  return buf;
}
function gradeV2(buf, x14 = 0, y14 = 0) {
  // Grain is a function of world pixel coordinates, not a per-cell PRNG stream,
  // so cell boundaries do not introduce a grain-pattern discontinuity.
  for (let i = 0; i < buf.length; i += 3) {
    const r = buf[i], g = buf[i + 1], b = buf[i + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const px = (i / 3) % 1024, py = Math.floor((i / 3) / 1024);
    const grain = (hash01(x14 * 1024 + px, y14 * 1024 + py, 0x6a1b) - 0.5) * 6;
    const rr = (lum + (r - lum) * 0.76) * 0.85 + 2.5 + grain;
    const gg = (lum + (g - lum) * 0.78) * 0.845 + 1.2 + grain;
    const bb = (lum + (b - lum) * 0.80) * 0.82 + 1.0 + grain;
    buf[i] = Math.max(0, Math.min(255, Math.round(rr)));
    buf[i + 1] = Math.max(0, Math.min(255, Math.round(gg)));
    buf[i + 2] = Math.max(0, Math.min(255, Math.round(bb)));
  }
  return buf;
}

function convexHull(points) {
  const pts = points.slice().sort((p, q) => p.x - q.x || p.y - q.y);
  if (pts.length <= 2) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

function warpGround(blockRaw, gw, gh, a, b, c, d, cx, cy, outSize) {
  const out = Buffer.allocUnsafe(outSize * outSize * 3);
  const det = a * d - b * c;
  for (let y = 0; y < outSize; y++) {
    const sy = y + 0.5 - 512, oy = y * outSize * 3;
    for (let x = 0; x < outSize; x++) {
      const sx = x + 0.5 - 512;
      const u = (d * sx - c * sy) / det + cx;
      const v = (-b * sx + a * sy) / det + cy;
      const o = oy + x * 3;
      if (u < 0 || v < 0 || u >= gw - 1 || v >= gh - 1) { out[o] = BG[0]; out[o + 1] = BG[1]; out[o + 2] = BG[2]; continue; }
      const x0 = Math.floor(u), y0 = Math.floor(v), fx = u - x0, fy = v - y0;
      const i00 = (y0 * gw + x0) * 3, i10 = i00 + 3, i01 = i00 + gw * 3, i11 = i01 + 3;
      for (let ch = 0; ch < 3; ch++) {
        const top = blockRaw[i00 + ch] * (1 - fx) + blockRaw[i10 + ch] * fx;
        const bot = blockRaw[i01 + ch] * (1 - fx) + blockRaw[i11 + ch] * fx;
        out[o + ch] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return out;
}

function cleanCellRgb(groundRaw, coverRaw, MPP) {
  const H = 1024 * 1024;
  const W = 1024;
  const cover = new Uint8Array(H);
  for (let i = 0; i < H; i++) if (coverRaw[i * 3] > 128) cover[i] = 1;
  const water = new Uint8Array(H);
  const land = new Uint8Array(H);
  const veg = new Uint8Array(H);
  const roof = new Uint8Array(H);
  const roofTone = new Uint8Array(H);
  for (let i = 0; i < H; i++) {
    const o = i * 3, rr = groundRaw[o], gg = groundRaw[o + 1], bb = groundRaw[o + 2];
    if (rr < 75 && bb >= 125 && bb - rr >= 70 && bb - gg >= 25 && gg >= 60) { water[i] = 1; continue; }
    land[i] = 1;
    if (gg > rr + 12 && gg > bb + 20 && gg > 90) { veg[i] = 1; continue; }
    let best = 255, bd = 1e9;
    for (let t = 0; t < ROOF_TONES.length; t++) { const p = ROOF_TONES[t]; const dd = Math.abs(rr - p[0]) + Math.abs(gg - p[1]) + Math.abs(bb - p[2]); if (dd < bd) { bd = dd; best = t; } }
    // Slate tones (1, 5) are blue-tinted roofs (b-r ~28-36); reject neutral dark-grey asphalt roads (b-r < 14).
    const isRoadSlate = (best === 1 || best === 5) && (bb - rr < 14 || bd >= 28);
    if (bd < ROOF_TOL && !isRoadSlate) { roof[i] = 1; roofTone[i] = best; }
  }
  // solid land: erode land by K, keep large / border-connected land cores, dilate back by K+1.
  // Everything not solid (painted boats, ships, piers, crossing lines on water) is treated as water-like
  // so it never becomes an infill box or an Overture building, while proxy ground art is left intact.
  const boxIntegral = (m) => {
    const I = new Uint32Array((W + 1) * (W + 1));
    for (let y = 0; y < W; y++) { let row = 0; const o = (y + 1) * (W + 1), op = y * (W + 1); for (let x = 0; x < W; x++) { row += m[y * W + x]; I[o + x + 1] = I[op + x + 1] + row; } }
    return I;
  };
  const sumBox = (I, x0, y0, x1, y1) => I[(y1 + 1) * (W + 1) + (x1 + 1)] - I[y0 * (W + 1) + (x1 + 1)] - I[(y1 + 1) * (W + 1) + x0] + I[y0 * (W + 1) + x0];
  const K = 2;
  const IL = boxIntegral(land);
  const core = new Uint8Array(H);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const x0 = Math.max(0, x - K), x1 = Math.min(W - 1, x + K), y0 = Math.max(0, y - K), y1 = Math.min(W - 1, y + K);
    if (sumBox(IL, x0, y0, x1, y1) === (x1 - x0 + 1) * (y1 - y0 + 1)) core[y * W + x] = 1;
  }
  const seenC = new Uint8Array(H);
  const stack = new Int32Array(H);
  const comp = new Int32Array(H);
  const keepCore = new Uint8Array(H);
  for (let i = 0; i < H; i++) {
    if (!core[i] || seenC[i]) continue;
    let sp = 0, n = 0, touch = false;
    stack[sp++] = i; seenC[i] = 1;
    while (sp) {
      const p = stack[--sp]; comp[n++] = p;
      const x = p % W, y = (p - x) / W;
      if (x === 0 || x === W - 1 || y === 0 || y === W - 1) touch = true;
      if (x > 0) { const q = p - 1; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
      if (x < W - 1) { const q = p + 1; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
      if (y > 0) { const q = p - W; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
      if (y < W - 1) { const q = p + W; if (core[q] && !seenC[q]) { seenC[q] = 1; stack[sp++] = q; } }
    }
    if (touch || n >= 20000) for (let j = 0; j < n; j++) keepCore[comp[j]] = 1;
  }
  const IK = boxIntegral(keepCore);
  const D = K;
  const solid = new Uint8Array(H);
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    const x0 = Math.max(0, x - D), x1 = Math.min(W - 1, x + D), y0 = Math.max(0, y - D), y1 = Math.min(W - 1, y + D);
    if (sumBox(IK, x0, y0, x1, y1) > 0) solid[y * W + x] = 1;
  }
  const wreg = new Uint8Array(H);
  for (let i = 0; i < H; i++) if (water[i] || (land[i] && !solid[i])) wreg[i] = 1;
  // normalise true water pixels AND isolated non-solid waterborne specks/boats so enhanceGroundV2 regenerates a clean water surface
  const WATER_RGB = [72, 142, 196];
  for (let i = 0; i < H; i++) if (wreg[i]) { const o = i * 3; groundRaw[o] = WATER_RGB[0]; groundRaw[o + 1] = WATER_RGB[1]; groundRaw[o + 2] = WATER_RGB[2]; }
  const seenB = new Uint8Array(H);
  const blobs = [];
  let scrubbed = 0, skippedWater = 0;
  for (let i = 0; i < H; i++) {
    if (!roof[i] || cover[i] || seenB[i]) continue;
    let sp = 0, n = 0, cntW = 0;
    stack[sp++] = i; seenB[i] = 1;
    while (sp) {
      const p = stack[--sp]; comp[n++] = p; if (wreg[p]) cntW++;
      const x = p % W, y = (p - x) / W;
      if (x > 0) { const q = p - 1; if (roof[q] && !cover[q] && !seenB[q]) { seenB[q] = 1; stack[sp++] = q; } }
      if (x < 1023) { const q = p + 1; if (roof[q] && !cover[q] && !seenB[q]) { seenB[q] = 1; stack[sp++] = q; } }
      if (y > 0) { const q = p - 1024; if (roof[q] && !cover[q] && !seenB[q]) { seenB[q] = 1; stack[sp++] = q; } }
      if (y < 1023) { const q = p + 1024; if (roof[q] && !cover[q] && !seenB[q]) { seenB[q] = 1; stack[sp++] = q; } }
    }
    if (cntW >= 0.35 * n) { skippedWater += n; continue; }
    if (n < MIN_BLOB_PX) {
      for (let j = 0; j < n; j++) { const o = comp[j] * 3; groundRaw[o] = EARTH[0]; groundRaw[o + 1] = EARTH[1]; groundRaw[o + 2] = EARTH[2]; }
      scrubbed += n;
      continue;
    }
    let mx = 0, my = 0;
    const votes = new Int32Array(ROOF_TONES.length);
    for (let j = 0; j < n; j++) { const p = comp[j]; mx += p % 1024; my += Math.floor(p / 1024); votes[roofTone[p]]++; }
    mx /= n; my /= n;
    let tone = 0; for (let t = 1; t < votes.length; t++) if (votes[t] > votes[tone]) tone = t;
    let cxx = 0, cyy = 0, cxy = 0;
    for (let j = 0; j < n; j++) { const p = comp[j]; const dx = (p % 1024) + 0.5 - mx, dy = Math.floor(p / 1024) + 0.5 - my; cxx += dx * dx; cyy += dy * dy; cxy += dx * dy; }
    const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ux = Math.cos(ang), uy = Math.sin(ang), vx = -uy, vy = ux;
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    for (let j = 0; j < n; j++) { const p = comp[j]; const dx = (p % 1024) + 0.5 - mx, dy = Math.floor(p / 1024) + 0.5 - my; const uu = dx * ux + dy * uy, vv = dx * vx + dy * vy; if (uu < u0) u0 = uu; if (uu > u1) u1 = uu; if (vv < v0) v0 = vv; if (vv > v1) v1 = vv; }
    const obbW = u1 - u0, obbH = v1 - v0, obbArea = obbW * obbH;
    const minD = Math.min(obbW, obbH), maxD = Math.max(obbW, obbH);
    const fillRatio = n / Math.max(1, obbArea);
    const elongPx = maxD / Math.max(0.5, minD);
    // Reject hollow/sprawling road/rail/path networks, thin strips, and mega-boxes (real large buildings come from Overture).
    if (fillRatio < 0.50 || minD < 6.0 || elongPx > 5.0 || obbArea > 4000 || maxD > 85) {
      // Scrub small non-road roof clutter (e.g. temporary event tents/stands on plazas) to earth.
      if (n < 140 && minD < 6.0) {
        for (let j = 0; j < n; j++) { const o = comp[j] * 3; groundRaw[o] = EARTH[0]; groundRaw[o + 1] = EARTH[1]; groundRaw[o + 2] = EARTH[2]; }
        scrubbed += n;
      }
      continue;
    }
    // Never hallucinate an infill box over green parkland or water.
    let obbTot = 0, obbNonBuilt = 0;
    const step = Math.max(1, Math.min(2, Math.floor(minD / 3)));
    for (let uu = u0 + 0.5; uu < u1; uu += step) {
      for (let vv = v0 + 0.5; vv < v1; vv += step) {
        const sx = Math.floor(mx + uu * ux + vv * vx), sy = Math.floor(my + uu * uy + vv * vy);
        if (sx < 0 || sx >= W || sy < 0 || sy >= W) continue;
        const idx = sy * W + sx;
        obbTot++;
        if (veg[idx] || wreg[idx]) obbNonBuilt++;
      }
    }
    if (obbTot > 0 && obbNonBuilt / obbTot > 0.20) continue;
    const corners = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]].map(([uu, vv]) => [mx + uu * ux + vv * vx, my + uu * uy + vv * vy]);
    const w = obbW * MPP, hh = obbH * MPP;
    const areaM2 = Math.max(4, w * hh);
    const elong = Math.max(w, hh) / Math.max(0.5, Math.min(w, hh));
    const hv = hash2(Math.round(mx * 8), Math.round(my * 8));
    const h = Math.max(4, Math.min(32, pseudoHeight(areaM2, elong, hv)));
    blobs.push({ corners, cx: mx, cy: my, h, tone });
  }
  return { scrubbed, blobs, water: wreg, skippedWater };
}

function paintedTonesForLayer(origRaw, layer, sc) {
  const tones = new Array(layer.length).fill(-1);
  for (let i = 0; i < layer.length; i++) {
    const ft = layer.feature(i); if (ft.type !== 3) continue;
    const rings = ft.loadGeometry().map((ring) => ring.map((p) => [p.x * sc, p.y * sc]));
    if (!rings.length || rings[0].length < 3) continue;
    const outer = rings[0];
    let bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
    for (const [x, y] of outer) { if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
    const inRing = (ring, x, y) => {
      let inside = false;
      for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
        const xi = ring[a][0], yi = ring[a][1], xj = ring[b][0], yj = ring[b][1];
        if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
      }
      return inside;
    };
    const votes = new Int32Array(ROOF_TONES.length);
    const x0 = Math.max(0, Math.ceil(bx0)), x1 = Math.min(1023, Math.floor(bx1));
    const y0 = Math.max(0, Math.ceil(by0)), y1 = Math.min(1023, Math.floor(by1));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x + 0.5, py = y + 0.5;
      if (!inRing(outer, px, py)) continue;
      let hole = false; for (let hI = 1; hI < rings.length; hI++) if (inRing(rings[hI], px, py)) { hole = true; break; }
      if (hole) continue;
      const o = (y * 1024 + x) * 3; const rr = origRaw[o], gg = origRaw[o + 1], bb = origRaw[o + 2];
      let best = -1, bd = 1e9;
      for (let t = 0; t < ROOF_TONES.length; t++) { const p = ROOF_TONES[t]; const dd = Math.abs(rr - p[0]) + Math.abs(gg - p[1]) + Math.abs(bb - p[2]); if (dd < bd) { bd = dd; best = t; } }
      if (bd < ROOF_TOL) votes[best]++;
    }
    let bestT = -1, bestN = 0;
    for (let t = 0; t < votes.length; t++) if (votes[t] > bestN) { bestN = votes[t]; bestT = t; }
    const ringArea = (ring) => { let a = 0; for (let k = 0; k < ring.length; k++) { const p = ring[k], q = ring[(k + 1) % ring.length]; a += p[0] * q[1] - q[0] * p[1]; } return Math.abs(a) / 2; };
    let polyArea = ringArea(outer); for (let hI = 1; hI < rings.length; hI++) polyArea -= ringArea(rings[hI]);
    if (bestT >= 0 && bestN >= 3 && bestN >= 0.12 * polyArea) tones[i] = bestT;
  }
  return tones;
}

// ---------------- main ----------------
const args = parseArgs(process.argv.slice(2));
const CITY = args.city;
const WORK_DIR = path.resolve(args.workDir);
const TOPDOWN = args.view === "topdown";
const VARIANT = TOPDOWN ? "whitebox-topdown" : "whitebox";
const PART_DIR = TOPDOWN ? "whitebox-topdown-parts" : "whitebox-parts";
const SHARDS = args.parts > 1 ? args.parts : 1;
const SHARD = args.parts > 1 ? args.partIndex : 0;
const PART_TAG = SHARDS > 1 ? `-part-${SHARD}of${SHARDS}` : "";
const OUT_KEY = SHARDS > 1
  ? `data/${CITY}-2d/${PART_DIR}/${CITY}-part-${SHARD}of${SHARDS}.pmtiles`
  : `data/${CITY}-2d/${CITY}-${VARIANT}.pmtiles`;
const GAP_HALF = args.gap;
const CLEAN_INFILLS = !args.noInfills;

const s3 = (args.upload || !args.proxyinput) ? makeS3() : null;
if (args.upload && !args.force) {
  const existing = await headObjectSize(s3, OUT_KEY);
  if (existing > 1000) { console.log(`SKIP build: ${OUT_KEY} already exists in R2 (${(existing / 1e6).toFixed(1)} MB)`); process.exit(0); }
}

let proxyPath = args.proxyinput ? path.resolve(args.proxyinput) : null;
if (!proxyPath) {
  proxyPath = await tryDownloadR2(s3, `data/${CITY}-2d/${CITY}-proxyinput.pmtiles`, path.join(WORK_DIR, `${CITY}-proxyinput.pmtiles`));
  if (!proxyPath) { console.log(`NO proxyinput.pmtiles for ${CITY} in R2; nothing to do`); process.exit(0); }
}
const pmProxy = new PMTiles(new FdSource(proxyPath));
const hdr = await pmProxy.getHeader();
console.log(`[${CITY}] proxyinput z${hdr.minZoom}-${hdr.maxZoom} tileType ${hdr.tileType} tiles ${hdr.numAddressedTiles}`);

let satPath = args.satellite ? path.resolve(args.satellite) : null;
if (!satPath && s3) {
  satPath = await tryDownloadR2(s3, `data/${CITY}-2d/${CITY}-satellite.pmtiles`, path.join(WORK_DIR, `${CITY}-satellite.pmtiles`));
}
const pmSat = satPath && fs.existsSync(satPath) ? new PMTiles(new FdSource(satPath)) : null;
const satMaxZ = pmSat ? Math.min(14, (await pmSat.getHeader()).maxZoom) : 14;
if (pmSat) console.log(`[${CITY}] satellite guidance enabled: ${satPath} (satMaxZ=${satMaxZ})`);

// enumerate z14 cells (all 4 z15 children present)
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
let cells = await listZ14Cells(pmProxy, hdr);
if (args.only) { const [ox, oy] = args.only.replace("z14_", "").split("_").map(Number); cells = cells.filter(([x, y]) => x === ox && y === oy); }
if (args.z14box && args.z14box.length === 4) { const [bx0, by0, bx1, by1] = args.z14box; cells = cells.filter(([x, y]) => x >= bx0 && x <= bx1 && y >= by0 && y <= by1); }
if (SHARDS > 1) cells = cells.filter((_, i) => i % SHARDS === SHARD);
if (args.limit > 0) cells = cells.slice(0, args.limit);
if (!cells.length) { console.log(`NO z14 cells for ${CITY}`); process.exit(0); }
console.log(`[${CITY}] rendering ${cells.length} z14 cells${SHARDS > 1 ? ` (part ${SHARD + 1}/${SHARDS})` : ""}`);

// building source
const pmBld = args.localBuildings ? new PMTiles(new FdSource(path.resolve(args.localBuildings))) : new PMTiles(new HttpsSource(args.overtureUrl));
const bldCache = new Map();
const BLD_CACHE_MAX = 48;
async function getBldLayer(tx, ty) {
  const key = tx + "_" + ty;
  if (bldCache.has(key)) { const v = bldCache.get(key); bldCache.delete(key); bldCache.set(key, v); return v; }
  const p = (async () => {
    let data = null;
    try { const res = await pmBld.getZxy(14, tx, ty); data = res && res.data ? Buffer.from(res.data) : null; } catch { data = null; }
    if (!data || !data.length) return null;
    const vt = new VectorTile(new Pbf(data));
    return vt.layers.building || Object.values(vt.layers)[0] || null;
  })();
  bldCache.set(key, p);
  try {
    const v = await p;
    while (bldCache.size > BLD_CACHE_MAX) { const k0 = bldCache.keys().next().value; if (k0 === key) break; bldCache.delete(k0); }
    return v;
  } catch { bldCache.delete(key); return null; }
}

// Optional FLUX.2 Klein photorealistic ground layer (data/<city>-2d/<city>-flux-ground.pmtiles)
let pmFluxGround = null;
if (args.useFluxGround) {
  let fgPath = args.fluxGroundPath ? path.resolve(args.fluxGroundPath) : path.join(WORK_DIR, `${CITY}-flux-ground.pmtiles`);
  if (!args.fluxGroundPath && !fs.existsSync(fgPath)) {
    const fgKey = `data/${CITY}-2d/${CITY}-flux-ground.pmtiles`;
    if (await existsInR2(fgKey)) {
      console.log(`[${CITY}] downloading optional FLUX ground r2:${BUCKET}/${fgKey}...`);
      await downloadR2(fgKey, fgPath);
    }
  }
  if (fs.existsSync(fgPath)) {
    pmFluxGround = new PMTiles(new FdSource(fgPath));
    console.log(`[${CITY}] using FLUX.2 Klein photorealistic ground: ${fgPath}`);
  }
}

async function getCellOriginal(tx, ty) {
  if (pmFluxGround) {
    try {
      const ft = await pmFluxGround.getZxy(14, tx, ty);
      if (ft && ft.data && ft.data.byteLength > 0) {
        const { data } = await sharp(Buffer.from(ft.data)).resize(1024, 1024, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        return data;
      }
    } catch {}
  }
  const tiles = [];
  for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
    let t; try { t = await pmProxy.getZxy(15, tx * 2 + qx, ty * 2 + qy); } catch { t = null; }
    if (!t || !t.data || t.data.byteLength === 0) return null;
    tiles.push(Buffer.from(t.data));
  }
  const out = Buffer.allocUnsafe(1024 * 1024 * 3);
  for (let i = 0; i < 4; i++) {
    const { data, info } = await sharp(tiles[i]).resize(512, 512, { fit: "fill", kernel: "cubic" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const qx = i % 2, qy = Math.floor(i / 2);
    for (let y = 0; y < 512; y++) {
      const src = (y * 512) * 3;
      const dst = ((qy * 512 + y) * 1024 + qx * 512) * 3;
      data.copy(out, dst, src, src + 512 * 3);
    }
  }
  return out;
}

async function renderCover(layer) {
  let coverSvg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1024\" height=\"1024\"><rect width=\"1024\" height=\"1024\" fill=\"#000\"/>";
  if (layer) {
    const sc = 1024 / layer.extent;
    let dd = "";
    for (let i = 0; i < layer.length; i++) {
      const ft = layer.feature(i); if (ft.type !== 3) continue;
      for (const ring of ft.loadGeometry()) { for (let j = 0; j < ring.length; j++) dd += (j === 0 ? "M" : "L") + (ring[j].x * sc).toFixed(1) + "," + (ring[j].y * sc).toFixed(1); dd += "Z"; }
    }
    coverSvg += "<path d=\"" + dd + "\" fill=\"#fff\" fill-rule=\"evenodd\"/>";
  }
  coverSvg += "</svg>";
  return sharp(Buffer.from(coverSvg)).removeAlpha().raw().toBuffer();
}

const cleanCache = new Map();
const CLEAN_CACHE_MAX = 24;
async function getCleanCell(tx, ty) {
  const key = tx + "_" + ty;
  if (cleanCache.has(key)) { const v = cleanCache.get(key); cleanCache.delete(key); cleanCache.set(key, v); return v; }
  const p = (async () => {
    const t0 = tnow();
    const orig = await getCellOriginal(tx, ty);
    if (WB_PROFILE) profAdd("clean.cellOriginal", tnow() - t0);
    if (!orig) return null;
    const t1 = tnow();
    const layer = await getBldLayer(tx, ty);
    if (WB_PROFILE) profAdd("clean.bldLayer", tnow() - t1);
    const t2 = tnow();
    const tones = layer ? paintedTonesForLayer(orig, layer, 1024 / layer.extent) : [];
    if (WB_PROFILE) profAdd("clean.tones", tnow() - t2);
    const raw = Buffer.from(orig);
    let out = { scrubbed: 0, blobs: [], tones };
    if (CLEAN_INFILLS) {
      const t3 = tnow();
      const coverRaw = await renderCover(layer);
      if (WB_PROFILE) profAdd("clean.coverRaster", tnow() - t3);
      const lat = (tileLat(ty, 14) + tileLat(ty + 1, 14)) / 2;
      const t4 = tnow();
      out = { ...cleanCellRgb(raw, coverRaw, footprintM(14, lat) / 1024), tones };
      if (WB_PROFILE) profAdd("clean.cleanCellRgb", tnow() - t4);
    }
    return { raw, ...out };
  })();
  cleanCache.set(key, p);
  try {
    const v = await p;
    while (cleanCache.size > CLEAN_CACHE_MAX) { const k0 = cleanCache.keys().next().value; if (k0 === key) break; cleanCache.delete(k0); }
    return v;
  } catch (e) { cleanCache.delete(key); throw e; }
}

async function renderCell(x14, y14) {
  const lat = (tileLat(y14, 14) + tileLat(y14 + 1, 14)) / 2;
  const footprint = footprintM(14, lat);
  const MPP = footprint / 1024;
  const viewHeight = footprint * CAM.viewHeightFactor;
  const S = 1024 / viewHeight;
  const k = S * MPP;
  const cosT = Math.cos(TH), sinT = Math.sin(TH);
  const SH_AZ = args.sunAz * Math.PI / 180;
  const SH_K = 1 / Math.tan(args.sunEl * Math.PI / 180);
  const SH_DIR = { x: -Math.sin(SH_AZ), y: Math.cos(SH_AZ) };
  const LOOKV2 = TOPDOWN && args.look === "v2";
  const proj = (px, py, h = 0) => {
    if (TOPDOWN) return [px, py];
    const wx = (px - 512) * MPP, wy = -(py - 512) * MPP;
    const sx = 512 + S * (wx * r.x + wy * r.y);
    const sy = 512 - S * (cosT * (wx * f.x + wy * f.y) + sinT * h);
    return [sx, sy];
  };

  const feats = [];
  const cleanedCells = [];
  let totalScrubbed = 0, totalBlobs = 0, totalSkippedOverture = 0;
  const tFeat0 = tnow();
  for (let gy = -1; gy <= 1; gy++) for (let gx = -1; gx <= 1; gx++) {
    const tx = x14 + gx, ty = y14 + gy;
    const clean = await getCleanCell(tx, ty);
    if (clean) {
      cleanedCells.push({ gx, gy, raw: clean.raw });
      totalScrubbed += clean.scrubbed; totalBlobs += clean.blobs.length;
      for (const b of clean.blobs) {
        const rings = [b.corners.map(([cx2, cy2]) => ({ x: cx2 + gx * 1024, y: cy2 + gy * 1024 }))];
        feats.push({ rings, cx: b.cx + gx * 1024, cy: b.cy + gy * 1024, h: b.h, tone: ROOF_PALETTE[b.tone ?? 0], depth: null });
      }
    }
    const bLayer = await getBldLayer(tx, ty);
    if (!bLayer) continue;
    const sc = 1024 / bLayer.extent;
    const ox = gx * 1024, oy = gy * 1024;
    for (let i = 0; i < bLayer.length; i++) {
      const ft = bLayer.feature(i);
      if (ft.type !== 3) continue;
      const geom = ft.loadGeometry();
      if (!geom.length || geom[0].length < 3) continue;
      const rings = geom.map((ring) => ring.map((p) => ({ x: p.x * sc + ox, y: p.y * sc + oy })));
      const outer = rings[0];
      let sx = 0, sy = 0, area2 = 0, bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
      for (let k2 = 0; k2 < outer.length; k2++) {
        const pa = outer[k2], pb = outer[(k2 + 1) % outer.length];
        sx += pa.x; sy += pa.y; area2 += pa.x * pb.y - pb.x * pa.y;
        if (pa.x < bx0) bx0 = pa.x; if (pa.x > bx1) bx1 = pa.x;
        if (pa.y < by0) by0 = pa.y; if (pa.y > by1) by1 = pa.y;
      }
      const cx = sx / outer.length, cy = sy / outer.length;
      const lx = cx - ox, ly = cy - oy;
      if (clean && clean.water) {
        const wm = clean.water;
        const wix = Math.floor(lx), wiy = Math.floor(ly);
        let skipW = wix >= 0 && wix < 1024 && wiy >= 0 && wiy < 1024 && wm[wiy * 1024 + wix] === 1;
        if (!skipW) {
          const bx0c = Math.max(0, Math.floor(bx0 - ox)), bx1c = Math.min(1023, Math.ceil(bx1 - ox));
          const by0c = Math.max(0, Math.floor(by0 - oy)), by1c = Math.min(1023, Math.ceil(by1 - oy));
          if (bx1c >= bx0c && by1c >= by0c) {
            const px0 = Math.max(0, bx0c - 8), px1 = Math.min(1023, bx1c + 8), py0 = Math.max(0, by0c - 8), py1 = Math.min(1023, by1c + 8);
            let anyW = false;
            for (let yy = py0; yy <= py1 && !anyW; yy += 2) for (let xx = px0; xx <= px1; xx += 2) if (wm[yy * 1024 + xx]) { anyW = true; break; }
            if (anyW) {
              let tot = 0, wc = 0;
              for (let yy = by0c; yy <= by1c; yy += 2) for (let xx = bx0c; xx <= bx1c; xx += 2) { tot++; if (wm[yy * 1024 + xx]) wc++; }
              if (tot >= 4 && wc / tot > 0.5) skipW = true;
              if (!skipW) {
                let rTot = 0, rWater = 0;
                const ori = area2 > 0 ? 1 : -1;
                for (let k2 = 0; k2 < outer.length; k2++) {
                  const pa = outer[k2], pb = outer[(k2 + 1) % outer.length];
                  const ax = pa.x - ox, ay = pa.y - oy, bx2 = pb.x - ox, by2 = pb.y - oy;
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
                      rTot++; if (wm[syp * 1024 + sxp]) rWater++;
                    }
                  }
                }
                if (rTot >= 4 && rWater / rTot > 0.52) skipW = true;
              }
            }
          }
        }
        if (skipW) { totalSkippedOverture++; continue; }
      }
      const areaM2 = Math.abs(area2) / 2 * MPP * MPP;
      const bw = bx1 - bx0, bh = by1 - by0;
      const p = ft.properties || {};
      let hgt = null;
      if (p.height != null && Number.isFinite(Number(p.height)) && Number(p.height) > 0) hgt = Number(p.height);
      else if (p.num_floors != null && Number.isFinite(Number(p.num_floors)) && Number(p.num_floors) > 0) hgt = Number(p.num_floors) * 3.2;
      else {
        const elong = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
        hgt = pseudoHeight(areaM2, elong, hash2(Math.round(cx * 8), Math.round(cy * 8)));
      }
      hgt = Math.max(3, Math.min(450, hgt));
      const sampledTone = clean && clean.tones && clean.tones[i] >= 0 ? ROOF_PALETTE[clean.tones[i]] : null;
      const isLarge = Math.min(bw, bh) >= 18 && Math.max(bw, bh) >= 24;
      const pal = isLarge ? ROOF_LARGE : ROOF_SMALL;
      const hvTone = hashInt(x14 * 1024 + cx, y14 * 1024 + cy);
      feats.push({ rings, cx, cy, h: hgt, tone: sampledTone || pal[hvTone % pal.length], depth: null });
    }
  }

  if (WB_PROFILE) profAdd("cell.features", tnow() - tFeat0);
  const kept = [];
  if (TOPDOWN) {
    for (const ft of feats) {
      const L = LOOKV2 ? Math.max(3, Math.min(V2_SHADOW_MAX, (ft.h * SH_K / MPP) * 0.52)) : ft.h * SH_K / MPP;
      const sdir = LOOKV2 ? V2_SHADOW_DIR : SH_DIR;
      const ox = sdir.x * L, oy = sdir.y * L;
      const pts = [];
      for (const ring of ft.rings) for (const pa of ring) pts.push({ x: pa.x, y: pa.y });
      const spts = [];
      for (const ring of ft.rings) for (const pa of ring) { spts.push({ x: pa.x, y: pa.y }); spts.push({ x: pa.x + ox, y: pa.y + oy }); }
      const shadowHull = convexHull(spts);
      const hpx = LOOKV2
        ? Math.max(args.wallMinPx, Math.min(64, ft.h * args.wallPxPerM))
        : Math.max(args.wallMinPx, ft.h * args.wallPxPerM);
      ft.wallPx = hpx;
      ft.roofDx = -(LOOKV2 ? Math.min(args.wallShift, 0.16) : args.wallShift) * hpx;
      ft.roofDy = -hpx;
      ft.seed = hashInt(x14 * 1024 + Math.round(ft.cx * 8), y14 * 1024 + Math.round(ft.cy * 8));
      let bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
      const acc = (pa) => { if (pa.x < bx0) bx0 = pa.x; if (pa.x > bx1) bx1 = pa.x; if (pa.y < by0) by0 = pa.y; if (pa.y > by1) by1 = pa.y; };
      for (const pa of pts) { acc(pa); acc({ x: pa.x + ft.roofDx, y: pa.y + ft.roofDy }); }
      if (args.shadowOpacity > 0) for (const pa of shadowHull) acc(pa);
      const m = GAP_HALF * 2 + 3;
      if (bx1 + m < 0 || bx0 - m > 1024 || by1 + m < 0 || by0 - m > 1024) continue;
      ft.shadowHull = args.shadowOpacity > 0 ? shadowHull : null;
      ft.depth = 0;
      kept.push(ft);
    }
    kept.sort((p, q) => p.h - q.h);
  } else {
    for (const ft of feats) {
      ft.depth = (ft.cx - 512) * MPP * f.x - (ft.cy - 512) * MPP * f.y;
      const top = proj(ft.cx, ft.cy, ft.h), base = proj(ft.cx, ft.cy, 0);
      let bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
      for (const pa of ft.rings[0]) { if (pa.x < bx0) bx0 = pa.x; if (pa.x > bx1) bx1 = pa.x; if (pa.y < by0) by0 = pa.y; if (pa.y > by1) by1 = pa.y; }
      const rad = Math.hypot(bx1 - bx0, by1 - by0) * 0.62;
      if (Math.max(top[0], base[0]) + rad < 0 || Math.min(top[0], base[0]) - rad > 1024 || Math.max(top[1], base[1]) + rad < 0 || Math.min(top[1], base[1]) - rad > 1024) continue;
      kept.push(ft);
    }
    kept.sort((p, q) => p.depth - q.depth);
  }

  const tGround0 = tnow();
  const gsize = 3072;
  const bgBuf = Buffer.alloc(gsize * gsize * 3);
  for (let i = 0; i < gsize * gsize; i++) { bgBuf[i * 3] = BG[0]; bgBuf[i * 3 + 1] = BG[1]; bgBuf[i * 3 + 2] = BG[2]; }
  const comps = cleanedCells.map((c) => ({ input: c.raw, raw: { width: 1024, height: 1024, channels: 3 }, left: (c.gx + 1) * 1024, top: (c.gy + 1) * 1024 }));
  const groundBlockRaw = await sharp(bgBuf, { raw: { width: gsize, height: gsize, channels: 3 } }).composite(comps).removeAlpha().toColourspace("srgb").raw().toBuffer();
  if (WB_PROFILE) profAdd("cell.groundComposite", tnow() - tGround0);
  const tWarp0 = tnow();
  const a = k * r.x, b = -k * cosT * f.x, c = -k * r.y, d = k * cosT * f.y;
  const warped = TOPDOWN
    ? await sharp(groundBlockRaw, { raw: { width: gsize, height: gsize, channels: 3 } }).extract({ left: 1024, top: 1024, width: 1024, height: 1024 }).raw().toBuffer()
    : warpGround(groundBlockRaw, gsize, gsize, a, b, c, d, 1536, 1536, 1024);
  let satRaw = null;
  if (LOOKV2 && TOPDOWN && pmSat) {
    try {
      const dz = Math.max(0, 14 - satMaxZ);
      const sx = x14 >> dz, sy = y14 >> dz;
      const sr = await pmSat.getZxy(satMaxZ, sx, sy);
      if (sr && sr.data && sr.data.byteLength) {
        if (dz === 0) {
          satRaw = await sharp(Buffer.from(sr.data)).removeAlpha().resize(1024, 1024, { kernel: "cubic" }).raw().toBuffer();
        } else {
          const base256 = await sharp(Buffer.from(sr.data)).removeAlpha().resize(256, 256, { fit: "fill" }).raw().toBuffer();
          const sub = 256 >> dz;
          const ox = (x14 & ((1 << dz) - 1)) * sub;
          const oy = (y14 & ((1 << dz) - 1)) * sub;
          satRaw = await sharp(base256, { raw: { width: 256, height: 256, channels: 3 } })
            .extract({ left: ox, top: oy, width: sub, height: sub })
            .resize(1024, 1024, { kernel: "cubic" })
            .raw()
            .toBuffer();
        }
      }
    } catch {}
  }
  const groundFinal = LOOKV2 ? enhanceGroundV2(warped, x14, y14, satRaw) : warped;
  if (WB_PROFILE) profAdd("cell.warpGround", tnow() - tWarp0);
  const tSvg0 = tnow();
  const parts = [];
  const fmt = (v) => (Math.round(v * 10) / 10).toString();
  const toneCache = new Map();
  const toneOf = (bi) => { if (!toneCache.has(bi)) { const col = wallRgb(bi / (WALL_LEVELS - 1) * 0.85 + 0.05); toneCache.set(bi, "rgb(" + col[0] + "," + col[1] + "," + col[2] + ")"); } return toneCache.get(bi); };
  if (LOOKV2) {
    const shOp = args.shadowOpacity;
    const sun2 = V2_SUN;
    const earthCol = "rgb(" + V2_EARTH.join(",") + ")";
    const wallTone = (pal, t, mul) => {
      const lo = pal.shade, hi = pal.lit;
      const c = [0, 1, 2].map((i) => Math.max(0, Math.min(255, Math.round((lo[i] + (hi[i] - lo[i]) * t) * mul))));
      return "rgb(" + c.join(",") + ")";
    };
    const roofStr = (rgb) => "rgb(" + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v)))).join(",") + ")";
    const shadowCol = "rgb(" + V2_SHADOW_RGB.join(",") + ")";
    const inkCol = "rgb(" + V2_INK_RGB.join(",") + ")";
    for (const feat of kept) {
      const seed = feat.seed || 1;
      const rnd = mulberry32(seed);
      const rdx = feat.roofDx, rdy = feat.roofDy;
      // 1) soft warm cast shadow (layered strokes fake a penumbra)
      if (shOp > 0 && feat.shadowHull && feat.shadowHull.length >= 3) {
        let sd = "";
        for (let i = 0; i < feat.shadowHull.length; i++) { const sp = feat.shadowHull[i]; sd += (i === 0 ? "M" : "L") + fmt(sp.x) + "," + fmt(sp.y); }
        sd += "Z";
        const hf = Math.min(1, feat.h / 130);
        const op = shOp * (0.85 + 0.15 * hf);
        parts.push("<path d=\"" + sd + "\" fill=\"" + shadowCol + "\" fill-opacity=\"" + (op * 1.0).toFixed(3) + "\" stroke=\"" + shadowCol + "\" stroke-opacity=\"" + (op * 0.34).toFixed(3) + "\" stroke-width=\"9\" stroke-linejoin=\"round\"/>");
        parts.push("<path d=\"" + sd + "\" fill=\"" + shadowCol + "\" fill-opacity=\"" + (op * 0.50).toFixed(3) + "\" stroke=\"" + shadowCol + "\" stroke-opacity=\"" + (op * 0.30).toFixed(3) + "\" stroke-width=\"4\" stroke-linejoin=\"round\"/>");
      }
      // 2) warm sand gap halo
      let gd = "";
      for (const ring of feat.rings) {
        for (let i = 0; i < ring.length; i++) { const gp = ring[i]; gd += (i === 0 ? "M" : "L") + fmt(gp.x) + "," + fmt(gp.y); }
        gd += "Z";
      }
      if (GAP_HALF > 0) parts.push("<path d=\"" + gd + "\" fill=\"" + earthCol + "\" stroke=\"" + earthCol + "\" stroke-width=\"" + (GAP_HALF * 2) + "\" stroke-linejoin=\"round\"/>");
      else parts.push("<path d=\"" + gd + "\" fill=\"" + earthCol + "\"/>");
      // 3) extruded walls: sun-lit/shaded two-tone, split into a darker base band + lighter upper band
      const isGlass = feat.h > 85 && (seed % 100) < 30;
      const pal = isGlass ? V2_WALL_GLASS : V2_WALL_MASONRY;
      const vx = -rdx, vy = -rdy, vl = Math.hypot(vx, vy) || 1;
      const buckets = new Map();
      for (const ring of feat.rings) {
        let a2 = 0;
        for (let i = 0; i < ring.length; i++) { const pa = ring[i], pb = ring[(i + 1) % ring.length]; a2 += pa.x * pb.y - pb.x * pa.y; }
        const ori = a2 > 0 ? 1 : -1;
        for (let i = 0; i < ring.length; i++) {
          const pa = ring[i], pb = ring[(i + 1) % ring.length];
          const ex = pb.x - pa.x, ey = pb.y - pa.y;
          const el = Math.hypot(ex, ey);
          if (el < 0.05) continue;
          const nx = ori > 0 ? ey / el : -ey / el;
          const ny = ori > 0 ? -ex / el : ex / el;
          if ((nx * vx + ny * vy) / vl <= 0.03) continue;
          const lit = Math.max(0, Math.min(1, 0.30 + 0.70 * (nx * sun2.x + ny * sun2.y)));
          const lvl = Math.max(0, Math.min(5, Math.round(lit * 5)));
          const midA = { x: pa.x + rdx * 0.34, y: pa.y + rdy * 0.34 };
          const midB = { x: pb.x + rdx * 0.34, y: pb.y + rdy * 0.34 };
          const topA = { x: pa.x + rdx, y: pa.y + rdy }, topB = { x: pb.x + rdx, y: pb.y + rdy };
          for (let band = 0; band < 2; band++) {
            const q0 = band === 0 ? pa : midA, q1 = band === 0 ? pb : midB;
            const q2 = band === 0 ? midB : topB, q3 = band === 0 ? midA : topA;
            const quad = "M" + fmt(q0.x) + "," + fmt(q0.y) + "L" + fmt(q1.x) + "," + fmt(q1.y) + "L" + fmt(q2.x) + "," + fmt(q2.y) + "L" + fmt(q3.x) + "," + fmt(q3.y) + "Z";
            const key = (isGlass ? "g" : "m") + lvl + "b" + band;
            if (!buckets.has(key)) buckets.set(key, []);
            buckets.get(key).push(quad);
          }
        }
      }
      for (const [key, segs] of buckets) {
        const isG = key[0] === "g";
        const lvl = Number(key[1]), band = Number(key[3]);
        const mul = band === 0 ? 0.85 : 1.0;
        const col = wallTone(isG ? V2_WALL_GLASS : V2_WALL_MASONRY, lvl / 5, mul);
        parts.push("<path d=\"" + segs.join("") + "\" fill=\"" + col + "\" stroke=\"" + col + "\" stroke-width=\"0.5\" stroke-linejoin=\"round\"/>");
      }
      // thin sunlit rim along the roof/wall seam + contact line at the base
      let rimD = "", baseD = "";
      for (const ring of feat.rings) {
        let a2r = 0;
        for (let i = 0; i < ring.length; i++) { const pa = ring[i], pb = ring[(i + 1) % ring.length]; a2r += pa.x * pb.y - pb.x * pa.y; }
        const oriR = a2r > 0 ? 1 : -1;
        for (let i = 0; i < ring.length; i++) {
          const pa = ring[i], pb = ring[(i + 1) % ring.length];
          const ex = pb.x - pa.x, ey = pb.y - pa.y, el = Math.hypot(ex, ey);
          if (el < 0.1) continue;
          const nx = oriR > 0 ? ey / el : -ey / el, ny = oriR > 0 ? -ex / el : ex / el;
          if ((nx * vx + ny * vy) / vl <= 0.03) continue;
          rimD += "M" + fmt(pa.x + rdx) + "," + fmt(pa.y + rdy) + "L" + fmt(pb.x + rdx) + "," + fmt(pb.y + rdy);
          baseD += "M" + fmt(pa.x) + "," + fmt(pa.y) + "L" + fmt(pb.x) + "," + fmt(pb.y);
        }
      }
      if (rimD) parts.push("<path d=\"" + rimD + "\" fill=\"none\" stroke=\"rgb(244,234,208)\" stroke-opacity=\"0.42\" stroke-width=\"0.9\" stroke-linejoin=\"round\"/>");
      if (baseD) parts.push("<path d=\"" + baseD + "\" fill=\"none\" stroke=\"" + inkCol + "\" stroke-opacity=\"0.35\" stroke-width=\"0.9\" stroke-linejoin=\"round\"/>");
      // 4) roof: warm tone, parapet stroke, thin warm ink outline
      const rcx = feat.cx + rdx, rcy = feat.cy + rdy;
      let bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
      for (const ring of feat.rings) for (const pa of ring) { const x = pa.x + rdx, y = pa.y + rdy; if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y; }
      const rw = Math.max(0, bx1 - bx0), rh = Math.max(0, by1 - by0);
      const areaPx = rw * rh;
      const roofBase = roofV2Color(feat.tone || "#d65c3a", rnd, areaPx >= 2500);
      const rstr = roofStr(roofBase);
      const roofDark = roofStr(roofBase.map((v) => v * 0.66));
      const roofLight = roofStr(roofBase.map((v) => v * 1.12 + 10));
      let dd = "";
      for (const ring of feat.rings) {
        for (let i = 0; i < ring.length; i++) { const p = ring[i]; dd += (i === 0 ? "M" : "L") + fmt(p.x + rdx) + "," + fmt(p.y + rdy); }
        dd += "Z";
      }
      parts.push("<path d=\"" + dd + "\" fill=\"" + rstr + "\" fill-rule=\"evenodd\" stroke=\"" + roofDark + "\" stroke-width=\"1.3\" stroke-linejoin=\"round\"/>");
      parts.push("<path d=\"" + dd + "\" fill=\"none\" fill-rule=\"evenodd\" stroke=\"" + inkCol + "\" stroke-opacity=\"0.42\" stroke-width=\"0.6\" stroke-linejoin=\"round\"/>");
      // 5) roof details
      if (areaPx >= 80) {
        if (feat.h < 45 && Math.max(rw, rh) >= 10) {
          const horiz = rw >= rh;
          const hl = (horiz ? rw : rh) * 0.30;
          const sx0 = rcx - (horiz ? hl : 0), sy0 = rcy - (horiz ? 0 : hl), sx1 = rcx + (horiz ? hl : 0), sy1 = rcy + (horiz ? 0 : hl);
          parts.push("<path d=\"M" + fmt(sx0) + "," + fmt(sy0) + "L" + fmt(sx1) + "," + fmt(sy1) + "\" stroke=\"" + roofDark + "\" stroke-opacity=\"0.45\" stroke-width=\"1.1\"/>");
        }
        // Scaled skylight/roof-bay strips for large footprints (train sheds, ministries, halls)
        if (areaPx >= 2500) {
          const horiz = rw >= rh;
          const nBays = Math.min(5, Math.max(2, Math.floor(Math.min(rw, rh) / 28)));
          for (let b = 1; b <= nBays; b++) {
            const frac = b / (nBays + 1);
            const ux = horiz ? rcx : bx0 + rw * frac;
            const uy = horiz ? by0 + rh * frac : rcy;
            if (!pointInRings(feat.rings, ux - rdx, uy - rdy)) continue;
            const span = (horiz ? rw : rh) * 0.52;
            const bw = horiz ? span : Math.max(3.5, Math.min(8, rw * 0.08));
            const bh = horiz ? Math.max(3.5, Math.min(8, rh * 0.08)) : span;
            if (pointInRings(feat.rings, ux - bw * 0.45 - rdx, uy - bh * 0.45 - rdy) &&
                pointInRings(feat.rings, ux + bw * 0.45 - rdx, uy + bh * 0.45 - rdy)) {
              parts.push("<rect x=\"" + fmt(ux - bw / 2) + "\" y=\"" + fmt(uy - bh / 2) + "\" width=\"" + fmt(bw) + "\" height=\"" + fmt(bh) + "\" fill=\"" + roofLight + "\" fill-opacity=\"0.42\" stroke=\"" + roofDark + "\" stroke-opacity=\"0.45\" stroke-width=\"0.7\"/>");
            }
          }
        }
        const nUnits = areaPx > 700 ? 3 : areaPx > 260 ? 2 : 1;
        for (let u = 0; u < nUnits; u++) {
          let ux = 0, uy = 0, ok = false;
          for (let t = 0; t < 5 && !ok; t++) {
            ux = rcx + (rnd() - 0.5) * rw * 0.58;
            uy = rcy + (rnd() - 0.5) * rh * 0.58;
            ok = pointInRings(feat.rings, ux - rdx, uy - rdy);
          }
          if (!ok) continue;
          const small = Math.min(rw, rh);
          const uw = Math.max(1.8, Math.min(5, small * (0.18 + rnd() * 0.16)));
          const uh = Math.max(1.8, Math.min(5, small * (0.18 + rnd() * 0.16)));
          parts.push("<rect x=\"" + fmt(ux - uw / 2 + 0.9) + "\" y=\"" + fmt(uy - uh / 2 + 0.9) + "\" width=\"" + fmt(uw) + "\" height=\"" + fmt(uh) + "\" fill=\"" + inkCol + "\" fill-opacity=\"0.20\"/>");
          const fill = rnd() < 0.45 ? roofLight : roofDark;
          parts.push("<rect x=\"" + fmt(ux - uw / 2) + "\" y=\"" + fmt(uy - uh / 2) + "\" width=\"" + fmt(uw) + "\" height=\"" + fmt(uh) + "\" fill=\"" + fill + "\" stroke=\"" + inkCol + "\" stroke-opacity=\"0.35\" stroke-width=\"0.5\"/>");
        }
      }
      // 6) tiered setback / penthouse + spire on tall towers
      if (feat.h >= 70 && areaPx >= 120) {
        const fac = feat.h >= 150 ? 0.50 : 0.60;
        const mkInset = (dx, dy) => {
          let d2 = "";
          for (const ring of feat.rings) {
            for (let i = 0; i < ring.length; i++) {
              const px = feat.cx + (ring[i].x - feat.cx) * fac + rdx + dx;
              const py = feat.cy + (ring[i].y - feat.cy) * fac + rdy + dy;
              d2 += (i === 0 ? "M" : "L") + fmt(px) + "," + fmt(py);
            }
            d2 += "Z";
          }
          return d2;
        };
        const wallCol = wallTone(pal, 0.55, 1.0);
        parts.push("<path d=\"" + mkInset(1.4, 3.0) + "\" fill=\"" + wallCol + "\" fill-rule=\"evenodd\" stroke=\"" + wallCol + "\" stroke-width=\"0.5\"/>");
        parts.push("<path d=\"" + mkInset(0, 0) + "\" fill=\"" + rstr + "\" fill-rule=\"evenodd\" stroke=\"" + roofDark + "\" stroke-width=\"1.1\"/>");
        if (feat.h >= 150) {
          const spLen = 7 + rnd() * 7;
          parts.push("<path d=\"M" + fmt(rcx + 1.0) + "," + fmt(rcy) + "L" + fmt(rcx - 1.4) + "," + fmt(rcy - spLen * 0.9) + "\" stroke=\"" + roofDark + "\" stroke-width=\"1.3\"/>");
          parts.push("<path d=\"M" + fmt(rcx) + "," + fmt(rcy) + "L" + fmt(rcx - 2.2) + "," + fmt(rcy - spLen) + "\" stroke=\"" + roofLight + "\" stroke-width=\"1.5\"/>");
        }
      } else if (feat.h >= 25 && feat.h < 95 && areaPx >= 60 && rnd() < 0.22) {
        // water tank
        let ux = rcx, uy = rcy, ok = false;
        for (let t = 0; t < 4 && !ok; t++) { ux = rcx + (rnd() - 0.5) * rw * 0.4; uy = rcy + (rnd() - 0.5) * rh * 0.4; ok = pointInRings(feat.rings, ux - rdx, uy - rdy); }
        if (ok) {
          parts.push("<circle cx=\"" + fmt(ux) + "\" cy=\"" + fmt(uy) + "\" r=\"1.7\" fill=\"#7c6b58\" stroke=\"" + inkCol + "\" stroke-opacity=\"0.35\" stroke-width=\"0.45\"/>");
          parts.push("<circle cx=\"" + fmt(ux - 0.4) + "\" cy=\"" + fmt(uy - 0.4) + "\" r=\"0.7\" fill=\"#a3927c\"/>");
        }
      }
    }
  } else if (TOPDOWN) {
    const shOp = args.shadowOpacity;
    const sunH = { x: Math.sin(SH_AZ), y: -Math.cos(SH_AZ) };
    for (const feat of kept) {
      if (shOp > 0 && feat.shadowHull && feat.shadowHull.length >= 3) {
        let sd = "";
        for (let i = 0; i < feat.shadowHull.length; i++) { const sp = feat.shadowHull[i]; sd += (i === 0 ? "M" : "L") + fmt(sp.x) + "," + fmt(sp.y); }
        sd += "Z";
        parts.push("<path d=\"" + sd + "\" fill=\"#000000\" fill-opacity=\"" + shOp + "\"/>");
      }
      // ground base + gap halo around the footprint (creates space between adjacent buildings)
      let gd = "";
      for (const ring of feat.rings) {
        for (let i = 0; i < ring.length; i++) { const gp = ring[i]; gd += (i === 0 ? "M" : "L") + fmt(gp.x) + "," + fmt(gp.y); }
        gd += "Z";
      }
      if (GAP_HALF > 0) parts.push("<path d=\"" + gd + "\" fill=\"" + GAP_COLOR + "\" stroke=\"" + GAP_COLOR + "\" stroke-width=\"" + (GAP_HALF * 2) + "\" stroke-linejoin=\"round\"/>");
      else parts.push("<path d=\"" + gd + "\" fill=\"" + GAP_COLOR + "\"/>");
      // extruded walls on the edges facing the viewer (roof is shifted by roofDx/roofDy)
      const rdx = feat.roofDx, rdy = feat.roofDy;
      const vx = -rdx, vy = -rdy, vl = Math.hypot(vx, vy) || 1;
      const wallBuckets = new Map();
      for (const ring of feat.rings) {
        let a2 = 0;
        for (let i = 0; i < ring.length; i++) { const pa = ring[i], pb = ring[(i + 1) % ring.length]; a2 += pa.x * pb.y - pb.x * pa.y; }
        const ori = a2 > 0 ? 1 : -1;
        for (let i = 0; i < ring.length; i++) {
          const pa = ring[i], pb = ring[(i + 1) % ring.length];
          const ex = pb.x - pa.x, ey = pb.y - pa.y;
          const el = Math.hypot(ex, ey);
          if (el < 0.05) continue;
          const nx = ori > 0 ? ey / el : -ey / el;
          const ny = ori > 0 ? -ex / el : ex / el;
          if ((nx * vx + ny * vy) / vl <= 0.05) continue;
          const lit = Math.max(0, Math.min(1, 0.5 + 0.5 * (nx * sunH.x + ny * sunH.y)));
          const bi = Math.max(0, Math.min(WALL_LEVELS - 1, Math.round((lit * 0.85 + 0.05) * (WALL_LEVELS - 1))));
          const quad = "M" + fmt(pa.x) + "," + fmt(pa.y) + "L" + fmt(pb.x) + "," + fmt(pb.y) + "L" + fmt(pb.x + rdx) + "," + fmt(pb.y + rdy) + "L" + fmt(pa.x + rdx) + "," + fmt(pa.y + rdy) + "Z";
          if (!wallBuckets.has(bi)) wallBuckets.set(bi, []);
          wallBuckets.get(bi).push(quad);
        }
      }
      for (const [bi, segs] of wallBuckets) {
        const col = wallRgbTop(bi / (WALL_LEVELS - 1) * 0.85 + 0.05);
        const tone = "rgb(" + col[0] + "," + col[1] + "," + col[2] + ")";
        parts.push("<path d=\"" + segs.join("") + "\" fill=\"" + tone + "\" stroke=\"" + tone + "\" stroke-width=\"0.6\" stroke-linejoin=\"round\"/>");
      }
      // roof (shifted toward the viewer)
      let dd = "";
      for (const ring of feat.rings) {
        for (let i = 0; i < ring.length; i++) { const p = ring[i]; dd += (i === 0 ? "M" : "L") + fmt(p.x + rdx) + "," + fmt(p.y + rdy); }
        dd += "Z";
      }
      parts.push("<path d=\"" + dd + "\" fill=\"" + (feat.tone || ROOF_SMALL[0]) + "\" fill-rule=\"evenodd\" stroke=\"" + INK + "\" stroke-opacity=\"0.6\" stroke-width=\"0.8\" stroke-linejoin=\"round\"/>");
    }
  } else for (const feat of kept) {
    const h = feat.h;
    if (GAP_HALF > 0) {
      let hd = "";
      for (const ring of feat.rings) {
        for (let i = 0; i < ring.length; i++) { const gp = proj(ring[i].x, ring[i].y, 0); hd += (i === 0 ? "M" : "L") + fmt(gp[0]) + "," + fmt(gp[1]); }
        hd += "Z";
      }
      parts.push("<path d=\"" + hd + "\" fill=\"none\" stroke=\"" + GAP_COLOR + "\" stroke-width=\"" + (GAP_HALF * 2) + "\" stroke-linejoin=\"round\"/>");
    }
    const buckets = new Map();
    for (const ring of feat.rings) {
      let a2 = 0;
      for (let i = 0; i < ring.length; i++) { const pa = ring[i], pb = ring[(i + 1) % ring.length]; a2 += pa.x * pb.y - pb.x * pa.y; }
      const ori = a2 > 0 ? 1 : -1;
      for (let i = 0; i < ring.length; i++) {
        const pa = ring[i], pb = ring[(i + 1) % ring.length];
        const ex = pb.x - pa.x, ey = pb.y - pa.y;
        const el = Math.hypot(ex, ey);
        if (el < 0.05) continue;
        const nx = ori > 0 ? ey / el : -ey / el;
        const ny = ori > 0 ? -ex / el : ex / el;
        const nwx = nx, nwy = -ny;
        if (nwx * camDir.x + nwy * camDir.y <= 0.01) continue;
        const lit = Math.max(0, Math.min(1, 0.5 + 0.5 * (nwx * LIGHT.x + nwy * LIGHT.y)));
        const bi = Math.max(0, Math.min(WALL_LEVELS - 1, Math.round((lit * 0.85 + 0.05) * (WALL_LEVELS - 1))));
        const p0 = proj(pa.x, pa.y, 0), p1 = proj(pb.x, pb.y, 0), p2 = proj(pb.x, pb.y, h), p3 = proj(pa.x, pa.y, h);
        const seg = "M" + fmt(p0[0]) + "," + fmt(p0[1]) + "L" + fmt(p1[0]) + "," + fmt(p1[1]) + "L" + fmt(p2[0]) + "," + fmt(p2[1]) + "L" + fmt(p3[0]) + "," + fmt(p3[1]) + "Z";
        if (!buckets.has(bi)) buckets.set(bi, []);
        buckets.get(bi).push(seg);
      }
    }
    for (const [bi, segs] of buckets) {
      const tone = toneOf(bi);
      parts.push("<path d=\"" + segs.join("") + "\" fill=\"" + tone + "\" stroke=\"" + tone + "\" stroke-width=\"0.5\" stroke-linejoin=\"round\"/>");
    }
    let dd = "";
    for (const ring of feat.rings) {
      for (let i = 0; i < ring.length; i++) { const sp = proj(ring[i].x, ring[i].y, h); dd += (i === 0 ? "M" : "L") + fmt(sp[0]) + "," + fmt(sp[1]); }
      dd += "Z";
    }
    parts.push("<path d=\"" + dd + "\" fill=\"" + (feat.tone || ROOF_SMALL[0]) + "\" fill-rule=\"evenodd\" stroke=\"" + INK + "\" stroke-opacity=\"0.6\" stroke-width=\"0.8\" stroke-linejoin=\"round\"/>");
  }
  const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1024\" height=\"1024\">" + parts.join("") + "</svg>";
  if (WB_PROFILE) profAdd("cell.svgBuild", tnow() - tSvg0);
  const tRast0 = tnow();
  const raw1024 = await sharp(groundFinal, { raw: { width: 1024, height: 1024, channels: 3 } }).composite([{ input: Buffer.from(svg) }]).removeAlpha().raw().toBuffer();
  if (LOOKV2) gradeV2(raw1024, x14, y14);
  if (WB_PROFILE) profAdd("cell.svgRasterize", tnow() - tRast0);
  return { raw1024, kept: kept.length, blobs: totalBlobs, scrubbed: totalScrubbed, svgBytes: svg.length };
}

// ---- render all cells into the spool, encode 4 z15 WebP tiles per cell
const spool = new PmtilesSpoolWriter(path.join(WORK_DIR, `${CITY}-${VARIANT}${PART_TAG}.spool.bin`));
let cursor = 0, doneN = 0;
const t0 = Date.now();
async function worker() {
  while (cursor < cells.length) {
    const [x14, y14] = cells[cursor++];
    const res = await renderCell(x14, y14);
    const tEnc0 = tnow();
    for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
      const buf = await sharp(res.raw1024, { raw: { width: 1024, height: 1024, channels: 3 } })
        .extract({ left: qx * 512, top: qy * 512, width: 512, height: 512 })
        .webp({ quality: args.quality, effort: 2 }).toBuffer();
      spool.add(15, x14 * 2 + qx, y14 * 2 + qy, buf);
    }
    if (WB_PROFILE) profAdd("cell.webpEncode4", tnow() - tEnc0);
    doneN++;
    if (doneN % 25 === 0 || doneN === cells.length) {
      console.log(`[${CITY}] ${doneN}/${cells.length} z14 cells (${spool.entries.length} tiles, ${(spool.spoolOffset / 1e6).toFixed(0)} MB, ${((Date.now() - t0) / 1000).toFixed(0)}s)`);
    }
  }
}
await Promise.all(Array.from({ length: Math.min(args.concurrency, cells.length) }, () => worker()));

let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
for (const t of spool.entries) {
  const [, x, y] = tileIdToZxy(t.tileId);
  if (x < minX) minX = x; if (x > maxX) maxX = x;
  if (y < minY) minY = y; if (y > maxY) maxY = y;
}
const n15 = 1 << 15;
const bounds = [
  (minX / n15) * 360 - 180,
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * (maxY + 1)) / n15))) * 180) / Math.PI,
  ((maxX + 1) / n15) * 360 - 180,
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * minY) / n15))) * 180) / Math.PI,
];
const center = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
const wbVersion = makeWhiteboxVersion();
const outPath = path.join(WORK_DIR, `${CITY}-${VARIANT}${PART_TAG}.pmtiles`);
const res = spool.finalize(outPath, {
  tileType: 4, minZoom: 15, maxZoom: 15, bounds, center, centerZoom: 15,
  metadata: {
    name: `${CITY}-${VARIANT}${PART_TAG}`, format: "webp", type: "baselayer", minzoom: "15", maxzoom: "15",
    version: TOPDOWN ? (args.look === "v2" ? WHITEBOX_SCHEMA_VERSION : "whitebox-topdown-v1") : "whitebox-v1",
    ...(TOPDOWN ? { whitebox_version: wbVersion } : {}),
    view: TOPDOWN ? "topdown" : "oblique",
    ...(TOPDOWN ? { look: args.look } : {}),
    description: TOPDOWN
      ? `Top-down 2.5D whitebox z15 (512x512) tiles with extruded walls and cast shadows (look=${args.look}, sunEl=${args.sunEl}, opacity=${args.shadowOpacity}, wallPxPerM=${args.wallPxPerM}, wallMinPx=${args.wallMinPx}) built from ${CITY}-proxyinput + Overture buildings (${OVERTURE_RELEASE})`
      : `Axonometric iso3d whitebox z15 (512x512) tiles built from ${CITY}-proxyinput + Overture buildings (${OVERTURE_RELEASE})`,
    source: `data/${CITY}-2d/${CITY}-proxyinput.pmtiles`,
  },
});
console.log(`WROTE ${outPath}: ${(fs.statSync(outPath).size / 1e6).toFixed(1)} MB, ${res.numTiles} tiles (${res.uniqueTiles} unique), ${res.numLeaves} leaves, root ${res.rootBytes} B`);

// quick self-verify: reopen archive, read header + a few tiles
{
  const pmOut = new PMTiles(new FdSource(outPath));
  const h2 = await pmOut.getHeader();
  if (Number(h2.numAddressedTiles) !== spool.entries.length) throw new Error("tile count mismatch " + h2.numAddressedTiles + " vs " + spool.entries.length);
  const sample = cells[Math.floor(cells.length / 2)];
  const st = await pmOut.getZxy(15, sample[0] * 2, sample[1] * 2);
  if (!st || !st.data || st.data.byteLength < 100) throw new Error("sample tile unreadable");
  console.log(`VERIFIED ${CITY}-${VARIANT}${PART_TAG}.pmtiles: ${h2.numAddressedTiles} tiles, sample ${(st.data.byteLength / 1024).toFixed(0)} KB`);
}

if (args.upload) {
  if (TOPDOWN && SHARDS === 1) {
    const prevSz = await headObjectSize(s3, OUT_KEY);
    if (prevSz > 1000) {
      const prevKey = `backups/pmtiles/prev/${CITY}-whitebox-topdown.pmtiles`;
      try {
        await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${OUT_KEY}`, Key: prevKey }));
        console.log(`SNAPSHOT PREV WHITEBOX: ${BUCKET}/${OUT_KEY} -> ${BUCKET}/${prevKey}`);
      } catch (e) { console.log(`WARN prev whitebox snapshot failed: ${e.name || e.message}`); }
    }
  }
  const uploadMeta = (TOPDOWN && SHARDS === 1) ? { "whitebox-version": wbVersion, "whitebox-schema": WHITEBOX_SCHEMA_VERSION } : undefined;
  await uploadFileR2(s3, outPath, OUT_KEY, "application/vnd.pmtiles", uploadMeta);
  if (TOPDOWN && SHARDS === 1 && args.rebuildStyles) {
    const updater = path.join(SCRIPT_DIR, "update-style-pmtiles.mjs");
    console.log(`[${CITY}] running incremental style updater for existing linked styles...`);
    execFileSync(process.execPath, [updater, "--all", "--slug", CITY, "--parts", String(args.styleParts), "--seed", String(args.styleSeed), "--quality", String(args.styleQuality)], { stdio: "inherit" });
  }
}
if (WB_PROFILE) { console.log("PROFILE (ms sum across " + doneN + " cells):", Object.entries(PROF).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + "=" + (v / 1000).toFixed(1) + "s").join(" ")); }
console.log(`DONE ${CITY}${PART_TAG}: ${doneN} z14 cells in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
