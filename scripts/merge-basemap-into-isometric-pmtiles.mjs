#!/usr/bin/env node
/**
 * scripts/merge-basemap-into-isometric-pmtiles.mjs
 *
 * Merges sub-minZoom (< 12) + missing z12..z14 basemap tiles from `<slug>.pmtiles`
 * (styled in the Isometric Metro Skirt palette at 512x512 WebP q75) into
 * `<slug>-<style>.pmtiles`, preserving 100% of existing AI CBD and patched suburb
 * tiles (z14..z17) and cleanly compositing existing z14 AI tiles over z12/z13 base tiles.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { FileSource, PMTiles, tileIdToZxy } from "pmtiles";
import { writePmtilesV3, verifyPmtilesV3 } from "./lib/pmtiles-v3-writer.mjs";
import { renderStyledBasemapTiles } from "./lib/pmtiles-merge-render.mjs";
import { getPerimeterZ14Coords, featherAiPerimeterTiles } from "./lib/pmtiles-merge-feather.mjs";

const args = process.argv.slice(2);
const flag = (k, def) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true) : def;
};

const SLUG_ARG = flag("slug", "");
const CITIES_ARG = flag("cities", "");
const STYLE = String(flag("style", "isometric")).toLowerCase();
const MIN_ZOOM = Number(flag("min-zoom", 8));
const DO_UPLOAD = String(flag("upload", "true")) !== "false";
const FORCE = String(flag("force", "false")) === "true";

const ALIAS_MAP = {
  hochiminh: ["hochiminhcity", "ho-chi-minh-city"],
  mexicocity: ["mexico-city"],
  saintpetersburg: ["saint-petersburg", "st-petersburg"],
};

async function streamToFile(body, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const chunks = [];
  for await (const c of body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  fs.writeFileSync(outPath, Buffer.concat(chunks));
}

async function downloadFirst(s3, keys, outPath) {
  for (const key of keys) {
    try {
      const obj = await s3.send(new GetObjectCommand({ Bucket: "globe", Key: key }));
      await streamToFile(obj.Body, outPath);
      console.log(`  Downloaded r2:globe/${key} (${(fs.statSync(outPath).size / 1024 / 1024).toFixed(2)} MB)`);
      return outPath;
    } catch {}
  }
  return null;
}

async function checkRemoteHeader(s3, key) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: "globe", Key: key }));
    const r = await s3.send(new GetObjectCommand({ Bucket: "globe", Key: key, Range: "bytes=0-127" }));
    const chunks = [];
    for await (const c of r.Body) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const buf = Buffer.concat(chunks);
    return { exists: true, minZoom: buf[100], maxZoom: buf[101] };
  } catch {
    return { exists: false };
  }
}

async function enumerateTiles(pmPath) {
  const buf = fs.readFileSync(pmPath);
  const pm = new PMTiles(new FileSource(new Blob([buf])));
  const h = await pm.getHeader();
  const meta = await pm.getMetadata().catch(() => ({}));
  const entriesList = [];
  const root = await pm.cache.getDirectory(pm.source, h.rootDirectoryOffset, h.rootDirectoryLength, h);
  for (const e of root) {
    const entries = e.runLength === 0
      ? await pm.cache.getDirectory(pm.source, h.leafDirectoryOffset + e.offset, e.length, h)
      : [e];
    for (const le of entries) {
      if (le.runLength === 0) continue;
      for (let i = 0; i < le.runLength; i++) entriesList.push(tileIdToZxy(le.tileId + i));
    }
  }
  return { pm, h, meta, coords: entriesList };
}

function tileBounds(z, x, y) {
  const n = 2 ** z;
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const north = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  const south = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n))) * 180) / Math.PI;
  return [west, south, east, north];
}

const FALLBACK_BG = {
  studioghibli: { r: 96, g: 122, b: 156, alpha: 1 },
  cyberpunk: { r: 36, g: 46, b: 59, alpha: 1 },
  rainforest: { r: 98, g: 142, b: 84, alpha: 1 },
};

async function compositeAiOverBase(baseTileMap, aiZ14Map, targetZoom) {
  const div = 2 ** (14 - targetZoom);
  const cellPx = 512 / div;
  const buckets = new Map();
  for (const t of aiZ14Map.values()) {
    const px = Math.floor(t.x / div);
    const py = Math.floor(t.y / div);
    const bk = `${targetZoom}/${px}/${py}`;
    if (!buckets.has(bk)) buckets.set(bk, { px, py, children: [] });
    buckets.get(bk).children.push({ dx: t.x - px * div, dy: t.y - py * div, data: t.data });
  }
  const bg = FALLBACK_BG[STYLE] || { r: 221, g: 213, b: 194, alpha: 1 };
  let patched = 0;
  for (const [bk, info] of buckets.entries()) {
    const baseRec = baseTileMap.get(bk);
    const comps = [];
    for (const ch of info.children) {
      const resized = await sharp(ch.data).resize(cellPx, cellPx, { kernel: "lanczos3" }).toBuffer();
      comps.push({ input: resized, left: ch.dx * cellPx, top: ch.dy * cellPx });
    }
    const baseImg = baseRec
      ? sharp(baseRec.data).resize(512, 512)
      : sharp({ create: { width: 512, height: 512, channels: 4, background: bg } });
    const outBuf = await baseImg.composite(comps).webp({ quality: 82 }).toBuffer();
    baseTileMap.set(bk, { z: targetZoom, x: info.px, y: info.py, data: outBuf });
    patched++;
  }
  console.log(`  Composited ${patched} z${targetZoom} parent tiles with existing AI z14 children`);
}

async function processCity(s3, slug) {
  const isoKey = `data/${slug}-2d/${slug}-${STYLE}.pmtiles`;
  const remote = await checkRemoteHeader(s3, isoKey);
  if (!remote.exists) {
    console.log(`[SKIP] ${slug}: ${isoKey} not found in R2`);
    return { slug, status: "skipped-missing" };
  }
  if (!FORCE && remote.minZoom <= MIN_ZOOM) {
    console.log(`[SKIP] ${slug}: ${isoKey} already merged (minZoom=${remote.minZoom}, maxZoom=${remote.maxZoom})`);
    return { slug, status: "skipped-already-merged" };
  }

  const workDir = path.join(os.tmpdir(), "pmtiles-merge", slug);
  try {
    console.log(`\n=== Processing ${slug} (${STYLE}) ===`);
    const isoPath = await downloadFirst(s3, [isoKey], path.join(workDir, `${slug}-${STYLE}.orig.pmtiles`));
    const aliases = [slug, ...(ALIAS_MAP[slug] || [])];
    const baseKeys = aliases.flatMap((a) => [`data/${a}-2d/${a}.pmtiles`, `basemaps/${a}.pmtiles`]);
    const terrainKeys = aliases.flatMap((a) => [`basemaps/${a}-terrain.pmtiles`, `data/${a}-2d/${a}-terrain.pmtiles`]);

    const basePath = await downloadFirst(s3, baseKeys, path.join(workDir, `${slug}.pmtiles`));
    const terrainPath = await downloadFirst(s3, terrainKeys, path.join(workDir, `${slug}-terrain.pmtiles`));
    if (!isoPath || !basePath) {
      console.log(`[SKIP] ${slug}: missing basemap PMTiles in R2`);
      return { slug, status: "skipped-no-basemap" };
    }

    const iso = await enumerateTiles(isoPath);
    const z15Set = new Set();
    for (const [z, x, y] of iso.coords) {
      if (z === 15) z15Set.add(`${x}/${y}`);
    }
    const hasZ15Child = (x, y) =>
      z15Set.has(`${2 * x}/${2 * y}`) ||
      z15Set.has(`${2 * x + 1}/${2 * y}`) ||
      z15Set.has(`${2 * x}/${2 * y + 1}`) ||
      z15Set.has(`${2 * x + 1}/${2 * y + 1}`);

    const tileMap = new Map();
    const aiZ14Map = new Map();
    let discardedBlank = 0;
    let discardedOldSkirt = 0;
    for (const [z, x, y] of iso.coords) {
      if (z < 14) continue;
      // When force-remerging an already-merged archive, drop previously baked z14 skirt tiles
      // (which have no z15 AI children) so they are freshly re-rendered in the updated palette.
      if (FORCE && z === 14 && z15Set.size > 0 && !hasZ15Child(x, y)) {
        discardedOldSkirt++;
        continue;
      }
      const r = await iso.pm.getZxy(z, x, y);
      if (r && r.data) {
        const buf = Buffer.from(r.data);
        if (z === 14 && FORCE && z15Set.size === 0 && STYLE === "studioghibli") {
          try {
            const st = await sharp(buf).stats();
            const c = st.channels;
            if (c.length >= 3 && c[0].mean > c[2].mean + 8) { discardedOldSkirt++; continue; }
          } catch {}
        }
        if (z === 14 && buf.byteLength < 4000) {
          try {
            const st = await sharp(buf).stats();
            const c = st.channels;
            const isBlack = c.length >= 3 && c[0].max < 20 && c[1].max < 20 && c[2].max < 20;
            const isTransparent = c.length >= 4 && c[3].max < 20;
            if (isBlack || isTransparent) { discardedBlank++; continue; }
          } catch {}
        }
        const rec = { z, x, y, data: buf };
        tileMap.set(`${z}/${x}/${y}`, rec);
        if (z === 14) aiZ14Map.set(`${x}/${y}`, rec);
      }
    }
    console.log(`  Preserved ${tileMap.size} existing AI tiles (${aiZ14Map.size} at z14, discarded ${discardedBlank} blank, ${discardedOldSkirt} old skirt).`);

    const perimeterList = getPerimeterZ14Coords(aiZ14Map);
    const perimeterSet = new Set(perimeterList.map((p) => `${p.x}/${p.y}`));
    const base = await enumerateTiles(basePath);
    const neededByZoom = new Map();
    let z14Bounds = [1e9, 1e9, -1e9, -1e9];
    let sampleBaseZ14 = null;
    let sampleBaseZ9 = null;
    for (const [z, x, y] of base.coords) {
      if (z < MIN_ZOOM || z > 14) continue;
      if (z === 9 && !sampleBaseZ9) sampleBaseZ9 = { z, x, y };
      if (z === 14) {
        if (x < z14Bounds[0]) z14Bounds[0] = x;
        if (y < z14Bounds[1]) z14Bounds[1] = y;
        if (x > z14Bounds[2]) z14Bounds[2] = x;
        if (y > z14Bounds[3]) z14Bounds[3] = y;
        if (!sampleBaseZ14 && !aiZ14Map.has(`${x}/${y}`)) sampleBaseZ14 = { z, x, y };
      }
      // Skip interior AI z14 tiles; keep perimeter AI z14 tiles so we can feather AI over skirt
      if (z === 14 && aiZ14Map.has(`${x}/${y}`) && !perimeterSet.has(`${x}/${y}`)) continue;
      if (!neededByZoom.has(z)) neededByZoom.set(z, []);
      neededByZoom.get(z).push({ x, y });
    }

    const renderedSkirtMap = new Map();
    await renderStyledBasemapTiles({ basePath, terrainPath, styleKey: STYLE, neededByZoom, outTileMap: renderedSkirtMap });
    for (const [k, rec] of renderedSkirtMap.entries()) {
      if (rec.z === 14 && aiZ14Map.has(`${rec.x}/${rec.y}`)) continue;
      tileMap.set(k, rec);
    }
    if (perimeterList.length > 0) {
      await featherAiPerimeterTiles({ tileMap, aiZ14Map, skirtZ14Map: renderedSkirtMap, perimeterList, featherPx: 64 });
    }
    await compositeAiOverBase(tileMap, aiZ14Map, 13);
    await compositeAiOverBase(tileMap, aiZ14Map, 12);

    const sw = tileBounds(14, z14Bounds[0], z14Bounds[3]);
    const ne = tileBounds(14, z14Bounds[2], z14Bounds[1]);
    const fullBounds = z14Bounds[2] >= z14Bounds[0]
      ? [sw[0], sw[1], ne[2], ne[3]]
      : [iso.h.minLon, iso.h.minLat, iso.h.maxLon, iso.h.maxLat];

    // Compute exact geographic box bounds & center of the AI z14 footprint so clients can center on the AI box
    let aiBoxBounds = null;
    let aiBoxCenter = null;
    if (aiZ14Map.size > 0) {
      let ax0 = 1e9, ay0 = 1e9, ax1 = -1e9, ay1 = -1e9;
      for (const t of aiZ14Map.values()) {
        if (t.x < ax0) ax0 = t.x;
        if (t.y < ay0) ay0 = t.y;
        if (t.x > ax1) ax1 = t.x;
        if (t.y > ay1) ay1 = t.y;
      }
      const asw = tileBounds(14, ax0, ay1);
      const ane = tileBounds(14, ax1, ay0);
      aiBoxBounds = [Number(asw[0].toFixed(6)), Number(asw[1].toFixed(6)), Number(ane[2].toFixed(6)), Number(ane[3].toFixed(6))];
      aiBoxCenter = [Number(((aiBoxBounds[0] + aiBoxBounds[2]) / 2).toFixed(6)), Number(((aiBoxBounds[1] + aiBoxBounds[3]) / 2).toFixed(6))];
      console.log(`  AI box center: [${aiBoxCenter[0]}, ${aiBoxCenter[1]}], bounds: [${aiBoxBounds.join(", ")}]`);
    }

    const outPath = path.join(workDir, `${slug}-${STYLE}.merged.pmtiles`);
    writePmtilesV3(outPath, [...tileMap.values()], {
      minZoom: MIN_ZOOM,
      maxZoom: iso.h.maxZoom || 16,
      tileType: 4,
      bounds: fullBounds,
      centerZoom: iso.h.centerZoom || 16,
      center: aiBoxCenter || [iso.h.centerLon || (fullBounds[0] + fullBounds[2]) / 2, iso.h.centerLat || (fullBounds[1] + fullBounds[3]) / 2],
      metadata: {
        ...(iso.meta || {}),
        ...(aiBoxCenter ? { ai_center: aiBoxCenter, ai_bounds: aiBoxBounds } : {}),
        name: `${slug} Full-Metro ${STYLE} (Merged z${MIN_ZOOM}-z${iso.h.maxZoom || 16})`,
        format: "webp",
        type: "baselayer",
      },
    });

    const firstAi = aiZ14Map.values().next().value;
    for (const c of [sampleBaseZ9, sampleBaseZ14, firstAi].filter(Boolean)) {
      const info = await verifyPmtilesV3(outPath, c);
      console.log(`  Verified ${c.z}/${c.x}/${c.y}: ${info.sampleBytes}B`);
    }
    const stat = fs.statSync(outPath);
    console.log(`  Built ${slug}-${STYLE}.pmtiles: ${(stat.size / 1024 / 1024).toFixed(2)} MB, ${tileMap.size} tiles`);

    if (DO_UPLOAD) {
      await s3.send(new PutObjectCommand({
        Bucket: "globe",
        Key: isoKey,
        Body: fs.readFileSync(outPath),
        ContentType: "application/octet-stream",
        CacheControl: "public, max-age=86400",
      }));
      console.log(`  Uploaded r2:globe/${isoKey} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
    }
    return { slug, status: "ok", mb: (stat.size / 1024 / 1024).toFixed(2) };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

async function main() {
  const accountId = process.env.CF_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) throw new Error("Missing R2 credentials in environment");

  const s3 = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const rawList = CITIES_ARG
    ? String(CITIES_ARG).split(/[\s,]+/)
    : (SLUG_ARG ? [String(SLUG_ARG)] : ["melbourne"]);
  const slugs = rawList.map((s) => s.trim().toLowerCase()).filter(Boolean);
  console.log(`Cities to process (${slugs.length}): ${slugs.join(", ")}`);

  const results = [];
  for (const slug of slugs) {
    try {
      results.push(await processCity(s3, slug));
    } catch (err) {
      console.error(`[ERROR] ${slug}:`, err?.message || err);
      results.push({ slug, status: "error", error: err?.message });
    }
  }
  console.log("\nSummary:", JSON.stringify(results));
  if (results.some((r) => r.status === "error")) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
