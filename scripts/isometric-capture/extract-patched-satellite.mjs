#!/usr/bin/env node
// scripts/isometric-capture/extract-patched-satellite.mjs
//
// Pull the per-cell 1024x1024 patched satellite JPEGs out of a local
// <city>-satellite-patched-v6.pmtiles for the cells named by a capture plan.
//
// These are the AI conditioning images: the same bytes the FLUX renderer would
// fetch from R2, named the way the renderer's jobs file expects them, so the
// capture artifact can be handed to a render job directly.
//
//   <city>-z<z>-<x>-<y>-satellite-ref.jpg
//
// Usage:
//   node extract-patched-satellite.mjs --city newyork --plan plan.json \
//        --pmtiles work/satellite/newyork-satellite-patched-v6.pmtiles \
//        --out satellite-patched
//
// The archive may hold the z14 cell or its z15 children; both are tried and
// the first present wins, because the patcher preserves the source archive's
// tile type and zoom range.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const sharp = require("sharp");
const { PMTiles } = require("pmtiles");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const CITY = (arg("city", "") || "").trim().toLowerCase();
const PLAN = path.resolve(arg("plan", "plan.json"));
const PMTILES_ARG = arg("pmtiles", "");
const OUT = path.resolve(arg("out", "satellite-patched"));
const WANT = (arg("levels", "14,15") || "14,15").split(",").map((s) => Number(s.trim())).filter(Boolean);
const BUCKET = (process.env.R2_BUCKET || "globe").trim();

if (!CITY) { console.error("--city is required"); process.exit(2); }
if (!fs.existsSync(PLAN)) { console.error("--plan not found: " + PLAN); process.exit(2); }

// The patched archive is fetched from R2 unless a local copy is supplied.
// A local copy is what the patcher leaves behind (--local-out) when it has
// just produced the archive; otherwise the object already in R2 is the source.
let PMTILES = PMTILES_ARG ? path.resolve(PMTILES_ARG) : "";
if (PMTILES && !fs.existsSync(PMTILES)) {
  console.error("--pmtiles not found: " + PMTILES);
  process.exit(2);
}

class FileSource {
  constructor(file) { this.file = file; this.fd = fs.openSync(file, "r"); }
  getKey() { return this.file; }
  async getBytes(offset, length) {
    const b = Buffer.allocUnsafe(length);
    const n = fs.readSync(this.fd, b, 0, length, offset);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) };
  }
  close() { try { fs.closeSync(this.fd); } catch {} }
}

async function writeJpeg1024(rawBytes, outPath) {
  const buf = Buffer.from(rawBytes);
  const meta = await sharp(buf).metadata();
  if (meta.width === 1024 && meta.height === 1024 && meta.format === "jpeg") {
    fs.writeFileSync(outPath, buf);
    return;
  }
  await sharp(buf)
    .resize(1024, 1024, { fit: "fill", kernel: sharp.kernel.lanczos3 })
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toFile(outPath);
}

const plan = JSON.parse(fs.readFileSync(PLAN, "utf8"));

if (!PMTILES) {
  const accountId = (process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID || "").trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY || "").trim();
  if (!accountId || !accessKeyId || !secretAccessKey) {
    console.error("No --pmtiles given and no R2 credentials to fetch it with.");
    process.exit(2);
  }
  const { S3Client, GetObjectCommand } = await import("@aws-sdk/client-s3");
  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  const key = `data/${CITY}-2d/${CITY}-satellite-patched-v6.pmtiles`;
  console.log(`[extract] fetching ${key} from ${BUCKET}`);
  let res;
  try {
    res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  } catch (err) {
    console.error(`[extract] R2 fetch failed for ${key}: ${err?.name || err?.message || err}`);
    process.exit(3);
  }
  const buf = Buffer.from(await res.Body.transformToByteArray());
  PMTILES = path.join(path.dirname(OUT), `${CITY}-satellite-patched-v6.pmtiles`);
  fs.mkdirSync(path.dirname(PMTILES), { recursive: true });
  fs.writeFileSync(PMTILES, buf);
  console.log(`[extract] downloaded ${(buf.length / 1048576).toFixed(1)} MB -> ${PMTILES}`);
}

const src = new FileSource(PMTILES);
const pm = new PMTiles(src);

// the cells this plan covers, at the levels the archive is likely to hold
const cells = [];
const seen = new Set();
for (const t of plan.tasks || []) {
  for (const o of t.outputs || []) {
    if (!WANT.includes(o.z)) continue;
    const key = `${o.z}/${o.x}/${o.y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cells.push({ z: o.z, x: o.x, y: o.y });
  }
}
cells.sort((a, b) => a.z - b.z || a.y - b.y || a.x - b.x);

fs.mkdirSync(OUT, { recursive: true });
let written = 0;
const missing = [];
for (const c of cells) {
  let tile = null;
  try { tile = await pm.getZxy(c.z, c.x, c.y); } catch { tile = null; }
  if (!tile || !tile.data) {
    // fall back to the z14 parent: the patched archive may only carry z14
    if (c.z !== 14) {
      try { tile = await pm.getZxy(14, c.x >> (c.z - 14), c.y >> (c.z - 14)); } catch { tile = null; }
    }
  }
  if (!tile || !tile.data) { missing.push(`${c.z}/${c.x}/${c.y}`); continue; }
  const name = `${CITY}-z${c.z}-${c.x}-${c.y}-satellite-ref.jpg`;
  await writeJpeg1024(tile.data, path.join(OUT, name));
  written++;
}
src.close();

const manifest = {
  extractedAt: new Date().toISOString(),
  city: CITY,
  source: PMTILES,
  plan: PLAN,
  cells: cells.length,
  written,
  missing: missing.length,
  missingSample: missing.slice(0, 20),
};
fs.writeFileSync(path.join(OUT, "extract-manifest.json"), JSON.stringify(manifest, null, 1));
console.log(`[extract] ${CITY}: wrote ${written}/${cells.length} conditioning JPEGs to ${OUT}` + (missing.length ? ` (${missing.length} absent from the archive)` : ""));
if (!written) process.exit(3);
