#!/usr/bin/env node
// scripts/build-flux-ground-pmtiles.mjs
// Builds `data/<slug>-2d/<slug>-flux-ground.pmtiles` (z14 1024x1024 WebP tiles, q=74 e=2 + SHA-256 dedup):
//   - Masks out ALL Overture buildings (dilated warm-slate #78756f ground pads so zero buildings are visible)
//   - Renders ONLY photorealistic water, forest/parks, and flat urban land via FLUX.2 Klein 4B (imageschedule2 account)
//   - Enforces strict Overture `base.pmtiles` water polygon + proxy water lock (zero hallucinated ponds or dropped rivers)
//   - Feeds build_whitebox_pmtiles.mjs (--use-flux-ground) and all 5 downstream styles automatically.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { PMTiles, tileIdToZxy } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import Pbf from "pbf";
import { S3Client, GetObjectCommand, HeadObjectCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { PmtilesSpoolWriter } from "./lib/pmtiles_v3_spool_writer.mjs";
import { FdSource, indexPmtiles } from "./lib/whitebox_diff.mjs";

sharp.concurrency(2);

const BUCKET = process.env.R2_BUCKET || "globe";
const OVERTURE_BLD_URL = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/2026-12-16.0/buildings.pmtiles";
const OVERTURE_BASE_URL = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/2026-12-16.0/base.pmtiles";
const DEFAULT_AI_ACCOUNT = "7890a61c85556347873cab7406eecbf7";
const DEFAULT_MODEL = "@cf/black-forest-labs/flux-2-klein-4b";

const GROUND_PROMPT =
  "Strict top-down 90-degree nadir orthographic aerial photograph matching input_image_0 geometry pixel-for-pixel. " +
  "Render ONLY photorealistic natural landscape and flat urban ground: lush dense green forest canopy and sunlit park lawns, " +
  "realistic sparkling river and lake water with subtle ripples, dark charcoal asphalt roads, footpaths, and flat empty muted grey-slate concrete pads where grey lots appear. " +
  "CRITICAL: ZERO buildings, ZERO houses, ZERO roofs, ZERO skyscrapers, ZERO walls, ZERO 3D structures, ZERO new ponds anywhere in the image. " +
  "Every grey lot must remain a completely flat empty dark-grey ground surface. Preserve exact river shorelines, roads, and park boundaries from input_image_0.";

function loadEnvIfExists(p) {
  if (!fs.existsSync(p)) return;
  for (const l of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "").trim();
  }
}
loadEnvIfExists("D:/github/imageschedule2/.env");
loadEnvIfExists("D:/github/geo/site/.env");

function parseArgs(argv) {
  const a = {
    slug: "", cells: [], limit: 0, part: 0, parts: 1, concurrency: 4,
    quality: 74, effort: 2, seed: 1001, model: DEFAULT_MODEL,
    outLocal: "", skipUpload: false, force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--slug" || k === "--city") { a.slug = String(v).toLowerCase(); i++; }
    else if (k === "--cells") { a.cells = String(v).split(",").map(s => s.trim()).filter(Boolean).map(s => s.split("/").map(Number)); i++; }
    else if (k === "--limit") { a.limit = Math.max(0, Number(v) || 0); i++; }
    else if (k === "--part") { a.part = Number(v) || 0; i++; }
    else if (k === "--parts") { a.parts = Math.max(1, Number(v) || 1); i++; }
    else if (k === "--concurrency") { a.concurrency = Math.max(1, Number(v) || 4); i++; }
    else if (k === "--quality") { a.quality = Math.max(40, Math.min(95, Number(v) || 74)); i++; }
    else if (k === "--effort") { a.effort = Math.max(0, Math.min(6, Number(v) || 2)); i++; }
    else if (k === "--seed") { a.seed = Number(v) || 1001; i++; }
    else if (k === "--model") { a.model = String(v); i++; }
    else if (k === "--out-local") { a.outLocal = String(v); i++; }
    else if (k === "--skip-upload") a.skipUpload = true;
    else if (k === "--force") a.force = true;
  }
  if (!a.slug) throw new Error("Usage: node scripts/build-flux-ground-pmtiles.mjs --slug <city> [--cells x/y,...] [--limit N] [--skip-upload]");
  return a;
}

const g = (...ks) => ks.map(k => process.env[k]).find(Boolean)?.trim() || "";
function makeS3() {
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY");
  if (!id || !ak || !sk) throw new Error("Missing R2 credentials");
  return new S3Client({ region: "auto", endpoint: `https://${id}.r2.cloudflarestorage.com`, forcePathStyle: true, credentials: { accessKeyId: ak, secretAccessKey: sk } });
}

class R2Source {
  constructor(s3, bucket, key) { this.s3 = s3; this.bucket = bucket; this.key = key; }
  getKey() { return `r2://${this.bucket}/${this.key}`; }
  async getBytes(offset, length) {
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: this.key, Range: `bytes=${offset}-${offset + length - 1}` }));
    const arr = await r.Body.transformToByteArray();
    return { data: arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength) };
  }
  close() {}
}

class HttpsSource {
  constructor(url) { this.url = url; }
  getKey() { return this.url; }
  getBytes(offset, length) {
    return new Promise((resolve, reject) => {
      https.get(this.url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } }, (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => { const b = Buffer.concat(chunks); resolve({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }); });
        res.on("error", reject);
      }).on("error", reject);
    });
  }
}

const polyD = (pts) => "M" + pts.map(p => (Math.round(p.x * 10) / 10) + "," + (Math.round(p.y * 10) / 10)).join("L") + "Z";

async function callFluxKlein(aiAccountId, aiToken, model, condBuf, seed) {
  const form = new FormData();
  form.append("prompt", GROUND_PROMPT);
  form.append("input_image_0", new Blob([condBuf], { type: "image/jpeg" }), "input_0.jpg");
  form.append("width", "1024");
  form.append("height", "1024");
  form.append("steps", "4");
  form.append("guidance", "3.5");
  form.append("seed", String(seed));

  const url = `https://api.cloudflare.com/client/v4/accounts/${aiAccountId}/ai/run/${model}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const resp = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${aiToken}` }, body: form });
    if (resp.ok) {
      const ct = resp.headers.get("content-type") || "";
      if (!ct.includes("application/json")) return Buffer.from(await resp.arrayBuffer());
      const j = await resp.json();
      const b64 = j?.result?.image ?? j?.result?.images?.[0] ?? j?.image;
      if (!b64) throw new Error("Empty image in FLUX JSON response");
      return Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ""), "base64");
    }
    const txt = await resp.text();
    if (attempt === 3 || (resp.status < 500 && resp.status !== 429)) {
      throw new Error(`FLUX HTTP ${resp.status}: ${txt.slice(0, 240)}`);
    }
    await new Promise(r => setTimeout(r, 1500 * attempt));
  }
}

async function buildOvertureMasks(pmBld, pmBase, x14, y14) {
  const [bRes, wRes] = await Promise.all([
    pmBld.getZxy(14, x14, y14).catch(() => null),
    pmBase.getZxy(14, x14, y14).catch(() => null),
  ]);

  const bldPaths = [];
  if (bRes?.data) {
    const vt = new VectorTile(new Pbf(Buffer.from(bRes.data)));
    for (const lname of ["building", "building_part"]) {
      const layer = vt.layers[lname];
      if (!layer) continue;
      const sc = 1024 / layer.extent;
      for (let i = 0; i < layer.length; i++) {
        const ft = layer.feature(i);
        if (ft.type !== 3) continue;
        const p = ft.properties || {};
        if (p.is_underground === true || p.is_underground === "true") continue;
        const geom = ft.loadGeometry();
        if (!geom.length || geom[0].length < 3) continue;
        bldPaths.push(geom.map(r => polyD(r.map(pt => ({ x: pt.x * sc, y: pt.y * sc })))).join(""));
      }
    }
  }

  // Verified Overture water polygon mask (1024x1024 single-channel uint8: >128 = verified water)
  let waterMaskBuf = null;
  if (wRes?.data) {
    const vtW = new VectorTile(new Pbf(Buffer.from(wRes.data)));
    const wLayer = vtW.layers.water;
    if (wLayer && wLayer.length > 0) {
      const sc = 1024 / wLayer.extent;
      const wPaths = [];
      for (let i = 0; i < wLayer.length; i++) {
        const ft = wLayer.feature(i);
        if (ft.type !== 3) continue;
        const geom = ft.loadGeometry();
        if (!geom.length || geom[0].length < 3) continue;
        wPaths.push(geom.map(r => polyD(r.map(pt => ({ x: pt.x * sc, y: pt.y * sc })))).join(""));
      }
      if (wPaths.length) {
        const wSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="#000"/><path d="${wPaths.join("")}" fill="#fff" fill-rule="evenodd"/></svg>`;
        waterMaskBuf = await sharp(Buffer.from(wSvg)).greyscale().raw().toBuffer();
      }
    }
  }
  return { bldPaths, waterMaskBuf };
}

async function main() {
  const A = parseArgs(process.argv.slice(2));
  const aiToken = g("workers_ai", "CF_AI_TOKEN", "WORKERS_AI_TOKEN");
  const aiAccount = g("CF_AI_ACCOUNT_ID", "WORKERS_AI_ACCOUNT_ID") || DEFAULT_AI_ACCOUNT;
  if (!aiToken) throw new Error("Missing workers_ai / CF_AI_TOKEN for FLUX.2 Klein");

  const s3 = makeS3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `flux-ground-${A.slug}-`));
  const proxyPath = path.join(tmpDir, "proxyinput.pmtiles");
  const proxyKey = `data/${A.slug}-2d/${A.slug}-proxyinput.pmtiles`;

  let proxySrc, pmProxy, srcH, cells;
  if (A.cells.length) {
    // Subset mode: read directly via R2 Range requests (instant, skips full 400MB download!)
    proxySrc = new R2Source(s3, BUCKET, proxyKey);
    pmProxy = new PMTiles(proxySrc);
    srcH = await pmProxy.getHeader();
    cells = A.cells;
  } else {
    console.log(`[flux-ground] downloading r2:${BUCKET}/${proxyKey}...`);
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: proxyKey }));
    await pipeline(r.Body, fs.createWriteStream(proxyPath));
    const idx = await indexPmtiles(proxyPath);
    srcH = idx.header;
    cells = idx.cells;
    proxySrc = new FdSource(proxyPath);
    pmProxy = new PMTiles(proxySrc);
  }
  if (A.parts > 1) cells = cells.filter((_, i) => i % A.parts === A.part);
  if (A.limit > 0) cells = cells.slice(0, A.limit);
  console.log(`[flux-ground] ${A.slug}: ${cells.length} z14 cells (model=${A.model}, q=${A.quality}, e=${A.effort})`);

  const pmBld = new PMTiles(new HttpsSource(OVERTURE_BLD_URL));
  const pmBase = new PMTiles(new HttpsSource(OVERTURE_BASE_URL));

  const outPath = A.outLocal ? path.resolve(A.outLocal) : path.join(tmpDir, `${A.slug}-flux-ground.pmtiles`);
  const spool = new PmtilesSpoolWriter(path.join(tmpDir, "flux-ground.spool"));

  let cursor = 0, done = 0;
  const tStart = Date.now();
  const rendered = new Array(cells.length);

  await Promise.all(Array.from({ length: Math.min(A.concurrency, Math.max(1, cells.length)) }, async () => {
    while (cursor < cells.length) {
      const i = cursor++;
      const [x14, y14] = cells[i];
      const proxyRaw = Buffer.alloc(1024 * 1024 * 3);
      let haveAny = false;
      for (let qy = 0; qy < 2; qy++) for (let qx = 0; qx < 2; qx++) {
        const t = await pmProxy.getZxy(15, x14 * 2 + qx, y14 * 2 + qy);
        if (!t?.data) continue;
        haveAny = true;
        const { data } = await sharp(Buffer.from(t.data)).resize(512, 512, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        for (let yy = 0; yy < 512; yy++) data.copy(proxyRaw, ((qy * 512 + yy) * 1024 + qx * 512) * 3, yy * 512 * 3, (yy + 1) * 512 * 3);
      }
      if (!haveAny) continue;

      const { bldPaths, waterMaskBuf } = await buildOvertureMasks(pmBld, pmBase, x14, y14);

      // Tweak 1: Darker warm-slate (#78756f) building footprint masks so roads stay rich dark asphalt
      let condBuf;
      if (bldPaths.length) {
        const maskSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><path d="${bldPaths.join("")}" fill="#78756f" stroke="#78756f" stroke-width="3.5" stroke-linejoin="round" fill-rule="evenodd"/></svg>`;
        condBuf = await sharp(proxyRaw, { raw: { width: 1024, height: 1024, channels: 3 } })
          .composite([{ input: Buffer.from(maskSvg) }])
          .jpeg({ quality: 92 }).toBuffer();
      } else {
        condBuf = await sharp(proxyRaw, { raw: { width: 1024, height: 1024, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
      }

      const fluxBuf = await callFluxKlein(aiAccount, aiToken, A.model, condBuf, A.seed + x14 * 31 + y14);
      const { data: fluxRaw } = await sharp(fluxBuf).resize(1024, 1024, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });

      // Tweak 2: Strict Overture water polygon + proxy water lock (eliminates hallucinated ponds on interchanges/shadows)
      let fixedPx = 0;
      for (let p = 0; p < 1024 * 1024; p++) {
        const o = p * 3;
        const pr = proxyRaw[o], pg = proxyRaw[o + 1], pb = proxyRaw[o + 2];
        const proxyWater = pb > pr + 26 && pb > pg - 4 && pb > 95;
        const overtureWater = waterMaskBuf ? waterMaskBuf[p] > 128 : false;
        const verifiedWater = overtureWater || proxyWater;

        const gr = fluxRaw[o], gg = fluxRaw[o + 1], gb = fluxRaw[o + 2];
        const genWater = (gb > gr + 16 && gb > gg - 6 && gb > 65) || (gb > gr + 10 && gg > gr + 10 && gb > 85 && gr < 95);

        if (verifiedWater && !genWater) {
          // Restores dropped rivers/lakes
          fluxRaw[o] = Math.round(pr * 0.78 + gr * 0.22);
          fluxRaw[o + 1] = Math.round(pg * 0.78 + gg * 0.22);
          fluxRaw[o + 2] = Math.round(pb * 0.78 + gb * 0.22);
          fixedPx++;
        } else if (!verifiedWater && genWater) {
          // Scrubs hallucinated pond/water on land/interchanges -> clean dark asphalt/ground
          fluxRaw[o] = pr; fluxRaw[o + 1] = pg; fluxRaw[o + 2] = pb;
          fixedPx++;
        }
      }

      const webp = await sharp(fluxRaw, { raw: { width: 1024, height: 1024, channels: 3 } })
        .webp({ quality: A.quality, effort: A.effort }).toBuffer();
      rendered[i] = { x14, y14, webp, fixedPx };
      done++;
      if (done % 5 === 0 || done === cells.length) {
        console.log(`[flux-ground] ${done}/${cells.length} (z14/${x14}/${y14}, waterLock=${((fixedPx / 1048576) * 100).toFixed(2)}%, ${((Date.now() - tStart) / 1000).toFixed(0)}s)`);
      }
    }
  }));

  proxySrc.close();
  for (const rec of rendered) if (rec) spool.add(14, rec.x14, rec.y14, rec.webp);

  const res = spool.finalize(outPath, {
    tileType: 4, minZoom: 14, maxZoom: 14,
    bounds: [srcH.minLon, srcH.minLat, srcH.maxLon, srcH.maxLat],
    center: [srcH.centerLon, srcH.centerLat], centerZoom: 14,
    metadata: {
      name: `${A.slug}-flux-ground`, format: "webp", type: "baselayer",
      minzoom: "14", maxzoom: "14", model: A.model,
      description: `Building-masked FLUX.2 Klein photorealistic ground (water, forest, land only; zero buildings) with strict Overture water-polygon lock for ${A.slug}`,
    },
  });
  console.log(`[flux-ground] wrote ${outPath} (${(fs.statSync(outPath).size / 1e6).toFixed(2)} MB, ${res.numTiles} tiles, ${res.uniqueTiles} unique)`);

  if (!A.skipUpload) {
    const destKey = `data/${A.slug}-2d/${A.slug}-flux-ground.pmtiles`;
    try {
      await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: destKey }));
      const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${destKey}`, Key: `backups/pmtiles/${ymd}/${A.slug}-flux-ground.pmtiles` }));
    } catch {}
    const up = new Upload({
      client: s3,
      params: { Bucket: BUCKET, Key: destKey, Body: fs.createReadStream(outPath), ContentType: "application/vnd.pmtiles", CacheControl: "public, max-age=86400", Metadata: { "ground-model": A.model } },
      partSize: 16 * 1024 * 1024, queueSize: 4,
    });
    await up.done();
    console.log(`[flux-ground] uploaded -> r2:${BUCKET}/${destKey}`);
  }
  if (!A.outLocal) fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
