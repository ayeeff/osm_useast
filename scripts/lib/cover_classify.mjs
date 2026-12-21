// scripts/lib/cover_classify.mjs
//
// Flatness-first land / forest / water discrimination, shared by preflight and
// the renderer gate.
//
// WHY THIS EXISTS
// Hong Kong shaded forest and Hong Kong harbour water are the SAME hue in the
// Sentinel-2 ground truth: harbour reads rgb(23,57,43), forest canopy reads
// rgb(12,38,9). A hue-only classifier therefore reported 20-63% "water" on
// healthy forest renders, which is why 114 of 135 cells failed the
// `noFakeWater` gate on forest tiles that contained no invented water at all.
// What separates them is surface TEXTURE: open water is smooth, canopy is not.
// Measured on the 135-cell Hong Kong set:
//   source ocean blocks   cv p50 0.050   hpN p50 0.011
//   source forest blocks  cv p50 0.204   hpN p50 0.055
//   source land blocks    cv p50 0.316   hpN p50 0.085
//   render water blocks   cv p50 0.005   hpN p50 0.003
//   render forest blocks  cv p50 0.275   hpN p50 0.062
//
// The same measure runs on the source satellite (preflight) and on the render
// (renderer gate) over the same FRACTIONAL grid, so a render can be compared
// with its source POSITIONALLY. A global fraction can never express
// "structures were painted where the source shows open water", which is the
// defect this module exists to catch.
//
// Nothing here establishes a water fraction. The permanent water policy
// (artwork/agents.md section 2) keeps waterFraction bound to the verified
// intersection of the satellite water mask with OSM kind=ocean. This module
// only measures what the imagery LOOKS LIKE at a position.

export const COVER_GRID = 32;    // blocks per side: water / forest cover
export const STRUCT_GRID = 64;   // blocks per side: structure (built) cover
export const COVER_FLOATS = 8;
export const STRUCT_FLOATS = 4;

export const KIND_OTHER = 0;   // flat, not water
export const KIND_WATER = 1;    // flat and blue-dominant
export const KIND_FOREST = 2;   // textured and green-dominant
export const KIND_TERRAIN = 3;  // textured, not canopy, not water: city, rock, hill
export const KIND_WATER_ROUGH = 4; // textured but blue-dominant: silt-laden or choppy water

// Source-side thresholds, measured against OSM kind=ocean truth on the
// 135-cell Hong Kong set: recall 80.7% of ocean area at 1.6% false positives
// on land area.
export const SOURCE_WATER_CV_MAX = 0.15;
export const SOURCE_WATER_HPN_MAX = 0.025;
export const SOURCE_WATER_BR_MIN = 1.25;   // blue over red
export const SOURCE_FOREST_CV_MIN = 0.12;   // textured: terrain, not canopy
export const SOURCE_FOREST_GR_MIN = 1.15;  // green over red
export const SOURCE_FOREST_GB_MIN = 0.02;  // green over blue

// Render-side thresholds. Rendered water is far smoother than source water,
// because the stylised plate is flat while the satellite carries sediment
// gradients and wakes.
export const RENDER_WATER_CV_MAX = 0.09;
export const RENDER_WATER_HPN_MAX = 0.015;
export const RENDER_WATER_BR_MIN = 0.90;
export const RENDER_FOREST_CV_MIN = 0.12;

// A source block this textured is terrain, not water. A render block this flat
// is a painted plate. Where the two meet, the render replaced terrain with a
// plate - that is the forest-rendered-as-sea defect.
export const SOURCE_TEXTURED_CV = 0.12;
export const RENDER_FLAT_CV = 0.09;

const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

/**
 * Per-block statistics over a downsampled RGB buffer.
 * `rgb` is { data, width, height } with `data` as raw RGB, 3 channels.
 * Block layout: [r, g, b, lumaMean, cv, hpMean, hpNorm, satMean].
 */
export function coverBlocks(rgb, { grid = COVER_GRID } = {}) {
  const { data, width, height } = rgb;
  const out = new Float32Array(grid * grid * COVER_FLOATS);
  const bs = width / grid;
  const L = new Float32Array(width * height);
  for (let i = 0, p = 0; i < data.length; i += 3, p++) L[p] = luma(data[i], data[i + 1], data[i + 2]);
  for (let by = 0; by < grid; by++) {
    for (let bx = 0; bx < grid; bx++) {
      let sr = 0, sg = 0, sb = 0, sl = 0, sl2 = 0, shp = 0, ssat = 0, n = 0;
      const x0 = Math.round(bx * bs), x1 = Math.round((bx + 1) * bs);
      const y0 = Math.round(by * bs), y1 = Math.round((by + 1) * bs);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 3, p = y * width + x;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          sr += r; sg += g; sb += b; sl += L[p]; sl2 += L[p] * L[p];
          shp += localDeviation(L, width, height, p);
          ssat += mx > 0 ? (mx - mn) / mx : 0;
          n++;
        }
      }
      const o = (by * grid + bx) * COVER_FLOATS;
      const m = n ? sl / n : 0;
      const v = n ? Math.max(0, sl2 / n - m * m) : 0;
      out[o] = n ? sr / n : 0;
      out[o + 1] = n ? sg / n : 0;
      out[o + 2] = n ? sb / n : 0;
      out[o + 3] = m;
      out[o + 4] = m > 0 ? Math.sqrt(v) / m : 1;
      out[o + 5] = n ? shp / n : 1;
      out[o + 6] = n ? (shp / n) / (m + 1) : 1;
      out[o + 7] = n ? ssat / n : 1;
    }
  }
  return { data: out, grid, width, height };
}

// Mean absolute deviation of a pixel from its 3x3 neighbourhood mean: the
// high-frequency energy of the surface. Water is a smooth plate, canopy is
// not, and this is the term that separates them.
function localDeviation(L, width, height, p) {
  const x = p % width, y = (p - x) / width;
  let s = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const yy = Math.min(height - 1, Math.max(0, y + dy));
    for (let dx = -1; dx <= 1; dx++) {
      const xx = Math.min(width - 1, Math.max(0, x + dx));
      s += L[yy * width + xx]; n++;
    }
  }
  return Math.abs(L[p] - s / n);
}

/**
 * Per-block structure statistics: how much of the block is built-up (bright,
 * desaturated) and how much of it is covered by a supplied water mask.
 * Layout: [builtFrac, lumaMean, chromaMean, waterFrac].
 */
/**
 * What counts as a structure pixel.
 *
 * legacy - bright, desaturated, not in the water colour family. Measured on the
 *   Hong Kong sinosphere run, this also counts the render's own pale sage water
 *   as structure (median flagged colour rgb 118,154,121), so it over-rejects
 *   every heavy-water tile. It remains the better detector on cells that are not
 *   mostly water, where it catches buildings the warm rule misses.
 * warm - bright, desaturated AND warmer than green. Pale jade and sage water
 *   are greener than red, so they are excluded; roofs, walls and plazas are not.
 */
export const BUILT_RULES = Object.freeze({
  legacy: (r, g, b, l, sat) => l >= 95 && sat < 0.28 && r >= b - 12,
  warm: (r, g, b, l, sat) => l >= 95 && sat < 0.28 && r >= g - 2,
});

export function structBlocks(rgb, { grid = STRUCT_GRID, mask = null, rule = "legacy" } = {}) {
  const { data, width, height } = rgb;
  const out = new Float32Array(grid * grid * STRUCT_FLOATS);
  const bs = width / grid;
  const isBuilt = BUILT_RULES[rule] || BUILT_RULES.legacy;
  for (let by = 0; by < grid; by++) {
    for (let bx = 0; bx < grid; bx++) {
      let built = 0, sl = 0, sc = 0, sw = 0, n = 0;
      const x0 = Math.round(bx * bs), x1 = Math.round((bx + 1) * bs);
      const y0 = Math.round(by * bs), y1 = Math.round((by + 1) * bs);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 3, p = y * width + x;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          const l = luma(r, g, b);
          const sat = mx > 0 ? (mx - mn) / mx : 0;
          if (isBuilt(r, g, b, l, sat)) built++;
          sl += l; sc += (mx - mn) / 255;
          if (mask && mask[p]) sw++;
          n++;
        }
      }
      const o = (by * grid + bx) * STRUCT_FLOATS;
      out[o] = n ? built / n : 0;
      out[o + 1] = n ? sl / n : 0;
      out[o + 2] = n ? sc / n : 0;
      out[o + 3] = n ? sw / n : 0;
    }
  }
  return { data: out, grid, width, height };
}

function blockAt(blocks, i) {
  const o = i * COVER_FLOATS;
  const d = blocks.data;
  return {
    r: d[o], g: d[o + 1], b: d[o + 2], l: d[o + 3], cv: d[o + 4],
    hp: d[o + 5], hpN: d[o + 6], sat: d[o + 7],
    br: d[o] > 0 ? d[o + 2] / d[o] : 0,
    gr: d[o] > 0 ? d[o + 1] / d[o] : 0,
    gb: d[o + 1] > 0 ? (d[o + 1] - d[o + 2]) / 255 : 0,
  };
}

/**
 * Source-side classification of the satellite tile.
 * Water is flat AND blue-dominant (harbour is silt-green, so blue is the
 * reliable half of the hue test); forest is textured AND green-dominant.
 */
export function classifySourceCover(blocks) {
  const kinds = new Uint8Array(blocks.grid * blocks.grid);
  for (let i = 0; i < kinds.length; i++) {
    const b = blockAt(blocks, i);
    const flat = b.cv <= SOURCE_WATER_CV_MAX && b.hpN <= SOURCE_WATER_HPN_MAX;
    const blue = b.br >= SOURCE_WATER_BR_MIN;
    const textured = b.cv >= SOURCE_FOREST_CV_MIN;
    if (flat && blue) kinds[i] = KIND_WATER;
    // Rough water: textured, but still blue-dominant, so it is harbour with
    // sediment, wakes or chop - not terrain. Without this class the textured
    // harbour reads as terrain and a faithful render of the harbour is
    // reported as invented sea.
    else if (textured && blue) kinds[i] = KIND_WATER_ROUGH;
    // Ultra-flat murky olive/mudflat bay water (e.g. Deep Bay estuary), which is
    // green-olive rather than blue-dominant but far smoother than forest canopy.
    else if (
      b.cv <= 0.08 &&
      b.hpN <= 0.015 &&
      b.l >= 45 &&
      b.l <= 135 &&
      b.br >= 0.65 &&
      b.gr >= 0.95 &&
      b.gr <= 1.75
    ) kinds[i] = KIND_WATER;
    // Forest is green-dominant AND not water. Water is tested FIRST on purpose:
    // Hong Kong harbour is green in Sentinel-2, so a green test without the
    // water test counts the harbour as forest.
    else if (b.gr >= SOURCE_FOREST_GR_MIN && b.gb >= SOURCE_FOREST_GB_MIN) kinds[i] = KIND_FOREST;
    else if (textured) kinds[i] = KIND_TERRAIN;
  }
  return kinds;
}

/**
 * Render-side classification. Stylised water is a smooth plate; stylised
 * foliage keeps its texture, so the texture term is what keeps jade-green
 * canopy out of the water class.
 */
export function classifyRenderCover(blocks) {
  const kinds = new Uint8Array(blocks.grid * blocks.grid);
  for (let i = 0; i < kinds.length; i++) {
    const b = blockAt(blocks, i);
    const flat = b.cv <= RENDER_WATER_CV_MAX && b.hpN <= RENDER_WATER_HPN_MAX;
    if (flat && b.br >= RENDER_WATER_BR_MIN) kinds[i] = KIND_WATER;
    else if (b.cv >= RENDER_FOREST_CV_MIN) kinds[i] = KIND_FOREST;
  }
  return kinds;
}

/**
 * Positional comparison of a render against its source, block by block.
 * - flattened    : source block is textured, render block is a flat plate
 * - inventedSea  : flattened AND the render block reads as teal water
 * - droppedWater : source block is water, render block is not
 * All are shares of the relevant region, so they compare directly with the
 * existing fractional gates.
 */
export function compareCovers(sourceKinds, renderKinds, sourceBlocks, renderBlocks) {
  const n = Math.min(sourceKinds.length, renderKinds.length);
  let textured = 0, flattened = 0, invented = 0, srcWater = 0, dropped = 0;
  for (let i = 0; i < n; i++) {
    const s = sourceKinds[i];
    const r = renderKinds[i];
    const rb = renderBlocks ? blockAt(renderBlocks, i) : null;
    const rndFlat = rb ? rb.cv <= RENDER_FLAT_CV && rb.hpN <= RENDER_WATER_HPN_MAX : false;
    if (s === KIND_FOREST || s === KIND_TERRAIN) {
      textured++;
      if (rndFlat) flattened++;
      if (r === KIND_WATER) invented++;
    }
    if (s === KIND_WATER || s === KIND_WATER_ROUGH) {
      srcWater++;
      if (r !== KIND_WATER) dropped++;
    }
  }
  return {
    flattenedFrac: textured ? flattened / textured : 0,
    inventedSeaFrac: textured ? invented / textured : 0,
    droppedWaterFrac: srcWater ? dropped / srcWater : 0,
    sourceWaterFrac: n ? srcWater / n : 0,
    sourceTexturedFrac: n ? textured / n : 0,
  };
}

/**
 * Structures painted on water. `sourceWater` is the verified satellite water
 * mask downsampled to the structure grid, one byte per block: 0..255 is the
 * share of that block which is water (see `downsampleWaterMask`). Only verified
 * open water counts, so a building on the airport apron is never a violation.
 *
 * The test is `=== 0`, not `< 0.5`: this is a byte map, so `< 0.5` silently
 * admits every block with any water at all. Measured 13 Dec 2026 over the 27
 * cells failing G11 on the Hong Kong sinosphere set, the admitted blocks average
 * 0.88-0.98 water coverage, so the two tests score the same cells and the
 * shipped measure was not distorted in practice (1 cell of 27 crosses the limit).
 * `=== 0` states the intent; a coverage-aware test would be a calibration change
 * and needs labelled cells, not an assumption.
 */
export function compareStructures(renderStruct, sourceWater, { builtFracMin = 0.08 } = {}) {
  const n = Math.min(renderStruct.data.length / STRUCT_FLOATS, sourceWater.length);
  let waterBlocks = 0, builtOnWater = 0;
  for (let i = 0; i < n; i++) {
    if (sourceWater[i] === 0) continue;
    waterBlocks++;
    if (renderStruct.data[i * STRUCT_FLOATS] >= builtFracMin) builtOnWater++;
  }
  return {
    builtOnWaterFrac: waterBlocks ? builtOnWater / waterBlocks : 0,
    waterBlocks,
  };
}

/**
 * Water displaced away from where it belongs.
 *
 * `sourceWater` is the verified satellite water mask on the block grid (one
 * byte per block, 0..255 share - see `downsampleWaterMask`). `renderKinds` is
 * the render classified on the SAME grid.
 *
 * A render legitimately trims water at a shoreline: smoothing the coast moves
 * the edge by a block or two. A landmass, forest or building painted over open
 * water does something different - it leaves a region of verified water that
 * ends up far from any water the render still shows. This measures that
 * region: the share of the tile whose verified water is rendered non-water and
 * sits more than `distanceBlocks` blocks from the nearest rendered-water block.
 *
 * Distance is a 4-neighbour BFS in blocks, so a 64-grid block is 16px of a
 * 1024 render (8px of a 512 archive tile). Calibrated 15 Dec 2026 on the Hong
 * Kong sinosphere 9-cell set: the cells the owner marked good measure 0.000,
 * 0.000, 0.001, 0.013 and 0.014 of the tile; the two cells showing invented
 * land on open water measure 0.134 and 0.204.
 */
export function measureWaterDisplacement(srcWater, renderKinds, { grid = STRUCT_GRID, distanceBlocks = 4 } = {}) {
  if (!srcWater || !renderKinds) return null;
  const n = grid * grid;
  const m = Math.min(n, srcWater.length, renderKinds.length);
  const renderWater = new Uint8Array(n);
  for (let i = 0; i < m; i++) renderWater[i] = renderKinds[i] === KIND_WATER ? 1 : 0;

  // BFS distance (in blocks, 4-neighbour) from every rendered-water block.
  const dist = new Int16Array(n).fill(32767);
  const queue = new Int32Array(n);
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) if (renderWater[i]) { dist[i] = 0; queue[tail++] = i; }
  while (head < tail) {
    const i = queue[head++];
    const x = i % grid, y = (i / grid) | 0;
    const d = dist[i] + 1;
    for (let k = 0; k < 4; k++) {
      const nx = x + (k === 0 ? 1 : k === 1 ? -1 : 0);
      const ny = y + (k === 2 ? 1 : k === 3 ? -1 : 0);
      if (nx < 0 || ny < 0 || nx >= grid || ny >= grid) continue;
      const j = ny * grid + nx;
      if (dist[j] > d) { dist[j] = d; queue[tail++] = j; }
    }
  }

  let sourceWaterBlocks = 0, droppedBlocks = 0, deepBlocks = 0, maxDistanceBlocks = 0;
  const droppedMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (srcWater[i] === 0) continue;
    sourceWaterBlocks++;
    if (renderWater[i]) continue;
    droppedBlocks++;
    droppedMask[i] = 1;
    const d = dist[i];
    if (d > maxDistanceBlocks) maxDistanceBlocks = d;
    if (d > distanceBlocks) deepBlocks++;
  }

  // Largest contiguous dropped region, for the report: one invented landmass
  // is a different defect from many small trims along a coast.
  let largestComponentBlocks = 0;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (!droppedMask[i] || seen[i]) continue;
    let sp = 0, size = 0;
    stack[sp++] = i; seen[i] = 1;
    while (sp > 0) {
      const k = stack[--sp]; size++;
      const x = k % grid, y = (k / grid) | 0;
      for (let q = 0; q < 4; q++) {
        const nx = x + (q === 0 ? 1 : q === 1 ? -1 : 0);
        const ny = y + (q === 2 ? 1 : q === 3 ? -1 : 0);
        if (nx < 0 || ny < 0 || nx >= grid || ny >= grid) continue;
        const j = ny * grid + nx;
        if (droppedMask[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
      }
    }
    if (size > largestComponentBlocks) largestComponentBlocks = size;
  }

  return {
    sourceWaterBlocks,
    droppedWaterBlocks: droppedBlocks,
    deepDroppedWaterBlocks: deepBlocks,
    droppedWaterFrac: sourceWaterBlocks ? droppedBlocks / sourceWaterBlocks : 0,
    // Share of the verified claim, not of the tile. A cell that verifies 20.6%
    // open water and loses a whole quadrant is 0.20 of its claim; dividing by
    // the tile hides that behind the water fraction. The gate applies a
    // minimum claim size so one stray verified block cannot fail a cell.
    deepDroppedWaterFrac: sourceWaterBlocks ? deepBlocks / sourceWaterBlocks : 0,
    deepDroppedWaterTileFrac: n ? deepBlocks / n : 0,
    maxDistanceBlocks,
    largestDroppedComponentFrac: n ? largestComponentBlocks / n : 0,
  };
}

/**
 * Downsample a full-resolution water mask to the structure grid, one byte
 * per block (0..255 = share of the block that is water).
 */
export function downsampleWaterMask(mask, size, grid = STRUCT_GRID) {
  const out = new Uint8Array(grid * grid);
  const s = size / grid;
  for (let by = 0; by < grid; by++) {
    for (let bx = 0; bx < grid; bx++) {
      let w = 0, n = 0;
      for (let py = Math.round(by * s); py < Math.round((by + 1) * s); py++) {
        for (let px = Math.round(bx * s); px < Math.round((bx + 1) * s); px++) {
          if (mask[py * size + px] >= 128) w++;
          n++;
        }
      }
      out[by * grid + bx] = Math.round((n ? w / n : 0) * 255);
    }
  }
  return out;
}

/**
 * Small binary-safe encoding for the preflight artifact: one byte per block.
 */
export function encodeBlockMap(bytes) {
  return Buffer.from(bytes).toString('base64');
}

export function decodeBlockMap(b64) {
  if (!b64) return null;
  return new Uint8Array(Buffer.from(String(b64), 'base64'));
}
