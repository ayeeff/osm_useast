#!/usr/bin/env node
/**
 * build_proxyinput_pmtiles.mjs (v4 — Distinct Cartographic & Urban Roof Features)
 *
 * Renders a city's seamless orthographic z15 (512x512) proxy input archive
 * (`data/<city>-2d/<city>-proxyinput.pmtiles`) with 0.0px seam error:
 *   - Distinct water bodies & canals (deep cerulean + dark bank border + highlight)
 *   - Distinct forests (deep canopy green + tree clusters) vs parks (bright meadow + border)
 *   - Multi-tier road hierarchy (dual-stroke casings + centerlines + rail ties)
 *   - Urban architectural roof features (pitched ridge lines on homes, inset parapets
 *     & rooftop HVAC/penthouse mechanicals on larger urban/commercial buildings)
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

const SMALL_ROOF_TONES = ["#d65c3a", "#4f5d73", "#d9a44e", "#b8524c"]; // terracotta, slate, ochre, brick
const LARGE_ROOF_TONES = ["#7c8694", "#5c6878", "#948c80", "#c28f52"]; // concrete-steel, slate-tower, warm-stone, amber-roof
const EARTH_BG = "#c8c0b0";
const FOREST_FILL = "#528243";
const FOREST_STROKE = "#355c2a";
const PARK_FILL = "#7eb85a";
const PARK_STROKE = "#4d7d34";
const WATER_FILL = "#247bb5";
const WATER_BANK = "#13476b";
const WATER_GLINT = "#58ace0";
const BLD_STROKE = "#1a1e26";

const FOREST_KINDS = new Set(["forest", "wood", "trees", "nature_reserve", "national_park", "scrub", "orchard"]);
const PARK_KINDS = new Set([
  "park", "grass", "meadow", "garden", "golf_course", "recreation_ground",
  "vineyard", "village_green", "allotments", "cemetery", "wetland", "heath", "grassland",
]);

function parseArgs(argv) {
  const out = {
    city: "",
    bbox: "",
    z15Box: null,
    workDir: "work/proxyinput",
    outDir: null,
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
    else if (a === "--z15-box") out.z15Box = argv[++i].split(",").map(Number);
    else if (a === "--work-dir") out.workDir = argv[++i];
    else if (a === "--out-dir") out.outDir = argv[++i];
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
  let token, totalDeleted = 0;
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
  } catch { return 0; }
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
  } finally { fs.closeSync(fd); }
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

function hashInt(gx, gy) {
  const qx = Math.round(gx / 8), qy = Math.round(gy / 8);
  return (Math.imul(qx, 73856093) ^ Math.imul(qy, 19349663)) >>> 0;
}

function classifyRoad(props) {
  const k = String(props.kind || props.class || "");
  const d = String(props.kind_detail || props.subclass || "");
  if (k === "rail" || d === "rail" || d === "subway" || d === "tram" || d === "light_rail") return "rail";
  if (k === "highway" || d === "motorway" || d === "trunk") return "highway";
  if (k === "major_road" || d === "primary" || d === "secondary" || d === "tertiary") return "major";
  if (k === "path" || d === "footway" || d === "cycleway" || d === "pedestrian" || d === "track") return "path";
  return "minor";
}

function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi)) inside = !inside;
  }
  return inside;
}

function ringArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j].x * ring[i].y - ring[i].x * ring[j].y;
  return Math.abs(a) * 0.5;
}

function addRoofFeatures(pts, bx0, by0, bx1, by1, h, roofRidgePaths, roofParapetPaths, roofHvacPaths, roofSkylightPaths) {
  const bw = bx1 - bx0, bh = by1 - by0;
  const maxDim = Math.max(bw, bh), minDim = Math.min(bw, bh);
  if (maxDim < 6 || minDim < 4) return;
  const fillRatio = ringArea(pts) / Math.max(1, bw * bh);
  const cx = (bx0 + bx1) * 0.5, cy = (by0 + by1) * 0.5;

  // Large commercial / urban / industrial buildings: inset parapet deck (rectangular only) + HVAC/skylights strictly inside polygon
  if (minDim >= 18 && maxDim >= 24) {
    if (fillRatio >= 0.72) {
      const ins = Math.min(3.2, minDim * 0.14);
      const ix0 = bx0 + ins, iy0 = by0 + ins, ix1 = bx1 - ins, iy1 = by1 - ins;
      roofParapetPaths.push(`M${ix0.toFixed(1)},${iy0.toFixed(1)}L${ix1.toFixed(1)},${iy0.toFixed(1)}L${ix1.toFixed(1)},${iy1.toFixed(1)}L${ix0.toFixed(1)},${iy1.toFixed(1)}Z`);
    }
    const uw = Math.min(8.5, Math.max(4, bw * 0.18));
    const uh = Math.min(6.5, Math.max(3.5, bh * 0.18));
    const ux = cx - uw * 0.5, uy = cy - uh * 0.5;
    if (pointInRing(ux, uy, pts) && pointInRing(ux + uw, uy, pts) && pointInRing(ux + uw, uy + uh, pts) && pointInRing(ux, uy + uh, pts)) {
      roofHvacPaths.push(`M${ux.toFixed(1)},${uy.toFixed(1)}L${(ux + uw).toFixed(1)},${uy.toFixed(1)}L${(ux + uw).toFixed(1)},${(uy + uh).toFixed(1)}L${ux.toFixed(1)},${(uy + uh).toFixed(1)}Z`);
    }
    if (fillRatio >= 0.72 && maxDim >= 36 && (h & 1)) {
      const sw = Math.min(11, bw * 0.25), sh = Math.min(4.2, bh * 0.13);
      const sx = cx - sw * 0.5, sy = Math.min(by1 - sh - 4, cy + uh * 0.7 + 2);
      if (pointInRing(sx, sy, pts) && pointInRing(sx + sw, sy + sh, pts)) {
        roofSkylightPaths.push(`M${sx.toFixed(1)},${sy.toFixed(1)}L${(sx + sw).toFixed(1)},${sy.toFixed(1)}L${(sx + sw).toFixed(1)},${(sy + sh).toFixed(1)}L${sx.toFixed(1)},${(sy + sh).toFixed(1)}Z`);
      }
    }
    return;
  }

  // Small / medium homes & row-houses: crisp pitched roof ridge line (only if compact & endpoints inside)
  if (fillRatio < 0.58) return;
  if (bw >= bh) {
    const pad = Math.min(2.2, bw * 0.18);
    if (pointInRing(bx0 + pad, cy, pts) && pointInRing(bx1 - pad, cy, pts)) {
      roofRidgePaths.push(`M${(bx0 + pad).toFixed(1)},${cy.toFixed(1)}L${(bx1 - pad).toFixed(1)},${cy.toFixed(1)}`);
    }
  } else {
    const pad = Math.min(2.2, bh * 0.18);
    if (pointInRing(cx, by0 + pad, pts) && pointInRing(cx, by1 - pad, pts)) {
      roofRidgePaths.push(`M${cx.toFixed(1)},${(by0 + pad).toFixed(1)}L${cx.toFixed(1)},${(by1 - pad).toFixed(1)}`);
    }
  }
}

async function renderZ14Quad({ z14x, z14y, pmBase, pmSat, pmOvertureBld, pmLocalBld, pmOvertureTrans, format }) {
  const quadPolys = [[], [], [], []]; // per-quadrant clipped { type: 'forest'|'park'|'water', d }
  const waterLineWide = [], waterLineThin = [];
  const roads = { highway: [], major: [], minor: [], path: [], rail: [] };
  const minorRoadLines = [], allRoadLines = [], bldBoxes = [], allBldPaths = [];
  const bldBuckets = new Map([...SMALL_ROOF_TONES, ...LARGE_ROOF_TONES].map((c) => [c, []]));
  const roofRidgePaths = [], roofParapetPaths = [], roofHvacPaths = [], roofSkylightPaths = [];
  const forestTreeDots = [];

  let sawRoads = false;
  if (pmBase) {
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const qIdx = dy * 2 + dx;
        const x15 = z14x * 2 + dx, y15 = z14y * 2 + dy;
        let t = await pmBase.getZxy(15, x15, y15);
        let zUsed = 15;
        if (!t) { t = await pmBase.getZxy(14, z14x, z14y); zUsed = 14; }
        if (!t) continue;
        const vt = decodeMvt(t.data);
        const fx = zUsed === 15 ? dx * 512 : 0, fy = zUsed === 15 ? dy * 512 : 0;
        const span = zUsed === 15 ? 512 : 1024;
        const targetPolyIdx = zUsed === 14 ? -1 : qIdx;

        for (const lname of ["landcover", "landuse"]) {
          const layer = vt.layers[lname]; if (!layer) continue;
          const sc = span / layer.extent;
          for (let i = 0; i < layer.length; i++) {
            const f = layer.feature(i); if (f.type !== 3) continue;
            const k = String(f.properties.kind || f.properties.kind_detail || "");
            if (FOREST_KINDS.has(k)) {
              const geom = f.loadGeometry();
              const d = ringToSvgPath(geom, fx, fy, sc);
              if (d) {
                if (targetPolyIdx === -1) { for (let q = 0; q < 4; q++) quadPolys[q].push({ type: "forest", d }); }
                else quadPolys[targetPolyIdx].push({ type: "forest", d });
                // Organic multi-scale clustered forest canopies (no rigid polka-dot grid)
                const r0 = geom[0];
                if (r0 && r0.length >= 3) {
                  const fPts = r0.map((pt) => ({ x: fx + pt.x * sc, y: fy + pt.y * sc }));
                  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
                  for (const pt of fPts) {
                    if (pt.x < x0) x0 = pt.x; if (pt.x > x1) x1 = pt.x;
                    if (pt.y < y0) y0 = pt.y; if (pt.y > y1) y1 = pt.y;
                  }
                  const step = 28;
                  const gx0 = Math.max(0, Math.floor(x0 / step) * step), gx1 = Math.min(1024, x1);
                  const gy0 = Math.max(0, Math.floor(y0 / step) * step), gy1 = Math.min(1024, y1);
                  if ((gx1 - gx0) * (gy1 - gy0) < 420000) {
                    const shades = ["#2e5922", "#3a6b2b", "#497d36"];
                    for (let ty = gy0; ty <= gy1; ty += step) {
                      for (let tx = gx0; tx <= gx1; tx += step) {
                        const hh = hashInt(z14x * 1024 + tx, z14y * 1024 + ty);
                        // Skip ~25% for natural glades & clearings
                        if ((hh & 3) === 0) continue;
                        const jx = tx + ((hh % 25) - 12);
                        const jy = ty + (((hh >> 5) % 25) - 12);
                        if (!pointInRing(jx, jy, fPts)) continue;
                        const rad = 5.5 + ((hh >> 10) % 7); // 5.5..11.5px varied canopy crowns
                        const shade = shades[(hh >> 14) % 3];
                        // Subtle shadow + organic crown (no harsh dark ring)
                        forestTreeDots.push(`<circle cx="${(jx + 1.5).toFixed(1)}" cy="${(jy + 1.5).toFixed(1)}" r="${rad.toFixed(1)}" fill="#23421b" fill-opacity="0.38"/>`);
                        forestTreeDots.push(`<circle cx="${jx.toFixed(1)}" cy="${jy.toFixed(1)}" r="${rad.toFixed(1)}" fill="${shade}" fill-opacity="0.88"/>`);
                        // Occasional satellite sub-canopy lobe to break circular symmetry
                        if (hh & 16) {
                          const lx = jx + (((hh >> 3) % 9) - 4), ly = jy + (((hh >> 7) % 9) - 4);
                          const lr = rad * 0.65;
                          forestTreeDots.push(`<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="${lr.toFixed(1)}" fill="${shades[((hh >> 14) + 1) % 3]}" fill-opacity="0.85"/>`);
                        }
                      }
                    }
                  }
                }
              }
            } else if (PARK_KINDS.has(k)) {
              const d = ringToSvgPath(f.loadGeometry(), fx, fy, sc);
              if (d) {
                if (targetPolyIdx === -1) { for (let q = 0; q < 4; q++) quadPolys[q].push({ type: "park", d }); }
                else quadPolys[targetPolyIdx].push({ type: "park", d });
              }
            }
          }
        }
        const wLayer = vt.layers.water;
        if (wLayer) {
          const sc = span / wLayer.extent;
          for (let i = 0; i < wLayer.length; i++) {
            const f = wLayer.feature(i);
            const geom = f.loadGeometry();
            const wk = String(f.properties.kind || f.properties.kind_detail || "");
            if (f.type === 3) {
              const d = ringToSvgPath(geom, fx, fy, sc);
              if (d) {
                if (targetPolyIdx === -1) { for (let q = 0; q < 4; q++) quadPolys[q].push({ type: "water", d }); }
                else quadPolys[targetPolyIdx].push({ type: "water", d });
              }
            } else if (f.type === 2) {
              const d = lineToSvgPath(geom, fx, fy, sc);
              if (d) {
                if (wk === "river" || wk === "canal") waterLineWide.push(d);
                else waterLineThin.push(d);
              }
              for (const ln of geom) allRoadLines.push({ pts: ln.map((p) => ({ x: fx + p.x * sc, y: fy + p.y * sc })), w: 7 });
            }
          }
        }
        const rLayer = vt.layers.roads;
        if (rLayer && rLayer.length > 0) {
          sawRoads = true;
          const sc = span / rLayer.extent;
          for (let i = 0; i < rLayer.length; i++) {
            const f = rLayer.feature(i); if (f.type !== 2) continue;
            const cls = classifyRoad(f.properties);
            const geom = f.loadGeometry();
            const d = lineToSvgPath(geom, fx, fy, sc); if (!d) continue;
            roads[cls].push(d);
            const w = cls === "highway" ? 7 : cls === "major" ? 5 : cls === "minor" ? 3 : 1.5;
            for (const ln of geom) {
              const pts = ln.map((p) => ({ x: fx + p.x * sc, y: fy + p.y * sc }));
              allRoadLines.push({ pts, w });
              if ((cls === "minor" || cls === "path") && pts.length >= 2) minorRoadLines.push(pts);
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
          const cls = classifyRoad(f.properties);
          const geom = f.loadGeometry();
          const d = lineToSvgPath(geom, 0, 0, sc); if (!d) continue;
          roads[cls].push(d);
          const w = cls === "highway" ? 7 : cls === "major" ? 5 : cls === "minor" ? 3 : 1.5;
          for (const ln of geom) {
            const pts = ln.map((p) => ({ x: p.x * sc, y: p.y * sc }));
            allRoadLines.push({ pts, w });
            if ((cls === "minor" || cls === "path") && pts.length >= 2) minorRoadLines.push(pts);
          }
        }
      }
    }
  }

  let bldCount = 0;
  const gOx = z14x * 1024, gOy = z14y * 1024;
  const addBldLayer = (bLayer) => {
    const sc = 1024 / bLayer.extent;
    for (let i = 0; i < bLayer.length; i++) {
      const f = bLayer.feature(i); if (f.type !== 3) continue;
      const geom = f.loadGeometry(); if (!geom.length || geom[0].length < 3) continue;
      let sx = 0, sy = 0, bx0 = 1e9, by0 = 1e9, bx1 = -1e9, by1 = -1e9;
      const r0 = geom[0];
      const bPts = new Array(r0.length);
      for (let k = 0; k < r0.length; k++) {
        const px = r0[k].x * sc, py = r0[k].y * sc;
        bPts[k] = { x: px, y: py };
        sx += px; sy += py;
        if (px < bx0) bx0 = px; if (px > bx1) bx1 = px;
        if (py < by0) by0 = py; if (py > by1) by1 = py;
      }
      const d = ringToSvgPath(geom, 0, 0, sc);
      if (d) {
        const h = hashInt(gOx + sx / r0.length, gOy + sy / r0.length);
        const isLarge = Math.min(bx1 - bx0, by1 - by0) >= 18 && Math.max(bx1 - bx0, by1 - by0) >= 24;
        const palette = isLarge ? LARGE_ROOF_TONES : SMALL_ROOF_TONES;
        bldBuckets.get(palette[h % palette.length]).push(d);
        allBldPaths.push(d);
        bldBoxes.push([bx0, by0, bx1, by1]);
        addRoofFeatures(bPts, bx0, by0, bx1, by1, h, roofRidgePaths, roofParapetPaths, roofHvacPaths, roofSkylightPaths);
        bldCount++;
      }
    }
  };

  const ovTile = pmOvertureBld ? await pmOvertureBld.getZxy(14, z14x, z14y).catch(() => null) : null;
  if (ovTile && ovTile.data.byteLength > 0) {
    const vt = decodeMvt(ovTile.data);
    const bLayer = vt.layers.building || vt.layers.buildings || Object.values(vt.layers)[0];
    if (bLayer) addBldLayer(bLayer);
  } else if (pmLocalBld) {
    const lt = await pmLocalBld.getZxy(14, z14x, z14y).catch(() => null);
    if (lt && lt.data.byteLength > 0) {
      const vt = decodeMvt(lt.data);
      const bLayer = vt.layers.building || Object.values(vt.layers)[0];
      if (bLayer) addBldLayer(bLayer);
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
        // Subtle green tint so explicit vector forests (#528243) & parks (#7eb85a) pop cleanly
        gnd256[i * 3] = Math.round(200 + (170 - 200) * t);
        gnd256[i * 3 + 1] = Math.round(192 + (192 - 192) * t);
        gnd256[i * 3 + 2] = Math.round(176 + (144 - 176) * t);
        const gx = i % 256, gy = (i - gx) >> 8;
        if (t > 0.6 && (gx & 7) === 3 && (gy & 7) === 3) {
          const h = (Math.imul(z14x * 256 + gx, 73856093) ^ Math.imul(z14y * 256 + gy, 19349663)) >>> 0;
          if ((h & 15) === 0) treeDots.push(`<circle cx="${gx * 4 + 2}" cy="${gy * 4 + 2}" r="${4.5 + (h % 3)}" fill="#5a8f46" stroke="#375e29" stroke-width="0.9"/>`);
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
      const half = Math.max(1.5, w * 0.5);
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
              bldBuckets.get(SMALL_ROOF_TONES[h % SMALL_ROOF_TONES.length]).push(d);
              allBldPaths.push(d);
              // Pitched ridge line aligned along the row-house's road direction
              roofRidgePaths.push(`M${(cx - ux * (hw * 0.72)).toFixed(1)},${(cy - uy * (hw * 0.72)).toFixed(1)}L${(cx + ux * (hw * 0.72)).toFixed(1)},${(cy + uy * (hw * 0.72)).toFixed(1)}`);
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

  // Assemble layered SVG with quadrant-clipped polygon layers (zero MVT buffer overlap/XOR seams)
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">`];
  parts.push(`<defs><clipPath id="q0"><rect x="0" y="0" width="512.5" height="512.5"/></clipPath><clipPath id="q1"><rect x="511.5" y="0" width="512.5" height="512.5"/></clipPath><clipPath id="q2"><rect x="0" y="511.5" width="512.5" height="512.5"/></clipPath><clipPath id="q3"><rect x="511.5" y="511.5" width="512.5" height="512.5"/></clipPath></defs>`);
  if (!baseRgb) parts.push(`<rect width="1024" height="1024" fill="${EARTH_BG}"/>`);

  // 1. Parks & Forests (quadrant-clipped, stroke-free flat fills, nonzero winding -> zero internal tile seams)
  for (let q = 0; q < 4; q++) {
    const pDs = quadPolys[q].filter((x) => x.type === "park").map((x) => x.d);
    if (pDs.length) parts.push(`<g clip-path="url(#q${q})"><path d="${pDs.join("")}" fill="${PARK_FILL}" stroke="none" fill-rule="nonzero"/></g>`);
  }
  for (let q = 0; q < 4; q++) {
    const fDs = quadPolys[q].filter((x) => x.type === "forest").map((x) => x.d);
    if (fDs.length) parts.push(`<g clip-path="url(#q${q})"><path d="${fDs.join("")}" fill="${FOREST_FILL}" stroke="none" fill-rule="nonzero"/></g>`);
  }
  if (forestTreeDots.length) parts.push(`<g>${forestTreeDots.join("")}</g>`);

  // 2. Water bodies & Canals (quadrant-clipped, stroke-free nonzero fill -> zero beige strips or + crosses across lakes/oceans)
  for (let q = 0; q < 4; q++) {
    const wDs = quadPolys[q].filter((x) => x.type === "water").map((x) => x.d);
    if (wDs.length) parts.push(`<g clip-path="url(#q${q})"><path d="${wDs.join("")}" fill="${WATER_FILL}" stroke="none" fill-rule="nonzero"/></g>`);
  }
  if (waterLineWide.length) {
    const wl = waterLineWide.join("");
    parts.push(`<path d="${wl}" fill="none" stroke="${WATER_BANK}" stroke-width="7.0" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${wl}" fill="none" stroke="${WATER_FILL}" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${wl}" fill="none" stroke="${WATER_GLINT}" stroke-width="1.0" stroke-dasharray="10,8" stroke-linecap="round"/>`);
  }
  if (waterLineThin.length) {
    const wt = waterLineThin.join("");
    parts.push(`<path d="${wt}" fill="none" stroke="${WATER_BANK}" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${wt}" fill="none" stroke="${WATER_FILL}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`);
  }

  // 3. Multi-tier Roads & Rail (bottom to top: paths -> minor -> rail -> major -> highway)
  if (roads.path.length) {
    parts.push(`<path d="${roads.path.join("")}" fill="none" stroke="#635d52" stroke-width="1.3" stroke-dasharray="4,3" stroke-linecap="round"/>`);
  }
  if (roads.minor.length) {
    const dm = roads.minor.join("");
    parts.push(`<path d="${dm}" fill="none" stroke="#2c3038" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${dm}" fill="none" stroke="#6c727e" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  if (roads.rail.length) {
    const dr = roads.rail.join("");
    parts.push(`<path d="${dr}" fill="none" stroke="#262220" stroke-width="3.0" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${dr}" fill="none" stroke="#b0a698" stroke-width="1.4" stroke-dasharray="3,4"/>`);
  }
  if (roads.major.length) {
    const dj = roads.major.join("");
    parts.push(`<path d="${dj}" fill="none" stroke="#22262e" stroke-width="5.6" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${dj}" fill="none" stroke="#4f5664" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${dj}" fill="none" stroke="#cfd4dc" stroke-width="0.8" stroke-dasharray="6,6"/>`);
  }
  if (roads.highway.length) {
    const dh = roads.highway.join("");
    parts.push(`<path d="${dh}" fill="none" stroke="#1b1f26" stroke-width="8.2" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${dh}" fill="none" stroke="#3f4654" stroke-width="6.0" stroke-linecap="round" stroke-linejoin="round"/>`);
    parts.push(`<path d="${dh}" fill="none" stroke="#f0c85a" stroke-width="1.2" stroke-dasharray="8,5"/>`);
  }

  if (treeDots.length) parts.push(`<g>${treeDots.join("")}</g>`);

  // 4. Buildings with 2.5D south-east drop shadow + distinct roof features (ridges, parapets, HVAC, skylights)
  if (allBldPaths.length) parts.push(`<g transform="translate(3.5,3.5)" opacity="0.58"><path d="${allBldPaths.join("")}" fill="#2e2b26" fill-rule="evenodd"/></g>`);
  for (const [tone, ds] of bldBuckets.entries()) {
    if (ds.length) parts.push(`<path d="${ds.join("")}" fill="${tone}" stroke="${BLD_STROKE}" stroke-width="1.0" stroke-linejoin="round" fill-rule="evenodd"/>`);
  }
  if (roofParapetPaths.length) {
    parts.push(`<path d="${roofParapetPaths.join("")}" fill="#000000" fill-opacity="0.14" stroke="#ffffff" stroke-opacity="0.32" stroke-width="0.9"/>`);
  }
  if (roofHvacPaths.length) {
    const hvac = roofHvacPaths.join("");
    parts.push(`<g transform="translate(1.2,1.2)" opacity="0.45"><path d="${hvac}" fill="#1a1d24"/></g>`);
    parts.push(`<path d="${hvac}" fill="#c8cdd4" stroke="#3a404c" stroke-width="0.8"/>`);
  }
  if (roofSkylightPaths.length) {
    parts.push(`<path d="${roofSkylightPaths.join("")}" fill="#8fc6e0" stroke="#2e566e" stroke-width="0.7"/>`);
  }
  if (roofRidgePaths.length) {
    const rr = roofRidgePaths.join("");
    parts.push(`<path d="${rr}" fill="none" stroke="#1f1814" stroke-opacity="0.55" stroke-width="1.1" stroke-linecap="round"/>`);
    parts.push(`<g transform="translate(-0.5,-0.5)"><path d="${rr}" fill="none" stroke="#fff4e0" stroke-opacity="0.48" stroke-width="0.7" stroke-linecap="round"/></g>`);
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

  if (opts.deleteBaseTiles) await deletePrefixR2(s3, `tmp/base-tiles/${opts.city}/`);

  const r2OutKey = `data/${opts.city}-2d/${opts.city}-proxyinput.pmtiles`;
  if (!opts.force && opts.upload && !opts.z15Box) {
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

  let z14List = [];
  let z15Filter = null;
  if (opts.z15Box) {
    const [x0, y0, x1, y1] = opts.z15Box;
    z15Filter = (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
    const seen = new Set();
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const k = `${x >> 1}_${y >> 1}`;
      if (!seen.has(k)) { seen.add(k); z14List.push({ x: x >> 1, y: y >> 1 }); }
    }
  } else {
    z14List = satPath ? await listZ14FromSat(satPath) : [];
    if (!z14List.length && opts.bbox) z14List = z14ListFromBbox(opts.bbox);
  }
  if (!z14List.length) throw new Error(`No z14 tiles found for ${opts.city}`);
  console.log(`Building ${opts.city}-proxyinput (v4): ${z14List.length} z14 quads`);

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
      for (const t of outTiles) {
        if (!z15Filter || z15Filter(t.x, t.y)) { allTiles.push(t); tileMap.set(`${t.x}_${t.y}`, t.data); }
      }
      done++;
      if (done % 250 === 0 || done === z14List.length) {
        console.log(`  [${opts.city}] ${done}/${z14List.length} quads (${allTiles.length} tiles, ${totalBlds} blds) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, z14List.length) }, () => worker()));

  if (opts.z15Box && opts.outDir) {
    fs.mkdirSync(opts.outDir, { recursive: true });
    const [x0, y0, x1, y1] = opts.z15Box;
    const comps = allTiles.map((t) => ({ input: t.data, left: (t.x - x0) * 512, top: (t.y - y0) * 512 }));
    const stitchPath = path.join(opts.outDir, `${opts.city}-v4-3x3.png`);
    await sharp({ create: { width: (x1 - x0 + 1) * 512, height: (y1 - y0 + 1) * 512, channels: 3, background: EARTH_BG } })
      .composite(comps).png().toFile(stitchPath);
    console.log(`WROTE preview: ${stitchPath}`);
    return;
  }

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
      name: `${opts.city}-proxyinput`, format: opts.format, type: "baselayer", minzoom: "15", maxzoom: "15", version: "v5",
      description: `Seamless orthographic z15 (512x512) v5 proxy input (quadrant-clipped nonzero water/parks/forests, organic canopy clusters, urban roof features) (${OVERTURE_RELEASE})`,
    },
  });
  const sample = allTiles[Math.floor(allTiles.length / 2)];
  const ver = await verifyPmtilesV3(outPath, { z: sample.z, x: sample.x, y: sample.y });
  console.log(`WROTE ${outPath}: ${(ver.fileSizeBytes / 1e6).toFixed(1)} MB, ${res.numTiles} tiles, ${res.numLeaves} leaves`);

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
