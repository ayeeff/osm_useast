#!/usr/bin/env node
/**
 * build_proxyinput_pmtiles.mjs
 *
 * 1) Optionally removes old z14/z15 base-tile cells under `tmp/base-tiles/<city>/`
 *    in R2 `globe` (`--delete-base-tiles`).
 * 2) Renders the entire city's seamless orthographic z15 (512x512) proxy input
 *    archive (`data/<city>-2d/<city>-proxyinput.pmtiles`) covering every z14 quad
 *    in `<city>-satellite.pmtiles` (or `--bbox`), with 0.0px seam error.
 * 3) Uploads a 3x3 (1536x1536) visual verification stitch to
 *    `tmp/proxyinput-verify/<city>-3x3.png`.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import https from "node:https";
import sharp from "sharp";
import { PMTiles, tileIdToZxy } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import Pbf from "pbf";
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { writePmtilesV3, verifyPmtilesV3 } from "./lib/pmtiles_v3_writer.mjs";

const BUCKET = process.env.R2_BUCKET || "globe";
const OVERTURE_RELEASE = process.env.OVERTURE_RELEASE || "2026-12-16.0";
const OVERTURE_BUILDINGS_URL =
  process.env.OVERTURE_BUILDINGS_PMTILES ||
  `https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${OVERTURE_RELEASE}/buildings.pmtiles`;
const OVERTURE_TRANSPORT_URL =
  process.env.OVERTURE_TRANSPORT_PMTILES ||
  `https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${OVERTURE_RELEASE}/transportation.pmtiles`;

const ROOF_TONES = ["#d2603e", "#546072", "#d8a252"];
const TOWER_ROOF_TONES = ["#7c90a4", "#9aa5b0", "#b8a894", "#63778c"];
const EARTH_BG = "#c8c0b0";
const PARK_FILL = "#9eb585";
const WATER_FILL = "#4c8ca8";
const ROAD_STROKE = "#2d3139";
const BLD_STROKE = "#1e222a";

const GREEN_KINDS = new Set([
  "park", "forest", "wood", "grass", "meadow", "garden", "scrub",
  "golf_course", "nature_reserve", "recreation_ground", "orchard",
  "vineyard", "village_green", "allotments", "cemetery", "national_park",
  "wetland", "heath", "grassland", "trees",
]);

function parseArgs(argv) {
  const out = {
    city: "",
    bbox: "",
    workDir: "work/proxyinput",
    concurrency: 12,
    format: "webp",
    upload: false,
    deleteBaseTiles: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--city") out.city = argv[++i];
    else if (a === "--bbox") out.bbox = argv[++i];
    else if (a === "--work-dir") out.workDir = argv[++i];
    else if (a === "--concurrency") out.concurrency = Math.max(1, Number(argv[++i]) || 12);
    else if (a === "--format") out.format = argv[++i];
    else if (a === "--upload") out.upload = true;
    else if (a === "--delete-base-tiles") out.deleteBaseTiles = true;
    else if (a === "--force") out.force = true;
  }
  if (!out.city) throw new Error("--city <slug> required");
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

class FdSource {
  constructor(p) { this.p = p; this.fd = fs.openSync(p, "r"); }
  getKey() { return this.p; }
  async getBytes(o, l) {
    const b = Buffer.alloc(l);
    fs.readSync(this.fd, b, 0, l, o);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + l) };
  }
}

const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 24 });
class HttpsSource {
  constructor(url) { this.url = url; }
  getKey() { return this.url; }
  getBytes(offset, length) {
    return new Promise((resolve, reject) => {
      const attempt = (n) => {
        const req = https.get(
          this.url,
          { agent: httpsAgent, headers: { Range: `bytes=${offset}-${offset + length - 1}` }, timeout: 25000 },
          (res) => {
            if ((res.statusCode >= 500 || res.statusCode === 429) && n < 5) {
              res.resume();
              return setTimeout(() => attempt(n + 1), 600 * (n + 1));
            }
            const chunks = [];
            res.on("data", (d) => chunks.push(d));
            res.on("end", () => {
              const b = Buffer.concat(chunks);
              resolve({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) });
            });
            res.on("error", (err) => (n < 5 ? setTimeout(() => attempt(n + 1), 600 * (n + 1)) : reject(err)));
          }
        );
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", (err) => (n < 5 ? setTimeout(() => attempt(n + 1), 600 * (n + 1)) : reject(err)));
      };
      attempt(0);
    });
  }
}

async function deletePrefixR2(s3, prefix) {
  let token;
  let totalDeleted = 0;
  do {
    const list = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }));
    const keys = (list.Contents || []).map((o) => ({ Key: o.Key }));
    if (keys.length > 0) {
      for (let i = 0; i < keys.length; i += 1000) {
        const batch = keys.slice(i, i + 1000);
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: batch, Quiet: true } }));
            break;
          } catch (err) {
            if (attempt === 3) throw err;
            await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
          }
        }
        totalDeleted += batch.length;
      }
      if (totalDeleted % 5000 === 0) console.log(`  deleted ${totalDeleted} objects under ${prefix}...`);
    }
    token = list.IsTruncated ? list.NextContinuationToken : undefined;
  } while (token);
  console.log(`DELETED R2 prefix ${prefix}: ${totalDeleted} objects removed`);
  return totalDeleted;
}

async function headObjectSize(s3, key) {
  try {
    const r = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return Number(r.ContentLength || 0);
  } catch {
    return 0;
  }
}

async function tryDownloadR2(s3, key, localPath) {
  if (fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) return localPath;
  try {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
    const buf = Buffer.from(await r.Body.transformToByteArray());
    fs.writeFileSync(localPath, buf);
    console.log(`downloaded ${key} (${(buf.length / 1e6).toFixed(1)} MB)`);
    return localPath;
  } catch (err) {
    console.log(`optional/missing R2 ${key}: ${err.name || err.message}`);
    return null;
  }
}

async function uploadFileR2(s3, filePath, key, contentType) {
  const stat = fs.statSync(filePath);
  const partSize = 16 * 1024 * 1024;
  if (stat.size <= partSize) {
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: fs.readFileSync(filePath), ContentType: contentType }));
    console.log(`UPLOADED R2: ${BUCKET}/${key} (${(stat.size / 1e6).toFixed(1)} MB)`);
    return;
  }
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: key, ContentType: contentType }));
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
          try {
            res = await s3.send(new UploadPartCommand({ Bucket: BUCKET, Key: key, UploadId, PartNumber: pIdx + 1, Body: buf }));
            break;
          } catch (err) {
            if (attempt === 3) throw err;
            await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          }
        }
        parts[pIdx] = { ETag: res.ETag, PartNumber: pIdx + 1 };
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, totalParts) }, () => upWorker()));
    await s3.send(new CompleteMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId, MultipartUpload: { Parts: parts } }));
  } catch (err) {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId })).catch(() => {});
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  console.log(`UPLOADED R2: ${BUCKET}/${key} (${(stat.size / 1e6).toFixed(1)} MB, ${totalParts} parts)`);
}

function decodeMvt(data) {
  let buf = Buffer.from(data);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
  return new VectorTile(new Pbf(buf));
}

function ringToSvgPath(rings, ox, oy, scale) {
  let d = "";
  for (const ring of rings) {
    if (ring.length < 3) continue;
    d += `M${(ox + ring[0].x * scale).toFixed(1)},${(oy + ring[0].y * scale).toFixed(1)}`;
    for (let i = 1; i < ring.length; i++) d += `L${(ox + ring[i].x * scale).toFixed(1)},${(oy + ring[i].y * scale).toFixed(1)}`;
    d += "Z";
  }
  return d;
}

function lineToSvgPath(lines, ox, oy, scale) {
  let d = "";
  for (const line of lines) {
    if (line.length < 2) continue;
    d += `M${(ox + line[0].x * scale).toFixed(1)},${(oy + line[0].y * scale).toFixed(1)}`;
    for (let i = 1; i < line.length; i++) d += `L${(ox + line[i].x * scale).toFixed(1)},${(oy + line[i].y * scale).toFixed(1)}`;
  }
  return d;
}

function hashToneFrom(arr, gx, gy) {
  const qx = Math.round(gx / 8), qy = Math.round(gy / 8);
  const h = (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663)) >>> 0;
  return arr[h % arr.length];
}

function hashTone(gx, gy) {
  return hashToneFrom(ROOF_TONES, gx, gy);
}

function roadWidth(props) {
  const k = String(props.kind || props.class || "");
  const d = String(props.kind_detail || props.subclass || "");
  if (k === "highway" || d === "motorway" || d === "trunk") return 5.0;
  if (k === "major_road" || d === "primary" || d === "secondary") return 3.6;
  if (d === "tertiary") return 2.8;
  if (k === "minor_road" || d === "residential" || d === "unclassified") return 2.0;
  if (k === "path" || d === "footway" || d === "service" || d === "track") return 1.3;
  return 1.8;
}

async function renderZ14Quad({ z14x, z14y, pmBase, pmSat, pmOvertureBld, pmLocalBld, pmOvertureTrans, format }) {
  const parkPaths = [], waterPaths = [], minorRoadLines = [], allRoadLines = [], bldBoxes = [], allBldPaths = [];
  const roadBuckets = new Map();
  const bldBuckets = new Map(ROOF_TONES.map((c) => [c, []]));

  let sawRoads = false;
  if (pmBase) {
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const x15 = z14x * 2 + dx, y15 = z14y * 2 + dy;
        let t = await pmBase.getZxy(15, x15, y15);
        let zUsed = 15;
        if (!t) { t = await pmBase.getZxy(14, z14x, z14y); zUsed = 14; }
        if (!t) continue;
        const vt = decodeMvt(t.data);
        const fx = zUsed === 15 ? dx * 512 : 0, fy = zUsed === 15 ? dy * 512 : 0;
        const span = zUsed === 15 ? 512 : 1024;

        for (const lname of ["landcover", "landuse"]) {
          const layer = vt.layers[lname]; if (!layer) continue;
          const sc = span / layer.extent;
          for (let i = 0; i < layer.length; i++) {
            const f = layer.feature(i); if (f.type !== 3) continue;
            if (!GREEN_KINDS.has(String(f.properties.kind || f.properties.kind_detail || ""))) continue;
            const d = ringToSvgPath(f.loadGeometry(), fx, fy, sc);
            if (d) parkPaths.push(d);
          }
        }
        const wLayer = vt.layers.water;
        if (wLayer) {
          const sc = span / wLayer.extent;
          for (let i = 0; i < wLayer.length; i++) {
            const f = wLayer.feature(i);
            const geom = f.loadGeometry();
            if (f.type === 3) { const d = ringToSvgPath(geom, fx, fy, sc); if (d) waterPaths.push(d); }
            else if (f.type === 2) {
              const d = lineToSvgPath(geom, fx, fy, sc); if (d) waterPaths.push(d);
              for (const ln of geom) allRoadLines.push({ pts: ln.map((p) => ({ x: fx + p.x * sc, y: fy + p.y * sc })), w: 6 });
            }
          }
        }
        const rLayer = vt.layers.roads;
        if (rLayer && rLayer.length > 0) {
          sawRoads = true;
          const sc = span / rLayer.extent;
          for (let i = 0; i < rLayer.length; i++) {
            const f = rLayer.feature(i); if (f.type !== 2) continue;
            const w = roadWidth(f.properties);
            const geom = f.loadGeometry();
            const d = lineToSvgPath(geom, fx, fy, sc); if (!d) continue;
            if (!roadBuckets.has(w)) roadBuckets.set(w, []);
            roadBuckets.get(w).push(d);
            const k = String(f.properties.kind || f.properties.class || "");
            const kd = String(f.properties.kind_detail || f.properties.subclass || "");
            const isMinor = k === "minor_road" || k === "path" || kd === "residential" || kd === "unclassified" || kd === "service" || kd === "living_street" || w <= 2.8;
            for (const ln of geom) {
              const pts = ln.map((p) => ({ x: fx + p.x * sc, y: fy + p.y * sc }));
              allRoadLines.push({ pts, w });
              if (isMinor && pts.length >= 2) minorRoadLines.push(pts);
            }
          }
        }
        if (zUsed === 14) break;
      }
    }
  }

  if (!sawRoads && pmOvertureTrans) {
    const t = await pmOvertureTrans.getZxy(14, z14x, z14y).catch(() => null);
    if (t && t.data.byteLength > 0) {
      const vt = decodeMvt(t.data);
      const rLayer = vt.layers.segment || vt.layers.transportation || Object.values(vt.layers)[0];
      if (rLayer) {
        const sc = 1024 / rLayer.extent;
        for (let i = 0; i < rLayer.length; i++) {
          const f = rLayer.feature(i); if (f.type !== 2) continue;
          const w = roadWidth(f.properties);
          const geom = f.loadGeometry();
          const d = lineToSvgPath(geom, 0, 0, sc); if (!d) continue;
          if (!roadBuckets.has(w)) roadBuckets.set(w, []);
          roadBuckets.get(w).push(d);
          for (const ln of geom) {
            const pts = ln.map((p) => ({ x: p.x * sc, y: p.y * sc }));
            allRoadLines.push({ pts, w });
            if (w <= 2.8 && pts.length >= 2) minorRoadLines.push(pts);
          }
        }
      }
    }
  }

  let bldCount = 0;
  const gOx = z14x * 1024, gOy = z14y * 1024;
  const extrudedTowers = []; // { rings, h, extPx, sortY, gx, gy }
  const tallShadows = [];
  const addBldLayer = (bLayer, oyPx = 0) => {
    const sc = 1024 / bLayer.extent;
    for (let i = 0; i < bLayer.length; i++) {
      const f = bLayer.feature(i); if (f.type !== 3) continue;
      const geom = f.loadGeometry(); if (!geom.length || geom[0].length < 3) continue;
      const props = f.properties || {};
      const h = Number(props.height) || (Number(props.num_floors) ? Number(props.num_floors) * 3.5 : 0);
      const extPx = h >= 8 ? Math.min(160, Math.round(h * 0.65)) : 0;
      // From southern neighbor tile (oyPx === 1024), only include extruded towers that reach up into [0..1024]
      if (oyPx > 0 && extPx === 0) continue;
      let sx = 0, sy = 0, bx0 = 1e9, by0 = 1e9, bx1 = -1e9, by1 = -1e9;
      const rings = geom.map((r) => r.map((pt) => {
        const px = pt.x * sc, py = oyPx + pt.y * sc;
        if (px < bx0) bx0 = px; if (px > bx1) bx1 = px;
        if (py < by0) by0 = py; if (py > by1) by1 = py;
        return { x: px, y: py };
      }));
      if (oyPx > 0 && by0 - extPx > 1030) continue;
      const r0 = rings[0];
      for (let k = 0; k < r0.length; k++) { sx += r0[k].x; sy += r0[k].y; }
      const gx = gOx + sx / r0.length, gy = gOy + sy / r0.length;
      if (extPx > 0) {
        extrudedTowers.push({ rings, h, extPx, sortY: by1, gx, gy });
        if (oyPx === 0) {
          bldBoxes.push([bx0, by0, bx1, by1]);
          tallShadows.push(ringToSvgPath(geom, Math.max(4, extPx * 0.45), Math.max(3, extPx * 0.25), sc));
          bldCount++;
        }
      } else {
        const d = ringToSvgPath(geom, 0, 0, sc);
        if (d) {
          bldBuckets.get(hashTone(gx, gy)).push(d);
          allBldPaths.push(d);
          bldBoxes.push([bx0, by0, bx1, by1]);
          bldCount++;
        }
      }
    }
  };

  const ovTile = pmOvertureBld ? await pmOvertureBld.getZxy(14, z14x, z14y).catch(() => null) : null;
  if (ovTile && ovTile.data.byteLength > 0) {
    const vt = decodeMvt(ovTile.data);
    const bLayer = vt.layers.building || vt.layers.buildings || Object.values(vt.layers)[0];
    if (bLayer) addBldLayer(bLayer, 0);
    // Include tall towers from southern z14 neighbor that extrude upward into this quad (0.0px seam error)
    const ovSouth = await pmOvertureBld.getZxy(14, z14x, z14y + 1).catch(() => null);
    if (ovSouth && ovSouth.data.byteLength > 0) {
      const vtS = decodeMvt(ovSouth.data);
      const bLayerS = vtS.layers.building || vtS.layers.buildings || Object.values(vtS.layers)[0];
      if (bLayerS) addBldLayer(bLayerS, 1024);
    }
  } else if (pmLocalBld) {
    const lt = await pmLocalBld.getZxy(14, z14x, z14y).catch(() => null);
    if (lt && lt.data.byteLength > 0) {
      const vt = decodeMvt(lt.data);
      const bLayer = vt.layers.building || Object.values(vt.layers)[0];
      if (bLayer) addBldLayer(bLayer, 0);
    }
  }

  let baseRgb = null;
  const vegGrid = new Float32Array(256 * 256);
  const treeDots = [];
  if (pmSat) {
    const st = await pmSat.getZxy(14, z14x, z14y).catch(() => null);
    if (st && st.data.byteLength > 0) {
      const sat256 = await sharp(Buffer.from(st.data)).resize(256, 256).removeAlpha().raw().toBuffer();
      const gnd256 = Buffer.alloc(256 * 256 * 3);
      for (let i = 0; i < 256 * 256; i++) {
        const r = sat256[i * 3], g = sat256[i * 3 + 1], b = sat256[i * 3 + 2];
        const exg = 2 * g - r - b;
        const t = exg > 10 && g > r + 2 && g > b + 4 ? Math.min(1, (exg - 10) / 30) : 0;
        vegGrid[i] = t;
        gnd256[i * 3] = Math.round(200 + (156 - 200) * t);
        gnd256[i * 3 + 1] = Math.round(192 + (182 - 192) * t);
        gnd256[i * 3 + 2] = Math.round(176 + (126 - 176) * t);
        const gx = i % 256, gy = (i - gx) >> 8;
        if (t > 0.55 && (gx & 7) === 3 && (gy & 7) === 3) {
          const h = (Math.imul(z14x * 256 + gx, 73856093) ^ Math.imul(z14y * 256 + gy, 19349663)) >>> 0;
          if ((h & 15) === 0) treeDots.push(`<circle cx="${gx * 4 + 2}" cy="${gy * 4 + 2}" r="${4 + (h % 3)}" fill="#7ea664" stroke="#537042" stroke-width="0.8"/>`);
        }
      }
      baseRgb = await sharp(gnd256, { raw: { width: 256, height: 256, channels: 3 } }).blur(1.2).resize(1024, 1024, { kernel: "cubic" }).raw().toBuffer();
    }
  }

  // Street-row box infill for empty dense urban/village rows
  if (minorRoadLines.length > 0) {
    const occ = new Uint8Array(512 * 512);
    const roadDensity = new Uint8Array(64 * 64);
    const markDisk = (x, y, rad, bit) => {
      const cx = Math.floor(x / 2), cy = Math.floor(y / 2), r = Math.max(0, Math.floor(rad / 2));
      for (let dy = -r; dy <= r; dy++) {
        const ny = cy + dy; if (ny < 0 || ny >= 512) continue;
        for (let dx = -r; dx <= r; dx++) {
          const nx = cx + dx; if (nx < 0 || nx >= 512) continue;
          occ[ny * 512 + nx] |= bit;
        }
      }
    };
    for (const { pts, w } of allRoadLines) {
      const half = Math.max(1.2, w * 0.45);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 2));
        for (let s = 0; s <= steps; s++) markDisk(a.x + ((b.x - a.x) * s) / steps, a.y + ((b.y - a.y) * s) / steps, half, 1);
      }
    }
    for (const pts of minorRoadLines) {
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 6));
        for (let s = 0; s <= steps; s++) {
          const cx = Math.floor((a.x + ((b.x - a.x) * s) / steps) / 16);
          const cy = Math.floor((a.y + ((b.y - a.y) * s) / steps) / 16);
          if (cx >= 0 && cx < 64 && cy >= 0 && cy < 64 && roadDensity[cy * 64 + cx] < 250) roadDensity[cy * 64 + cx]++;
        }
      }
    }
    for (const [x0, y0, x1, y1] of bldBoxes) {
      const ix0 = Math.max(0, Math.floor((x0 - 1) / 2)), ix1 = Math.min(511, Math.ceil((x1 + 1) / 2));
      const iy0 = Math.max(0, Math.floor((y0 - 1) / 2)), iy1 = Math.min(511, Math.ceil((y1 + 1) / 2));
      for (let y = iy0; y <= iy1; y++) for (let x = ix0; x <= ix1; x++) occ[y * 512 + x] |= 2;
      const ux0 = Math.max(0, Math.floor((x0 - 32) / 16)), ux1 = Math.min(63, Math.ceil((x1 + 32) / 16));
      const uy0 = Math.max(0, Math.floor((y0 - 32) / 16)), uy1 = Math.min(63, Math.ceil((y1 + 32) / 16));
      for (let y = uy0; y <= uy1; y++) for (let x = ux0; x <= ux1; x++) if (roadDensity[y * 64 + x] < 200) roadDensity[y * 64 + x] += 2;
    }
    for (const pts of minorRoadLines) {
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
        if (len < 6) continue;
        const ux = dx / len, uy = dy / len, nx = -uy, ny = ux;
        for (let t = 4; t <= len - 4; t += 8.5) {
          const rx = a.x + ux * t, ry = a.y + uy * t;
          for (const side of [-1, 1]) {
            for (const rowOff of [5.5, 12.5, 19.5]) {
              const cx = rx + nx * side * rowOff, cy = ry + ny * side * rowOff;
              if (cx < 4 || cx > 1020 || cy < 4 || cy > 1020) continue;
              if (vegGrid[Math.floor(cy / 4) * 256 + Math.floor(cx / 4)] > 0.25) continue;
              if (roadDensity[Math.floor(cy / 16) * 64 + Math.floor(cx / 16)] < 5) continue;
              const gx512 = Math.floor(cx / 2), gy512 = Math.floor(cy / 2);
              let blocked = false;
              for (let oy = -1; oy <= 1 && !blocked; oy++) {
                const yy = gy512 + oy; if (yy < 0 || yy >= 512) continue;
                for (let ox = -1; ox <= 1; ox++) {
                  const xx = gx512 + ox; if (xx < 0 || xx >= 512) continue;
                  if (occ[yy * 512 + xx] & 3) { blocked = true; break; }
                }
              }
              if (blocked) continue;
              const h = (Math.imul(Math.round(gOx + cx), 73856093) ^ Math.imul(Math.round(gOy + cy), 19349663)) >>> 0;
              const hw = 3.5 + (h % 3) * 0.45, hh = 2.6 + ((h >> 3) % 3) * 0.4;
              const d = `M${(cx - ux * hw - nx * hh).toFixed(1)},${(cy - uy * hw - ny * hh).toFixed(1)}L${(cx + ux * hw - nx * hh).toFixed(1)},${(cy + uy * hw - ny * hh).toFixed(1)}L${(cx + ux * hw + nx * hh).toFixed(1)},${(cy + uy * hw + ny * hh).toFixed(1)}L${(cx - ux * hw + nx * hh).toFixed(1)},${(cy - uy * hw + ny * hh).toFixed(1)}Z`;
              bldBuckets.get(hashTone(gOx + cx, gOy + cy)).push(d);
              allBldPaths.push(d);
              bldCount++;
              for (let oy = -1; oy <= 1; oy++) {
                const yy = gy512 + oy; if (yy < 0 || yy >= 512) continue;
                for (let ox = -1; ox <= 1; ox++) {
                  const xx = gx512 + ox; if (xx < 0 || xx >= 512) continue;
                  occ[yy * 512 + xx] |= 2;
                }
              }
            }
          }
        }
      }
    }
  }

  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">`];
  if (!baseRgb) parts.push(`<rect width="1024" height="1024" fill="${EARTH_BG}"/>`);
  if (parkPaths.length) parts.push(`<path d="${parkPaths.join("")}" fill="${PARK_FILL}" fill-rule="evenodd"/>`);
  if (waterPaths.length) parts.push(`<path d="${waterPaths.join("")}" fill="${WATER_FILL}" stroke="${WATER_FILL}" stroke-width="2.5" fill-rule="evenodd"/>`);
  for (const [w, ds] of [...roadBuckets.entries()].sort((a, b) => a[0] - b[0])) {
    parts.push(`<path d="${ds.join("")}" fill="none" stroke="${ROAD_STROKE}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  if (treeDots.length) parts.push(`<g>${treeDots.join("")}</g>`);
  if (allBldPaths.length) parts.push(`<g transform="translate(3,3)" opacity="0.48"><path d="${allBldPaths.join("")}" fill="#3b3832" fill-rule="evenodd"/></g>`);
  if (tallShadows.length) parts.push(`<path d="${tallShadows.join("")}" fill="#24272d" opacity="0.38" fill-rule="evenodd"/>`);
  for (const [tone, ds] of bldBuckets.entries()) {
    if (ds.length) parts.push(`<path d="${ds.join("")}" fill="${tone}" stroke="${BLD_STROKE}" stroke-width="1" stroke-linejoin="round" fill-rule="evenodd"/>`);
  }
  // 2.5D extruded mid-rise & skyscraper towers in strict north-to-south painter's order
  if (extrudedTowers.length) {
    extrudedTowers.sort((a, b) => a.sortY - b.sortY);
    for (const b of extrudedTowers) {
      const e = b.extPx;
      const isSkyscraper = b.h >= 40;
      const roofTone = isSkyscraper ? hashToneFrom(TOWER_ROOF_TONES, b.gx, b.gy) : hashTone(b.gx, b.gy);
      const wallLight = isSkyscraper ? "#b6c2ce" : "#d4c3b0";
      const wallDark = isSkyscraper ? "#5f6e7e" : "#7b6d60";
      const outer = b.rings[0];
      let lightQuads = "", darkQuads = "", floorLines = "";
      for (let i = 0; i < outer.length - 1; i++) {
        const p1 = outer[i], p2 = outer[i + 1];
        const dx = p2.x - p1.x, dy = p2.y - p1.y;
        if (Math.hypot(dx, dy) < 1.2) continue;
        const q = `M${p1.x.toFixed(1)},${p1.y.toFixed(1)}L${p2.x.toFixed(1)},${p2.y.toFixed(1)}L${p2.x.toFixed(1)},${(p2.y - e).toFixed(1)}L${p1.x.toFixed(1)},${(p1.y - e).toFixed(1)}Z`;
        if (dx >= 0) lightQuads += q;
        else darkQuads += q;
        if (e >= 22) {
          for (let fz = 8; fz < e - 4; fz += 8) {
            floorLines += `M${p1.x.toFixed(1)},${(p1.y - fz).toFixed(1)}L${p2.x.toFixed(1)},${(p2.y - fz).toFixed(1)}`;
          }
        }
      }
      if (darkQuads) parts.push(`<path d="${darkQuads}" fill="${wallDark}" stroke="#232830" stroke-width="0.7" stroke-linejoin="round"/>`);
      if (lightQuads) parts.push(`<path d="${lightQuads}" fill="${wallLight}" stroke="#232830" stroke-width="0.7" stroke-linejoin="round"/>`);
      if (floorLines) parts.push(`<path d="${floorLines}" fill="none" stroke="#2c3440" stroke-width="0.5" opacity="0.45"/>`);
      let roofD = "";
      for (const r of b.rings) {
        if (r.length < 3) continue;
        roofD += `M${r[0].x.toFixed(1)},${(r[0].y - e).toFixed(1)}`;
        for (let i = 1; i < r.length; i++) roofD += `L${r[i].x.toFixed(1)},${(r[i].y - e).toFixed(1)}`;
        roofD += "Z";
      }
      if (roofD) parts.push(`<path d="${roofD}" fill="${roofTone}" stroke="${BLD_STROKE}" stroke-width="1.1" stroke-linejoin="round" fill-rule="evenodd"/>`);
    }
  }
  parts.push("</svg>");

  const svgBuf = Buffer.from(parts.join(""));
  let raw1024;
  if (baseRgb) {
    const overlayPng = await sharp(svgBuf).png().toBuffer();
    raw1024 = await sharp(baseRgb, { raw: { width: 1024, height: 1024, channels: 3 } }).composite([{ input: overlayPng, blend: "over" }]).removeAlpha().raw().toBuffer();
  } else {
    raw1024 = await sharp(svgBuf).removeAlpha().raw().toBuffer();
  }

  const outTiles = [];
  for (let dy = 0; dy < 2; dy++) {
    for (let dx = 0; dx < 2; dx++) {
      const pipe = sharp(raw1024, { raw: { width: 1024, height: 1024, channels: 3 } }).extract({ left: dx * 512, top: dy * 512, width: 512, height: 512 });
      const buf = format === "webp" ? await pipe.webp({ quality: 86 }).toBuffer() : await pipe.png({ compressionLevel: 6 }).toBuffer();
      outTiles.push({ z: 15, x: z14x * 2 + dx, y: z14y * 2 + dy, data: buf });
    }
  }
  return { outTiles, bldCount };
}

function z14ListFromBbox(bboxStr) {
  const [minLon, minLat, maxLon, maxLat] = bboxStr.split(",").map(Number);
  const n = 1 << 14;
  const lon2x = (lon) => Math.floor(((lon + 180) / 360) * n);
  const lat2y = (lat) => Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
  const x0 = lon2x(minLon), x1 = lon2x(maxLon), y0 = lat2y(maxLat), y1 = lat2y(minLat);
  const out = [];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push({ x, y });
  return out;
}

async function listZ14FromSat(satPath) {
  const pm = new PMTiles(new FdSource(satPath));
  const h = await pm.getHeader();
  const z14 = [];
  async function walk(off, len) {
    const dir = await pm.cache.getDirectory(pm.source, off, len, h);
    for (const e of dir) {
      if (e.runLength === 0) await walk(h.leafDirectoryOffset + e.offset, e.length);
      else for (let i = 0; i < e.runLength; i++) {
        const [z, x, y] = tileIdToZxy(e.tileId + i);
        if (z === 14) z14.push({ x, y });
      }
    }
  }
  await walk(h.rootDirectoryOffset, h.rootDirectoryLength);
  return z14;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const s3 = makeS3();

  if (opts.deleteBaseTiles) {
    await deletePrefixR2(s3, `tmp/base-tiles/${opts.city}/`);
  }

  const r2OutKey = `data/${opts.city}-2d/${opts.city}-proxyinput.pmtiles`;
  if (!opts.force && opts.upload) {
    const existing = await headObjectSize(s3, r2OutKey);
    if (existing > 100000) {
      console.log(`SKIP build: ${r2OutKey} already exists in R2 (${(existing / 1e6).toFixed(1)} MB)`);
      return;
    }
  }

  fs.mkdirSync(opts.workDir, { recursive: true });
  const satPath = await tryDownloadR2(s3, `data/${opts.city}-2d/${opts.city}-satellite.pmtiles`, path.join(opts.workDir, `${opts.city}-satellite.pmtiles`));
  const basePath = await tryDownloadR2(s3, `data/${opts.city}-2d/${opts.city}.pmtiles`, path.join(opts.workDir, `${opts.city}.pmtiles`));
  const localBldPath = await tryDownloadR2(s3, `data/${opts.city}-2d/buildings.pmtiles`, path.join(opts.workDir, `buildings.pmtiles`));

  const pmSat = satPath ? new PMTiles(new FdSource(satPath)) : null;
  const pmBase = basePath ? new PMTiles(new FdSource(basePath)) : null;
  const pmLocalBld = localBldPath ? new PMTiles(new FdSource(localBldPath)) : null;
  const pmOvertureBld = new PMTiles(new HttpsSource(OVERTURE_BUILDINGS_URL));
  const pmOvertureTrans = new PMTiles(new HttpsSource(OVERTURE_TRANSPORT_URL));

  let z14List = satPath ? await listZ14FromSat(satPath) : [];
  if (!z14List.length && opts.bbox) z14List = z14ListFromBbox(opts.bbox);
  if (!z14List.length) throw new Error(`No z14 tiles found for ${opts.city}`);
  console.log(`Building ${opts.city}-proxyinput.pmtiles: ${z14List.length} z14 quads -> ${z14List.length * 4} z15 tiles`);

  const allTiles = [];
  const tileMap = new Map();
  let done = 0, totalBlds = 0, cursor = 0;
  const t0 = Date.now();
  async function worker() {
    while (cursor < z14List.length) {
      const { x, y } = z14List[cursor++];
      const { outTiles, bldCount } = await renderZ14Quad({
        z14x: x, z14y: y, pmBase, pmSat, pmOvertureBld, pmLocalBld, pmOvertureTrans, format: opts.format,
      });
      totalBlds += bldCount;
      for (const t of outTiles) { allTiles.push(t); tileMap.set(`${t.x}_${t.y}`, t.data); }
      done++;
      if (done % 250 === 0 || done === z14List.length) {
        console.log(`  [${opts.city}] ${done}/${z14List.length} quads (${allTiles.length} tiles, ${totalBlds} blds) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, z14List.length) }, () => worker()));

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const t of allTiles) {
    if (t.x < minX) minX = t.x; if (t.x > maxX) maxX = t.x;
    if (t.y < minY) minY = t.y; if (t.y > maxY) maxY = t.y;
  }
  const n = 1 << 15;
  const bounds = [(minX / n) * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * (maxY + 1)) / n))) * 180) / Math.PI, ((maxX + 1) / n) * 360 - 180, (Math.atan(Math.sinh(Math.PI * (1 - (2 * minY) / n))) * 180) / Math.PI];
  const center = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];

  const outPath = path.join(opts.workDir, `${opts.city}-proxyinput.pmtiles`);
  const res = writePmtilesV3(outPath, allTiles, {
    tileType: opts.format === "webp" ? 4 : 2,
    minZoom: 15, maxZoom: 15, bounds, center, centerZoom: 15,
    metadata: {
      name: `${opts.city}-proxyinput`, format: opts.format, type: "baselayer", minzoom: "15", maxzoom: "15",
      description: `Seamless orthographic z15 (512x512) proxy input from ${opts.city}.pmtiles + Overture (${OVERTURE_RELEASE})`,
    },
  });
  const sample = allTiles[Math.floor(allTiles.length / 2)];
  const ver = await verifyPmtilesV3(outPath, { z: sample.z, x: sample.x, y: sample.y });
  console.log(`WROTE ${outPath}: ${(ver.fileSizeBytes / 1e6).toFixed(1)} MB, ${res.numTiles} tiles, ${res.numLeaves} leaves`);

  // Save a center 3x3 visual verification stitch
  const cx = Math.floor((minX + maxX) / 2) - 1, cy = Math.floor((minY + maxY) / 2) - 1;
  const comps = [];
  for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) {
    const buf = tileMap.get(`${cx + dx}_${cy + dy}`);
    if (buf) comps.push({ input: buf, left: dx * 512, top: dy * 512 });
  }
  let verifyPath = null;
  if (comps.length === 9) {
    verifyPath = path.join(opts.workDir, `${opts.city}-3x3.png`);
    await sharp({ create: { width: 1536, height: 1536, channels: 3, background: EARTH_BG } }).composite(comps).png().toFile(verifyPath);
  }

  if (opts.upload) {
    await uploadFileR2(s3, outPath, r2OutKey, "application/vnd.pmtiles");
    if (verifyPath) await uploadFileR2(s3, verifyPath, `tmp/proxyinput-verify/${opts.city}-3x3.png`, "image/png");
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
