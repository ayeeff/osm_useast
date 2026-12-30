// scripts/lib/flux_ground_base.mjs
// Shared FLUX.2 Klein photoreal ground layer for the five styled PMTiles renderers (--flux-ground).
// FLUX ground is z14-only 512x512 WebP per z14 cell (schema flux-ground-2x2-v1, 2x2 supertiles).
// One FLUX z14 tile covers exactly the 4 z15 whitebox tiles a style renderer composites per cell,
// so the swap is a clean 2x lanczos3 upsample (ground is 512px/cell, building layers stay crisp).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import sharp from "sharp";
import { PMTiles } from "pmtiles";
import { GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { FdSource } from "./whitebox_diff.mjs";

export const FLUX_GROUND_SCHEMA = "flux-ground-2x2-v1";
export const fluxGroundKey = (slug) => `data/${slug}-2d/${slug}-flux-ground.pmtiles`;
const cleanEtag = (e) => String(e || "").replace(/^W\//, "").replace(/^"+|"+$/g, "").trim();

export async function headFluxGround(s3, slug, bucket = process.env.R2_BUCKET || "globe") {
  if (!s3) return null;
  try {
    const h = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: fluxGroundKey(slug) }));
    const meta = h.Metadata || {};
    const cells = Number(meta["z14-cells"] || 0);
    if (meta["flux-ground-schema"] !== FLUX_GROUND_SCHEMA || !(cells > 0)) return null;
    return { etag: cleanEtag(h.ETag), schema: FLUX_GROUND_SCHEMA, cells, size: Number(h.ContentLength || 0) };
  } catch { return null; }
}

// Open the FLUX archive once per worker: opts.localPath (or "r2" = default R2 key) or download from R2.
export async function openFluxGround(slug, s3, opts = {}) {
  const bucket = opts.bucket || process.env.R2_BUCKET || "globe";
  let file = opts.localPath && opts.localPath !== "r2" ? path.resolve(opts.localPath) : "";
  let etag = "", ownDir = "";
  if (!file) {
    if (!s3) return null;
    const head = await headFluxGround(s3, slug, bucket);
    if (!head) return null;
    etag = head.etag;
    ownDir = fs.mkdtempSync(path.join(opts.tmpDir || os.tmpdir(), `flux-ground-${slug}-`));
    file = path.join(ownDir, `${slug}-flux-ground.pmtiles`);
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: fluxGroundKey(slug) }));
    await pipeline(res.Body, fs.createWriteStream(file));
  } else if (!fs.existsSync(file)) return null;
  const src = new FdSource(file);
  const pm = new PMTiles(src);
  try { await pm.getHeader(); } catch { try { src.close(); } catch {} return null; }
  return { pm, etag, file, close() { try { src.close(); } catch {} if (ownDir) fs.rmSync(ownDir, { recursive: true, force: true }); } };
}

const CACHE = new Map();
const CACHE_MAX = 12;
function cacheSet(k, v) {
  CACHE.set(k, v);
  while (CACHE.size > CACHE_MAX) CACHE.delete(CACHE.keys().next().value);
}
async function readTile1024(pm, x, y) {
  const key = `${pm?.source?.getKey?.() || "flux"}:${x}/${y}`;
  if (CACHE.has(key)) return CACHE.get(key);
  let t = null;
  try { t = await pm.getZxy(14, x, y); } catch { t = null; }
  let data = null;
  if (t && t.data && t.data.byteLength > 0) {
    ({ data } = await sharp(Buffer.from(t.data)).resize(1024, 1024, { fit: "fill", kernel: "lanczos3" })
      .removeAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true }));
  }
  cacheSet(key, data);
  return data;
}
const mixPx = (out, io, nbr, inn, w) => {
  const iw = 1 - w;
  out[io] = Math.round(out[io] * iw + nbr[inn] * w);
  out[io + 1] = Math.round(out[io + 1] * iw + nbr[inn + 1] * w);
  out[io + 2] = Math.round(out[io + 2] * iw + nbr[inn + 2] * w);
};

// Returns a fresh 1024x1024 RGB Buffer (3,145,728 bytes) for the z14 cell, or null when the FLUX
// archive has no tile for it (rural / outside city+metro+surrounded -> caller keeps whitebox ground).
// opts.feather (default 8 px) cross-fades every cell edge toward the neighbouring FLUX tile so the
// independently generated 2x2 supertile borders blend instead of showing a seam.
export async function fluxBaseForCell(pm, x14, y14, opts = {}) {
  if (!pm) return null;
  const own = await readTile1024(pm, x14, y14);
  if (!own) return null;
  const out = Buffer.from(own);
  const f = Math.max(0, Math.min(64, opts.feather == null ? 8 : Number(opts.feather) | 0));
  if (!f) return out;
  const [L, R, U, D] = await Promise.all([
    readTile1024(pm, x14 - 1, y14), readTile1024(pm, x14 + 1, y14),
    readTile1024(pm, x14, y14 - 1), readTile1024(pm, x14, y14 + 1),
  ]);
  for (let d = 0; d < f; d++) {
    const w = 0.5 * (1 - d / f);
    if (L) for (let y = 0; y < 1024; y++) mixPx(out, (y * 1024 + d) * 3, L, (y * 1024 + 1023 - d) * 3, w);
    if (R) for (let y = 0; y < 1024; y++) mixPx(out, (y * 1024 + 1023 - d) * 3, R, (y * 1024 + d) * 3, w);
    if (U) for (let x = 0; x < 1024; x++) mixPx(out, (d * 1024 + x) * 3, U, ((1023 - d) * 1024 + x) * 3, w);
    if (D) for (let x = 0; x < 1024; x++) mixPx(out, ((1023 - d) * 1024 + x) * 3, D, (d * 1024 + x) * 3, w);
  }
  return out;
}

// Pre-grade whitebox water mask (whitebox-topdown encodes water as blue; same test as the
// style renderers' own wmask / render_quality.mjs computePreGradeWaterMask).
export function whiteboxWaterMask(base, W = 1024, H = 1024) {
  const m = new Uint8Array(W * H);
  for (let i = 0, n = W * H; i < n; i++) {
    const r = base[i * 3], g = base[i * 3 + 1], b = base[i * 3 + 2];
    if (b > r + 30 && b > g - 5 && b > 105) m[i] = 1;
  }
  return m;
}

// Authoritative water lock, same rule as applyWaterAndParkLock() in build-flux-ground-pmtiles.mjs:
// where wmask says water but FLUX rendered land, blend 72% toward the whitebox water colour;
// where wmask says land but FLUX hallucinated a pond/pool, flatten it to neutral pavement.
export function blendWaterLock(fluxRaw, wbRaw, wmask) {
  const n = wmask.length;
  for (let p = 0; p < n; p++) {
    const o = p * 3;
    const ir = wbRaw[o], ig = wbRaw[o + 1], ib = wbRaw[o + 2];
    const or = fluxRaw[o], og = fluxRaw[o + 1], ob = fluxRaw[o + 2];
    const isWater = wmask[p] === 1;
    const isFluxWater = (ob > or + 18 && ob > og - 6 && ob > 68) || (ob > or + 12 && og > or + 12 && ob > 88 && or < 92);
    if (isWater && !isFluxWater) {
      fluxRaw[o] = Math.round(ir * 0.72 + or * 0.28);
      fluxRaw[o + 1] = Math.round(ig * 0.72 + og * 0.28);
      fluxRaw[o + 2] = Math.round(ib * 0.72 + ob * 0.28);
    } else if (!isWater && isFluxWater) {
      const luma = (ir + ig + ib) / 3;
      const v = luma < 90 ? 68 : 210;
      fluxRaw[o] = v; fluxRaw[o + 1] = v; fluxRaw[o + 2] = Math.max(0, v - 4);
    }
  }
  return fluxRaw;
}
