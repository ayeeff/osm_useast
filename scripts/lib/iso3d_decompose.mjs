// scripts/lib/iso3d_decompose.mjs
//
// Stage 1 of the 4-stage decoupled fan-out pipeline: pre-diffusion
// decomposition of one source tile into model-neutral conditioning layers.
//
// Outputs (all pure JS on RGB buffers so the smoke suite can exercise them
// without sharp or network calls):
//   - structureRgb  soft low-contrast structure map: flat light ground, thin
//                   footprint outlines (light fill, never dark slabs), thin
//                   road centerlines, pale water fill with a thin boundary
//                   line. This is the ONLY image sent to FLUX as input_image_0
//                   in the fan-out pipeline.
//   - qaMaskRgb     RGB mask reserved for QA / post-diffusion compositing and
//                   never sent to the model:
//                     R = building footprint fill (binary)
//                     G = road centerline strokes (binary)
//                     B = water boundary strokes (binary)
//   - densityClass  SPARSE vs DENSE row classification from source built share.
import { detectIso3dFootprints, computeMaskContour } from "./iso3d_proxy.mjs";
import { pixelIsIso3dWater } from "./iso3d_gate.mjs";
import { SPARSE_BUILT_MAX_FRAC } from "./iso3d_prompts.mjs";

export const ISO3D_DECOMPOSE_DEFAULTS = Object.freeze({
  grid: 16,
  sparseMaxBuilt: SPARSE_BUILT_MAX_FRAC,
  ground: Object.freeze([238, 236, 230]),
  footprintFill: Object.freeze([226, 223, 216]),
  footprintLine: Object.freeze([74, 78, 86]),
  roadLine: Object.freeze([96, 100, 106]),
  waterFill: Object.freeze([221, 232, 238]),
  waterLine: Object.freeze([112, 144, 160]),
  footprintOutlinePx: 2,
  roadLinePx: 2,
  waterLinePx: 2,
  roadChromaMax: 34,
  roadLumaMin: 55,
  roadLumaMax: 215,
  roadBlockMinShare: 0.02,
  thinMaxIterations: 32,
  minWaterPixels: 16,
  // v17 scale cap + perimeter guard (values at the 1024px reference tile;
  // margin/feather scale with min(W, H) so small smoke fixtures are unaffected).
  borderMarginPx: 16,
  borderFeatherPx: 16,
  borderMarginRef: 1024,
  scaleCapExtrusionK: 0.06,
  scaleCapMinExtrusionPx: 1,
  scaleCapMaxExtrusionPx: 12,
  extrusionShade: Object.freeze([212, 208, 200]),
  // v19 footprint vs parcel split: a detected box is a parcel / courtyard / lot
  // hull when its side is at least parcelMinSidePx (at the 1024px reference) and
  // its component pixels fill at most parcelMaxFill of the bounding rectangle.
  // Parcels are removed from the building mask and are NOT drawn in the primary
  // structure map at all; only individual footprints reach the model input.
  parcelMinSidePx: 64,
  parcelMaxFill: 0.60,
  parcelRefSize: 1024,
  footprintOverlapMinRetain: 0.34,
  // v29 dense-fabric guard: a tile-spanning connected dark building cluster
  // has a low bbox fillRatio like a hollow parcel, but covers a large fraction
  // of the tile and keeps dark pixels inside its inset interior. Reject it from
  // the parcel layer and rasterize its actual dark pixels into the building
  // mask / qa_mask.R (never the full giant bounding box).
  denseFabricMinBBoxFrac: 0.10,
  denseFabricMinInteriorDarkFrac: 0.12,
  denseFabricInsetFrac: 0.10,
});

const clampByte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

/** SPARSE vs DENSE row classification for the fan-out prompt. */
export function classifyIso3dDensityClass({
  cls = "LAND",
  builtFrac = 0,
  options = {},
} = {}) {
  const O = { ...ISO3D_DECOMPOSE_DEFAULTS, ...options };
  const built = Math.max(0, Number(builtFrac) || 0);
  const base = { builtFrac: +built.toFixed(4), threshold: O.sparseMaxBuilt };
  if (cls !== "LAND" && cls !== "WATER_STYLE") {
    return { ...base, densityClass: "SPARSE", reason: "class" };
  }
  if (built >= O.sparseMaxBuilt) {
    return { ...base, densityClass: "DENSE", reason: "dense-built" };
  }
  return { ...base, densityClass: "SPARSE", reason: "sparse-built" };
}

// Coastal / water / open-land tile router (before inference). Sparse open
// tiles and water tiles must not be conditioned on the dense urban *_ref.jpg
// plates: they take the COASTAL_SPARSE route (coastal reference crop, surface
// directives, water lock, unrendered QA).
export const ISO3D_TILE_ROUTES = Object.freeze(["STANDARD", "COASTAL_SPARSE"]);

export const ISO3D_TILE_ROUTE_DEFAULTS = Object.freeze({
  highWaterFrac: 0.05,
  lowBuiltFrac: 0.10,
  sparseNaturalOpenFrac: 0.25,
  sparseOpenLandFrac: 0.75,
});

export function classifyIso3dTileRoute({
  cls = "LAND",
  builtFrac = 0,
  forestFrac = 0,
  waterFrac = 0,
  waterPixels = null,
  totalPixels = null,
  densityClass = null,
  options = {},
} = {}) {
  const O = { ...ISO3D_TILE_ROUTE_DEFAULTS, ...options };
  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  const built = clamp01(builtFrac);
  const forest = clamp01(forestFrac);
  let water = clamp01(waterFrac);
  if (waterPixels != null && totalPixels) water = Math.max(water, clamp01(waterPixels / totalPixels));
  const density = densityClass || (built >= SPARSE_BUILT_MAX_FRAC ? "DENSE" : "SPARSE");
  const reasons = [];
  if (cls === "WATER_ONLY" || cls === "WATER_STYLE") reasons.push("water-class");
  if (water >= O.highWaterFrac) reasons.push("high-water");
  if (built < O.lowBuiltFrac) reasons.push("low-built");
  if (density === "SPARSE" && forest + water >= O.sparseNaturalOpenFrac) reasons.push("sparse-natural-open");
  if (density === "SPARSE" && 1 - built >= O.sparseOpenLandFrac) reasons.push("sparse-open-land");
  const route = cls !== "FOREST" && reasons.length > 0 ? "COASTAL_SPARSE" : "STANDARD";
  return {
    route,
    reasons: route === "COASTAL_SPARSE" ? reasons : [],
    densityClass: density,
    builtFrac: +built.toFixed(4),
    forestFrac: +forest.toFixed(4),
    waterFrac: +water.toFixed(4),
    thresholds: {
      highWaterFrac: O.highWaterFrac,
      lowBuiltFrac: O.lowBuiltFrac,
      sparseNaturalOpenFrac: O.sparseNaturalOpenFrac,
      sparseOpenLandFrac: O.sparseOpenLandFrac,
    },
  };
}

function setPixel(data, W, H, x, y, color) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  data[i] = color[0];
  data[i + 1] = color[1];
  data[i + 2] = color[2];
}

function fillRgb(data, W, H, color) {
  for (let p = 0, n = W * H; p < n; p++) {
    data[p * 3] = color[0];
    data[p * 3 + 1] = color[1];
    data[p * 3 + 2] = color[2];
  }
}

function fillRectMask(mask, W, H, x0, y0, x1, y1) {
  const ax = Math.max(0, Math.min(W, x0));
  const bx = Math.max(0, Math.min(W, x1));
  const ay = Math.max(0, Math.min(H, y0));
  const by = Math.max(0, Math.min(H, y1));
  for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) mask[y * W + x] = 1;
}

// v17 perimeter guard: hard-zero outer margin + inward feather ramp. The
// weights scale from the 1024px reference tile so small smoke fixtures keep
// their interior pixels untouched.
function resolveBorderGuard(W, H, O) {
  const scale = Math.min(W, H) / Math.max(1, O.borderMarginRef || 1024);
  const marginPx = Math.max(0, Math.round((O.borderMarginPx || 0) * scale));
  const featherPx = Math.max(0, Math.round((O.borderFeatherPx || 0) * scale));
  const weight = new Float32Array(W * H);
  const active = new Uint8Array(W * H);
  let activePixels = 0, hardZeroPixels = 0, featherPixels = 0;
  for (let y = 0; y < H; y++) {
    const dy = Math.min(y, H - 1 - y);
    for (let x = 0; x < W; x++) {
      const d = Math.min(x, W - 1 - x, dy);
      const p = y * W + x;
      if (d < marginPx) { weight[p] = 0; hardZeroPixels++; continue; }
      active[p] = 1;
      activePixels++;
      if (featherPx > 0 && d < marginPx + featherPx) {
        weight[p] = (d - marginPx) / featherPx;
        featherPixels++;
      } else {
        weight[p] = 1;
      }
    }
  }
  return { marginPx, featherPx, weight, active, activePixels, hardZeroPixels, featherPixels };
}

function strokeRectMask(mask, W, H, x0, y0, x1, y1, thickness) {
  const t = Math.max(1, thickness);
  fillRectMask(mask, W, H, x0, y0, x1, y0 + t);
  fillRectMask(mask, W, H, x0, y1 - t, x1, y1);
  fillRectMask(mask, W, H, x0, y0, x0 + t, y1);
  fillRectMask(mask, W, H, x1 - t, y0, x1, y1);
}

/** Chebyshev dilation by radius r (r=1 gives a 3x3 stroke). */
export function thickenMask(mask, W, H, radius) {
  if (radius <= 0) return Uint8Array.from(mask);
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (!mask[p]) continue;
      const y0 = Math.max(0, y - radius), y1 = Math.min(H - 1, y + radius);
      const x0 = Math.max(0, x - radius), x1 = Math.min(W - 1, x + radius);
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) out[yy * W + xx] = 1;
      }
    }
  }
  return out;
}

/**
 * Zhang-Suen thinning: reduce a binary pixel mask to a 1px centerline
 * skeleton. Iteration-capped so a dense tile cannot stall the batch.
 */
export function thinMask(mask, W, H, maxIterations = ISO3D_DECOMPOSE_DEFAULTS.thinMaxIterations) {
  const m = Uint8Array.from(mask);
  const remove = [];
  for (let iter = 0; iter < maxIterations; iter++) {
    let removedTotal = 0;
    for (let step = 0; step < 2; step++) {
      remove.length = 0;
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const p = y * W + x;
          if (!m[p]) continue;
          const p2 = m[p - W], p3 = m[p - W + 1], p4 = m[p + 1], p5 = m[p + W + 1];
          const p6 = m[p + W], p7 = m[p + W - 1], p8 = m[p - 1], p9 = m[p - W - 1];
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const A = (!p2 && p3 ? 1 : 0) + (!p3 && p4 ? 1 : 0) + (!p4 && p5 ? 1 : 0) + (!p5 && p6 ? 1 : 0)
            + (!p6 && p7 ? 1 : 0) + (!p7 && p8 ? 1 : 0) + (!p8 && p9 ? 1 : 0) + (!p9 && p2 ? 1 : 0);
          if (A !== 1) continue;
          if (step === 0) {
            if (p2 * p4 * p6 !== 0) continue;
            if (p4 * p6 * p8 !== 0) continue;
          } else {
            if (p2 * p4 * p8 !== 0) continue;
            if (p2 * p6 * p8 !== 0) continue;
          }
          remove.push(p);
        }
      }
      for (const p of remove) { m[p] = 0; removedTotal++; }
    }
    if (!removedTotal) break;
  }
  return m;
}

function pixelWaterMask({ sourceRgb, waterMask, grid, O }) {
  const { data, width: W, height: H } = sourceRgb;
  const total = W * H;
  const mask = new Uint8Array(total);
  const G = grid || waterMask?.grid || O.grid;
  const gridW = waterMask?.grid || G;
  let count = 0;
  for (let y = 0; y < H; y++) {
    const by = Math.min(gridW - 1, Math.floor((y * gridW) / H));
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      const i = p * 3;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const bi = by * gridW + Math.min(gridW - 1, Math.floor((x * gridW) / W));
      const blockWater = waterMask && waterMask.data && waterMask.data[bi] >= 128;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      if (pixelIsIso3dWater(r, g, b) || (blockWater && b >= r && g >= r - 4 && luma >= 110)) {
        mask[p] = 1;
        count++;
      }
    }
  }
  return { mask, count };
}

// Explicit VEG_MASK for the inked proxy / semantic color lock: vegetation is
// green-dominant and not water, matching the tile analyzer's green rule so
// parks and forest never collapse into neutral ground.
function pixelGreenMask({ sourceRgb, waterPx }) {
  const { data, width: W, height: H } = sourceRgb;
  const total = W * H;
  const mask = new Uint8Array(total);
  let count = 0;
  for (let p = 0; p < total; p++) {
    if (waterPx && waterPx[p]) continue;
    const i = p * 3;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    if (g >= r + 4 && g >= b + 10 && luma > 60) {
      mask[p] = 1;
      count++;
    }
  }
  return { mask, count };
}

function pixelRoadMask({ sourceRgb, buildingMask, waterPx, detection, grid, O }) {
  const { data, width: W, height: H } = sourceRgb;
  const total = W * H;
  const raw = new Uint8Array(total);
  const groundLuma = Number.isFinite(detection?.groundLuma) ? detection.groundLuma : 200;
  const darkThreshold = Number.isFinite(detection?.threshold) ? detection.threshold : Math.round(groundLuma * 0.33);
  // Road band: darker than the flat ground, lighter than dark building cores
  // (same band the proxy router uses: threshold .. threshold + 60% of the
  // ground gap), so flat beige ground never becomes a road pixel.
  const bandHi = darkThreshold + Math.max(20, Math.round((groundLuma - darkThreshold) * 0.6));
  const lumaHi = Math.min(O.roadLumaMax, bandHi);
  const lumaLo = Math.max(O.roadLumaMin, darkThreshold + 2);
  const blockRaw = new Uint32Array(grid * grid);
  const blockTotal = new Uint32Array(grid * grid);
  for (let y = 0; y < H; y++) {
    const by = Math.min(grid - 1, Math.floor((y * grid) / H));
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      const bi = by * grid + Math.min(grid - 1, Math.floor((x * grid) / W));
      blockTotal[bi]++;
      if (buildingMask[p] || waterPx[p]) continue;
      const i = p * 3;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const green = g >= r + 5 && g >= b + 10;
      if (green) continue;
      if (mx - mn > O.roadChromaMax) continue;
      if (luma < lumaLo || luma > lumaHi) continue;
      raw[p] = 1;
      blockRaw[bi]++;
    }
  }
  // Keep road candidates only in blocks with enough road-like pixels so
  // isolated grey specks do not become phantom centerlines.
  const roadPx = new Uint8Array(total);
  let roadPixels = 0;
  for (let y = 0; y < H; y++) {
    const by = Math.min(grid - 1, Math.floor((y * grid) / H));
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      const bi = by * grid + Math.min(grid - 1, Math.floor((x * grid) / W));
      if (!raw[p]) continue;
      if (blockTotal[bi] && blockRaw[bi] / blockTotal[bi] < O.roadBlockMinShare) continue;
      roadPx[p] = 1;
      roadPixels++;
    }
  }
  return { roadPx, roadPixels };
}

/**
 * Resolve overlapping individual footprint boxes into disjoint rectangles.
 * Larger boxes are kept first; a colliding box is trimmed on the least-loss
 * side (retaining at least footprintOverlapMinRetain of its area) or dropped
 * when no valid trim exists.
 */
export function resolveNonOverlappingFootprints(footprints, width, height, options = {}) {
  const O = { ...ISO3D_DECOMPOSE_DEFAULTS, ...options };
  const minRetain = Math.max(0.05, Math.min(1, Number(O.footprintOverlapMinRetain) || 0.34));
  const list = (footprints || []).map((f, idx) => ({
    idx, orig: f,
    x: Math.round(f.x), y: Math.round(f.y),
    w: Math.max(1, Math.round(f.w)), h: Math.max(1, Math.round(f.h)),
  }));
  list.sort((a, b) => (b.w * b.h - a.w * a.h) || a.y - b.y || a.x - b.x);
  const kept = [];
  let trimmedCount = 0, droppedCount = 0;
  for (const item of list) {
    let b = { x: item.x, y: item.y, w: item.w, h: item.h };
    const origArea = b.w * b.h;
    let ok = false;
    for (let guard = 0; guard < 240; guard++) {
      let hit = null;
      for (const k of kept) {
        const ox = Math.min(b.x + b.w, k.x + k.w) - Math.max(b.x, k.x);
        const oy = Math.min(b.y + b.h, k.y + k.h) - Math.max(b.y, k.y);
        if (ox > 0 && oy > 0) { hit = k; break; }
      }
      if (!hit) { ok = true; break; }
      const k = hit;
      const right = b.x + b.w, bottom = b.y + b.h;
      const cands = [];
      if (k.x + k.w < right) cands.push({ x: k.x + k.w, y: b.y, w: right - (k.x + k.w), h: b.h, side: "left" });
      if (k.x > b.x) cands.push({ x: b.x, y: b.y, w: k.x - b.x, h: b.h, side: "right" });
      if (k.y + k.h < bottom) cands.push({ x: b.x, y: k.y + k.h, w: b.w, h: bottom - (k.y + k.h), side: "top" });
      if (k.y > b.y) cands.push({ x: b.x, y: b.y, w: b.w, h: k.y - b.y, side: "bottom" });
      const valid = cands.filter((c) => c.w >= 1 && c.h >= 1 && c.w * c.h >= Math.max(1, Math.ceil(origArea * minRetain)) && c.w * c.h < b.w * b.h);
      if (!valid.length) { ok = false; break; }
      valid.sort((a, c) => (b.w * b.h - a.w * a.h) - (b.w * b.h - c.w * c.h));
      const pick = valid[0];
      b = { x: pick.x, y: pick.y, w: pick.w, h: pick.h };
      trimmedCount++;
    }
    if (!ok) { droppedCount++; continue; }
    const orig = item.orig;
    kept.push({
      ...orig,
      x: b.x, y: b.y, w: b.w, h: b.h,
      area: orig.area, side: Math.max(b.w, b.h),
      cx: b.x + (b.w - 1) / 2, cy: b.y + (b.h - 1) / 2,
      trimmed: b.w !== item.w || b.h !== item.h,
    });
  }
  kept.sort((a, b) => a.y - b.y || a.x - b.x);
  return {
    footprints: kept,
    stats: {
      inputCount: (footprints || []).length,
      outputCount: kept.length,
      trimmedCount,
      droppedCount,
      minRetain: +minRetain.toFixed(2),
    },
  };
}

function measureInteriorDarkFrac(darkMask, W, H, f, insetFrac = 0.10) {
  if (!darkMask) return 0;
  const x0 = Math.round(f.x), y0 = Math.round(f.y);
  const w = Math.max(1, Math.round(f.w)), h = Math.max(1, Math.round(f.h));
  const ix = Math.max(1, Math.round(w * insetFrac));
  const iy = Math.max(1, Math.round(h * insetFrac));
  const ax = Math.max(0, x0 + ix), bx = Math.min(W, x0 + w - ix);
  const ay = Math.max(0, y0 + iy), by = Math.min(H, y0 + h - iy);
  if (bx <= ax || by <= ay) return 0;
  let n = 0, d = 0;
  for (let y = ay; y < by; y++) {
    for (let x = ax; x < bx; x++) {
      n++;
      if (darkMask[y * W + x]) d++;
    }
  }
  return n > 0 ? d / n : 0;
}

/**
 * Decompose one source tile into the Stage 1 layers.
 * Returns pure RGB buffers + binary masks + stats; no sharp or IO.
 */
export function decomposeIso3dSourceRgb({
  sourceRgb,
  builtMask = null,
  waterMask = null,
  grid = null,
  cls = null,
  builtFrac = null,
  options = {},
} = {}) {
  if (!sourceRgb || !sourceRgb.data) throw new Error("iso3d-decompose: sourceRgb required");
  const O = { ...ISO3D_DECOMPOSE_DEFAULTS, ...options };
  const { width: W, height: H } = sourceRgb;
  const total = W * H;
  const G = grid || builtMask?.grid || waterMask?.grid || O.grid;

  const detection = detectIso3dFootprints({ rgb: sourceRgb, builtMask, grid: G, options: options.detection || {} });
  const footprints = detection.footprints || [];

  // v18 footprint vs parcel layers. Large low-fill boxes are courtyard/lot/
  // merged-hull parcels: they stay in the parcel layer only and never enter the
  // building mask or primary geometry. Compact boxes stay individual footprints.
  // v29 dense-fabric guard: if a parcel candidate spans a large fraction of the
  // tile AND has substantial dark occupancy inside its inset interior, it is a
  // connected dense built cluster rather than a hollow lot; keep it out of the
  // parcel layer and rasterize its actual dark pixels into the building mask.
  const parcelScale = Math.min(W, H) / Math.max(1, O.parcelRefSize || 1024);
  const parcelMinSide = Math.max(8, Math.round((O.parcelMinSidePx || 0) * parcelScale));
  const classified = footprints.map((f, index) => {
    const bboxArea = Math.max(1, Math.round(f.w) * Math.round(f.h));
    const compArea = Math.max(1, Math.round(Number.isFinite(f.area) ? f.area : f.w * f.h));
    const fillRatio = compArea / bboxArea;
    const bboxFrac = bboxArea / Math.max(1, total);
    const side = Math.max(f.w, f.h);
    const parcelCandidate = side >= parcelMinSide && fillRatio <= O.parcelMaxFill;
    let interiorDarkFrac = 0;
    let denseFabric = false;
    if (parcelCandidate && detection.darkMask) {
      interiorDarkFrac = measureInteriorDarkFrac(detection.darkMask, W, H, f, O.denseFabricInsetFrac);
      denseFabric = bboxFrac >= O.denseFabricMinBBoxFrac && interiorDarkFrac >= O.denseFabricMinInteriorDarkFrac;
    }
    const layer = parcelCandidate ? (denseFabric ? "dense_fabric" : "parcel") : "footprint";
    return { index, footprint: f, layer, fillRatio, side, bboxFrac, interiorDarkFrac };
  });
  const layerFootprints = classified.filter((c) => c.layer === "footprint").map((c) => c.footprint);
  const layerParcels = classified.filter((c) => c.layer === "parcel").map((c) => c.footprint);
  const layerFabric = classified.filter((c) => c.layer === "dense_fabric").map((c) => c.footprint);
  // v19: resolve bbox overlaps so the structural input carries only disjoint
  // individual footprint rectangles (no merged compound hulls).
  const overlapResolved = resolveNonOverlappingFootprints(layerFootprints, W, H, O);
  const individualFootprints = overlapResolved.footprints;

  // Pixel building mask from non-overlapping individual footprint rectangles
  // plus actual dark pixels of any rejected dense-fabric clusters (never the
  // full giant bounding box).
  const building = new Uint8Array(total);
  for (const f of individualFootprints) {
    const x0 = Math.round(f.x), y0 = Math.round(f.y);
    fillRectMask(building, W, H, x0, y0, x0 + Math.max(1, Math.round(f.w)), y0 + Math.max(1, Math.round(f.h)));
  }
  const fabricMask = new Uint8Array(total);
  let fabricRawPixels = 0;
  if (layerFabric.length > 0 && detection.darkMask) {
    const dm = detection.darkMask;
    for (const f of layerFabric) {
      const x0 = Math.max(0, Math.round(f.x));
      const y0 = Math.max(0, Math.round(f.y));
      const x1 = Math.min(W, x0 + Math.max(1, Math.round(f.w)));
      const y1 = Math.min(H, y0 + Math.max(1, Math.round(f.h)));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const p = y * W + x;
          if (!dm[p]) continue;
          if (!fabricMask[p]) { fabricMask[p] = 1; fabricRawPixels++; }
          building[p] = 1;
        }
      }
    }
  }
  let buildingRawPixels = 0;
  for (let p = 0; p < total; p++) if (building[p]) buildingRawPixels++;
  const parcelMask = new Uint8Array(total);
  for (const f of layerParcels) {
    const x0 = Math.round(f.x), y0 = Math.round(f.y);
    fillRectMask(parcelMask, W, H, x0, y0, x0 + Math.max(1, Math.round(f.w)), y0 + Math.max(1, Math.round(f.h)));
  }
  let parcelPixels = 0;
  for (let p = 0; p < total; p++) if (parcelMask[p]) parcelPixels++;

  // v17 pre-pass clamp: each detected footprint's component pixel area caps the
  // roof extrusion cue proportionally to sqrt(area), and the perimeter guard
  // erases any footprint part outside the active interior mask.
  const guard = resolveBorderGuard(W, H, O);
  const maxExtrusionCap = Math.max(1, Math.round(O.scaleCapMaxExtrusionPx * Math.min(W, H) / Math.max(1, O.borderMarginRef || 1024)));
  const minExtrusionPx = Math.max(1, Math.round(O.scaleCapMinExtrusionPx * Math.min(W, H) / Math.max(1, O.borderMarginRef || 1024)));
  const footprintScale = classified.map((entry) => {
    const f = entry.footprint;
    const index = entry.index;
    const compArea = Math.max(1, Math.round(Number.isFinite(f.area) ? f.area : f.w * f.h));
    const sqrtArea = Math.sqrt(compArea);
    const rawExtrusion = O.scaleCapExtrusionK * sqrtArea;
    const maxExtrusionPx = Math.max(minExtrusionPx, Math.min(maxExtrusionCap, Math.round(rawExtrusion)));
    const x0 = Math.round(f.x), y0 = Math.round(f.y);
    const x1 = x0 + Math.max(1, Math.round(f.w)), y1 = y0 + Math.max(1, Math.round(f.h));
    let active = false;
    for (let y = Math.max(0, y0); y < Math.min(H, y1) && !active; y++) {
      for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
        if (guard.active[y * W + x]) { active = true; break; }
      }
    }
    return { index, footprint: f, layer: entry.layer, fillRatio: +entry.fillRatio.toFixed(3), componentArea: compArea, sqrtArea: +sqrtArea.toFixed(2), maxExtrusionPx, capped: rawExtrusion > maxExtrusionCap + 0.5, side: Math.max(f.w, f.h), active };
  });
  // Draw scale entries for the resolved individual footprints only.
  const footprintDrawScale = individualFootprints.map((f, index) => {
    const compArea = Math.max(1, Math.round(Number.isFinite(f.area) ? f.area : f.w * f.h));
    const sqrtArea = Math.sqrt(compArea);
    const rawExtrusion = O.scaleCapExtrusionK * sqrtArea;
    const maxExtrusionPx = Math.max(minExtrusionPx, Math.min(maxExtrusionCap, Math.round(rawExtrusion)));
    const x0 = Math.round(f.x), y0 = Math.round(f.y);
    const x1 = x0 + Math.max(1, Math.round(f.w)), y1 = y0 + Math.max(1, Math.round(f.h));
    let active = false;
    for (let y = Math.max(0, y0); y < Math.min(H, y1) && !active; y++) {
      for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
        if (guard.active[y * W + x]) { active = true; break; }
      }
    }
    return {
      index, footprint: f, layer: "footprint",
      fillRatio: +(Math.max(1, Math.round(f.area || f.w * f.h)) / Math.max(1, f.w * f.h)).toFixed(3),
      componentArea: compArea, sqrtArea: +sqrtArea.toFixed(2), maxExtrusionPx,
      capped: rawExtrusion > maxExtrusionCap + 0.5, side: Math.max(f.w, f.h), active,
    };
  });
  // Erase every footprint pixel outside the active interior mask.
  let buildingPixels = 0;
  let fabricActivePixels = 0;
  for (let p = 0; p < total; p++) {
    if (fabricMask[p] && !guard.active[p]) fabricMask[p] = 0;
    if (building[p] && !guard.active[p]) building[p] = 0;
    if (fabricMask[p]) fabricActivePixels++;
    if (building[p]) buildingPixels++;
  }
  const erasedBuildingPixels = buildingRawPixels - buildingPixels;
  const activeFootprintCount = footprintDrawScale.filter((fs) => fs.active).length;
  const activeParcelCount = footprintScale.filter((fs) => fs.layer === "parcel" && fs.active).length;
  const activeDenseFabricCount = footprintScale.filter((fs) => fs.layer === "dense_fabric" && fs.active).length;
  let parcelActivePixels = 0;
  for (let p = 0; p < total; p++) if (parcelMask[p] && guard.active[p]) parcelActivePixels++;

  const wm = pixelWaterMask({ sourceRgb, waterMask, grid: G, O });
  const waterPx = wm.mask;
  const waterPixels = wm.count;
  const gm = pixelGreenMask({ sourceRgb, waterPx });
  const greenPx = gm.mask;
  const greenPixels = gm.count;

  const rm = pixelRoadMask({ sourceRgb, buildingMask: building, waterPx, detection, grid: G, O });
  const roadPx = rm.roadPx;
  const roadPixels = rm.roadPixels;
  const roadCenterline = thinMask(roadPx, W, H, O.thinMaxIterations);
  let roadCenterlinePixels = 0;
  for (let p = 0; p < total; p++) if (roadCenterline[p]) roadCenterlinePixels++;

  const waterMask255 = new Uint8Array(total);
  for (let p = 0; p < total; p++) if (waterPx[p]) waterMask255[p] = 255;
  const waterContour = waterPixels >= O.minWaterPixels
    ? computeMaskContour(waterMask255, W, H).contour
    : new Uint8Array(total);
  let waterBoundaryPixels = 0;
  for (let p = 0; p < total; p++) if (waterContour[p]) waterBoundaryPixels++;

  const lineRadius = (px) => (px >= 2 ? Math.max(1, Math.round(px / 2)) : 0);
  const roadStroke = thickenMask(roadCenterline, W, H, lineRadius(O.roadLinePx));
  const waterStroke = thickenMask(waterContour, W, H, lineRadius(O.waterLinePx));

  // Mask the road stroke out of building footprints so footprint outlines stay clean.
  let roadStrokePixels = 0;
  for (let p = 0; p < total; p++) {
    if (roadStroke[p] && building[p]) roadStroke[p] = 0;
    if (roadStroke[p]) roadStrokePixels++;
  }

  // --- structure_map.png: flat light ground + thin low-contrast vector strokes ---
  const sData = new Uint8Array(total * 3);
  fillRgb(sData, W, H, O.ground);
  if (waterPixels > 0) {
    for (let p = 0; p < total; p++) {
      if (!waterPx[p]) continue;
      const i = p * 3;
      sData[i] = O.waterFill[0]; sData[i + 1] = O.waterFill[1]; sData[i + 2] = O.waterFill[2];
    }
  }
  // v29: paint dense-fabric dark pixels with light footprint fill + thin
  // boundary contour so dense connected clusters appear in the structure map
  // without introducing giant rectangular slabs.
  if (fabricActivePixels > 0) {
    const fabric255 = new Uint8Array(total);
    for (let p = 0; p < total; p++) {
      if (!fabricMask[p]) continue;
      fabric255[p] = 255;
      const i = p * 3;
      sData[i] = O.footprintFill[0]; sData[i + 1] = O.footprintFill[1]; sData[i + 2] = O.footprintFill[2];
    }
    const fabricContour = computeMaskContour(fabric255, W, H).contour;
    for (let p = 0; p < total; p++) {
      if (!fabricContour[p] || !guard.active[p]) continue;
      const i = p * 3;
      sData[i] = O.footprintLine[0]; sData[i + 1] = O.footprintLine[1]; sData[i + 2] = O.footprintLine[2];
    }
  }
  // v19: parcels are no longer drawn into the primary structure map. Only the
  // resolved, non-overlapping individual footprints are rasterized below, so
  // the model input is the clean middle-image footprint truth (no compound
  // lot/courtyard rectangles at all).
  // Light footprint fill (never a dark flat slab) + thin outline + a capped
  // roof extrusion shade band. The band height is sqrt(component area) capped,
  // so sub-20px dots stay flat and oversized footprints never gain a tall cue.
  for (const fs of footprintDrawScale) {
    if (!fs.active) continue;
    const f = fs.footprint;
    const x0 = Math.max(0, Math.min(W, Math.round(f.x)));
    const y0 = Math.max(0, Math.min(H, Math.round(f.y)));
    const x1 = Math.max(x0, Math.min(W, Math.round(f.x + f.w)));
    const y1 = Math.max(y0, Math.min(H, Math.round(f.y + f.h)));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      if (guard.active[y * W + x]) setPixel(sData, W, H, x, y, O.footprintFill);
    }
    const t = Math.max(1, O.footprintOutlinePx);
    const bandH = Math.min(fs.maxExtrusionPx, Math.max(0, y1 - y0 - t * 2));
    if (bandH > 0) {
      for (let y = y1 - bandH; y < y1; y++) for (let x = x0; x < x1; x++) {
        if (guard.active[y * W + x]) setPixel(sData, W, H, x, y, O.extrusionShade);
      }
    }
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (!guard.active[y * W + x]) continue;
        if (x - x0 < t || x1 - 1 - x < t || y - y0 < t || y1 - 1 - y < t) setPixel(sData, W, H, x, y, O.footprintLine);
      }
    }
  }
  // Clip strokes to the active mask so no linework reaches the border guard.
  for (let p = 0; p < total; p++) {
    if (waterStroke[p] && !guard.active[p]) waterStroke[p] = 0;
    if (roadStroke[p] && !guard.active[p]) roadStroke[p] = 0;
  }
  for (let p = 0; p < total; p++) if (waterStroke[p]) {
    const x = p % W, y = Math.floor(p / W);
    setPixel(sData, W, H, x, y, O.waterLine);
  }
  for (let p = 0; p < total; p++) if (roadStroke[p]) {
    const x = p % W, y = Math.floor(p / W);
    setPixel(sData, W, H, x, y, O.roadLine);
  }
  // Feather/zero the entire structure map toward the flat ground base in the
  // perimeter guard band (hard zero in the outer margin, linear ramp inward).
  for (let p = 0; p < total; p++) {
    const w = guard.weight[p];
    if (w >= 1) continue;
    const i = p * 3;
    sData[i] = clampByte(sData[i] * w + O.ground[0] * (1 - w));
    sData[i + 1] = clampByte(sData[i + 1] * w + O.ground[1] * (1 - w));
    sData[i + 2] = clampByte(sData[i + 2] * w + O.ground[2] * (1 - w));
  }

  // --- qa_mask.png: R=building fill, G=road centerline strokes, B=water boundary ---
  const qaData = new Uint8Array(total * 3);
  for (let p = 0; p < total; p++) {
    const i = p * 3;
    qaData[i] = building[p] ? 255 : 0;
    qaData[i + 1] = roadStroke[p] ? 255 : 0;
    qaData[i + 2] = waterStroke[p] ? 255 : 0;
  }

  const density = classifyIso3dDensityClass({ cls: cls || "LAND", builtFrac: builtFrac == null ? 0 : builtFrac, options: O });
  const sub20 = footprintDrawScale.filter((fs) => fs.side < 20);
  const scaleCap = {
    extrusionK: O.scaleCapExtrusionK,
    minExtrusionPx: minExtrusionPx,
    maxExtrusionPx: maxExtrusionCap,
    footprintCount: footprintScale.length,
    activeFootprintCount,
    cappedFootprints: footprintScale.filter((fs) => fs.capped).length,
    maxComponentArea: footprintScale.reduce((m, fs) => Math.max(m, fs.componentArea), 0),
    maxAssignedExtrusionPx: footprintScale.reduce((m, fs) => Math.max(m, fs.maxExtrusionPx), 0),
    sub20Footprints: sub20.length,
    sub20MaxExtrusionPx: sub20.reduce((m, fs) => Math.max(m, fs.maxExtrusionPx), 0),
  };
  const perimeterGuard = {
    marginPx: guard.marginPx,
    featherPx: guard.featherPx,
    refSize: O.borderMarginRef,
    activeMaskPixels: guard.activePixels,
    hardZeroPixels: guard.hardZeroPixels,
    featherPixels: guard.featherPixels,
    erasedBuildingPixels,
    erasedFootprintCount: individualFootprints.length - activeFootprintCount,
  };
  const maskIsolation = {
    borderClipped: guard.marginPx > 0,
    activeMaskPixels: guard.activePixels,
    erasedBuildingPixels,
    waterPixelsLocked: waterPixels,
    openGroundPixelsLocked: Math.max(0, guard.activePixels - buildingPixels - waterPixels),
    structureBaseVariance: 0,
  };
  const footprintLayers = {
    rule: { parcelMinSidePx: O.parcelMinSidePx, parcelMaxFill: O.parcelMaxFill, parcelRefSize: O.parcelRefSize, parcelMinSideAtTile: parcelMinSide },
    totalDetected: footprints.length,
    individualCount: individualFootprints.length,
    detectedIndividualCount: layerFootprints.length,
    parcelCount: layerParcels.length,
    denseFabricCount: layerFabric.length,
    activeDenseFabricCount,
    denseFabricRawPixels: fabricRawPixels,
    denseFabricActivePixels: fabricActivePixels,
    denseFabricRule: {
      minBBoxFrac: O.denseFabricMinBBoxFrac,
      minInteriorDarkFrac: O.denseFabricMinInteriorDarkFrac,
      insetFrac: O.denseFabricInsetFrac,
    },
    overlapResolution: overlapResolved.stats,
    primaryGeometryParcels: 0,
    activeIndividualCount: activeFootprintCount,
    activeParcelCount,
    parcelRawPixels: parcelPixels,
    parcelActivePixels,
    parcelStrippedPixels: Math.max(0, parcelPixels - parcelActivePixels),
    parcelMaxSide: layerParcels.reduce((m, f) => Math.max(m, Math.round(Math.max(f.w, f.h))), 0),
    maxParcelFill: +footprintScale.filter((fs) => fs.layer === "parcel").reduce((m, fs) => Math.max(m, fs.fillRatio), 0).toFixed(3),
    minIndividualFill: +footprintScale.filter((fs) => fs.layer === "footprint").reduce((m, fs) => Math.min(m, fs.fillRatio), 1).toFixed(3),
  };
  const stats = {
    width: W,
    height: H,
    footprintCount: footprints.length,
    individualFootprintCount: footprintLayers.individualCount,
    parcelCount: footprintLayers.parcelCount,
    parcelPixels: footprintLayers.parcelRawPixels,
    footprintLayers,
    buildingPixels,
    greenPixels,
    roadPixels,
    roadCenterlinePixels,
    roadStrokePixels,
    waterPixels,
    waterBoundaryPixels,
    densityClass: density.densityClass,
    groundLuma: detection.groundLuma,
    darkThreshold: detection.threshold,
    detection: detection.stats,
    scaleCap,
    perimeterGuard,
    maskIsolation,
  };

  return {
    width: W,
    height: H,
    structureRgb: { data: Buffer.from(sData.buffer, sData.byteOffset, sData.byteLength), width: W, height: H },
    qaMaskRgb: { data: Buffer.from(qaData.buffer, qaData.byteOffset, qaData.byteLength), width: W, height: H },
    channels: {
      building,
      green: greenPx,
      road: roadPx,
      roadCenterline,
      roadStroke,
      water: waterPx,
      waterBoundary: waterStroke,
      parcel: parcelMask,
      denseFabric: fabricMask,
    },
    masks: {
      buildingMask: building,
      greenMask: greenPx,
      roadMask: roadPx,
      roadCenterlineMask: roadCenterline,
      waterMask: waterPx,
      waterBoundaryMask: waterStroke,
      parcelMask,
      denseFabricMask: fabricMask,
    },
    density,
    densityClass: density.densityClass,
    stats,
    activeMask: guard.active,
    perimeterWeight: guard.weight,
    footprintScale: footprintScale.map((fs) => ({
      x: fs.footprint.x, y: fs.footprint.y, w: fs.footprint.w, h: fs.footprint.h,
      side: fs.side, layer: fs.layer, fillRatio: fs.fillRatio,
      componentArea: fs.componentArea, sqrtArea: fs.sqrtArea,
      maxExtrusionPx: fs.maxExtrusionPx, capped: fs.capped, active: fs.active,
    })),
    footprintBoxes: individualFootprints.map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, area: f.area, side: f.side, trimmed: !!f.trimmed })),
    parcelBoxes: layerParcels.map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, area: f.area, side: f.side, fillRatio: +(f.area / (f.w * f.h)).toFixed(3) })),
    isolation: { scaleCap, perimeterGuard, maskIsolation, footprintLayers },
  };
}
