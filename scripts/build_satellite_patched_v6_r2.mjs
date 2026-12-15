#!/usr/bin/env node
// scripts/build_satellite_patched_v6_r2.mjs
//
// Zero-paid-API R2 batch v6 satellite patcher for osm_* GitHub Actions runners.
// Reads `data/<slug>-2d/<slug>-satellite.pmtiles` + `data/<slug>-2d/<slug>.pmtiles`
// from R2 `globe` (read-only) and uploads:
//   - data/<slug>-2d/<slug>-satellite-patched-v6.pmtiles
//   - data/<slug>-2d/<slug>-watermask-v2.pmtiles

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import sharp from "sharp";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { PMTiles, tileIdToZxy } from "pmtiles";
import { buildSatelliteWaterMask } from "./lib/satellite_water.mjs";
import { buildSatelliteForestMask } from "./lib/satellite_forest.mjs";
import { buildZ14WaterMask } from "./lib/water_mask.mjs";
import {
  decodeWaterAndBridgesFromMvt,
  readVarint,
  parseLayer,
  parseFeature,
  decodeGeometryPath,
  skipField,
} from "./lib/water_mvt_filter.mjs";
import { writePmtilesV3, verifyPmtilesV3 } from "./lib/pmtiles_v3_writer.mjs";

const BUCKET = process.env.R2_BUCKET || "globe";
const GENERIC_WATER_RGB = [22, 74, 122];
const GENERIC_MUDFLAT_RGB = [22, 74, 122];
const GENERIC_FOREST_RGB = [45, 138, 62];
const SEAWALL_RGB = [200, 194, 182]; // #C8C2B6 crisp pale-grey/sand shoreline fence (prevents bay shoreline creep)
const FOREST_KINDS = new Set(["wood", "forest", "woodland", "forest_reserve", "protected_forest", "scrub", "heath", "nature_reserve", "national_park"]);
const FOREST_CANOPY_PAL = [
  [34, 118, 50],
  [45, 138, 62],
  [58, 152, 70],
  [28, 104, 46],
];
const RIPPLE_WATER_PAL = {
  deep: [20, 68, 114],      // #144472
  mid: [26, 78, 128],       // #1a4e80
  shallow: [38, 92, 142],   // #265c8e
  ripple: [93, 158, 212],   // #5d9ed4
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildForestCanopyTexture(w, h, seed) {
  const tex = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const p = i * 3;
    tex[p] = GENERIC_FOREST_RGB[0];
    tex[p + 1] = GENERIC_FOREST_RGB[1];
    tex[p + 2] = GENERIC_FOREST_RGB[2];
  }
  const rng = mulberry32(seed);
  const scale = w / 512;
  const rMin = Math.max(2, Math.round(3.0 * scale));
  const rMax = Math.max(4, Math.round(6.5 * scale));
  const shOff = Math.max(1, Math.round(2 * scale));
  const SHADOW_RGB = [27, 59, 30]; // #1B3B1E subtle broadleaf rosette shadow
  // Stamp clustered cauliflower/broccoli broadleaf rosettes (3-5 overlapping lobes)
  const clusterCount = Math.round((w * h) / Math.max(45, 130 * scale * scale));
  const stampCircle = (cx, cy, r, col, alpha = 1) => {
    const r2 = r * r;
    const y0 = Math.max(0, cy - r), y1 = Math.min(h - 1, cy + r);
    const x0 = Math.max(0, cx - r), x1 = Math.min(w - 1, cx + r);
    for (let yy = y0; yy <= y1; yy++) {
      const dy = yy - cy;
      for (let xx = x0; xx <= x1; xx++) {
        const dx = xx - cx;
        if (dx * dx + dy * dy <= r2) {
          const p = (yy * w + xx) * 3;
          if (alpha >= 0.99) {
            tex[p] = col[0]; tex[p + 1] = col[1]; tex[p + 2] = col[2];
          } else {
            tex[p] = clampByte(tex[p] * (1 - alpha) + col[0] * alpha);
            tex[p + 1] = clampByte(tex[p + 1] * (1 - alpha) + col[1] * alpha);
            tex[p + 2] = clampByte(tex[p + 2] * (1 - alpha) + col[2] * alpha);
          }
        }
      }
    }
  };
  for (let k = 0; k < clusterCount; k++) {
    const bx = Math.floor(rng() * w);
    const by = Math.floor(rng() * h);
    const lobes = 3 + Math.floor(rng() * 3); // 3-5 overlapping lobes
    const baseR = rMin + Math.floor(rng() * (rMax - rMin + 1));
    const offsets = [];
    for (let l = 0; l < lobes; l++) {
      const ang = (Math.PI * 2 * l) / lobes + (rng() - 0.5) * 0.7;
      const dist = l === 0 ? 0 : Math.round(baseR * (0.45 + rng() * 0.45));
      const lx = bx + Math.round(Math.cos(ang) * dist);
      const ly = by + Math.round(Math.sin(ang) * dist);
      const lr = Math.max(2, Math.round(baseR * (0.72 + rng() * 0.35)));
      offsets.push([lx, ly, lr]);
    }
    // Pass 1: subtle bottom-right drop shadow so cluster reads as flat overhead canopy
    for (const [lx, ly, lr] of offsets) stampCircle(lx + shOff, ly + shOff, lr, SHADOW_RGB, 0.38);
    // Pass 2: overlapping multi-tone broadleaf canopy lobes
    for (const [lx, ly, lr] of offsets) {
      const shade = FOREST_CANOPY_PAL[Math.floor(rng() * FOREST_CANOPY_PAL.length)];
      stampCircle(lx, ly, lr, shade, 1);
    }
  }
  return tex;
}

function computeSobelEdges(rgb, w, h) {
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const p = i * 3;
    lum[i] = 0.299 * rgb[p] + 0.587 * rgb[p + 1] + 0.114 * rgb[p + 2];
  }
  const edge = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx = -lum[(y - 1) * w + (x - 1)] + lum[(y - 1) * w + (x + 1)]
        - 2 * lum[y * w + (x - 1)] + 2 * lum[y * w + (x + 1)]
        - lum[(y + 1) * w + (x - 1)] + lum[(y + 1) * w + (x + 1)];
      const gy = -lum[(y - 1) * w + (x - 1)] - 2 * lum[(y - 1) * w + x] - lum[(y - 1) * w + (x + 1)]
        + lum[(y + 1) * w + (x - 1)] + 2 * lum[(y + 1) * w + x] + lum[(y + 1) * w + (x + 1)];
      edge[y * w + x] = Math.hypot(gx, gy);
    }
  }
  return edge;
}

function fillWaterSpeckHoles(waterBin, w, h, excludeMask = null, maxHoleFrac = 0.015) {
  const n = w * h;
  const maxHolePx = Math.max(16, Math.round(n * maxHoleFrac));
  const visited = new Uint8Array(n);
  const q = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (waterBin[i] || visited[i]) continue;
    let head = 0, tail = 0;
    q[tail++] = i;
    visited[i] = 1;
    let touchesBorder = false;
    let touchesExclude = false;
    while (head < tail) {
      const cur = q[head++];
      const x = cur % w, y = (cur - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchesBorder = true;
      if (excludeMask && excludeMask[cur]) touchesExclude = true;
      if (x > 0 && !waterBin[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; q[tail++] = cur - 1; }
      if (x < w - 1 && !waterBin[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; q[tail++] = cur + 1; }
      if (y > 0 && !waterBin[cur - w] && !visited[cur - w]) { visited[cur - w] = 1; q[tail++] = cur - w; }
      if (y < h - 1 && !waterBin[cur + w] && !visited[cur + w]) { visited[cur + w] = 1; q[tail++] = cur + w; }
    }
    if (!touchesBorder && !touchesExclude && tail <= maxHolePx) {
      for (let k = 0; k < tail; k++) waterBin[q[k]] = 1;
    }
  }
}

function sampleBlueRippledWater(gx, gy, shoreAlpha) {
  // Smooth low-frequency depth gradient (no repeating dotted stipples that trigger pool/dock framing)
  const depth = Math.min(1, Math.max(0, (shoreAlpha - 0.45) / 0.55));
  let r, g, b;
  if (depth < 0.5) {
    const t = depth * 2;
    r = RIPPLE_WATER_PAL.shallow[0] * (1 - t) + RIPPLE_WATER_PAL.mid[0] * t;
    g = RIPPLE_WATER_PAL.shallow[1] * (1 - t) + RIPPLE_WATER_PAL.mid[1] * t;
    b = RIPPLE_WATER_PAL.shallow[2] * (1 - t) + RIPPLE_WATER_PAL.mid[2] * t;
  } else {
    const t = (depth - 0.5) * 2;
    r = RIPPLE_WATER_PAL.mid[0] * (1 - t) + RIPPLE_WATER_PAL.deep[0] * t;
    g = RIPPLE_WATER_PAL.mid[1] * (1 - t) + RIPPLE_WATER_PAL.deep[1] * t;
    b = RIPPLE_WATER_PAL.mid[2] * (1 - t) + RIPPLE_WATER_PAL.deep[2] * t;
  }
  const swell = (Math.sin(gx * 0.008 + gy * 0.014) + Math.cos(gx * 0.005 - gy * 0.011)) * 1.6;
  return [r + swell, g + swell, b + swell];
}

const args = process.argv.slice(2);
const hasFlag = (n) => args.includes(`--${n}`);
const getArg = (n, def = "") => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};

function makeS3() {
  const accountId = (process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID || "").trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY || "").trim();
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  }
  return new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
}

class Fd {
  constructor(fp) { this.fp = fp; this.fd = fs.openSync(fp, "r"); }
  getKey() { return this.fp; }
  async getBytes(offset, length) {
    const b = Buffer.allocUnsafe(length);
    const n = fs.readSync(this.fd, b, 0, length, offset);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) };
  }
  close() { try { fs.closeSync(this.fd); } catch {} }
}

async function headExists(s3, key) {
  try { await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return true; }
  catch { return false; }
}

async function downloadToFile(s3, key, outPath) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const ws = fs.createWriteStream(outPath);
  for await (const chunk of res.Body) ws.write(chunk);
  await new Promise((resolve, reject) => { ws.on("finish", resolve); ws.on("error", reject); ws.end(); });
}

function getCandidateSlugs(citiesArg) {
  if (citiesArg.trim()) {
    return [...new Set(citiesArg.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
  }
  const slugs = new Set();
  if (fs.existsSync("cities-neighborhoods.json")) {
    const d = JSON.parse(fs.readFileSync("cities-neighborhoods.json", "utf8"));
    const list = Array.isArray(d) ? d : (d.cities || d.groups?.flatMap((g) => g.cities || []) || []);
    for (const c of list) {
      const s = String(typeof c === "string" ? c : (c.slug || c.city || "")).split(":")[0].trim().toLowerCase();
      if (s) slugs.add(s);
    }
  }
  if (fs.existsSync("scripts/iso-cities.json")) {
    for (const s of JSON.parse(fs.readFileSync("scripts/iso-cities.json", "utf8"))) {
      if (s) slugs.add(String(s).trim().toLowerCase());
    }
  }
  return [...slugs].sort();
}

async function mapConcurrent(items, limit, fn) {
  let idx = 0;
  const out = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      out[cur] = await fn(items[cur], cur);
    }
  }));
  return out;
}

function morph1D(mask, w, h, radius, isDilate) {
  if (radius <= 0) return mask;
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  const target = isDilate ? 1 : 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let hit = 0;
      const x0 = Math.max(0, x - radius), x1 = Math.min(w - 1, x + radius);
      for (let kx = x0; kx <= x1; kx++) { if (mask[row + kx] === target) { hit = 1; break; } }
      tmp[row + x] = isDilate ? hit : (hit ? 0 : 1);
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius), y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let hit = 0;
      for (let ky = y0; ky <= y1; ky++) { if (tmp[ky * w + x] === target) { hit = 1; break; } }
      out[y * w + x] = isDilate ? hit : (hit ? 0 : 1);
    }
  }
  return out;
}

function boxBlurAlpha(mask, w, h, radius) {
  if (radius <= 0) {
    const out = new Float32Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = mask[i] ? 1 : 0;
    return out;
  }
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0, count = 0;
    for (let kx = 0; kx <= Math.min(w - 1, radius); kx++) { sum += mask[row + kx] ? 1 : 0; count++; }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / count;
      const addX = x + radius + 1, subX = x - radius;
      if (addX < w) { sum += mask[row + addX] ? 1 : 0; count++; }
      if (subX >= 0) { sum -= mask[row + subX] ? 1 : 0; count--; }
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0, count = 0;
    for (let ky = 0; ky <= Math.min(h - 1, radius); ky++) { sum += tmp[ky * w + x]; count++; }
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / count;
      const addY = y + radius + 1, subY = y - radius;
      if (addY < h) { sum += tmp[addY * w + x]; count++; }
      if (subY >= 0) { sum -= tmp[subY * w + x]; count--; }
    }
  }
  return out;
}

const clampByte = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

async function rasterizeSvgMask(elements, vbX, vbY, vbSize, w, h) {
  if (!elements || elements.length === 0) return null;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${vbX} ${vbY} ${vbSize} ${vbSize}">` +
    `<rect x="${vbX}" y="${vbY}" width="${vbSize}" height="${vbSize}" fill="#000000"/>${elements.join("")}</svg>`;
  const { data } = await sharp(Buffer.from(svg)).resize(w, h, { fit: "fill" }).extractChannel(0).raw().toBuffer({ resolveWithObject: true });
  return data;
}

async function readVecTile(vecPm, z, x, y) {
  for (let dz = 0; dz <= 2 && z - dz >= 0; dz++) {
    const div = 2 ** dz;
    const t = await vecPm.getZxy(z - dz, Math.floor(x / div), Math.floor(y / div)).catch(() => null);
    if (t?.data) {
      let buf = Buffer.from(t.data);
      if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
      return { buf, crop: dz ? { qx: x % div, qy: y % div, div } : null };
    }
  }
  return null;
}

async function extractInlandAndForest(mvtBuf, crop, w, h, satMask) {
  const riverPaths = [];
  const forestPaths = [];
  const buildingPaths = [];
  const roadLines = [];
  let landuseExtent = 4096;
  let buildingsExtent = 4096;
  let roadsExtent = 4096;
  let pos = 0;
  while (pos < mvtBuf.length) {
    const tag = readVarint(mvtBuf, pos); pos = tag.pos;
    const fn = tag.val >>> 3, wt = tag.val & 7;
    if (fn === 3 && wt === 2) {
      const len = readVarint(mvtBuf, pos);
      const end = len.pos + len.val;
      const layer = parseLayer(mvtBuf, len.pos, end);
      if (layer.name === "water") {
        for (const [s, e] of layer.featureSlices) {
          let f; try { f = parseFeature(mvtBuf, s, e, layer.keys, layer.values); } catch { continue; }
          if (f.geomType === 3 && f.geomStart >= 0 && (f.props.kind === "river" || f.props.kind_detail === "river")) {
            riverPaths.push(decodeGeometryPath(mvtBuf, f.geomStart, f.geomEnd, true));
          }
        }
      } else if (layer.name === "landuse") {
        landuseExtent = layer.extent;
        for (const [s, e] of layer.featureSlices) {
          let f; try { f = parseFeature(mvtBuf, s, e, layer.keys, layer.values); } catch { continue; }
          if (f.geomType !== 3 || f.geomStart < 0) continue;
          const k = String(f.props.kind || "").toLowerCase();
          const kd = String(f.props.kind_detail || "").toLowerCase();
          const lu = String(f.props.landuse || "").toLowerCase();
          const nat = String(f.props.natural || "").toLowerCase();
          if (FOREST_KINDS.has(k) || FOREST_KINDS.has(kd) || FOREST_KINDS.has(lu) || FOREST_KINDS.has(nat)) {
            forestPaths.push(decodeGeometryPath(mvtBuf, f.geomStart, f.geomEnd, true));
          }
        }
      } else if (layer.name === "buildings") {
        buildingsExtent = layer.extent;
        for (const [s, e] of layer.featureSlices) {
          let f; try { f = parseFeature(mvtBuf, s, e, layer.keys, layer.values); } catch { continue; }
          if (f.geomType !== 3 || f.geomStart < 0) continue;
          const d = decodeGeometryPath(mvtBuf, f.geomStart, f.geomEnd, true);
          if (d) buildingPaths.push(d);
        }
      } else if (layer.name === "roads") {
        roadsExtent = layer.extent;
        for (const [s, e] of layer.featureSlices) {
          let f; try { f = parseFeature(mvtBuf, s, e, layer.keys, layer.values); } catch { continue; }
          if (f.geomType !== 2 || f.geomStart < 0) continue;
          const rk = String(f.props.kind || "").toLowerCase();
          const rkd = String(f.props.kind_detail || f.props["pmap:kind_detail"] || "").toLowerCase();
          const isTunnel = f.props.is_tunnel === true || String(f.props.tunnel || "").toLowerCase() === "yes" || rkd === "tunnel";
          if (rk === "path" || rk === "aerialway" || rk === "ferry" || rkd === "ferry" || isTunnel) continue;
          const d = decodeGeometryPath(mvtBuf, f.geomStart, f.geomEnd, false);
          if (!d) continue;
          const width =
            rk === "highway" || rk === "motorway" || rk === "trunk" ? 26
              : rk === "major_road" || rk === "primary" || rk === "secondary" || rk === "rail" ? 20
                : 14;
          roadLines.push({ d, width });
        }
      }
      pos = end;
    } else pos = skipField(mvtBuf, pos, wt);
  }

  const { extent, oceanPaths, largeWaterPaths, bridges } = decodeWaterAndBridgesFromMvt(mvtBuf);
  const vbSize = crop ? extent / crop.div : extent;
  const vbX = crop ? crop.qx * vbSize : 0;
  const vbY = crop ? crop.qy * vbSize : 0;
  const pxToMvt = vbSize / w;
  const luVbSize = crop ? landuseExtent / crop.div : landuseExtent;
  const luVbX = crop ? crop.qx * luVbSize : 0;
  const luVbY = crop ? crop.qy * luVbSize : 0;
  const bVbSize = crop ? buildingsExtent / crop.div : buildingsExtent;
  const bVbX = crop ? crop.qx * bVbSize : 0;
  const bVbY = crop ? crop.qy * bVbSize : 0;
  const rVbSize = crop ? roadsExtent / crop.div : roadsExtent;
  const rVbX = crop ? crop.qx * rVbSize : 0;
  const rVbY = crop ? crop.qy * rVbSize : 0;
  const rPxToMvt = rVbSize / w;

  const [oceanRaw, lakeRaw, riverRaw, bridgeRaw, forestRaw, buildingRaw, roadRaw] = await Promise.all([
    rasterizeSvgMask((oceanPaths || []).map((d) => `<path fill="#ffffff" fill-rule="evenodd" d="${d}"/>`), vbX, vbY, vbSize, w, h),
    rasterizeSvgMask((largeWaterPaths || []).map((d) => `<path fill="#ffffff" fill-rule="evenodd" d="${d}"/>`), vbX, vbY, vbSize, w, h),
    rasterizeSvgMask(riverPaths.map((d) => `<path fill="#ffffff" fill-rule="evenodd" d="${d}"/>`), vbX, vbY, vbSize, w, h),
    rasterizeSvgMask((bridges || []).map((b) => `<path fill="none" stroke="#ffffff" stroke-width="${(b.width * pxToMvt).toFixed(2)}" stroke-linecap="round" stroke-linejoin="round" d="${b.d}"/>`), vbX, vbY, vbSize, w, h),
    rasterizeSvgMask(forestPaths.map((d) => `<path fill="#ffffff" fill-rule="evenodd" d="${d}"/>`), luVbX, luVbY, luVbSize, w, h),
    rasterizeSvgMask(buildingPaths.map((d) => `<path fill="#ffffff" fill-rule="evenodd" d="${d}"/>`), bVbX, bVbY, bVbSize, w, h),
    rasterizeSvgMask(roadLines.map((r) => `<path fill="none" stroke="#ffffff" stroke-width="${(r.width * rPxToMvt).toFixed(2)}" stroke-linecap="round" stroke-linejoin="round" d="${r.d}"/>`), rVbX, rVbY, rVbSize, w, h),
  ]);

  const n = w * h;
  const inlandMask = new Uint8Array(n);
  if (lakeRaw) {
    let cnt = 0;
    for (let i = 0; i < n; i++) if (lakeRaw[i] >= 128 && satMask[i] && (!bridgeRaw || bridgeRaw[i] < 128)) { inlandMask[i] = 1; cnt++; }
    if (cnt / n < 0.015) inlandMask.fill(0);
  }
  if (riverRaw) {
    let tot = 0, conf = 0;
    for (let i = 0; i < n; i++) if (riverRaw[i] >= 128 && (!bridgeRaw || bridgeRaw[i] < 128)) { tot++; if (satMask[i]) conf++; }
    if (tot / n >= 0.015 && conf / Math.max(1, tot) >= 0.15) {
      for (let i = 0; i < n; i++) if (riverRaw[i] >= 128 && (!bridgeRaw || bridgeRaw[i] < 128)) inlandMask[i] = 1;
    }
  }
  return { inlandMask, oceanRaw, forestRaw, buildingRaw, roadRaw, bridgeRaw };
}

async function encodeTile(buf, w, h, tileType) {
  const s = sharp(buf, { raw: { width: w, height: h, channels: 3 } });
  if (tileType === 2) return s.png().toBuffer();
  if (tileType === 4) return s.webp({ quality: 90 }).toBuffer();
  return s.jpeg({ quality: 90 }).toBuffer();
}

const gammaLut = new Uint8Array(256);
for (let v = 0; v < 256; v++) gammaLut[v] = Math.round(255 * Math.pow(v / 255, 0.78));

async function processCity(s3, slug) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `satpatch-${slug}-`));
  const satPath = path.join(tmpDir, `${slug}-satellite.pmtiles`);
  const vecPath = path.join(tmpDir, `${slug}.pmtiles`);
  const outSatPath = path.join(tmpDir, `${slug}-satellite-patched-v6.pmtiles`);
  const outMaskPath = path.join(tmpDir, `${slug}-watermask-v2.pmtiles`);
  const outForestMaskPath = path.join(tmpDir, `${slug}-forestmask-v2.pmtiles`);
  let satFd = null, vecFd = null;
  try {
    console.log(`[${slug}] downloading satellite & vector PMTiles...`);
    await Promise.all([
      downloadToFile(s3, `data/${slug}-2d/${slug}-satellite.pmtiles`, satPath),
      downloadToFile(s3, `data/${slug}-2d/${slug}.pmtiles`, vecPath),
    ]);
    satFd = new Fd(satPath);
    vecFd = new Fd(vecPath);
    const satPm = new PMTiles(satFd);
    const vecPm = new PMTiles(vecFd);
    const h = await satPm.getHeader();
    const meta = (await satPm.getMetadata()) || {};

    const tileMap = new Map();
    const maxZoomCoords = [];
    const root = await satPm.cache.getDirectory(satPm.source, h.rootDirectoryOffset, h.rootDirectoryLength, h);
    for (const e of root) {
      const entries = e.runLength === 0 ? await satPm.cache.getDirectory(satPm.source, h.leafDirectoryOffset + e.offset, e.length, h) : [e];
      for (const le of entries) {
        if (le.runLength === 0) continue;
        for (let i = 0; i < le.runLength; i++) {
          const [z, x, y] = tileIdToZxy(le.tileId + i);
          const res = await satPm.getZxy(z, x, y).catch(() => null);
          if (!res?.data) continue;
          const data = Buffer.from(res.data);
          tileMap.set(`${z}/${x}/${y}`, { z, x, y, data });
          if (z === h.maxZoom) maxZoomCoords.push({ z, x, y, data });
        }
      }
    }

    let tileW = 256, tileH = 256;
    const maskRecords = [];
    const forestMaskRecords = [];
    const patchedSet = new Set();

    await mapConcurrent(maxZoomCoords, 4, async ({ z, x, y, data }) => {
      const img = sharp(data);
      const md = await img.metadata();
      const w = md.width || 256, ht = md.height || 256;
      tileW = w; tileH = ht;
      const { data: rgb } = await img.removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const rawSatMask = buildSatelliteWaterMask({ data: rgb, width: w, height: ht });
      const rawSatForestMask = buildSatelliteForestMask({ data: rgb, width: w, height: ht }, rawSatMask);
      maskRecords.push({ z, x, y, data: await sharp(Buffer.from(rawSatMask), { raw: { width: w, height: ht, channels: 1 } }).png().toBuffer() });

      const satMask = new Uint8Array(w * ht);
      for (let i = 0; i < satMask.length; i++) satMask[i] = rawSatMask[i] >= 128 ? 1 : 0;

      const vecTile = await readVecTile(vecPm, z, x, y);
      if (!vecTile) {
        forestMaskRecords.push({ z, x, y, data: await sharp(Buffer.from(rawSatForestMask), { raw: { width: w, height: ht, channels: 1 } }).png().toBuffer() });
        return;
      }

      const ocean = z === 14 ? await buildZ14WaterMask(vecPm, x, y, w, true, satMask).catch(() => null) : null;
      const { inlandMask, oceanRaw, forestRaw, buildingRaw, roadRaw, bridgeRaw } = await extractInlandAndForest(vecTile.buf, vecTile.crop, w, ht, satMask);

      const n = w * ht;
      const roadBin = new Uint8Array(n);
      const bridgeBin = new Uint8Array(n);
      if (roadRaw) {
        for (let i = 0; i < n; i++) if (roadRaw[i] >= 128) roadBin[i] = 1;
      }
      if (bridgeRaw) {
        for (let i = 0; i < n; i++) if (bridgeRaw[i] >= 128) bridgeBin[i] = 1;
      }
      // Cut out ONLY real above-water bridges (is_bridge) from water, never
      // undersea tunnels or ferry routes or arbitrary surface road dilations.
      const roadBridgeMask = bridgeRaw ? morph1D(bridgeBin, w, ht, Math.max(1, Math.round(w / 256)), true) : null;
      const waterBin = new Uint8Array(n);
      const mudflatBin = new Uint8Array(n);
      const forestBin = new Uint8Array(n);
      const forestLayerOut = new Uint8Array(n);
      let waterPx = 0, mudPx = 0, forestPx = 0;
      for (let i = 0; i < n; i++) {
        const isOcean = ocean && ocean.mask[i] >= 128;
        const inOsmOcean = oceanRaw && oceanRaw[i] >= 128;
        const isRoad = roadBin[i] === 1;
        const isBuiltOrRoad = (buildingRaw && buildingRaw[i] >= 128) || isRoad;
        if ((isOcean || inlandMask[i]) && !(roadBridgeMask && roadBridgeMask[i])) {
          waterBin[i] = 1; waterPx++;
          if (isOcean && rawSatMask[i] >= 128 && rawSatMask[i] < 224) { mudflatBin[i] = 1; mudPx++; }
        } else if (!isBuiltOrRoad && !inOsmOcean && ((forestRaw && forestRaw[i] >= 128) || rawSatForestMask[i] >= 128)) {
          forestBin[i] = 1;
          forestLayerOut[i] = 255;
          forestPx++;
        }
      }
      if (waterPx > 0) fillWaterSpeckHoles(waterBin, w, ht, roadBridgeMask);
      forestMaskRecords.push({ z, x, y, data: await sharp(Buffer.from(forestLayerOut), { raw: { width: w, height: ht, channels: 1 } }).png().toBuffer() });
      if (waterPx === 0 && forestPx === 0) return;

      const claheSize = 16;
      const [{ data: smoothRgb }, { data: cleanUrbanRgb }] = await Promise.all([
        sharp(rgb, { raw: { width: w, height: ht, channels: 3 } }).blur(w >= 512 ? 8 : 4).raw().toBuffer({ resolveWithObject: true }),
        sharp(rgb, { raw: { width: w, height: ht, channels: 3 } }).median(3).clahe({ width: claheSize, height: claheSize, maxSlope: 3 }).sharpen({ sigma: 1.0, m1: 1.2, m2: 2.0 }).raw().toBuffer({ resolveWithObject: true }),
      ]);
      const urbanEdges = computeSobelEdges(cleanUrbanRgb, w, ht);
      const rClose = w >= 512 ? 2 : 1;
      const rFeather = w >= 512 ? 3 : 1;
      const rForestClose = w >= 512 ? 6 : 3;
      const rForestFeather = w >= 512 ? 5 : 2;
      const rSeawall = Math.max(2, Math.round((w * 3) / 512));
      if (forestPx > 0) {
        // Morphologically close small dark shadow holes inside forest_mask so they never read as ponds
        const fClosed = morph1D(morph1D(forestBin, w, ht, rForestClose, true), w, ht, rForestClose, false);
        for (let i = 0; i < n; i++) {
          const isBuiltOrRoad = (buildingRaw && buildingRaw[i] >= 128) || roadBin[i] === 1;
          if (fClosed[i] && !waterBin[i] && !isBuiltOrRoad) forestBin[i] = 1;
        }
      }
      const wAlpha = waterPx > 0 ? boxBlurAlpha(morph1D(morph1D(morph1D(waterBin, w, ht, rClose, true), w, ht, rClose, false), w, ht, rClose, false), w, ht, rFeather) : null;
      const shoreAlpha = waterPx > 0 ? boxBlurAlpha(waterBin, w, ht, Math.max(3, Math.round(w / 42))) : null;
      const fAlpha = forestPx > 0 ? boxBlurAlpha(forestBin, w, ht, rForestFeather) : null;
      const forestTex = forestPx > 0 ? buildForestCanopyTexture(w, ht, (x * 73856093) ^ (y * 19349663) ^ 42) : null;
      const seawallBin = new Uint8Array(n);
      const seawallHalo = new Uint8Array(n);
      if (waterPx > 0) {
        const wDilated = morph1D(waterBin, w, ht, rSeawall, true);
        const wHalo = morph1D(waterBin, w, ht, rSeawall + 2, true);
        for (let i = 0; i < n; i++) {
          const isBridge = roadBridgeMask && roadBridgeMask[i];
          if (wDilated[i] && !waterBin[i] && !isBridge) seawallBin[i] = 1;
          if (wHalo[i] && !waterBin[i]) seawallHalo[i] = 1;
        }
      }
      const ROOF_SPECK_PAL = [[168, 128, 102], [152, 98, 82], [132, 138, 148], [176, 146, 118]];

      const out = Buffer.from(cleanUrbanRgb);
      for (let i = 0; i < n; i++) {
        const p = i * 3;
        const wA = wAlpha ? wAlpha[i] : 0;
        const fA = fAlpha ? fAlpha[i] : 0;
        const isRoad = roadBin[i] === 1;
        if (wA > 0.005 && !isRoad) {
          // Overwrite 100% of water mask with smooth procedural water (zero raw boat/debris speck bleed-through)
          const k = wA;
          const px = i % w, py = (i - px) / w;
          const gx = (x * w + px) * (1024 / w);
          const gy = (y * ht + py) * (1024 / ht);
          const [tR, tG, tB] = sampleBlueRippledWater(gx, gy, shoreAlpha ? shoreAlpha[i] : 1);
          out[p] = clampByte(cleanUrbanRgb[p] * (1 - k) + tR * k);
          out[p + 1] = clampByte(cleanUrbanRgb[p + 1] * (1 - k) + tG * k);
          out[p + 2] = clampByte(cleanUrbanRgb[p + 2] * (1 - k) + tB * k);
        } else if (fA > 0.005 && !isRoad) {
          const k = 0.72 * fA;
          const smL = (0.299 * smoothRgb[p] + 0.587 * smoothRgb[p + 1] + 0.114 * smoothRgb[p + 2]) / 255;
          const pxL = (0.299 * rgb[p] + 0.587 * rgb[p + 1] + 0.114 * rgb[p + 2]) / 255;
          const detail = (pxL - smL) * 1.05;
          const sc = Math.max(0.78, Math.min(1.22, 0.96 + 0.14 * smL + detail));
          out[p] = clampByte(cleanUrbanRgb[p] * (1 - k) + forestTex[p] * sc * k);
          out[p + 1] = clampByte(cleanUrbanRgb[p + 1] * (1 - k) + forestTex[p + 1] * sc * k);
          out[p + 2] = clampByte(cleanUrbanRgb[p + 2] * (1 - k) + forestTex[p + 2] * sc * k);
        } else {
          // Lift dark urban/ravine shadows & shift warm so Flux never mistakes dark pockets for ponds
          const maxC = Math.max(out[p], out[p + 1], out[p + 2]);
          const lum = 0.299 * out[p] + 0.587 * out[p + 1] + 0.114 * out[p + 2];
          if (!isRoad && maxC < 90) {
            // Shift dark non-road shadow pockets toward warm earthy olive-brown (#555F41)
            const dk = 0.42;
            out[p] = clampByte(out[p] * (1 - dk) + 85 * dk);
            out[p + 1] = clampByte(out[p + 1] * (1 - dk) + 95 * dk);
            out[p + 2] = clampByte(out[p + 2] * (1 - dk) + 65 * dk);
          } else if (lum > 110) {
            out[p] = clampByte(out[p] * 1.08);
            out[p + 1] = clampByte(out[p + 1] * 1.08);
            out[p + 2] = clampByte(out[p + 2] * 1.08);
          }
          // Subtle warm tint on urban blocks (+8 R, -5 B) to suppress blue-pool confusion
          if (!isRoad && !seawallHalo[i]) {
            out[p] = clampByte(out[p] + 8);
            out[p + 2] = clampByte(out[p + 2] - 5);
          }
          // Subtle dark structural edge overlay on urban roof/road lines (never on seawall halo)
          if (!seawallHalo[i] && urbanEdges[i] > 55) {
            const ek = Math.min(0.28, ((urbanEdges[i] - 55) / 180) * 0.28);
            out[p] = clampByte(out[p] * (1 - ek) + 42 * ek);
            out[p + 1] = clampByte(out[p + 1] * (1 - ek) + 42 * ek);
            out[p + 2] = clampByte(out[p + 2] * (1 - ek) + 42 * ek);
          }
          // Subtle crisp asphalt (#4A4A4A) on OSM roads/highways/bridges (no pale white plaza-fence outlines)
          if (isRoad) {
            const rk = 0.42;
            out[p] = clampByte(out[p] * (1 - rk) + 74 * rk);
            out[p + 1] = clampByte(out[p + 1] * (1 - rk) + 74 * rk);
            out[p + 2] = clampByte(out[p + 2] * (1 - rk) + 74 * rk);
          } else if (buildingRaw && buildingRaw[i] >= 128) {
            // Subtle deterministic 2x2 warm/terracotta/slate roof highlights on OSM building footprints
            const bx = (i % w) >> 1, by = ((i - (i % w)) / w) >> 1;
            const h2 = ((bx * 374761393 + by * 668265263) ^ (x * 1442695041)) >>> 0;
            if ((h2 & 3) === 0) {
              const rc = ROOF_SPECK_PAL[(h2 >>> 2) & 3];
              const bk = 0.34;
              out[p] = clampByte(out[p] * (1 - bk) + rc[0] * bk);
              out[p + 1] = clampByte(out[p + 1] * (1 - bk) + rc[1] * bk);
              out[p + 2] = clampByte(out[p + 2] * (1 - bk) + rc[2] * bk);
            }
          }
        }
        if (seawallBin[i] && !isRoad) {
          // Crisp 2-3px pale-grey/sand shoreline fence (#C8C2B6) with zero dark outline artifact
          const sk = 0.92;
          out[p] = clampByte(cleanUrbanRgb[p] * (1 - sk) + SEAWALL_RGB[0] * sk);
          out[p + 1] = clampByte(cleanUrbanRgb[p + 1] * (1 - sk) + SEAWALL_RGB[1] * sk);
          out[p + 2] = clampByte(cleanUrbanRgb[p + 2] * (1 - sk) + SEAWALL_RGB[2] * sk);
        }
      }
      tileMap.set(`${z}/${x}/${y}`, { z, x, y, data: await encodeTile(out, w, ht, h.tileType) });
      patchedSet.add(`${z}/${x}/${y}`);
    });

    // Propagate patched z14 tiles smoothly into z13..z10 overview tiles
    const hw = Math.floor(tileW / 2), hh = Math.floor(tileH / 2);
    for (let pz = h.maxZoom - 1; pz >= Math.max(h.minZoom, 10); pz--) {
      for (const [k, rec] of [...tileMap.entries()]) {
        if (rec.z !== pz) continue;
        let hasPatchedChild = false;
        const comps = [];
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const ck = `${pz + 1}/${rec.x * 2 + dx}/${rec.y * 2 + dy}`;
            if (patchedSet.has(ck)) hasPatchedChild = true;
            const ch = tileMap.get(ck);
            if (ch) comps.push({ input: await sharp(ch.data).resize(hw, hh).toBuffer(), left: dx * hw, top: dy * hh });
          }
        }
        if (hasPatchedChild && comps.length === 4) {
          const compBuf = await sharp({ create: { width: tileW, height: tileH, channels: 3, background: { r: 0, g: 0, b: 0 } } })
            .composite(comps).removeAlpha().raw().toBuffer();
          tileMap.set(k, { z: pz, x: rec.x, y: rec.y, data: await encodeTile(compBuf, tileW, tileH, h.tileType) });
          patchedSet.add(k);
        }
      }
    }

    const bounds = [h.minLon ?? -180, h.minLat ?? -85, h.maxLon ?? 180, h.maxLat ?? 85];
    const center = [h.centerLon ?? 0, h.centerLat ?? 0];
    writePmtilesV3(outSatPath, [...tileMap.values()], {
      tileType: h.tileType || 3, minZoom: h.minZoom, maxZoom: h.maxZoom,
      bounds, centerZoom: h.centerZoom ?? h.maxZoom, center,
      metadata: { ...meta, patchedVersion: "v6", source: `data/${slug}-2d/${slug}-satellite.pmtiles` },
    });
    if (maxZoomCoords.length) {
      await verifyPmtilesV3(outSatPath, maxZoomCoords[0]);
    }
    writePmtilesV3(outMaskPath, maskRecords, {
      tileType: 2, minZoom: h.maxZoom, maxZoom: h.maxZoom,
      bounds, centerZoom: h.maxZoom, center,
      metadata: { provenance: "satellite-watermask-v2", source: `data/${slug}-2d/${slug}-satellite.pmtiles` },
    });
    writePmtilesV3(outForestMaskPath, forestMaskRecords, {
      tileType: 2, minZoom: h.maxZoom, maxZoom: h.maxZoom,
      bounds, centerZoom: h.maxZoom, center,
      metadata: { provenance: "satellite-forestmask-v2", source: `data/${slug}-2d/${slug}-satellite.pmtiles` },
    });

    const localOut = getArg("local-out");
    if (localOut) {
      fs.mkdirSync(localOut, { recursive: true });
      fs.copyFileSync(outSatPath, path.join(localOut, `${slug}-satellite-patched-v6.pmtiles`));
      fs.copyFileSync(outMaskPath, path.join(localOut, `${slug}-watermask-v2.pmtiles`));
      fs.copyFileSync(outForestMaskPath, path.join(localOut, `${slug}-forestmask-v2.pmtiles`));
    }
    const backupDay = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const liveKey = `data/${slug}-2d/${slug}-satellite-patched-v6.pmtiles`;
    const backupKey = `backups/pmtiles/${backupDay}/${slug}-satellite-patched-v6.pmtiles`;
    if ((await headExists(s3, liveKey)) && !(await headExists(s3, backupKey))) {
      await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${liveKey}`, Key: backupKey }));
      console.log(`[${slug}] pre-patch snapshot saved -> ${backupKey}`);
    }
    await Promise.all([
      s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: liveKey, Body: fs.readFileSync(outSatPath), ContentType: "application/octet-stream", CacheControl: "public, max-age=604800" })),
      s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: `data/${slug}-2d/${slug}-watermask-v2.pmtiles`, Body: fs.readFileSync(outMaskPath), ContentType: "application/octet-stream", CacheControl: "public, max-age=604800" })),
      s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: `data/${slug}-2d/${slug}-forestmask-v2.pmtiles`, Body: fs.readFileSync(outForestMaskPath), ContentType: "application/octet-stream", CacheControl: "public, max-age=604800" })),
    ]);
    console.log(`[${slug}] uploaded satellite-patched-v6 (${tileMap.size} tiles, ${patchedSet.size} patched) + watermask-v2 (${maskRecords.length} tiles) + forestmask-v2 (${forestMaskRecords.length} tiles)`);
  } finally {
    satFd?.close();
    vecFd?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const s3 = makeS3();
if (hasFlag("plan")) {
  const candidates = getCandidateSlugs(getArg("cities"));
  const force = hasFlag("force") || process.env.INPUT_FORCE === "true";
  const chunkSize = Math.max(1, Number(getArg("chunk-size", process.env.INPUT_CHUNK_SIZE || "4")) || 4);
  const ready = [];
  await mapConcurrent(candidates, 12, async (slug) => {
    const [hasSat, hasVec] = await Promise.all([
      headExists(s3, `data/${slug}-2d/${slug}-satellite.pmtiles`),
      headExists(s3, `data/${slug}-2d/${slug}.pmtiles`),
    ]);
    if (!hasSat || !hasVec) return;
    if (!force && await headExists(s3, `data/${slug}-2d/${slug}-satellite-patched-v6.pmtiles`)) return;
    ready.push(slug);
  });
  ready.sort();
  const chunks = [];
  for (let i = 0; i < ready.length; i += chunkSize) chunks.push(ready.slice(i, i + chunkSize).join(","));
  const out = getArg("out", "chunks.json");
  fs.writeFileSync(out, JSON.stringify(chunks));
  console.log(`Planned ${ready.length} city/cities in ${chunks.length} chunk(s)`);
} else {
  const list = getCandidateSlugs(getArg("cities"));
  if (!list.length) throw new Error("No --cities supplied");
  for (const slug of list) await processCity(s3, slug);
}
