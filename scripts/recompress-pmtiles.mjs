#!/usr/bin/env node
// scripts/recompress-pmtiles.mjs
// Fast Option A recompress + SHA-256 tile deduplication for existing R2 globe PMTiles.
// Transcodes tiles in-place without re-rasterizing Overture buildings:
//   - whitebox-topdown: 512px WebP q=70 effort=2 + SHA-256 dedup (~25-30% smaller)
//   - styled (isometric/sinosphere/rainforest/magical/cyberpunk): 384px WebP q=74 effort=2 + dedup (~60% smaller)
// Preserves all R2 custom version metadata, creates mandatory pre-patch R2 backup before overwrite,
// and skips archives that already carry the matching `recompress-profile` metadata or did not shrink.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { PMTiles } from "pmtiles";
import { S3Client, GetObjectCommand, HeadObjectCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { PmtilesSpoolWriter } from "./lib/pmtiles_v3_spool_writer.mjs";
import { FdSource, indexPmtiles } from "./lib/whitebox_diff.mjs";

sharp.concurrency(2);

const BUCKET = process.env.R2_BUCKET || "globe";
const ALL_TARGETS = ["whitebox", "isometric", "sinosphere", "rainforest", "magical", "cyberpunk"];

function parseArgs(argv) {
  const a = {
    slugs: [],
    targets: ALL_TARGETS,
    wbQuality: 70,
    styleQuality: 74,
    styleTileSize: 384,
    effort: 2,
    concurrency: Math.max(2, Math.floor(os.cpus().length / 2)),
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--slug" || k === "--slugs") {
      a.slugs.push(...String(v).split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
      i++;
    } else if (k === "--targets") {
      a.targets = String(v).split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
      i++;
    } else if (k === "--wb-quality") { a.wbQuality = Math.max(40, Math.min(95, Number(v) || 70)); i++; }
    else if (k === "--style-quality") { a.styleQuality = Math.max(40, Math.min(95, Number(v) || 74)); i++; }
    else if (k === "--style-tile-size") { a.styleTileSize = Math.max(256, Math.min(512, Number(v) || 384)); i++; }
    else if (k === "--effort") { a.effort = Math.max(0, Math.min(6, Number(v) || 2)); i++; }
    else if (k === "--concurrency") { a.concurrency = Math.max(1, Number(v) || Math.max(2, Math.floor(os.cpus().length / 2))); i++; }
    else if (k === "--force") a.force = true;
  }
  if (!a.slugs.length) throw new Error("Usage: node scripts/recompress-pmtiles.mjs --slugs <city1,city2> [--targets whitebox,isometric,...]");
  return a;
}

function makeS3() {
  const g = (...ks) => { for (const k of ks) if (process.env[k]) return process.env[k].trim(); return ""; };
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

async function headOrNull(s3, key) {
  try { return await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); } catch { return null; }
}

async function downloadR2(s3, key, destPath) {
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  await pipeline(r.Body, fs.createWriteStream(destPath));
  return fs.statSync(destPath).size;
}

async function uploadR2(s3, key, filePath, metadata) {
  const up = new Upload({
    client: s3,
    params: {
      Bucket: BUCKET,
      Key: key,
      Body: fs.createReadStream(filePath),
      ContentType: "application/vnd.pmtiles",
      CacheControl: "public, max-age=86400",
      Metadata: metadata,
    },
    partSize: 16 * 1024 * 1024,
    queueSize: 4,
  });
  await up.done();
}

async function recompressOne(s3, slug, target, A) {
  const isWb = target === "whitebox";
  const fileName = isWb ? `${slug}-whitebox-topdown.pmtiles` : `${slug}-${target}.pmtiles`;
  const key = `data/${slug}-2d/${fileName}`;
  const profile = isWb
    ? `wb-512-q${A.wbQuality}-e${A.effort}-dedup`
    : `st-${A.styleTileSize}-q${A.styleQuality}-e${A.effort}-dedup`;

  const head = await headOrNull(s3, key);
  if (!head) return { status: "missing", key };
  const prevMeta = head.Metadata || {};
  if (!A.force && prevMeta["recompress-profile"] === profile) {
    return { status: "skipped", key, reason: `already ${profile}`, bytes: Number(head.ContentLength || 0) };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `recomp-${slug}-${target}-`));
  const inPath = path.join(tmpDir, "in.pmtiles");
  const outPath = path.join(tmpDir, "out.pmtiles");
  const t0 = Date.now();
  try {
    const origBytes = await downloadR2(s3, key, inPath);
    const idx = await indexPmtiles(inPath);
    const h = idx.header;
    const srcMetaSrc = new FdSource(inPath);
    let jsonMeta = {};
    try { jsonMeta = (await new PMTiles(srcMetaSrc).getMetadata()) || {}; } catch {}
    srcMetaSrc.close();

    const tiles = [...idx.z15Map.values(), ...idx.otherTiles];
    if (!tiles.length) return { status: "skipped", key, reason: "0 tiles" };

    const fd = fs.openSync(inPath, "r");
    const spool = new PmtilesSpoolWriter(path.join(tmpDir, "recomp.spool"));
    const results = new Array(tiles.length);
    let cursor = 0;

    try {
      await Promise.all(Array.from({ length: Math.min(A.concurrency, tiles.length) }, async () => {
        while (cursor < tiles.length) {
          const i = cursor++;
          const t = tiles[i];
          const buf = Buffer.alloc(t.length);
          fs.readSync(fd, buf, 0, t.length, t.offset);
          let img = sharp(buf);
          if (!isWb && A.styleTileSize < 512) {
            img = img.resize(A.styleTileSize, A.styleTileSize, { fit: "fill", withoutEnlargement: true });
          }
          const out = await img.webp({ quality: isWb ? A.wbQuality : A.styleQuality, effort: A.effort }).toBuffer();
          results[i] = { z: t.z, x: t.x, y: t.y, out };
        }
      }));
    } finally {
      fs.closeSync(fd);
    }

    for (const r of results) spool.add(r.z, r.x, r.y, r.out);
    let minZ = 99, maxZ = 0;
    for (const t of tiles) { if (t.z < minZ) minZ = t.z; if (t.z > maxZ) maxZ = t.z; }
    const res = spool.finalize(outPath, {
      tileType: 4,
      minZoom: minZ,
      maxZoom: maxZ,
      bounds: [h.minLon, h.minLat, h.maxLon, h.maxLat],
      center: [h.centerLon, h.centerLat],
      centerZoom: h.centerZoom || maxZ,
      metadata: { ...jsonMeta, minzoom: String(minZ), maxzoom: String(maxZ), recompress_profile: profile },
    });

    const newBytes = fs.statSync(outPath).size;
    // Self-verify output archive before touching R2
    const vSrc = new FdSource(outPath);
    const vPm = new PMTiles(vSrc);
    const vh = await vPm.getHeader();
    const step = Math.max(1, Math.floor(tiles.length / 10));
    for (let i = 0; i < tiles.length; i += step) {
      const t = tiles[i];
      const got = await vPm.getZxy(t.z, t.x, t.y);
      if (!got || !got.data || got.data.byteLength < 32) {
        vSrc.close();
        throw new Error(`verify failed on ${t.z}/${t.x}/${t.y}`);
      }
    }
    vSrc.close();

    if (!A.force && newBytes >= origBytes * 0.98) {
      console.log(`[recompress] ${fileName}: no savings (${(origBytes / 1e6).toFixed(1)} -> ${(newBytes / 1e6).toFixed(1)} MB), keeping original`);
      return { status: "no_savings", key, origBytes, newBytes };
    }

    // Mandatory pre-patch backup before overwriting live R2 target
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const backupKey = `backups/pmtiles/${ymd}/${fileName}`;
    await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${key}`, Key: backupKey }));

    const nextMeta = { ...prevMeta, "recompress-profile": profile };
    await uploadR2(s3, key, outPath, nextMeta);

    const pct = ((1 - newBytes / origBytes) * 100).toFixed(1);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[recompress] ${fileName}: ${(origBytes / 1e6).toFixed(1)} -> ${(newBytes / 1e6).toFixed(1)} MB (-${pct}%) | ${vh.numAddressedTiles} tiles (${res.uniqueTiles} unique) | ${elapsed}s`);
    return { status: "done", key, origBytes, newBytes };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const A = parseArgs(process.argv.slice(2));
  const s3 = makeS3();
  let totalOrig = 0, totalNew = 0, done = 0, skipped = 0;
  for (const slug of A.slugs) {
    for (const target of A.targets) {
      const r = await recompressOne(s3, slug, target, A);
      if (r.status === "done") { done++; totalOrig += r.origBytes; totalNew += r.newBytes; }
      else if (r.status === "skipped" || r.status === "no_savings") skipped++;
    }
  }
  const savedMb = ((totalOrig - totalNew) / 1e6).toFixed(1);
  console.log(`[recompress] SUMMARY: done=${done} skipped=${skipped} | ${(totalOrig / 1e6).toFixed(1)} -> ${(totalNew / 1e6).toFixed(1)} MB (saved ${savedMb} MB)`);
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
