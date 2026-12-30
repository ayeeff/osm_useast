#!/usr/bin/env node
// scripts/build-ground-pmtiles.mjs
// Stage 1 (ZERO paid APIs): Builds `data/<slug>-2d/<slug>-ground.pmtiles` (z14 1024x1024 WebP, q=78 e=2 + SHA-256 dedup)
// for every city that has `whitebox-topdown.pmtiles` in R2 `globe`:
//   - Reads `data/<slug>-2d/<slug>-proxyinput.pmtiles`
//   - Masks out 100% of neutral urban blocks + Overture `building`/`building_part` polygons to pure white `#ffffff`
//   - Preserves ONLY dark roads/rail, blue rivers/lakes, and green parks/forests as clean conditioning input for Stage 2 FLUX Klein.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { PMTiles } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import Pbf from "pbf";
import { S3Client, GetObjectCommand, HeadObjectCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { PmtilesSpoolWriter } from "./lib/pmtiles_v3_spool_writer.mjs";
import { FdSource, indexPmtiles } from "./lib/whitebox_diff.mjs";

sharp.concurrency(2);

const BUCKET = process.env.R2_BUCKET || "globe";
const OVERTURE_BLD_URL = "https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/2026-12-16.0/buildings.pmtiles";
const GROUND_SCHEMA = "ground-white-masked-v4";

function parseArgs(argv) {
  const a = {
    slugs: [], quality: 78, effort: 2,
    concurrency: Math.max(2, Math.floor(os.cpus().length / 2)),
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--slug" || k === "--slugs") {
      a.slugs.push(...String(v).split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
      i++;
    } else if (k === "--quality") { a.quality = Math.max(40, Math.min(95, Number(v) || 78)); i++; }
    else if (k === "--effort") { a.effort = Math.max(0, Math.min(6, Number(v) || 2)); i++; }
    else if (k === "--concurrency") { a.concurrency = Math.max(1, Number(v) || 2); i++; }
    else if (k === "--force") a.force = true;
  }
  if (!a.slugs.length) throw new Error("Usage: node scripts/build-ground-pmtiles.mjs --slugs <city1,city2> [--force]");
  return a;
}

const g = (...ks) => ks.map(k => process.env[k]).find(Boolean)?.trim() || "";
function makeS3() {
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY");
  if (!id || !ak || !sk) throw new Error("Missing R2 credentials");
  return new S3Client({
    region: "auto",
    endpoint: `https://${id}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId: ak, secretAccessKey: sk },
  });
}

async function headOrNull(s3, key) {
  try { return await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); } catch { return null; }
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

async function getBuildingPaths(pmBld, x14, y14) {
  let bRes = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { bRes = await pmBld.getZxy(14, x14, y14); break; } catch {
      if (attempt === 3) return [];
      await new Promise(r => setTimeout(r, 500 * attempt));
    }
  }
  if (!bRes?.data) return [];
  const vt = new VectorTile(new Pbf(Buffer.from(bRes.data)));
  const paths = [];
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
      paths.push(geom.map(r => polyD(r.map(pt => ({ x: pt.x * sc, y: pt.y * sc })))).join(""));
    }
  }
  return paths;
}

async function buildOneCity(s3, pmBld, slug, A) {
  const wbKey = `data/${slug}-2d/${slug}-whitebox-topdown.pmtiles`;
  const proxyKey = `data/${slug}-2d/${slug}-proxyinput.pmtiles`;
  const destKey = `data/${slug}-2d/${slug}-ground.pmtiles`;

  const wbHead = await headOrNull(s3, wbKey);
  if (!wbHead) { console.log(`[ground] ${slug}: skip (no whitebox-topdown.pmtiles)`); return { status: "no_wb" }; }

  const existing = await headOrNull(s3, destKey);
  if (!A.force && existing?.Metadata?.["ground-schema"] === GROUND_SCHEMA) {
    console.log(`[ground] ${slug}: skip (already ${GROUND_SCHEMA}, ${(Number(existing.ContentLength || 0) / 1e6).toFixed(1)} MB)`);
    return { status: "skipped" };
  }

  const proxyHead = await headOrNull(s3, proxyKey);
  if (!proxyHead) { console.log(`[ground] ${slug}: skip (no proxyinput.pmtiles)`); return { status: "no_proxy" }; }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `ground-${slug}-`));
  const proxyPath = path.join(tmpDir, "proxyinput.pmtiles");
  const outPath = path.join(tmpDir, `${slug}-ground.pmtiles`);
  const t0 = Date.now();
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: proxyKey }));
    await pipeline(r.Body, fs.createWriteStream(proxyPath));

    const idx = await indexPmtiles(proxyPath);
    const srcH = idx.header;
    const cells = idx.cells;
    const proxySrc = new FdSource(proxyPath);
    const pmProxy = new PMTiles(proxySrc);
    const spool = new PmtilesSpoolWriter(path.join(tmpDir, "ground.spool"));

    let cursor = 0, done = 0;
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

        // Classify pixels: 0 = neutral/white, 1 = green park/forest, 2 = blue water, 3 = dark road/rail
        const cls = new Uint8Array(1024 * 1024);
        for (let p = 0; p < 1024 * 1024; p++) {
          const o = p * 3;
          const r = proxyRaw[o], g2 = proxyRaw[o + 1], b = proxyRaw[o + 2];
          const isGreen = g2 > r + 8 && g2 > b + 6;
          const isWater = b > r + 24 && b > g2 - 6 && b > 90;
          const luma = (r + g2 + b) / 3;
          const isRoad = !isGreen && !isWater && luma < 92;
          if (isGreen) cls[p] = 1;
          else if (isWater) cls[p] = 2;
          else if (isRoad) cls[p] = 3;
          else { proxyRaw[o] = 255; proxyRaw[o + 1] = 255; proxyRaw[o + 2] = 255; }
        }
        // Dilate road pixels (radius=2) into neutral/white pixels ONLY (preserving exact park & water edges)
        // and darken to crisp charcoal (#2a2d30) so roads stay bold even when downscaled for 2x2 FLUX supertiles
        const R = 2;
        const dilated = new Uint8Array(1024 * 1024);
        for (let y = 0; y < 1024; y++) {
          const y0 = Math.max(0, y - R), y1 = Math.min(1023, y + R);
          for (let x = 0; x < 1024; x++) {
            if (cls[y * 1024 + x] !== 3) continue;
            const x0 = Math.max(0, x - R), x1 = Math.min(1023, x + R);
            for (let yy = y0; yy <= y1; yy++) {
              const row = yy * 1024;
              for (let xx = x0; xx <= x1; xx++) {
                if (Math.abs(xx - x) + Math.abs(yy - y) <= R + 1) dilated[row + xx] = 1;
              }
            }
          }
        }
        for (let p = 0; p < 1024 * 1024; p++) {
          if (dilated[p] && (cls[p] === 0 || cls[p] === 3)) {
            const o = p * 3;
            proxyRaw[o] = 42; proxyRaw[o + 1] = 45; proxyRaw[o + 2] = 48;
          }
        }

        const bldPaths = await getBuildingPaths(pmBld, x14, y14);
        let img = sharp(proxyRaw, { raw: { width: 1024, height: 1024, channels: 3 } });
        if (bldPaths.length) {
          // Chunk mask paths so librsvg never hits its XML element limit on ultra-dense cities
          const CHUNK = 3000;
          const comps = [];
          for (let c = 0; c < bldPaths.length; c += CHUNK) {
            const d = bldPaths.slice(c, c + CHUNK).join("");
            comps.push({
              input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" shape-rendering="crispEdges"><path d="${d}" fill="#ffffff" fill-opacity="1" stroke="#ffffff" stroke-opacity="1" stroke-width="1.5" stroke-linejoin="miter" fill-rule="evenodd"/></svg>`),
            });
          }
          img = img.composite(comps);
        }
        const webp = await img.webp({ quality: A.quality, effort: A.effort }).toBuffer();
        rendered[i] = { x14, y14, webp };
        done++;
      }
    }));
    proxySrc.close();

    for (const rec of rendered) if (rec) spool.add(14, rec.x14, rec.y14, rec.webp);
    const res = spool.finalize(outPath, {
      tileType: 4, minZoom: 14, maxZoom: 14,
      bounds: [srcH.minLon, srcH.minLat, srcH.maxLon, srcH.maxLat],
      center: [srcH.centerLon, srcH.centerLat], centerZoom: 14,
      metadata: {
        name: `${slug}-ground`, format: "webp", type: "baselayer",
        minzoom: "14", maxzoom: "14", ground_schema: GROUND_SCHEMA,
        description: `White-masked ground-only z14 (1024x1024) conditioning tiles for ${slug} (Overture buildings & urban blocks whited out to #ffffff; roads, water, parks preserved)`,
      },
    });

    // Self-verify archive before upload
    const vSrc = new FdSource(outPath);
    const vPm = new PMTiles(vSrc);
    const vh = await vPm.getHeader();
    const step = Math.max(1, Math.floor(cells.length / 8));
    for (let i = 0; i < cells.length; i += step) {
      const [cx, cy] = cells[i];
      const got = await vPm.getZxy(14, cx, cy);
      if (!got || !got.data || got.data.byteLength < 32) { vSrc.close(); throw new Error(`verify failed on 14/${cx}/${cy}`); }
    }
    vSrc.close();

    if (existing) {
      const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${destKey}`, Key: `backups/pmtiles/${ymd}/${slug}-ground.pmtiles` }));
    }
    const up = new Upload({
      client: s3,
      params: {
        Bucket: BUCKET, Key: destKey, Body: fs.createReadStream(outPath),
        ContentType: "application/vnd.pmtiles", CacheControl: "public, max-age=86400",
        Metadata: { "ground-schema": GROUND_SCHEMA, "z14-cells": String(res.numTiles) },
      },
      partSize: 16 * 1024 * 1024, queueSize: 4,
    });
    await up.done();
    const mb = (fs.statSync(outPath).size / 1e6).toFixed(1);
    console.log(`[ground] ${slug}: ${mb} MB | ${vh.numAddressedTiles} z14 cells (${res.uniqueTiles} unique) | ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return { status: "done", cells: res.numTiles, bytes: fs.statSync(outPath).size };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const A = parseArgs(process.argv.slice(2));
  const s3 = makeS3();
  const pmBld = new PMTiles(new HttpsSource(OVERTURE_BLD_URL));
  let done = 0, skipped = 0, totalCells = 0;
  for (const slug of A.slugs) {
    const r = await buildOneCity(s3, pmBld, slug, A);
    if (r.status === "done") { done++; totalCells += r.cells; }
    else skipped++;
  }
  console.log(`[ground] SUMMARY: done=${done} skipped=${skipped} total_z14_cells=${totalCells}`);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
