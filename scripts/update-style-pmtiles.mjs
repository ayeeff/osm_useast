#!/usr/bin/env node
// scripts/update-style-pmtiles.mjs
// Incremental style PMTiles updater linked to whitebox-topdown rebuilds:
//   - Only updates styles that ALREADY exist in R2 for <slug> (first-time builds use build-style-pmtiles.yml).
//   - Diffs new data/<slug>-2d/<slug>-whitebox-topdown.pmtiles vs backups/pmtiles/prev/<slug>-whitebox-topdown.pmtiles.
//   - Re-renders ONLY dirty z14 cells via the shared batched style builders (--cells-file), splices them into the
//     existing <slug>-<style>.pmtiles (copying unchanged tiles byte-for-byte), backs up, verifies, and uploads.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { PMTiles, zxyToTileId } from "pmtiles";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, CopyObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { FdSource, indexPmtiles, diffWhiteboxCells, writePmtilesV3 } from "./lib/whitebox_diff.mjs";
import { ALL_STYLES, STYLE_VERSIONS, classifyStyleSync, extractWhiteboxStamp } from "./lib/style_versions.mjs";

const BUCKET = process.env.R2_BUCKET || "globe";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const a = {
    mode: "", slug: "", style: "", styles: "", part: 0, parts: 4,
    runId: `upd-${Date.now()}`, seed: 11, quality: 84, concurrency: 4, full: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--plan") a.mode = "plan";
    else if (k === "--worker") a.mode = "worker";
    else if (k === "--assemble") a.mode = "assemble";
    else if (k === "--all") a.mode = "all";
    else if (k === "--slug") { a.slug = String(v).toLowerCase(); i++; }
    else if (k === "--style") { a.style = String(v).toLowerCase(); i++; }
    else if (k === "--styles") { a.styles = String(v).toLowerCase(); i++; }
    else if (k === "--part") { a.part = Number(v); i++; }
    else if (k === "--parts") { a.parts = Math.max(1, Number(v) || 4); i++; }
    else if (k === "--run-id") { a.runId = String(v); i++; }
    else if (k === "--seed") { a.seed = Number(v) || 11; i++; }
    else if (k === "--quality") { a.quality = Number(v) || 84; i++; }
    else if (k === "--concurrency") { a.concurrency = Math.max(1, Number(v) || 4); i++; }
    else if (k === "--full") a.full = true;
  }
  if (!a.mode || !a.slug) throw new Error("Usage: --plan|--worker|--assemble|--all --slug <city>");
  return a;
}

function makeS3() {
  const g = (...ks) => { for (const k of ks) if (process.env[k]) return process.env[k].trim(); return ""; };
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY");
  if (!id || !ak || !sk) throw new Error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  return new S3Client({ region: "auto", endpoint: `https://${id}.r2.cloudflarestorage.com`, forcePathStyle: true, credentials: { accessKeyId: ak, secretAccessKey: sk } });
}

async function headOrNull(s3, key) {
  try { return await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); } catch { return null; }
}
async function headSize(s3, key) {
  const r = await headOrNull(s3, key);
  return r ? Number(r.ContentLength || 0) : 0;
}
async function downloadR2(s3, key, destPath) {
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  await pipeline(r.Body, fs.createWriteStream(destPath));
  return fs.statSync(destPath).size;
}
async function uploadR2File(s3, key, filePath, contentType = "application/octet-stream", metadata = undefined) {
  const up = new Upload({
    client: s3,
    params: { Bucket: BUCKET, Key: key, Body: fs.createReadStream(filePath), ContentType: contentType, ...(metadata ? { Metadata: metadata } : {}) },
    queueSize: 4, partSize: 16 * 1024 * 1024,
  });
  await up.done();
}

const dirtyKeyOf = (slug, runId) => `tmp/style-update/${slug}/${runId}/dirty-cells.json`;
const shardKeyOf = (slug, runId, style, part) => `tmp/style-update/${slug}/${runId}/${style}/part-${part}.bin`;

function builderFor(style) {
  if (style === "isometric") return { script: path.join(SCRIPT_DIR, "isometric", "build-isometric-pmtiles.mjs"), extra: [] };
  if (style === "sinosphere") return { script: path.join(SCRIPT_DIR, "sinosphere", "build-sinosphere-pmtiles.mjs"), extra: [] };
  return { script: path.join(SCRIPT_DIR, "artstyle", "build-artstyle-pmtiles.mjs"), extra: ["--style", style] };
}

async function runPlan(A) {
  const s3 = makeS3();
  const wanted = A.styles ? A.styles.split(",").map(s => s.trim()).filter(s => ALL_STYLES.includes(s)) : ALL_STYLES;
  const currKey = `data/${A.slug}-2d/${A.slug}-whitebox-topdown.pmtiles`;
  const wbHead = await headOrNull(s3, currKey);
  const existingStyles = [];
  const skippedInSync = [];
  if (wbHead) {
    for (const s of wanted) {
      const sh = await headOrNull(s3, `data/${A.slug}-2d/${A.slug}-${s}.pmtiles`);
      if (!sh || Number(sh.ContentLength || 0) <= 1000) continue;
      const sync = classifyStyleSync(wbHead, sh, s);
      if (!A.full && sync.state === "IN_SYNC") { skippedInSync.push(s); continue; }
      existingStyles.push(s);
    }
  }
  if (existingStyles.length === 0 || !wbHead) {
    const out = { slug: A.slug, existingStyles, skippedInSync, totalCells: 0, dirtyCount: 0, cleanCount: 0, isFullFallback: false };
    console.log(JSON.stringify(out));
    return out;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `upd-plan-${A.slug}-`));
  const currPath = path.join(tmpDir, "curr.pmtiles");
  await downloadR2(s3, currKey, currPath);
  const prevKey = `backups/pmtiles/prev/${A.slug}-whitebox-topdown.pmtiles`;
  let prevPath = null;
  if (!A.full && (await headSize(s3, prevKey)) > 1000) {
    prevPath = path.join(tmpDir, "prev.pmtiles");
    await downloadR2(s3, prevKey, prevPath);
  }

  const { allCells, dirtyCells, cleanCount } = await diffWhiteboxCells(prevPath, currPath);
  const dKey = dirtyKeyOf(A.slug, A.runId);
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: dKey, Body: JSON.stringify(dirtyCells), ContentType: "application/json" }));
  fs.rmSync(tmpDir, { recursive: true, force: true });

  const out = {
    slug: A.slug, existingStyles, totalCells: allCells.length,
    dirtyCount: dirtyCells.length, cleanCount, isFullFallback: !prevPath, dirtyKey: dKey,
  };
  console.log(JSON.stringify(out));
  return out;
}

async function runWorker(A) {
  if (!ALL_STYLES.includes(A.style)) throw new Error(`Invalid --style ${A.style}`);
  const s3 = makeS3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `upd-wrk-${A.slug}-${A.style}-p${A.part}-`));
  const cellsPath = path.join(tmpDir, "dirty-cells.json");
  await downloadR2(s3, dirtyKeyOf(A.slug, A.runId), cellsPath);
  const dirty = JSON.parse(fs.readFileSync(cellsPath, "utf8"));
  const sKey = shardKeyOf(A.slug, A.runId, A.style, A.part);

  if (dirty.length === 0) {
    const empty = Buffer.alloc(4); // 0 tiles
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: sKey, Body: empty }));
    console.log(`[update ${A.slug}/${A.style} part ${A.part}] 0 dirty cells -> uploaded empty shard`);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  const { script, extra } = builderFor(A.style);
  execFileSync(process.execPath, [
    script, "--worker", ...extra,
    "--slug", A.slug, "--part", String(A.part), "--parts", String(A.parts),
    "--run-id", A.runId, "--seed", String(A.seed), "--quality", String(A.quality),
    "--concurrency", String(A.concurrency), "--cells-file", cellsPath, "--shard-key", sKey,
  ], { stdio: "inherit" });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

async function runAssemble(A) {
  if (!ALL_STYLES.includes(A.style)) throw new Error(`Invalid --style ${A.style}`);
  const s3 = makeS3();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `upd-asm-${A.slug}-${A.style}-`));
  const destKey = `data/${A.slug}-2d/${A.slug}-${A.style}.pmtiles`;
  const existingPath = path.join(tmpDir, "existing.pmtiles");
  const hasExisting = (await headSize(s3, destKey)) > 1000;
  if (hasExisting) await downloadR2(s3, destKey, existingPath);

  const wbKey = `data/${A.slug}-2d/${A.slug}-whitebox-topdown.pmtiles`;
  const wbHead = await headOrNull(s3, wbKey);
  const wbStamp = extractWhiteboxStamp(wbHead) || { version: "", etag: "" };
  const styleVer = STYLE_VERSIONS[A.style] || `${A.style}-v1`;
  const wbPath = path.join(tmpDir, "whitebox.pmtiles");
  await downloadR2(s3, wbKey, wbPath);
  const wbIdx = await indexPmtiles(wbPath);
  const exIdx = hasExisting ? await indexPmtiles(existingPath) : null;

  const tileIndex = new Map();
  // 1) Start with unchanged z15 + non-z15 tiles from existing style archive (byte-for-byte copy)
  if (exIdx) {
    for (const [id, rec] of exIdx.z15Map) tileIndex.set(id, { tileId: id, file: existingPath, srcOffset: rec.offset, length: rec.length });
    for (const ot of exIdx.otherTiles) tileIndex.set(ot.tileId, { tileId: ot.tileId, file: existingPath, srcOffset: ot.offset, length: ot.length });
  } else {
    for (const ot of wbIdx.otherTiles) tileIndex.set(ot.tileId, { tileId: ot.tileId, file: wbPath, srcOffset: ot.offset, length: ot.length });
  }

  // 2) Overlay newly rendered dirty tiles from shards
  let updatedTiles = 0;
  const shardKeys = [];
  for (let p = 0; p < A.parts; p++) {
    const skey = shardKeyOf(A.slug, A.runId, A.style, p);
    shardKeys.push(skey);
    const spath = path.join(tmpDir, `part-${p}.bin`);
    await downloadR2(s3, skey, spath);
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
      tileIndex.set(tileId, { tileId, file: spath, srcOffset: pos, length: len });
      pos += len;
      updatedTiles++;
    }
    fs.closeSync(fd);
  }

  if (updatedTiles === 0 && hasExisting) {
    console.log(`[update assemble ${A.slug}/${A.style}] 0 dirty tiles — existing archive unchanged, skipping upload.`);
    for (const skey of shardKeys) await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: skey })).catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return;
  }

  // Ensure every current whitebox z15 tile exists in the spliced archive
  const missing = [...wbIdx.z15Map.keys()].filter(id => !tileIndex.has(id));
  if (missing.length > 0) throw new Error(`Missing ${missing.length} z15 tiles in spliced ${A.slug}-${A.style}.pmtiles`);

  const sorted = [...tileIndex.values()].sort((a, b) => a.tileId - b.tileId);
  let off = 0;
  const entries = sorted.map(t => { const e = { tileId: t.tileId, offset: off, length: t.length, runLength: 1, file: t.file, srcOffset: t.srcOffset }; off += t.length; return e; });

  const outPath = path.join(tmpDir, `${A.slug}-${A.style}.pmtiles`);
  const meta = {
    name: `${A.slug}-${A.style}`, format: "webp", type: "baselayer",
    minzoom: String(wbIdx.header.minZoom), maxzoom: String(wbIdx.header.maxZoom),
    version: styleVer,
    style_version: styleVer,
    source_whitebox_version: wbStamp.version,
    source_whitebox_etag: wbStamp.etag,
    description: `${A.slug}-${A.style} incrementally updated from ${A.slug}-whitebox-topdown (${updatedTiles} tiles re-rendered, ${entries.length} total)`,
  };
  writePmtilesV3(outPath, wbIdx.header, entries, meta);

  // Verify spliced PMTiles v3
  const vSrc = new FdSource(outPath);
  const vPm = new PMTiles(vSrc);
  const vh = await vPm.getHeader();
  const sampleIds = [...wbIdx.z15Map.values()];
  for (let i = 0; i < Math.min(8, sampleIds.length); i++) {
    const s = sampleIds[Math.floor((i / 8) * sampleIds.length)];
    const t = await vPm.getZxy(15, s.x, s.y);
    if (!t || !t.data || t.data.byteLength < 64) throw new Error(`verification failed on 15/${s.x}/${s.y}`);
  }
  vSrc.close();
  console.log(`[update assemble ${A.slug}/${A.style}] verified PMTiles v3: ${vh.numAddressedTiles} tiles (${updatedTiles} updated, ${(fs.statSync(outPath).size / 1e6).toFixed(1)} MB)`);

  // Mandatory pre-patch backup before overwriting live R2 target
  if (hasExisting) {
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const bakKey = `backups/pmtiles/${ymd}/${A.slug}-${A.style}.pmtiles`;
    await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${destKey}`, Key: bakKey }));
    console.log(`[update assemble ${A.slug}/${A.style}] backed up -> r2:${BUCKET}/${bakKey}`);
  }

  const r2Meta = {
    "style-version": styleVer,
    "source-whitebox-version": wbStamp.version,
    "source-whitebox-etag": wbStamp.etag,
  };
  await uploadR2File(s3, destKey, outPath, "application/vnd.pmtiles", r2Meta);
  console.log(`[update assemble ${A.slug}/${A.style}] UPLOADED r2:${BUCKET}/${destKey}`);
  for (const skey of shardKeys) await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: skey })).catch(() => {});
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

async function main() {
  const A = parseArgs(process.argv.slice(2));
  if (A.mode === "plan") await runPlan(A);
  else if (A.mode === "worker") await runWorker(A);
  else if (A.mode === "assemble") await runAssemble(A);
  else if (A.mode === "all") {
    const plan = await runPlan(A);
    if (plan.dirtyCount === 0 || plan.existingStyles.length === 0) return;
    for (const style of plan.existingStyles) {
      for (let p = 0; p < A.parts; p++) await runWorker({ ...A, style, part: p });
      await runAssemble({ ...A, style });
    }
  }
}

main().catch((e) => { console.error("FATAL", e); process.exit(1); });
