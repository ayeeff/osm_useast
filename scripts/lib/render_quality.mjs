// scripts/lib/render_quality.mjs
// Structural QA metrics and gates for deterministic style cells. Mirrors the benchmark's
// object-level checks: footprint coverage/retention, connected-component merge ratio,
// flat-quadrant rate, water-mask overlap/delta, and built growth/dropped checks.

export const DEFAULT_QA_THRESHOLDS = {
  flatEnergy: 2.2,          // mean luma gradient below this = flat quadrant
  flatQuadrantRate: 0.5,    // max share of flat land quadrants
  waterOverlap: 0.08,       // max share of water pixels covered by painted buildings
  waterOverlapFatal: 0.25,  // hard failure regardless of strict mode
  growth: 1.5,              // max rendered/source built area ratio - 1
  mergeRatio: 0.5,          // max 1 - renderedComponents/sourceComponents
  recallMin: 0.05,          // min painted share of source footprint pixels
};

export function computePreGradeWaterMask(base, W = 1024, H = 1024) {
  const mask = new Uint8Array(W * H);
  for (let i = 0, n = W * H; i < n; i++) {
    const r = base[i * 3], g = base[i * 3 + 1], b = base[i * 3 + 2];
    if (b > r + 30 && b > g - 5 && b > 105) mask[i] = 1;
  }
  return mask;
}

// Flat-quadrant rate on land: split into 4 quadrants, skip quadrants dominated by water,
// measure mean absolute luma gradient (0..255 scale).
export function quadrantFlatness(rgb, W, H, waterMask = null, flatEnergy = DEFAULT_QA_THRESHOLDS.flatEnergy) {
  const luma = new Float32Array(W * H);
  for (let i = 0, n = W * H; i < n; i++) {
    luma[i] = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
  }
  const hw = W >> 1, hh = H >> 1;
  let flat = 0, total = 0;
  const energies = [];
  for (let q = 0; q < 4; q++) {
    const x0 = (q & 1) ? hw : 0, x1 = (q & 1) ? W : hw;
    const y0 = (q & 2) ? hh : 0, y1 = (q & 2) ? H : hh;
    let sum = 0, n = 0, wCnt = 0, sCnt = 0;
    for (let y = y0; y < y1 - 1; y += 2) {
      const row = y * W;
      for (let x = x0; x < x1 - 1; x += 2) {
        const i = row + x;
        sum += Math.abs(luma[i + 1] - luma[i]) + Math.abs(luma[i + W] - luma[i]);
        n++;
      }
    }
    if (waterMask) {
      for (let y = y0; y < y1; y += 4) for (let x = x0; x < x1; x += 4) {
        sCnt++; if (waterMask[y * W + x]) wCnt++;
      }
    }
    const energy = n ? sum / (2 * n) : 0;
    const waterShare = sCnt ? wCnt / sCnt : 0;
    if (waterShare > 0.6) continue;
    total++;
    energies.push(+energy.toFixed(2));
    if (energy < flatEnergy) flat++;
  }
  return { rate: total ? flat / total : 0, flat, total, energies };
}

// Rasterize building outer rings into a coarse grid mask (cell centers tested).
function rasterizeFootprints(feats, grid, size) {
  const mask = new Uint8Array(grid * grid);
  const scale = size / grid;
  for (const f of feats) {
    const ring = f && f.rings && f.rings[0];
    if (!ring || ring.length < 3) continue;
    let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    for (const p of ring) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    const gx0 = Math.max(0, Math.floor(minX / scale)), gx1 = Math.min(grid - 1, Math.floor(maxX / scale));
    const gy0 = Math.max(0, Math.floor(minY / scale)), gy1 = Math.min(grid - 1, Math.floor(maxY / scale));
    for (let gy = gy0; gy <= gy1; gy++) {
      const y = (gy + 0.5) * scale;
      for (let gx = gx0; gx <= gx1; gx++) {
        const x = (gx + 0.5) * scale;
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
          if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
        }
        if (inside) mask[gy * grid + gx] = 1;
      }
    }
  }
  return mask;
}

function downsampleMask(full, size, grid) {
  const out = new Uint8Array(grid * grid);
  const k = Math.max(1, Math.floor(size / grid));
  const need = Math.ceil((k * k) / 2);
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      let c = 0;
      for (let dy = 0; dy < k; dy++) {
        const row = (gy * k + dy) * size;
        for (let dx = 0; dx < k; dx++) if (full[row + gx * k + dx]) c++;
      }
      if (c >= need) out[gy * grid + gx] = 1;
    }
  }
  return out;
}

function countComponents(mask, grid) {
  const seen = new Uint8Array(grid * grid);
  const stack = new Int32Array(grid * grid);
  let comps = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || seen[i]) continue;
    comps++;
    let sp = 0; stack[sp++] = i; seen[i] = 1;
    while (sp) {
      const p = stack[--sp], x = p % grid, y = (p - x) / grid;
      if (x > 0 && mask[p - 1] && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1; }
      if (x < grid - 1 && mask[p + 1] && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1; }
      if (y > 0 && mask[p - grid] && !seen[p - grid]) { seen[p - grid] = 1; stack[sp++] = p - grid; }
      if (y < grid - 1 && mask[p + grid] && !seen[p + grid]) { seen[p + grid] = 1; stack[sp++] = p + grid; }
    }
  }
  return comps;
}

export function computeCellQa({
  rgb, paintedMask, feats, waterMask = null,
  size = 1024, grid = 256, thresholds = {},
}) {
  const T = { ...DEFAULT_QA_THRESHOLDS, ...thresholds };
  const src = rasterizeFootprints(feats, grid, size);
  if (waterMask) {
    // Buildings intentionally clipped against the pre-grade water mask must not count
    // as dropped/unrendered source coverage in the structural gates.
    const scale = size / grid;
    for (let gy = 0; gy < grid; gy++) for (let gx = 0; gx < grid; gx++) {
      const i = gy * grid + gx;
      if (!src[i]) continue;
      const px = Math.min(size - 1, Math.floor((gx + 0.5) * scale));
      const py = Math.min(size - 1, Math.floor((gy + 0.5) * scale));
      if (waterMask[py * size + px]) src[i] = 0;
    }
  }
  const ren = downsampleMask(paintedMask, size, grid);
  let srcBuilt = 0, renBuilt = 0, overlap = 0;
  for (let i = 0; i < src.length; i++) {
    if (src[i]) srcBuilt++;
    if (ren[i]) renBuilt++;
    if (src[i] && ren[i]) overlap++;
  }
  const recall = srcBuilt ? overlap / srcBuilt : 1;
  const growth = srcBuilt ? renBuilt / srcBuilt - 1 : (renBuilt ? 1 : 0);
  const srcComps = countComponents(src, grid);
  const renComps = countComponents(ren, grid);
  const mergeRatio = srcComps > 0 ? Math.max(0, Math.min(1, 1 - renComps / srcComps)) : 0;
  let waterPx = 0, waterBuilt = 0;
  if (waterMask) {
    for (let i = 0; i < waterMask.length; i++) {
      if (!waterMask[i]) continue;
      waterPx++;
      if (paintedMask[i]) waterBuilt++;
    }
  }
  const waterOverlap = waterPx ? waterBuilt / waterPx : 0;
  const flat = quadrantFlatness(rgb, size, size, waterMask, T.flatEnergy);
  const metrics = {
    feats: feats.length,
    srcBuilt, renBuilt,
    recall: +recall.toFixed(3),
    growth: +growth.toFixed(3),
    mergeRatio: +mergeRatio.toFixed(3),
    srcComps, renComps,
    waterShare: +((waterMask ? waterPx : 0) / (size * size)).toFixed(3),
    waterOverlap: +waterOverlap.toFixed(3),
    flatQuadrantRate: +flat.rate.toFixed(3),
  };
  const issues = [], fatal = [];
  if (srcBuilt > 0 && renBuilt === 0) fatal.push("S4-dropped:no-rendered-built");
  if (srcBuilt > 0 && recall < T.recallMin) fatal.push("S1-unrendered:recall=" + metrics.recall);
  if (waterPx > 500 && waterOverlap > T.waterOverlapFatal) fatal.push("S2-water-overlap:" + metrics.waterOverlap);
  else if (waterPx > 500 && waterOverlap > T.waterOverlap) issues.push("water-overlap:" + metrics.waterOverlap);
  if (growth > T.growth) issues.push("built-growth:" + metrics.growth);
  if (mergeRatio > T.mergeRatio) issues.push("merge-ratio:" + metrics.mergeRatio);
  if (flat.total > 0 && flat.rate > T.flatQuadrantRate && renBuilt > 0) issues.push("flat-quadrants:" + metrics.flatQuadrantRate);
  return { metrics, issues, fatal };
}
