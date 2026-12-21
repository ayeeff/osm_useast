// scripts/lib/iso3d_proxy.mjs
//
// Geometry-proxy pre-pass for the Stage 1 3D (2.5D axonometric) pipeline.
//
// WHY THIS EXISTS
// The Klein 4B endpoint treats an isolated dark footprint on a sparse tile as
// texture noise: tiny building specks stay flat or vanish, and the model fills
// empty ground with invented hero settlements. The proxy pre-pass gives the
// model an explicit, deterministic geometry anchor BEFORE diffusion:
//   1. footprint-density router + proxy-roof rasterizer (this module):
//      detect dark building footprints from the source mask (roads are lighter
//      than building cores and are rejected by a ground-relative luma floor),
//      split fused rows at low-density valleys, dilate sub-threshold boxes to a
//      minimum pixel floor (gap-limited so neighbours never merge), and render
//      every footprint as a beveled roof quad with a short directional shadow
//      into a separate proxy_rgb layer (black background) plus an aligned
//      building_mask channel;
//   2. a clean conditioning plate (composeIso3dProxyInputRgb): source ground
//      and roads with the original specks erased and the proxy roofs stamped
//      in, so input_image_0 carries geometry only;
//   3. mask-constrained QA + fallback (edge overlap, per-box presence, LAB
//      mean/std matched proxy roof compositing, hero-structure detection).
//
// Everything here is pure JS on RGB buffers so the smoke suite can exercise it
// without sharp or network calls; file IO lives in scripts/iso3d_batch.mjs.
import { DET_STYLE_PALETTES } from "./iso3d_deterministic.mjs";
import { analyzeIso3dBlockSignature, dilateBlockMask } from "./iso3d_gate.mjs";

export const ISO3D_PROXY_DEFAULTS = Object.freeze({
  grid: 16,
  maxBuilt: 0.45,
  minFootprints: 5,
  minSmallShare: 0.5,
  smallSide: 14,
  splitMaxSide: 24,
  minSplitArea: 20,
  minComponentArea: 2,
  darkRatio: 0.33,
  darkLumaMin: 40,
  darkLumaMax: 90,
  minSideOut: 30,
  shadowOffsetFrac: 0.10,
  shadowOffsetMin: 2,
  boxGap: 2,
  edgeThreshold: 34,
  edgeDistance: 4,
  presenceEdgeFrac: 0.12,
  presenceEdgeMin: 4,
  heroDilateBlocks: 2,
  heroMinBlocks: 3,
  // Source road blocks: pixels in the ground-relative road band (luma between
  // the building threshold and threshold + 60% of the ground gap) with almost
  // no building-core pixels. Blocks crossed by roads are textured in rendered
  // tiles and must not be mistaken for hero structures.
  roadBandMinShare: 0.05,
  roadCoreMaxShare: 0.02,
  // Clean cue-mode conditioning plate: flat low-contrast roof tint + thin
  // ridge/eave lines inside the footprint mask (no pre-baked shaded walls,
  // ink frames or cast shadows that Klein would copy as grey slabs).
  plateTintAlpha: 0.30,
  plateEdgeAlpha: 0.24,
  plateRidgeAlpha: 0.46,
  plateHipAlpha: 0.30,
  // Interior roof-detail QA: per-box interior local texture + edge-orientation
  // diversity so flat / untextured proxy slab copies are flagged even when
  // footprint recall and edge overlap are 1.0.
  detailInsetFrac: 0.15,
  detailInsetMin: 3,
  detailInsetMax: 6,
  detailTexLocalStd: 4,
  detailTexMinFrac: 0.25,
  detailLocalStdMin: 5,
  detailOrientMinBins: 3,
  detailOrientBinShare: 0.06,
  detailEntropyMin: 1.2,
  detailMinBoxShare: 0.6,
  // Low-detail routing: a flat proxy copy with high silhouette recall is sent
  // back through the style workflow (building_mask detached) instead of PASS.
  detailRerouteRecallMin: 0.9,
  detailMaxReroutes: 1,
});

// Style-neutral proxy palette: every colour is non-black (min channel 36) so a
// pure-black background makes each footprint one distinct non-black polygon.
export const PROXY_NEUTRAL_PALETTE = Object.freeze({
  roofLight: Object.freeze([214, 196, 166]),
  roof: Object.freeze([188, 170, 144]),
  roofDark: Object.freeze([154, 138, 116]),
  wall: Object.freeze([234, 224, 200]),
  wallDark: Object.freeze([208, 198, 176]),
  ink: Object.freeze([36, 44, 48]),
  shadow: Object.freeze([72, 74, 78]),
});

const luma = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
const clampByte = (v) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));
function shade(c, k) {
  return [clampByte(c[0] * k), clampByte(c[1] * k), clampByte(c[2] * k)];
}
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Palette for a target style, drawn from the verified DET_STYLE_PALETTES. */
export function proxyPaletteForStyle(style) {
  const pal = DET_STYLE_PALETTES[style];
  if (!pal) throw new Error("iso3d-proxy: unknown style: " + style);
  const roofs = [...pal.roofs].map((c) => [...c]).sort((a, b) => luma(a) - luma(b));
  const walls = [...pal.walls].map((c) => [...c]).sort((a, b) => luma(a) - luma(b));
  const grounds = [...pal.ground].map((c) => [...c]).sort((a, b) => luma(a) - luma(b));
  return {
    roofLight: roofs[roofs.length - 1],
    roof: roofs[Math.floor(roofs.length / 2)],
    roofDark: roofs[0],
    wall: walls[Math.floor(walls.length / 2)],
    wallDark: shade(walls[0], 0.86),
    ink: [...pal.ink],
    shadow: shade(grounds[Math.floor(grounds.length / 2)], 0.62),
  };
}

function medianFromHist(hist, total) {
  let acc = 0;
  for (let v = 0; v < hist.length; v++) {
    acc += hist[v];
    if (acc >= total / 2) return v;
  }
  return hist.length - 1;
}

function componentFromPixels(pixels, W) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let i = 0; i < pixels.length; i++) {
    const p = pixels[i];
    const x = p % W, y = (p - x) / W;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  return {
    x: x0, y: y0, w, h,
    cx: x0 + (w - 1) / 2,
    cy: y0 + (h - 1) / 2,
    area: pixels.length,
    pixels,
  };
}

// Split a fused component (a row of houses joined by thin ink bridges) at the
// lowest-density column/row inside its middle 50%. Only splits when the valley
// is clearly sparse (<= 35% of the mean projection) so solid large buildings
// stay whole.
function splitFootprintPixels(pixels, W, box, O, refScale) {
  const splitMaxSide = Math.max(8, Math.round(O.splitMaxSide * refScale));
  if (Math.max(box.w, box.h) <= splitMaxSide || pixels.length < O.minSplitArea * 2) return [box];
  const alongX = box.w >= box.h;
  const extent = alongX ? box.w : box.h;
  const origin = alongX ? box.x : box.y;
  const counts = new Uint32Array(extent);
  for (const p of pixels) {
    const x = p % W, y = (p - x) / W;
    counts[(alongX ? x : y) - origin]++;
  }
  const mean = pixels.length / extent;
  let best = -1, bestCount = Infinity;
  const lo = Math.floor(extent * 0.25), hi = Math.ceil(extent * 0.75) - 1;
  for (let c = lo; c <= hi; c++) {
    if (counts[c] < bestCount) { bestCount = counts[c]; best = c; }
  }
  if (best < 0 || bestCount > mean * 0.35) return [box];
  const cut = origin + best;
  const left = [], right = [];
  for (const p of pixels) {
    const x = p % W, y = (p - x) / W;
    if ((alongX ? x : y) <= cut) left.push(p); else right.push(p);
  }
  if (left.length < O.minSplitArea || right.length < O.minSplitArea) return [box];
  const out = [];
  for (const part of [left, right]) {
    const sub = componentFromPixels(part, W);
    for (const piece of splitFootprintPixels(part, W, sub, O, refScale)) out.push(piece);
  }
  return out;
}

/**
 * Detect building footprints from the source tile.
 * Returns { footprints, stats, threshold, groundLuma, darkMask }.
 */
export function detectIso3dFootprints({ rgb, builtMask = null, grid = ISO3D_PROXY_DEFAULTS.grid, options = {} } = {}) {
  if (!rgb || !rgb.data) throw new Error("iso3d-proxy: rgb required");
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const { data, width, height } = rgb;
  const W = width, H = height;
  const total = W * H;
  const refScale = Math.min(W, H) / 512;
  const G = grid || builtMask?.grid || O.grid;
  const hist = new Uint32Array(256);
  const lumaPx = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    const l = 0.299 * data[p * 3] + 0.587 * data[p * 3 + 1] + 0.114 * data[p * 3 + 2];
    lumaPx[p] = l;
    hist[Math.round(l)]++;
  }
  const groundLuma = medianFromHist(hist, total);
  const threshold = O.darkLuma !== undefined
    ? O.darkLuma
    : clamp(Math.round(groundLuma * O.darkRatio), O.darkLumaMin, O.darkLumaMax);

  const bandHi = threshold + Math.max(20, Math.round((groundLuma - threshold) * 0.6));
  const pxByBlock = new Uint32Array(G * G);
  const coreByBlock = new Uint32Array(G * G);
  const bandByBlock = new Uint32Array(G * G);
  const darkMask = new Uint8Array(total);
  let darkPx = 0;
  for (let y = 0; y < H; y++) {
    const by = Math.min(G - 1, Math.floor((y * G) / H));
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      const bx = Math.min(G - 1, Math.floor((x * G) / W));
      const bi = by * G + bx;
      const l = lumaPx[p];
      pxByBlock[bi]++;
      if (l < threshold) coreByBlock[bi]++;
      else if (l < bandHi) bandByBlock[bi]++;
      if (l >= threshold) continue;
      if (builtMask && builtMask.data && !builtMask.data[bi]) continue;
      darkMask[p] = 1;
      darkPx++;
    }
  }
  const roadData = new Uint8Array(G * G);
  let roadBlocks = 0;
  for (let i = 0; i < G * G; i++) {
    if (!pxByBlock[i]) continue;
    const bandShare = bandByBlock[i] / pxByBlock[i];
    const coreShare = coreByBlock[i] / pxByBlock[i];
    if (bandShare >= O.roadBandMinShare && coreShare < O.roadCoreMaxShare) {
      roadData[i] = 255;
      roadBlocks++;
    }
  }

  const seen = new Uint8Array(total);
  const footprints = [];
  const stack = [];
  for (let p0 = 0; p0 < total; p0++) {
    if (!darkMask[p0] || seen[p0]) continue;
    stack.length = 0;
    stack.push(p0);
    seen[p0] = 1;
    const pixels = [];
    while (stack.length) {
      const p = stack.pop();
      pixels.push(p);
      const x = p % W, y = (p - x) / W;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= W) continue;
          const np = ny * W + nx;
          if (darkMask[np] && !seen[np]) {
            seen[np] = 1;
            stack.push(np);
          }
        }
      }
    }
    if (pixels.length < O.minComponentArea) continue;
    const comp = componentFromPixels(pixels, W);
    for (const piece of splitFootprintPixels(pixels, W, comp, O, refScale)) {
      if (piece.area < O.minComponentArea) continue;
      footprints.push({
        x: piece.x, y: piece.y, w: piece.w, h: piece.h,
        cx: piece.cx, cy: piece.cy, area: piece.area,
        side: Math.max(piece.w, piece.h),
      });
    }
  }
  footprints.sort((a, b) => a.y - b.y || a.x - b.x);

  const sides = footprints.map((f) => f.side).sort((a, b) => a - b);
  const smallSide = O.smallSide * refScale;
  const small = footprints.filter((f) => f.side < smallSide).length;
  const stats = {
    width: W, height: H,
    groundLuma,
    threshold,
    darkPx,
    coverage: +(darkPx / total).toFixed(4),
    footprints: footprints.length,
    smallFootprints: small,
    smallShare: footprints.length ? +(small / footprints.length).toFixed(4) : 0,
    medianSide: sides.length ? +sides[Math.floor(sides.length / 2)].toFixed(2) : 0,
    maxSide: sides.length ? sides[sides.length - 1] : 0,
    roadBlocks,
  };
  return { footprints, stats, threshold, groundLuma, darkMask, roadBlockMask: { grid: G, data: roadData }, width: W, height: H };
}

/**
 * Footprint-density router. Routes sparse LAND / WATER_STYLE tiles whose
 * building fabric is mostly sub-threshold isolated footprints through the
 * deterministic proxy pass.
 */
export function routeIso3dProxy({
  cls = "LAND",
  builtFrac = 0,
  footprintStats = null,
  options = {},
} = {}) {
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const s = footprintStats || {};
  const footprints = Number(s.footprints) || 0;
  const smallShare = Number(s.smallShare) || 0;
  const built = Number(builtFrac) || 0;
  const base = { sparse: false, reason: "", stats: { cls, builtFrac: +built.toFixed(4), footprints, smallShare: +smallShare.toFixed(4) } };
  if (cls !== "LAND" && cls !== "WATER_STYLE") return { ...base, reason: "class" };
  if (built <= 0.02) return { ...base, reason: "no-built" };
  if (built >= O.maxBuilt) return { ...base, reason: "dense-built" };
  if (footprints < O.minFootprints) return { ...base, reason: "few-footprints" };
  if (smallShare < O.minSmallShare) return { ...base, reason: "not-subthreshold" };
  return { ...base, sparse: true, reason: "sparse-subthreshold" };
}

/**
 * Plan the non-overlapping proxy polygons (one per footprint) in output
 * coordinates. Each polygon box holds the beveled roof body plus its short
 * directional shadow offset inside the same box, so every footprint becomes
 * exactly one connected non-black polygon and adjacent boxes keep a gap.
 */
export function planIso3dProxyPolygons({
  footprints,
  sourceWidth,
  sourceHeight,
  size = 1024,
  options = {},
} = {}) {
  if (!Array.isArray(footprints)) throw new Error("iso3d-proxy: footprints required");
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const sx = size / sourceWidth, sy = size / sourceHeight;
  const gap = O.boxGap;
  const list = footprints.map((f, index) => {
    const cx = (f.x + f.w / 2) * sx;
    const cy = (f.y + f.h / 2) * sy;
    const origW = Math.max(1, f.w * sx);
    const origH = Math.max(1, f.h * sy);
    return { index, cx, cy, origW, origH, source: { x: f.x, y: f.y, w: f.w, h: f.h } };
  });
  for (let i = 0; i < list.length; i++) {
    let dmin = Infinity;
    for (let j = 0; j < list.length; j++) {
      if (i === j) continue;
      const d = Math.hypot(list[i].cx - list[j].cx, list[i].cy - list[j].cy);
      if (d < dmin) dmin = d;
    }
    const a = list[i];
    const cap = Number.isFinite(dmin) ? Math.max(4, dmin - gap - 1) : O.minSideOut;
    const bodyW = Math.round(Math.max(4, Math.min(Math.max(a.origW, O.minSideOut), Math.max(a.origW, cap))));
    const bodyH = Math.round(Math.max(4, Math.min(Math.max(a.origH, O.minSideOut), Math.max(a.origH, cap))));
    const sh = Math.max(1, Math.min(
      Math.max(O.shadowOffsetMin, Math.round(Math.max(bodyW, bodyH) * O.shadowOffsetFrac)),
      Math.min(bodyW, bodyH) - 1
    ));
    a.bodyW = bodyW;
    a.bodyH = bodyH;
    a.sh = sh;
    a.w = a.bodyW + sh;
    a.h = a.bodyH + sh;
    a.x0 = clamp(Math.round(a.cx - a.w / 2), 0, Math.max(0, size - a.w));
    a.y0 = clamp(Math.round(a.cy - a.h / 2), 0, Math.max(0, size - a.h));
  }
  const refresh = (p) => {
    p.bodyW = Math.max(4, p.bodyW);
    p.bodyH = Math.max(4, p.bodyH);
    p.sh = Math.max(1, Math.min(p.sh, Math.min(p.bodyW, p.bodyH) - 1));
    p.w = p.bodyW + p.sh;
    p.h = p.bodyH + p.sh;
    p.x0 = clamp(Math.round(p.cx - p.w / 2), 0, Math.max(0, size - p.w));
    p.y0 = clamp(Math.round(p.cy - p.h / 2), 0, Math.max(0, size - p.h));
  };
  let clippedPairs = 0;
  for (let iter = 0; iter < 240; iter++) {
    let any = false;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        const overlapX = Math.min(a.x0 + a.w, b.x0 + b.w) - Math.max(a.x0, b.x0);
        const overlapY = Math.min(a.y0 + a.h, b.y0 + b.h) - Math.max(a.y0, b.y0);
        if (overlapX <= -gap || overlapY <= -gap) continue;
        any = true;
        clippedPairs++;
        if (overlapX <= overlapY) {
          const shrink = Math.max(1, Math.ceil((overlapX + gap) / 2));
          for (const p of [a, b]) { p.bodyW = Math.max(4, p.bodyW - shrink); refresh(p); }
        } else {
          const shrink = Math.max(1, Math.ceil((overlapY + gap) / 2));
          for (const p of [a, b]) { p.bodyH = Math.max(4, p.bodyH - shrink); refresh(p); }
        }
      }
    }
    if (!any) break;
  }
  const polygons = list.map((p) => ({
    index: p.index,
    x0: p.x0, y0: p.y0, w: p.w, h: p.h,
    bodyW: p.bodyW, bodyH: p.bodyH, sh: p.sh,
    cx: p.cx, cy: p.cy,
    source: p.source,
  }));
  let remainingOverlaps = 0;
  for (let i = 0; i < polygons.length; i++) {
    for (let j = i + 1; j < polygons.length; j++) {
      const a = polygons[i], b = polygons[j];
      const ox = Math.min(a.x0 + a.w, b.x0 + b.w) - Math.max(a.x0, b.x0);
      const oy = Math.min(a.y0 + a.h, b.y0 + b.h) - Math.max(a.y0, b.y0);
      if (ox > -gap && oy > -gap) remainingOverlaps++;
    }
  }
  return {
    polygons,
    size,
    stats: {
      footprints: footprints.length,
      polygons: polygons.length,
      minSideOut: O.minSideOut,
      boxGap: gap,
      clippedPairs,
      remainingOverlaps,
    },
  };
}

function paintPolygon(target, poly, palette, ox = 0, oy = 0) {
  const { rgb, body, shadow, width, height } = target;
  const put = (x, y, c, isBody) => {
    const lx = x - ox, ly = y - oy;
    if (lx < 0 || ly < 0 || lx >= width || ly >= height) return;
    const i = (ly * width + lx) * 3;
    rgb[i] = c[0]; rgb[i + 1] = c[1]; rgb[i + 2] = c[2];
    if (body) body[ly * width + lx] = isBody ? 1 : 0;
    if (shadow) shadow[ly * width + lx] = isBody ? 0 : 1;
  };
  const fill = (x0, y0, w, h, c, isBody) => {
    const xa = Math.max(0, Math.floor(x0)), xb = Math.min(width + ox, Math.ceil(x0 + w));
    const ya = Math.max(0, Math.floor(y0)), yb = Math.min(height + oy, Math.ceil(y0 + h));
    for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) put(x, y, c, isBody);
  };
  const bx0 = Math.round(poly.x0), by0 = Math.round(poly.y0);
  const bodyW = Math.max(4, Math.round(poly.bodyW));
  const bodyH = Math.max(4, Math.round(poly.bodyH));
  const sh = Math.max(1, Math.min(Math.round(poly.sh), Math.min(bodyW, bodyH) - 1));
  const x0 = bx0, y0 = by0;
  if (sh > 0) fill(x0 + sh, y0 + sh, bodyW, bodyH, palette.shadow, false);
  const t = Math.max(1, Math.min(3, Math.round(Math.min(bodyW, bodyH) * 0.07)));
  fill(x0, y0, bodyW, bodyH, palette.ink, true);
  const ix0 = x0 + t, iy0 = y0 + t;
  const iw = Math.max(0, bodyW - 2 * t), ih = Math.max(0, bodyH - 2 * t);
  if (iw <= 0 || ih <= 0) return;
  fill(ix0, iy0, iw, ih, palette.wall, true);
  const wallBand = Math.min(ih, Math.max(2, Math.round(ih * 0.22)));
  const roofH = Math.max(0, ih - wallBand);
  if (wallBand > 0) {
    fill(ix0, iy0 + roofH, iw, wallBand, palette.wall, true);
    fill(ix0 + Math.floor(iw * 0.66), iy0 + roofH, iw - Math.floor(iw * 0.66), wallBand, palette.wallDark, true);
  }
  if (roofH >= 2) {
    const rx = ix0, ry = iy0, rw = iw, rh = roofH;
    fill(rx, ry, rw, rh, palette.roof, true);
    if (rw >= 10) {
      const mid = rx + Math.floor(rw / 2);
      for (let y = ry; y < ry + rh; y++) for (let x = mid; x < rx + rw; x++) put(x, y, palette.roofDark, true);
      for (let y = ry; y < ry + rh; y++) put(mid, y, palette.ink, true);
      const hiW = Math.max(1, Math.round(rw * 0.10));
      fill(rx, ry, hiW, rh, palette.roofLight, true);
    } else if (rh >= 10) {
      const mid = ry + Math.floor(rh / 2);
      fill(rx, mid, rw, rh - (mid - ry), palette.roofDark, true);
      for (let x = rx; x < rx + rw; x++) put(x, mid, palette.ink, true);
    }
    const bev = Math.max(1, Math.round(Math.min(rw, rh) * 0.08));
    fill(rx, ry, rw, Math.min(bev, rh), palette.roofLight, true);
    fill(rx, ry, Math.min(bev, rw), rh, palette.roofLight, true);
    fill(rx, ry + rh - Math.min(bev, rh), rw, Math.min(bev, rh), palette.roofDark, true);
    fill(rx + rw - Math.min(bev, rw), ry, Math.min(bev, rw), rh, palette.roofDark, true);
  }
  if (wallBand >= 5 && iw >= 10) {
    const wy = iy0 + roofH + Math.floor(wallBand / 2);
    put(ix0 + Math.max(2, Math.floor(iw * 0.18)), wy, palette.ink, true);
    put(ix0 + Math.max(4, Math.floor(iw * 0.38)), wy, palette.ink, true);
  }
}

/** Rasterize the proxy_rgb layer: black background, one roof quad + shadow per footprint. */
export function rasterizeIso3dProxyRgb({
  polygons,
  width = 1024,
  height = 1024,
  palette = PROXY_NEUTRAL_PALETTE,
  layers = false,
} = {}) {
  const rgb = new Uint8Array(width * height * 3);
  const body = layers ? new Uint8Array(width * height) : null;
  const shadow = layers ? new Uint8Array(width * height) : null;
  const target = { rgb, body, shadow, width, height };
  for (const poly of polygons || []) paintPolygon(target, poly, palette, 0, 0);
  let nonBlack = 0;
  for (let p = 0; p < width * height; p++) {
    const i = p * 3;
    if (rgb[i] || rgb[i + 1] || rgb[i + 2]) nonBlack++;
  }
  return {
    data: Buffer.from(rgb.buffer, rgb.byteOffset, rgb.byteLength),
    width, height,
    ...(layers ? { body, shadow } : {}),
    stats: { polygons: (polygons || []).length, nonBlackPx: nonBlack },
  };
}

/** Rasterize the aligned building_mask channel (255 over roof+wall, no shadow). */
export function rasterizeIso3dProxyMask({ polygons, width = 1024, height = 1024 } = {}) {
  const data = new Uint8Array(width * height);
  for (const poly of polygons || []) {
    const xa = clamp(Math.round(poly.x0), 0, width), xb = clamp(Math.round(poly.x0 + poly.bodyW), 0, width);
    const ya = clamp(Math.round(poly.y0), 0, height), yb = clamp(Math.round(poly.y0 + poly.bodyH), 0, height);
    for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) data[y * width + x] = 255;
  }
  return { data: Buffer.from(data.buffer, data.byteOffset, data.byteLength), width, height };
}

function proxyComponents(rgb, width, height) {
  const total = width * height;
  const mask = new Uint8Array(total);
  for (let p = 0; p < total; p++) {
    const i = p * 3;
    if (rgb[i] > 8 || rgb[i + 1] > 8 || rgb[i + 2] > 8) mask[p] = 1;
  }
  const comps = new Int32Array(total).fill(-1);
  const sizes = [];
  const stack = [];
  for (let p0 = 0; p0 < total; p0++) {
    if (!mask[p0] || comps[p0] >= 0) continue;
    const id = sizes.length;
    stack.length = 0;
    stack.push(p0);
    comps[p0] = id;
    let n = 0;
    while (stack.length) {
      const p = stack.pop();
      n++;
      const x = p % width, y = (p - x) / width;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const np = ny * width + nx;
          if (mask[np] && comps[np] < 0) { comps[np] = id; stack.push(np); }
        }
      }
    }
    sizes.push(n);
  }
  return { comps, sizes, mask };
}

/**
 * Verify every footprint polygon maps to a distinct non-black connected
 * polygon in proxy_rgb with zero merged neighbours.
 */
export function verifyIso3dProxyRaster({ proxyRgb, polygons, width, height } = {}) {
  if (!proxyRgb || !proxyRgb.data) throw new Error("iso3d-proxy: proxyRgb required");
  const W = width || proxyRgb.width, H = height || proxyRgb.height;
  const { comps, sizes } = proxyComponents(proxyRgb.data, W, H);
  const owner = new Map();
  const mapped = [];
  for (const poly of polygons || []) {
    const bx = clamp(Math.round(poly.x0 + poly.bodyW / 2), 0, W - 1);
    const by = clamp(Math.round(poly.y0 + poly.bodyH / 2), 0, H - 1);
    const id = comps[by * W + bx];
    mapped.push({ index: poly.index, component: id, ok: id >= 0 });
    if (id >= 0) {
      if (!owner.has(id)) owner.set(id, []);
      owner.get(id).push(poly.index);
    }
  }
  let mergedNeighbors = 0;
  let distinctComponents = 0;
  for (const [, idxs] of owner) {
    if (idxs.length === 1) distinctComponents++;
    else mergedNeighbors += idxs.length - 1;
  }
  const extraComponents = sizes.length - owner.size;
  const unmappedFootprints = mapped.filter((m) => !m.ok).length;
  const polygonCount = (polygons || []).length;
  const ok = polygonCount > 0
    && unmappedFootprints === 0
    && mergedNeighbors === 0
    && extraComponents === 0
    && distinctComponents === polygonCount;
  return {
    ok,
    footprintCount: polygonCount,
    polygonCount,
    componentCount: sizes.length,
    distinctComponents,
    mergedNeighbors,
    extraComponents,
    unmappedFootprints,
    mapped,
  };
}

/**
 * Build the clean geometry conditioning plate: source ground and roads with
 * original small dark footprints erased and every proxy roof stamped on top.
 */
export function composeIso3dProxyInputRgb({
  sourceRgb,
  footprints,
  proxyRgb,
  polygons = null,
  proxyWidth = proxyRgb.width,
  proxyHeight = proxyRgb.height,
  sourceWidth,
  sourceHeight,
  groundLuma = 194,
  options = {},
} = {}) {
  if (!sourceRgb || !sourceRgb.data || !proxyRgb || !proxyRgb.data) throw new Error("iso3d-proxy: sourceRgb and proxyRgb required");
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const W = proxyWidth, H = proxyHeight;
  if (sourceRgb.width !== W || sourceRgb.height !== H) throw new Error("iso3d-proxy: sourceRgb must match proxy size");
  const SW = sourceWidth || sourceRgb.width, SH = sourceHeight || sourceRgb.height;
  const sx = W / SW, sy = H / SH;
  const out = Uint8Array.from(sourceRgb.data);
  let erasedPx = 0;
  const thr = O.darkLuma !== undefined ? O.darkLuma : clamp(Math.round(groundLuma * O.darkRatio), O.darkLumaMin, O.darkLumaMax);
  for (const f of footprints || []) {
    const xa = clamp(Math.floor(f.x * sx) - 2, 0, W), xb = clamp(Math.ceil((f.x + f.w) * sx) + 2, 0, W);
    const ya = clamp(Math.floor(f.y * sy) - 2, 0, H), yb = clamp(Math.ceil((f.y + f.h) * sy) + 2, 0, H);
    let sr = 0, sg = 0, sb = 0, n = 0;
    const rxa = Math.max(0, xa - Math.round(8 * sx)), rxb = Math.min(W, xb + Math.round(8 * sx));
    const rya = Math.max(0, ya - Math.round(8 * sy)), ryb = Math.min(H, yb + Math.round(8 * sy));
    for (let y = rya; y < ryb; y++) {
      for (let x = rxa; x < rxb; x++) {
        const i = (y * W + x) * 3;
        const l = 0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2];
        if (l >= thr + 25) { sr += out[i]; sg += out[i + 1]; sb += out[i + 2]; n++; }
      }
    }
    if (!n) continue;
    const gc = [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)];
    const gcL = 0.299 * gc[0] + 0.587 * gc[1] + 0.114 * gc[2];
    for (let y = ya; y < yb; y++) {
      for (let x = xa; x < xb; x++) {
        const i = (y * W + x) * 3;
        const r = out[i], g = out[i + 1], b = out[i + 2];
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        const dev = Math.max(Math.abs(r - gc[0]), Math.abs(g - gc[1]), Math.abs(b - gc[2]));
        // Erase not only dark building cores but every non-ground pixel inside
        // the footprint box (light roof fills, grey walls and cast shadows), so
        // the clean cue plate never leaves original specks showing through.
        if (l < thr + 18 || Math.abs(l - gcL) > 12 || dev > 24) {
          out[i] = gc[0]; out[i + 1] = gc[1]; out[i + 2] = gc[2];
          erasedPx++;
        }
      }
    }
  }
  const mode = options.mode || "cue";
  let stampedPx = 0, ridgePx = 0, linePx = 0;
  if (mode === "shaded") {
    for (let p = 0; p < W * H; p++) {
      const i = p * 3;
      if (proxyRgb.data[i] > 8 || proxyRgb.data[i + 1] > 8 || proxyRgb.data[i + 2] > 8) {
        out[i] = proxyRgb.data[i]; out[i + 1] = proxyRgb.data[i + 1]; out[i + 2] = proxyRgb.data[i + 2];
        stampedPx++;
      }
    }
  } else {
    if (!polygons && !(proxyRgb && proxyRgb.data)) throw new Error("iso3d-proxy: polygons required for cue plate");
    const pal = options.palette || PROXY_NEUTRAL_PALETTE;
    const tintA = O.plateTintAlpha, edgeA = O.plateEdgeAlpha, ridgeA = O.plateRidgeAlpha, hipA = O.plateHipAlpha;
    const blendTo = (x, y, c, a) => {
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const i = (y * W + x) * 3;
      out[i] = clampByte(out[i] * (1 - a) + c[0] * a);
      out[i + 1] = clampByte(out[i + 1] * (1 - a) + c[1] * a);
      out[i + 2] = clampByte(out[i + 2] * (1 - a) + c[2] * a);
    };
    for (const poly of polygons || []) {
      const bx0 = clamp(Math.round(poly.x0), 0, W - 1);
      const by0 = clamp(Math.round(poly.y0), 0, H - 1);
      const bw = Math.max(1, Math.min(Math.round(poly.bodyW), W - bx0));
      const bh = Math.max(1, Math.min(Math.round(poly.bodyH), H - by0));
      // 1) Clean the footprint interior to local ground (sampled from the ring
      //    around the box) so the original small source specks never show
      //    through the translucent cue.
      let gr = 0, gg = 0, gb = 0, gn = 0;
      const ring = Math.max(3, Math.round(Math.min(bw, bh) * 0.12));
      for (let y = Math.max(0, by0 - ring); y < Math.min(H, by0 + bh + ring); y++) {
        for (let x = Math.max(0, bx0 - ring); x < Math.min(W, bx0 + bw + ring); x++) {
          if (x >= bx0 && x < bx0 + bw && y >= by0 && y < by0 + bh) continue;
          const i = (y * W + x) * 3;
          const l = 0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2];
          if (l < thr + 25) continue;
          gr += out[i]; gg += out[i + 1]; gb += out[i + 2]; gn++;
        }
      }
      if (gn > 0) {
        gr = Math.round(gr / gn); gg = Math.round(gg / gn); gb = Math.round(gb / gn);
        for (let y = by0; y < by0 + bh; y++) {
          for (let x = bx0; x < bx0 + bw; x++) {
            const i = (y * W + x) * 3;
            out[i] = gr; out[i + 1] = gg; out[i + 2] = gb;
          }
        }
      }
      // 2) Flat low-contrast roof tint inside the footprint mask only (no
      //    walls, no bevel bands, no cast shadow): Klein keeps room to
      //    synthesize roof slopes instead of copying pre-shaded grey blocks.
      for (let y = by0; y < by0 + bh; y++) {
        for (let x = bx0; x < bx0 + bw; x++) blendTo(x, y, pal.roof, tintA);
      }
      stampedPx += bw * bh;
      // 3) Thin silhouette outline (1px, low contrast) so the footprint bounds stay legible.
      for (let x = bx0; x < bx0 + bw; x++) {
        blendTo(x, by0, pal.ink, edgeA); blendTo(x, by0 + bh - 1, pal.ink, edgeA); linePx += 2;
      }
      for (let y = by0; y < by0 + bh; y++) {
        blendTo(bx0, y, pal.ink, edgeA); blendTo(bx0 + bw - 1, y, pal.ink, edgeA); linePx += 2;
      }
      // 4) Thin ridge line along the longer axis (alternating for near-squares)
      //    and short hip/eave lines on long footprints only: pure geometry
      //    cues, no shading or texture.
      const horiz = bw > bh ? true : bh > bw ? false : ((poly.index || 0) % 2 === 0);
      if (horiz) {
        const ry = by0 + Math.floor(bh / 2);
        for (let x = bx0 + 2; x <= bx0 + bw - 3; x++) { blendTo(x, ry, pal.ink, ridgeA); ridgePx++; }
        if (bw >= 48) {
          const off = Math.max(4, Math.round(bw * 0.18));
          for (const xx of [bx0 + off, bx0 + bw - 1 - off]) {
            for (let y = by0 + 2; y <= by0 + bh - 3; y++) { blendTo(xx, y, pal.ink, hipA); linePx++; }
          }
        }
      } else {
        const rx = bx0 + Math.floor(bw / 2);
        for (let y = by0 + 2; y <= by0 + bh - 3; y++) { blendTo(rx, y, pal.ink, ridgeA); ridgePx++; }
        if (bh >= 48) {
          const off = Math.max(4, Math.round(bh * 0.18));
          for (const yy of [by0 + off, by0 + bh - 1 - off]) {
            for (let x = bx0 + 2; x <= bx0 + bw - 3; x++) { blendTo(x, yy, pal.ink, hipA); linePx++; }
          }
        }
      }
    }
  }
  return {
    data: Buffer.from(out.buffer, out.byteOffset, out.byteLength),
    width: W, height: H,
    stats: { mode, erasedPx, stampedPx, ridgePx, linePx, threshold: thr },
  };
}

const LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  LIN[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}
function labF(t) {
  return t > 0.0088564517 ? Math.cbrt(t) : 7.787037 * t + 16 / 116;
}
function labInvF(t) {
  const t3 = t * t * t;
  return t3 > 0.0088564517 ? t3 : (t - 16 / 116) / 7.787037;
}
export function rgbToLab(r, g, b) {
  const R = LIN[r], G = LIN[g], B = LIN[b];
  const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const Y = (0.2126729 * R + 0.7151522 * G + 0.0721750 * B);
  const Z = (0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883;
  const fx = labF(X), fy = labF(Y), fz = labF(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
const LAB_ENC = new Float32Array(1025);
for (let i = 0; i <= 1024; i++) {
  const v = i / 1024;
  LAB_ENC[i] = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}
function encodeLabLin(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 255;
  return Math.round(LAB_ENC[Math.min(1024, Math.round(v * 1024))] * 255);
}
export function labToRgb(L, a, b) {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const X = labInvF(fx) * 0.95047, Y = labInvF(fy), Z = labInvF(fz) * 1.08883;
  const R = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
  const G = -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z;
  const B = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  return [encodeLabLin(R), encodeLabLin(G), encodeLabLin(B)];
}

function grayLuma(rgb) {
  const { data, width, height } = rgb;
  const out = new Float32Array(width * height);
  for (let p = 0; p < width * height; p++) {
    const i = p * 3;
    out[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return out;
}

/** Sobel edge map (1 = edge) of an RGB tile. */
export function computeIso3dEdgeMask(rgb, { edgeThreshold = ISO3D_PROXY_DEFAULTS.edgeThreshold } = {}) {
  const { width, height } = rgb;
  const g = grayLuma(rgb);
  const edge = new Uint8Array(width * height);
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const p = y * width + x;
      const tl = g[p - width - 1], tc = g[p - width], tr = g[p - width + 1];
      const ml = g[p - 1], mr = g[p + 1];
      const bl = g[p + width - 1], bc = g[p + width], br = g[p + width + 1];
      const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const gy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      if (Math.hypot(gx, gy) >= edgeThreshold) { edge[p] = 1; count++; }
    }
  }
  return { edge, count, width, height };
}

/** Contour pixels (4-neighbour boundary) of a byte mask. */
export function computeMaskContour(mask, width, height) {
  const contour = new Uint8Array(width * height);
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (mask[p] < 128) continue;
      const boundary = x === 0 || y === 0 || x === width - 1 || y === height - 1
        || mask[p - 1] < 128 || mask[p + 1] < 128 || mask[p - width] < 128 || mask[p + width] < 128;
      if (boundary) { contour[p] = 1; count++; }
    }
  }
  return { contour, count };
}

function dilateMask(mask, width, height, r) {
  if (r <= 0) return mask;
  const tmp = new Uint8Array(width * height);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    let last = -1e9;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x]) last = x;
      if (x - last <= r) tmp[row + x] = 1;
    }
    last = 1e9;
    for (let x = width - 1; x >= 0; x--) {
      if (mask[row + x]) last = x;
      if (last - x <= r) tmp[row + x] = 1;
    }
  }
  for (let x = 0; x < width; x++) {
    let last = -1e9;
    for (let y = 0; y < height; y++) {
      const p = y * width + x;
      if (tmp[p]) last = y;
      if (y - last <= r) out[p] = 1;
    }
    last = 1e9;
    for (let y = height - 1; y >= 0; y--) {
      const p = y * width + x;
      if (tmp[p]) last = y;
      if (last - y <= r) out[p] = 1;
    }
  }
  return out;
}

/**
 * Contour/edge overlap between the generated tile and the aligned building
 * mask: share of mask contour pixels near a render edge.
 */
export function computeIso3dEdgeOverlap({
  renderRgb,
  mask,
  maskWidth,
  maskHeight,
  edgeThreshold = ISO3D_PROXY_DEFAULTS.edgeThreshold,
  edgeDistance = ISO3D_PROXY_DEFAULTS.edgeDistance,
} = {}) {
  if (!renderRgb || !renderRgb.data || !mask) throw new Error("iso3d-proxy: renderRgb and mask required");
  let m = mask, mw = maskWidth || renderRgb.width, mh = maskHeight || renderRgb.height;
  if (mw !== renderRgb.width || mh !== renderRgb.height) {
    const scaled = new Uint8Array(renderRgb.width * renderRgb.height);
    for (let y = 0; y < renderRgb.height; y++) {
      const sy = Math.min(mh - 1, Math.floor((y * mh) / renderRgb.height));
      for (let x = 0; x < renderRgb.width; x++) {
        const sx = Math.min(mw - 1, Math.floor((x * mw) / renderRgb.width));
        scaled[y * renderRgb.width + x] = m[sy * mw + sx];
      }
    }
    m = scaled; mw = renderRgb.width; mh = renderRgb.height;
  }
  const { edge } = computeIso3dEdgeMask(renderRgb, { edgeThreshold });
  const { contour, count } = computeMaskContour(m, mw, mh);
  const near = dilateMask(edge, mw, mh, edgeDistance);
  let covered = 0;
  for (let p = 0; p < mw * mh; p++) if (contour[p] && near[p]) covered++;
  return {
    contourPixels: count,
    coveredPixels: covered,
    recall: count ? +(covered / count).toFixed(4) : 1,
    edgeDistance,
  };
}

/**
 * Per-footprint-box presence: edges inside each proxy body box reveal whether
 * the generated tile actually extruded that footprint.
 */
export function evaluateIso3dProxyPresence({
  renderRgb,
  polygons,
  proxyWidth,
  proxyHeight,
  style = null,
  options = {},
} = {}) {
  if (!renderRgb || !renderRgb.data) throw new Error("iso3d-proxy: renderRgb required");
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const W = renderRgb.width, H = renderRgb.height;
  const PW = proxyWidth || W, PH = proxyHeight || H;
  const sx = W / PW, sy = H / PH;
  const { edge } = computeIso3dEdgeMask(renderRgb, { edgeThreshold: O.edgeThreshold });
  const boxes = [];
  let presentCount = 0;
  for (const poly of polygons || []) {
    const bx0 = clamp(Math.round(poly.x0 * sx), 0, W - 1);
    const bx1 = clamp(Math.round((poly.x0 + poly.bodyW) * sx), bx0 + 1, W);
    const by0 = clamp(Math.round(poly.y0 * sy), 0, H - 1);
    const by1 = clamp(Math.round((poly.y0 + poly.bodyH) * sy), by0 + 1, H);
    let edgePx = 0;
    for (let y = by0; y < by1; y++) for (let x = bx0; x < bx1; x++) if (edge[y * W + x]) edgePx++;
    const bw = bx1 - bx0, bh = by1 - by0;
    const edgeMin = Math.max(O.presenceEdgeMin, Math.round(O.presenceEdgeFrac * 2 * (bw + bh)));
    const present = edgePx >= edgeMin;
    if (present) presentCount++;
    boxes.push({ index: poly.index, present, edgePx, edgeMin, rect: { x: bx0, y: by0, w: bw, h: bh } });
  }
  const total = boxes.length;
  const omitted = total - presentCount;
  return {
    style,
    total,
    presentCount,
    omittedCount: omitted,
    footprintRecall: total ? +(presentCount / total).toFixed(4) : 1,
    boxes,
    present: boxes.every((b) => b.present),
  };
}

/**
 * Interior roof-detail QA: pairs footprint recall / edge overlap with a
 * per-box interior local-variance and edge-orientation-diversity check so a
 * flat or untextured proxy slab copy is flagged even when its silhouette
 * recall is 1.0. Each box is scored on the interior of the planned body rect
 * (inset past the silhouette outline):
 *   - local 3x3 luminance std (variance / texture)
 *   - share of interior pixels with local std >= detailTexLocalStd
 *   - number of occupied gradient-orientation bins (8 bins over [0, pi))
 *   - orientation entropy
 * A box carries detail when it has enough local texture AND at least
 * detailOrientMinBins distinct edge orientations AND entropy >= detailEntropyMin.
 * A literal proxy slab copy has only horizontal/vertical edges (2 bins) and
 * fails every box; a synthesized roof with ridges, eaves and facets passes.
 */
export function evaluateIso3dRoofDetail({
  renderRgb,
  polygons,
  proxyWidth,
  proxyHeight,
  style = null,
  options = {},
} = {}) {
  if (!renderRgb || !renderRgb.data) throw new Error("iso3d-proxy: renderRgb required");
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const W = renderRgb.width, H = renderRgb.height;
  const PW = proxyWidth || W, PH = proxyHeight || H;
  const sx = W / PW, sy = H / PH;
  const { data } = renderRgb;
  const lum = (x, y) => {
    const i = (y * W + x) * 3;
    return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  };
  const gradThr = Math.max(40, O.edgeThreshold + 6);
  const boxes = [];
  for (const poly of polygons || []) {
    const x0 = Math.round(poly.x0 * sx), y0 = Math.round(poly.y0 * sy);
    const bw = Math.max(1, Math.round(poly.bodyW * sx));
    const bh = Math.max(1, Math.round(poly.bodyH * sy));
    const inset = clamp(Math.round(Math.min(bw, bh) * O.detailInsetFrac), O.detailInsetMin, O.detailInsetMax);
    const ix0 = clamp(x0 + inset, 0, W), ix1 = clamp(x0 + bw - inset, 0, W);
    const iy0 = clamp(y0 + inset, 0, H), iy1 = clamp(y0 + bh - inset, 0, H);
    if (ix1 - ix0 < 6 || iy1 - iy0 < 6) {
      boxes.push({ index: poly.index, valid: false, ok: false, localStd: 0, texturedFrac: 0, edgeBins: 0, edgeEntropy: 0, strongDensity: 0, meanStd: 0 });
      continue;
    }
    let n = 0, lsum = 0, lsq = 0, locSum = 0, texPx = 0;
    const hist = new Float32Array(8);
    let strong = 0;
    for (let y = iy0 + 1; y < iy1 - 1; y++) {
      for (let x = ix0 + 1; x < ix1 - 1; x++) {
        const c = lum(x, y);
        lsum += c; lsq += c * c;
        let a = 0, a2 = 0, k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const xx = x + dx, yy = y + dy;
            if (xx < ix0 || xx >= ix1 || yy < iy0 || yy >= iy1) continue;
            const v = lum(xx, yy);
            a += v; a2 += v * v; k++;
          }
        }
        if (k < 4) continue;
        const m = a / k;
        const sd = Math.sqrt(Math.max(0, a2 / k - m * m));
        locSum += sd;
        if (sd >= O.detailTexLocalStd) texPx++;
        const gx = lum(x + 1, y) - lum(x - 1, y);
        const gy = lum(x, y + 1) - lum(x, y - 1);
        const mag = Math.hypot(gx, gy);
        if (mag >= gradThr && x > 0 && y > 0 && x < W - 1 && y < H - 1) {
          const ang = ((Math.atan2(gy, gx) % Math.PI) + Math.PI) % Math.PI;
          hist[Math.min(7, Math.floor(ang / (Math.PI / 8)))]++;
          strong++;
        }
        n++;
      }
    }
    if (!n) {
      boxes.push({ index: poly.index, valid: false, ok: false, localStd: 0, texturedFrac: 0, edgeBins: 0, edgeEntropy: 0, strongDensity: 0, meanStd: 0 });
      continue;
    }
    const mean = lsum / n;
    const localStd = locSum / n;
    const meanStd = Math.sqrt(Math.max(0, lsq / n - mean * mean));
    const texturedFrac = texPx / n;
    let edgeBins = 0, edgeEntropy = 0;
    for (let i = 0; i < 8; i++) {
      const share = strong ? hist[i] / strong : 0;
      if (share >= O.detailOrientBinShare) edgeBins++;
      if (share > 0) edgeEntropy -= share * Math.log2(share);
    }
    const ok = edgeBins >= O.detailOrientMinBins
      && localStd >= O.detailLocalStdMin
      && texturedFrac >= O.detailTexMinFrac
      && edgeEntropy >= O.detailEntropyMin;
    boxes.push({
      index: poly.index, valid: true, ok,
      localStd: +localStd.toFixed(2),
      texturedFrac: +texturedFrac.toFixed(3),
      edgeBins, edgeEntropy: +edgeEntropy.toFixed(3),
      strongDensity: +(strong / n).toFixed(3),
      meanStd: +meanStd.toFixed(2),
    });
  }
  const total = boxes.length;
  const withDetail = boxes.filter((b) => b.ok).length;
  const detailFraction = total ? +(withDetail / total).toFixed(4) : 1;
  const avg = (key) => (total ? +(boxes.reduce((s, b) => s + b[key], 0) / total).toFixed(3) : 0);
  const meanLocalStd = avg("localStd");
  const meanTexturedFrac = avg("texturedFrac");
  const meanEdgeBins = avg("edgeBins");
  const meanEdgeEntropy = avg("edgeEntropy");
  const ok = total === 0 ? false : detailFraction >= O.detailMinBoxShare;
  return {
    style,
    total,
    boxesWithDetail: withDetail,
    detailFraction,
    meanLocalStd,
    meanTexturedFrac,
    meanEdgeBins,
    meanEdgeEntropy,
    ok,
    badBoxIndices: boxes.filter((b) => !b.ok).map((b) => b.index),
    boxes,
  };
}

export function routeIso3dProxyDetail({
  detail,
  recall = null,
  attempts = 0,
  maxReroutes = ISO3D_PROXY_DEFAULTS.detailMaxReroutes,
  options = {},
} = {}) {
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const recallVal = recall === null || recall === undefined ? 0 : Number(recall);
  const safeRecall = Number.isFinite(recallVal) ? recallVal : 0;
  const attemptCount = Math.max(0, Math.floor(Number(attempts) || 0));
  const maxR = Number.isFinite(Number(maxReroutes))
    ? Math.max(0, Math.floor(Number(maxReroutes)))
    : O.detailMaxReroutes;
  const detailOk = !!(detail && detail.ok);
  const base = {
    detailOk,
    recall: +safeRecall.toFixed(4),
    attempts: attemptCount,
    maxReroutes: maxR,
    detailFraction: detail && Number.isFinite(detail.detailFraction) ? detail.detailFraction : null,
  };
  if (detailOk) {
    return { ...base, status: "PASS", reroute: false, reason: "detail-ok" };
  }
  if (safeRecall >= O.detailRerouteRecallMin && attemptCount < maxR) {
    return {
      ...base,
      status: "REROUTE_STYLE_WORKFLOW",
      reroute: true,
      reason: `low-detail-high-recall:${safeRecall.toFixed(3)}`,
    };
  }
  const reason = safeRecall < O.detailRerouteRecallMin
    ? `low-detail-low-recall:${safeRecall.toFixed(3)}`
    : "reroutes-exhausted";
  return { ...base, status: "FAIL_LOW_DETAIL", reroute: false, reason };
}

function anchorLabStats(anchorRgb, { style = null, grid = ISO3D_PROXY_DEFAULTS.grid } = {}) {
  const { data, width, height } = anchorRgb;
  let mask = null;
  if (style) {
    try {
      const sig = analyzeIso3dBlockSignature(anchorRgb, { style, grid });
      const G = sig.grid;
      mask = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) {
        const by = Math.min(G - 1, Math.floor((y * G) / height));
        for (let x = 0; x < width; x++) {
          const bx = Math.min(G - 1, Math.floor((x * G) / width));
          if (sig.structure[by * G + bx]) mask[y * width + x] = 1;
        }
      }
      let n = 0;
      for (let p = 0; p < width * height; p++) if (mask[p]) n++;
      if (n < 32) mask = null;
    } catch { mask = null; }
  }
  const sums = [0, 0, 0], sq = [0, 0, 0];
  let n = 0;
  for (let p = 0; p < width * height; p++) {
    if (mask && !mask[p]) continue;
    const i = p * 3;
    const lab = rgbToLab(data[i], data[i + 1], data[i + 2]);
    for (let c = 0; c < 3; c++) { sums[c] += lab[c]; sq[c] += lab[c] * lab[c]; }
    n++;
  }
  if (!n) return { mean: [50, 0, 0], std: [10, 1, 1], pixels: 0, structureOnly: false };
  const mean = sums.map((s) => s / n);
  const std = sq.map((s, c) => Math.sqrt(Math.max(0, s / n - mean[c] * mean[c])));
  return { mean, std, pixels: n, structureOnly: !!mask };
}

/**
 * Mask-constrained fallback: for every omitted footprint box, composite the
 * proxy roof patch in the target style palette with LAB mean/std matching to
 * the row anchor tile statistics, shadow blended onto local ground.
 */
export function applyIso3dProxyFallback({
  renderRgb,
  polygons,
  proxyWidth,
  proxyHeight,
  presence,
  style = "isometric",
  anchorRgb = null,
  options = {},
} = {}) {
  if (!renderRgb || !renderRgb.data) throw new Error("iso3d-proxy: renderRgb required");
  if (!presence || !Array.isArray(presence.boxes)) throw new Error("iso3d-proxy: presence required");
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const W = renderRgb.width, H = renderRgb.height;
  const PW = proxyWidth || W, PH = proxyHeight || H;
  const sx = W / PW, sy = H / PH;
  const out = Uint8Array.from(renderRgb.data);
  const omitted = presence.boxes.filter((b) => !b.present).map((b) => b.index);
  const baseStats = {
    applied: false,
    boxesFixed: 0,
    boxIndices: [],
    labMatchedPixels: 0,
    shadowPixels: 0,
    labAnchorPixels: 0,
    labAnchorStructureOnly: false,
    labAnchorMean: null,
    labAnchorStd: null,
  };
  if (!omitted.length) {
    return { data: Buffer.from(out.buffer, out.byteOffset, out.byteLength), width: W, height: H, applied: false, stats: baseStats };
  }
  const anchor = anchorRgb || renderRgb;
  const astats = anchorLabStats(anchor, { style, grid: O.grid });
  const palette = proxyPaletteForStyle(style);
  const polyByIndex = new Map((polygons || []).map((p) => [p.index, p]));
  let boxesFixed = 0, labMatchedPixels = 0, shadowPixels = 0;
  const fixed = [];
  for (const idx of omitted) {
    const poly = polyByIndex.get(idx);
    if (!poly) continue;
    const bw = Math.max(1, Math.round(poly.w)), bh = Math.max(1, Math.round(poly.h));
    const local = {
      rgb: new Uint8Array(bw * bh * 3),
      body: new Uint8Array(bw * bh),
      shadow: new Uint8Array(bw * bh),
      width: bw, height: bh,
    };
    paintPolygon(local, poly, palette, poly.x0, poly.y0);
    const psum = [0, 0, 0], psq = [0, 0, 0];
    let pn = 0;
    const bodyLabs = new Float32Array(bw * bh * 3);
    for (let p = 0; p < bw * bh; p++) {
      if (!local.body[p]) continue;
      const i = p * 3;
      const lab = rgbToLab(local.rgb[i], local.rgb[i + 1], local.rgb[i + 2]);
      bodyLabs[p * 3] = lab[0]; bodyLabs[p * 3 + 1] = lab[1]; bodyLabs[p * 3 + 2] = lab[2];
      for (let c = 0; c < 3; c++) { psum[c] += lab[c]; psq[c] += lab[c] * lab[c]; }
      pn++;
    }
    if (!pn) continue;
    const pmean = psum.map((s) => s / pn);
    const pstd = psq.map((s, c) => Math.sqrt(Math.max(0, s / pn - pmean[c] * pmean[c])));
    const scale = [0, 1, 2].map((c) => {
      if (pstd[c] <= 1e-4) return 1;
      return clamp(astats.std[c] / pstd[c], 0.5, 2.5);
    });
    const ox = Math.round(poly.x0 * sx), oy = Math.round(poly.y0 * sy);
    const rw = Math.max(1, Math.round(bw * sx)), rh = Math.max(1, Math.round(bh * sy));
    for (let ly = 0; ly < rh; ly++) {
      const py = oy + ly;
      if (py < 0 || py >= H) continue;
      const syPx = Math.min(bh - 1, Math.floor((ly * bh) / rh));
      for (let lx = 0; lx < rw; lx++) {
        const px = ox + lx;
        if (px < 0 || px >= W) continue;
        const sxPx = Math.min(bw - 1, Math.floor((lx * bw) / rw));
        const lp = syPx * bw + sxPx;
        const gi = (py * W + px) * 3;
        if (local.body[lp]) {
          const L = clamp((bodyLabs[lp * 3] - pmean[0]) * scale[0] + astats.mean[0], 0, 100);
          const a = (bodyLabs[lp * 3 + 1] - pmean[1]) * scale[1] + astats.mean[1];
          const b = (bodyLabs[lp * 3 + 2] - pmean[2]) * scale[2] + astats.mean[2];
          const rgb = labToRgb(L, a, b);
          out[gi] = rgb[0]; out[gi + 1] = rgb[1]; out[gi + 2] = rgb[2];
          labMatchedPixels++;
        } else if (local.shadow[lp]) {
          const i = (syPx * bw + sxPx) * 3;
          const sc = [local.rgb[i], local.rgb[i + 1], local.rgb[i + 2]];
          const alpha = 0.30;
          out[gi] = clampByte(out[gi] * (1 - alpha) + sc[0] * alpha);
          out[gi + 1] = clampByte(out[gi + 1] * (1 - alpha) + sc[1] * alpha);
          out[gi + 2] = clampByte(out[gi + 2] * (1 - alpha) + sc[2] * alpha);
          shadowPixels++;
        }
      }
    }
    boxesFixed++;
    fixed.push(idx);
  }
  const stats = {
    applied: boxesFixed > 0,
    boxesFixed,
    boxIndices: fixed,
    labMatchedPixels,
    shadowPixels,
    labAnchorPixels: astats.pixels,
    labAnchorStructureOnly: astats.structureOnly,
    labAnchorMean: astats.mean.map((v) => +v.toFixed(2)),
    labAnchorStd: astats.std.map((v) => +v.toFixed(2)),
  };
  return {
    data: Buffer.from(out.buffer, out.byteOffset, out.byteLength),
    width: W, height: H,
    applied: boxesFixed > 0,
    stats,
  };
}

/**
 * Detect unprompted hero structures: connected structure-block groups farther
 * than heroDilateBlocks from every footprint polygon body.
 */
export function detectIso3dHeroStructures({
  renderRgb,
  polygons,
  proxyWidth,
  proxyHeight,
  style = null,
  grid = ISO3D_PROXY_DEFAULTS.grid,
  roadBlockMask = null,
  options = {},
} = {}) {
  if (!renderRgb || !renderRgb.data) throw new Error("iso3d-proxy: renderRgb required");
  const O = { ...ISO3D_PROXY_DEFAULTS, ...options };
  const G = grid;
  const W = renderRgb.width, H = renderRgb.height;
  const PW = proxyWidth || W, PH = proxyHeight || H;
  const sx = W / PW, sy = H / PH;
  const sig = analyzeIso3dBlockSignature(renderRgb, { style, grid: G });
  const allowedData = new Uint8Array(G * G);
  for (const poly of polygons || []) {
    const bx0 = clamp(Math.floor((poly.x0 * sx * G) / W), 0, G - 1);
    const bx1 = clamp(Math.floor(((poly.x0 + poly.bodyW) * sx * G) / W - 1e-6), 0, G - 1);
    const by0 = clamp(Math.floor((poly.y0 * sy * G) / H), 0, G - 1);
    const by1 = clamp(Math.floor(((poly.y0 + poly.bodyH) * sy * G) / H - 1e-6), 0, G - 1);
    for (let by = by0; by <= by1; by++) {
      for (let bx = bx0; bx <= bx1; bx++) allowedData[by * G + bx] = 255;
    }
  }
  const dil = dilateBlockMask({ grid: G, data: allowedData }, G, O.heroDilateBlocks);
  const outside = new Uint8Array(G * G);
  let outsideBlocks = 0;
  let ignoredRoadBlocks = 0;
  for (let i = 0; i < G * G; i++) {
    if ((!sig.structure[i] && !sig.green[i]) || dil.data[i]) continue;
    if (roadBlockMask && roadBlockMask.data && roadBlockMask.data[i]) {
      if (sig.structure[i] || sig.green[i]) ignoredRoadBlocks++;
      continue;
    }
    outside[i] = 1;
    outsideBlocks++;
  }
  const seen = new Uint8Array(G * G);
  const comps = [];
  for (let i = 0; i < G * G; i++) {
    if (!outside[i] || seen[i]) continue;
    const stack = [i];
    seen[i] = 1;
    let blocks = 0, bx0 = G, bx1 = -1, by0 = G, by1 = -1;
    while (stack.length) {
      const q = stack.pop();
      const y = Math.floor(q / G), x = q % G;
      blocks++;
      if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
      if (y < by0) by0 = y; if (y > by1) by1 = y;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= G || ny >= G) continue;
        const ni = ny * G + nx;
        if (outside[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
      }
    }
    comps.push({ blocks, bx0, bx1, by0, by1 });
  }
  const heroes = comps.filter((c) => c.blocks >= O.heroMinBlocks);
  return {
    ok: heroes.length === 0,
    heroComponents: heroes.length,
    heroBlocks: heroes.reduce((s, c) => s + c.blocks, 0),
    outsideStructureBlocks: outsideBlocks,
    ignoredRoadBlocks,
    boxes: heroes,
  };
}
