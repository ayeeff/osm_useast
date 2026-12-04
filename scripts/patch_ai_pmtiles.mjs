#!/usr/bin/env node
/**
 * scripts/patch_ai_pmtiles.mjs
 *
 * Patches AI-rendered suburb z14 tiles (stored in R2 `data/<city>-2d/suburb-ai/`
 * or in `ayeeff/imageschedule` `freetodo/renders/<city>/`) into per-city
 * artstyle PMTiles in R2 (`globe/data/<city>-2d/<city>-<style>.pmtiles`).
 *
 * Usage:
 *   node scripts/patch_ai_pmtiles.mjs --plan [--cities doha,melbourne] [--styles all] [--force] [--out jobs.json]
 *   node scripts/patch_ai_pmtiles.mjs --city doha --style cyberpunk
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, ListObjectsV2Command, CopyObjectCommand } from "@aws-sdk/client-s3";
import { FileSource, PMTiles, tileIdToZxy } from "pmtiles";
import { verifyPmtilesV3, writePmtilesV3 } from "./lib/pmtiles_v3_writer.mjs";

const ALL_STYLES = ["isometric", "studioghibli", "cyberpunk", "sinosphere", "rainforest"];
const TILE_RE = /^(.+)-z14-(\d+)-(\d+)-(isometric|studioghibli|cyberpunk|sinosphere|rainforest)\.jpg$/i;
const GH_REPO = process.env.AI_RENDERS_REPO || "ayeeff/imageschedule";
const BUCKET = process.env.R2_BUCKET || "globe";

const args = process.argv.slice(2);
const hasFlag = (n) => args.includes(`--${n}`);
const getArg = (n, def = "") => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};

function makeS3() {
  const accountId = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY env vars");
  }
  return new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
}

async function streamToBuffer(body) {
  if (body instanceof Uint8Array) return Buffer.from(body);
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

class R2RangeSource {
  constructor(s3, key) { this.s3 = s3; this.key = key; }
  getKey() { return this.key; }
  async getBytes(offset, length) {
    const res = await this.s3.send(new GetObjectCommand({
      Bucket: BUCKET, Key: this.key, Range: `bytes=${offset}-${offset + length - 1}`,
    }));
    const bytes = await streamToBuffer(res.Body);
    return { data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  }
}

function getRegionCities() {
  const data = JSON.parse(fs.readFileSync("cities-neighborhoods.json", "utf8"));
  const list = Array.isArray(data) ? data : (data.cities || data.groups?.flatMap((g) => g.cities || []) || []);
  return [...new Set(list.map((c) => String(typeof c === "string" ? c : (c.slug || c.city || c.split?.(":")[0]) || "").split(":")[0].toLowerCase()).filter(Boolean))];
}

async function fetchGhJson(apiPath) {
  if (!hasFlag("from-gh")) return [];
  const headers = { "User-Agent": "metro-ai-pmtiles", Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${apiPath}`, { headers });
  if (res.status === 401 || res.status === 403 || res.status === 404) return [];
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status} on ${apiPath}`);
  return await res.json();
}

async function listR2SuburbAi(s3, city) {
  const prefix = `data/${city}-2d/suburb-ai/`;
  const items = [];
  let token;
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }));
    for (const o of res.Contents || []) {
      const name = path.basename(o.Key);
      const m = name.match(TILE_RE);
      if (m) items.push({ city, suburb: m[1], x14: Number(m[2]), y14: Number(m[3]), style: m[4].toLowerCase(), fileName: name, r2Key: o.Key });
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return items;
}

async function discoverCityRenders(s3, city, ghCitiesSet) {
  const byName = new Map();
  if (ghCitiesSet.has(city)) {
    for (const f of await fetchGhJson(`freetodo/renders/${city}`)) {
      if (f.type !== "file") continue;
      const m = f.name.match(TILE_RE);
      if (m) byName.set(f.name, { city, suburb: m[1], x14: Number(m[2]), y14: Number(m[3]), style: m[4].toLowerCase(), fileName: f.name, ghUrl: f.download_url });
    }
  }
  for (const r of await listR2SuburbAi(s3, city)) {
    byName.set(r.fileName, { ...byName.get(r.fileName), ...r });
  }
  return [...byName.values()];
}

async function headExists(s3, key) {
  try { await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return true; }
  catch { return false; }
}

function parseStyles(raw) {
  if (!raw || raw === "all") return ALL_STYLES;
  return raw.split(",").map((s) => s.trim().toLowerCase()).map((s) => (s === "sinophere" ? "sinosphere" : s)).filter((s) => ALL_STYLES.includes(s));
}

async function planJobs(s3) {
  const regionCities = getRegionCities();
  const filterCities = getArg("cities") ? new Set(getArg("cities").split(",").map((c) => c.trim().toLowerCase()).filter(Boolean)) : null;
  const styles = parseStyles(getArg("styles", "all"));
  const force = hasFlag("force") || process.env.INPUT_FORCE === "true";

  const ghRoot = hasFlag("from-gh") ? await fetchGhJson("freetodo/renders") : [];
  const ghCities = new Set(Array.isArray(ghRoot) ? ghRoot.filter((e) => e.type === "dir").map((e) => e.name.toLowerCase()) : []);
  const targetCities = filterCities ? regionCities.filter((c) => filterCities.has(c)) : regionCities;

  const jobs = [];
  const cityRenders = await Promise.all(targetCities.map(async (c) => [c, await discoverCityRenders(s3, c, ghCities)]));
  for (const [city, renders] of cityRenders) {
    if (!renders.length) continue;
    for (const style of styles) {
      const matching = renders.filter((r) => r.style === style);
      if (!matching.length) continue;
      const key = `data/${city}-2d/${city}-${style}.pmtiles`;
      if (!(await headExists(s3, key))) { console.log(`[SKIP] ${key} not in R2`); continue; }
      let needsPatch = force;
      if (!needsPatch) {
        const pm = new PMTiles(new R2RangeSource(s3, key));
        const h = await pm.getHeader();
        for (const t of matching) {
          const z14 = await pm.getZxy(14, t.x14, t.y14);
          const z16 = h.maxZoom >= 16 ? await pm.getZxy(16, t.x14 * 4, t.y14 * 4) : true;
          const z13 = h.minZoom <= 13 ? await pm.getZxy(13, t.x14 >> 1, t.y14 >> 1) : true;
          const z12 = h.minZoom <= 12 ? await pm.getZxy(12, t.x14 >> 2, t.y14 >> 2) : true;
          if (!z14 || !z16 || !z13 || !z12) { needsPatch = true; break; }
        }
      }
      if (needsPatch) {
        console.log(`[QUEUE] ${city}/${style} (${matching.length} renders)`);
        jobs.push({ city, style, count: matching.length });
      } else {
        console.log(`[OK] ${city}/${style} already contains all ${matching.length} renders (use --force to overwrite)`);
      }
    }
  }
  const out = getArg("out");
  if (out) fs.writeFileSync(out, JSON.stringify(jobs));
  console.log(`Total jobs queued: ${jobs.length}`);
}

const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
const tile2lat = (y, z) => (180 / Math.PI) * Math.atan(0.5 * (Math.exp(Math.PI - (2 * Math.PI * y) / 2 ** z) - Math.exp(-(Math.PI - (2 * Math.PI * y) / 2 ** z))));

async function loadImageBuf(s3, item) {
  if (item.r2Key) {
    const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: item.r2Key }));
    return streamToBuffer(obj.Body);
  }
  const res = await fetch(item.ghUrl);
  if (!res.ok) throw new Error(`Failed downloading ${item.ghUrl} (HTTP ${res.status})`);
  const buf = await sharp(Buffer.from(await res.arrayBuffer())).resize(1024, 1024, { fit: "fill" }).jpeg({ quality: 92 }).toBuffer();
  const r2Key = `data/${item.city}-2d/suburb-ai/${item.fileName}`;
  await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: r2Key, Body: buf, ContentType: "image/jpeg", CacheControl: "public, max-age=604800, stale-while-revalidate=86400" }));
  console.log(`  Synced R2 ${r2Key}`);
  return buf;
}

async function patchCityStyle(s3, city, style) {
  const renders = (await discoverCityRenders(s3, city, new Set([city]))).filter((r) => r.style === style);
  if (!renders.length) throw new Error(`No AI renders found for ${city}/${style}`);

  const key = `data/${city}-2d/${city}-${style}.pmtiles`;
  const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const pmBuf = Buffer.from(await obj.Body.transformToByteArray());
  const pm = new PMTiles(new FileSource(new Blob([pmBuf])));
  const h = await pm.getHeader();
  const meta = (await pm.getMetadata()) || {};

  const tileMap = new Map();
  const root = await pm.cache.getDirectory(pm.source, h.rootDirectoryOffset, h.rootDirectoryLength, h);
  for (const e of root) {
    const entries = e.runLength === 0 ? await pm.cache.getDirectory(pm.source, h.leafDirectoryOffset + e.offset, e.length, h) : [e];
    for (const le of entries) {
      if (le.runLength === 0) continue;
      for (let i = 0; i < le.runLength; i++) {
        const [z, x, y] = tileIdToZxy(le.tileId + i);
        try {
          const res = await pm.getZxy(z, x, y);
          if (res?.data) tileMap.set(`${z}/${x}/${y}`, { z, x, y, data: Buffer.from(res.data) });
        } catch (err) {
          console.warn(`  [SKIP TILE] ${z}/${x}/${y}: ${err?.code || err?.message || err}`);
        }
      }
    }
  }

  const maxOffset = Math.min(2, Math.max(0, h.maxZoom - 14));
  for (const item of renders) {
    console.log(`Patching ${item.fileName} -> z14/${item.x14}/${item.y14}`);
    const imgBuf = await loadImageBuf(s3, item);
    const { data: raw } = await sharp(imgBuf).resize(1024, 1024, { fit: "fill" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (let offset = 0; offset <= maxOffset; offset++) {
      const z = 14 + offset;
      const n = 2 ** offset;
      const sw = 1024 / n;
      for (let ty = 0; ty < n; ty++) {
        for (let tx = 0; tx < n; tx++) {
          const zx = item.x14 * n + tx, zy = item.y14 * n + ty;
          const tileBuf = await sharp(raw, { raw: { width: 1024, height: 1024, channels: 4 } })
            .extract({ left: tx * sw, top: ty * sw, width: sw, height: sw })
            .resize(512, 512).webp({ quality: 88 }).toBuffer();
          tileMap.set(`${z}/${zx}/${zy}`, { z, x: zx, y: zy, data: tileBuf });
        }
      }
    }
  }

  // Rebuild unique z13 then z12 parents once across all newly patched z14 coordinates
  const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
  for (const [childZ, parentZ] of [[14, 13], [13, 12]]) {
    if (parentZ < h.minZoom) continue;
    const div = 2 ** (14 - parentZ);
    const seen = new Set();
    for (const item of renders) {
      const px = Math.floor(item.x14 / div), py = Math.floor(item.y14 / div);
      const k = `${px}/${py}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const comps = [];
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const ch = tileMap.get(`${childZ}/${px * 2 + dx}/${py * 2 + dy}`);
          if (ch) comps.push({ input: await sharp(ch.data).resize(256, 256).toBuffer(), left: dx * 256, top: dy * 256 });
        }
      }
      if (comps.length > 0) {
        const outBuf = await sharp({ create: { width: 512, height: 512, channels: 4, background: transparent } })
          .composite(comps).webp({ quality: 88 }).toBuffer();
        tileMap.set(`${parentZ}/${px}/${py}`, { z: parentZ, x: px, y: py, data: outBuf });
      }
    }
  }

  let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
  for (const t of tileMap.values()) {
    if (t.z === 14) {
      if (t.x < minX) minX = t.x; if (t.x > maxX) maxX = t.x;
      if (t.y < minY) minY = t.y; if (t.y > maxY) maxY = t.y;
    }
  }
  const tmpOut = path.join(os.tmpdir(), `ai-${city}-${style}.pmtiles`);
  writePmtilesV3(tmpOut, [...tileMap.values()], {
    minZoom: h.minZoom, maxZoom: h.maxZoom,
    bounds: [tile2lon(minX, 14), tile2lat(maxY + 1, 14), tile2lon(maxX + 1, 14), tile2lat(minY, 14)],
    center: [h.centerLon, h.centerLat], centerZoom: h.centerZoom, tileType: 4, metadata: meta,
  });
  const ver = await verifyPmtilesV3(tmpOut, renders.map((r) => ({ z: 14, x: r.x14, y: r.y14 })));
  const body = fs.readFileSync(tmpOut);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const backupKey = `backups/pmtiles/${day}/${city}-${style}.pmtiles`;
  if (!(await headExists(s3, backupKey))) {
    await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${key}`, Key: backupKey }));
    console.log(`  [BACKUP] ${backupKey}`);
  }
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET, Key: key, Body: body, ContentType: "application/octet-stream",
    CacheControl: "public, max-age=604800, s-maxage=604800, stale-while-revalidate=86400",
  }));
  fs.rmSync(tmpOut, { force: true });
  console.log(`[OK PMTILES] ${key} ${(body.length / 1048576).toFixed(2)} MB (${ver.numTiles} tiles, ${renders.length} AI suburbs)`);
}

const s3 = makeS3();
if (hasFlag("plan")) await planJobs(s3);
else await patchCityStyle(s3, getArg("city").toLowerCase(), getArg("style").toLowerCase());
