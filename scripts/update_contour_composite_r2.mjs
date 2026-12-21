#!/usr/bin/env node
// Updates z14 and z15 PNG base tiles in Cloudflare R2 (globe) listed in
// scripts/satellite-3d-sweep-master-list.json to the v33 contour-composite
// version, and detects any large or error passes (corrupt, blank/solid,
// composite 2-panel seams, oversized >1.5MB, unexpected dimensions, or
// tile-count mismatches).
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = (n, d = "") => { const i = argv.indexOf("--" + n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d; };
const has = (n) => argv.includes("--" + n);

const PLAN_MODE = has("plan");
const DRY_RUN = has("dry-run");
const FORCE = has("force");
const MASTER_PATH = path.resolve(arg("master", "scripts/satellite-3d-sweep-master-list.json"));
const REPO_NAME = arg("repo", (process.env.GITHUB_REPOSITORY || "").split("/").pop() || path.basename(process.cwd()));
const CITIES_FILTER = new Set((arg("cities", "") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
const CHUNK_TARGET_TILES = Math.max(500, parseInt(arg("target-tiles", "4500"), 10) || 4500);
const CONCURRENCY = Math.max(1, Math.min(32, parseInt(arg("concurrency", "12"), 10) || 12));
const OUT_FILE = arg("out", "");
const CHUNK_JSON = arg("chunk-json", "");
const R2_BUCKET = arg("bucket", process.env.R2_BUCKET || "globe");
const LARGE_BYTES = 1.5 * 1024 * 1024;
const TILE_RE = /\/z(14|15)(?:-3d)?\/\d+_\d+\.png$/i;

function makeS3() {
  const accountId = process.env.CF_ACCOUNT_ID || process.env.R2_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID || "";
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID || process.env.Access_Key_ID || "";
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY || process.env.Secret_Access_Key || "";
  if (!accountId || !accessKeyId || !secretAccessKey) throw new Error("Missing R2 credentials (CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY)");
  return new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    maxAttempts: 5,
  });
}

function buildPlan(master) {
  let rows = (master.rows || []).filter((r) => r.repo === REPO_NAME);
  if (CITIES_FILTER.size) rows = rows.filter((r) => CITIES_FILTER.has(String(r.city).toLowerCase()));
  const tasks = [];
  for (const r of rows) {
    const shards = Math.max(1, Math.ceil((r.tiles || 1) / CHUNK_TARGET_TILES));
    for (let s = 0; s < shards; s++) {
      tasks.push({ city: r.city, r2_location: r.r2_location, expectedTiles: r.tiles, expectedZ14: r.z14, rerun: !!r.rerun, shardIndex: s, shardCount: shards, largeCity: (r.tiles || 0) >= 15000 });
    }
  }
  return tasks;
}

async function listTileKeys(s3, prefix) {
  const keys = [];
  let token;
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: R2_BUCKET, Prefix: prefix, ContinuationToken: token }));
    for (const o of res.Contents || []) {
      if (o.Key && TILE_RE.test(o.Key)) keys.push({ key: o.Key, size: o.Size || 0 });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  keys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return keys;
}

function inspectLuma(data, width, height) {
  const n = width * height;
  let sum = 0, sumSq = 0;
  for (let p = 0; p < n; p++) {
    const i = p * 3;
    const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    sum += l;
    sumSq += l * l;
  }
  const mean = n ? sum / n : 0;
  const std = n ? Math.sqrt(Math.max(0, sumSq / n - mean * mean)) : 0;
  return { mean, std };
}

async function processShard(s3, task) {
  const t0 = Date.now();
  const allKeys = await listTileKeys(s3, task.r2_location);
  const shardKeys = task.shardCount > 1
    ? allKeys.filter((_, idx) => idx % task.shardCount === task.shardIndex)
    : allKeys;

  const audit = {
    repo: REPO_NAME,
    city: task.city,
    r2_location: task.r2_location,
    shard: `${task.shardIndex + 1}/${task.shardCount}`,
    largeCity: !!task.largeCity,
    rerunFlagged: !!task.rerun,
    expectedCityTiles: task.expectedTiles,
    foundCityTiles: allKeys.length,
    shardTiles: shardKeys.length,
    updated: 0,
    skippedAlreadyUpdated: 0,
    dryRun: DRY_RUN,
    largePasses: [],
    errors: { decode: [], compositeTile: [], blankOrSolid: [], r2Io: [], countMismatch: null },
  };

  if (task.expectedTiles > 0 && allKeys.length < task.expectedTiles * 0.95) {
    audit.errors.countMismatch = { expected: task.expectedTiles, found: allKeys.length };
  }

  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, Math.max(1, shardKeys.length)) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= shardKeys.length) break;
      const item = shardKeys[idx];
      if (item.size > LARGE_BYTES) {
        audit.largePasses.push({ key: item.key, reason: "oversized-bytes", bytes: item.size });
      }
      let getRes, rawBytes;
      try {
        getRes = await s3.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: item.key }), { abortSignal: AbortSignal.timeout(30000) });
        if (!FORCE && getRes.Metadata && getRes.Metadata["contour-composite"] === "v33") {
          audit.skippedAlreadyUpdated++;
          continue;
        }
        rawBytes = Buffer.from(await getRes.Body.transformToByteArray());
      } catch (e) {
        audit.errors.r2Io.push({ key: item.key, op: "get", error: String(e.message).slice(0, 160) });
        continue;
      }
      if (!rawBytes.length) {
        audit.errors.decode.push({ key: item.key, reason: "empty-buffer" });
        continue;
      }
      let decoded;
      try {
        decoded = await sharp(rawBytes).removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
      } catch (e) {
        audit.errors.decode.push({ key: item.key, reason: String(e.message).slice(0, 160) });
        continue;
      }
      const { data, info } = decoded;
      const W = info.width, H = info.height;
      if (W !== H || (W !== 512 && W !== 1024)) {
        audit.largePasses.push({ key: item.key, reason: "unexpected-dims", dims: `${W}x${H}` });
      }
      const compDet = detectCompositeSeam(data, W, H);
      if (compDet) {
        audit.errors.compositeTile.push({ key: item.key, seam: compDet.axis, score: compDet.seamScore });
        continue;
      }
      const lumaStats = inspectLuma(data, W, H);
      if (lumaStats.std < 1.5 || lumaStats.mean < 4 || lumaStats.mean > 253) {
        audit.errors.blankOrSolid.push({ key: item.key, mean: +lumaStats.mean.toFixed(2), std: +lumaStats.std.toFixed(2) });
        continue;
      }
      const rgb = { data, width: W, height: H };
      const dec = decomposeIso3dSourceRgb({ sourceRgb: rgb, grid: 16 });
      const cc = buildIso3dContourCompositeRgb({
        baseRgb: rgb,
        proxyRgb: null,
        qaMask: dec.qaMaskRgb,
        vegMask: dec.channels.green,
      });
      if (!DRY_RUN) {
        const outPng = await sharp(cc.data, { raw: { width: W, height: H, channels: 3 } }).png({ compressionLevel: 6 }).toBuffer();
        try {
          await s3.send(new PutObjectCommand({
            Bucket: R2_BUCKET,
            Key: item.key,
            Body: outPng,
            ContentType: "image/png",
            Metadata: { "contour-composite": "v33" },
          }), { abortSignal: AbortSignal.timeout(30000) });
        } catch (e) {
          audit.errors.r2Io.push({ key: item.key, op: "put", error: String(e.message).slice(0, 160) });
          continue;
        }
      }
      audit.updated++;
    }
  });
  await Promise.all(workers);
  audit.ms = Date.now() - t0;
  return audit;
}

function detectCompositeSeam(data, width, height) {
  if (width <= height * 1.35 && height <= width * 1.35) return null;
  const axis = width > height ? "vertical" : "horizontal";
  const mid = Math.floor((axis === "vertical" ? width : height) / 2);
  let diffSum = 0, n = 0;
  if (axis === "vertical") {
    for (let y = 0; y < height; y++) {
      const i = (y * width + mid - 1) * 3, j = (y * width + mid) * 3;
      diffSum += Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
      n++;
    }
  } else {
    for (let x = 0; x < width; x++) {
      const i = ((mid - 1) * width + x) * 3, j = (mid * width + x) * 3;
      diffSum += Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
      n++;
    }
  }
  const seamScore = n ? diffSum / (n * 3) : 0;
  return seamScore >= 18 ? { axis, seamScore: +seamScore.toFixed(2) } : null;
}

const master = JSON.parse(fs.readFileSync(MASTER_PATH, "utf8"));
if (PLAN_MODE) {
  const tasks = buildPlan(master);
  const out = JSON.stringify(tasks);
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, out);
  else console.log(out);
  process.exit(0);
}

const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const sharp = require("sharp");
const { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand } = await import("@aws-sdk/client-s3");
const { decomposeIso3dSourceRgb } = await import("./lib/iso3d_decompose.mjs");
const { buildIso3dContourCompositeRgb } = await import("./lib/iso3d_contour_composite.mjs");

async function main() {
  const s3 = makeS3();
  const tasks = CHUNK_JSON ? [JSON.parse(CHUNK_JSON)] : buildPlan(master);
  const audits = [];
  for (const task of tasks) {
    const audit = await processShard(s3, task);
    audits.push(audit);
    const errCount = audit.errors.decode.length + audit.errors.compositeTile.length + audit.errors.blankOrSolid.length + audit.errors.r2Io.length + (audit.errors.countMismatch ? 1 : 0);
    console.log(`[contour-r2] ${audit.repo}/${audit.city} shard=${audit.shard} updated=${audit.updated} skipped=${audit.skippedAlreadyUpdated} large=${audit.largePasses.length} errors=${errCount} ms=${audit.ms}`);
    if (!DRY_RUN) {
      const auditKey = `tmp/contour-composite-audits/${audit.repo}/${audit.city}-shard-${task.shardIndex}.json`;
      await s3.send(new PutObjectCommand({ Bucket: R2_BUCKET, Key: auditKey, Body: Buffer.from(JSON.stringify(audit, null, 2)), ContentType: "application/json" }), { abortSignal: AbortSignal.timeout(30000) });
    }
  }
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(path.resolve(OUT_FILE)), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ repo: REPO_NAME, audits }, null, 2));
  }
}

main().then(() => process.exit(0)).catch((e) => {
  console.error("contour-r2 fatal:", e);
  process.exit(1);
});
