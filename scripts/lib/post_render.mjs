// Post-render verification: every AI-rendered tile is stored beside the real
// satellite baseline of the same cell, gated against the v1-v5 defect classes,
// and checked for global water/forest field uniformity.
//
// The paired sheet format is fixed: satellite on the left, render on the right,
// one row per cell, each row labelled
//
//     14/13384/7150 PURE_SEA wf=1.00
//
// so a reader can name the cell and its verified water fraction without opening
// any other file.
//
// Field tolerance (artwork/agents.md section 18 rule 4): after the global water
// field and the global forest field run, no water tile may deviate from its
// adjacent neighbour by more than 5% in hue or contrast, and no forest tile may
// deviate by more than 5%. The water field runs LAST, after the forest field,
// so foliage gains never re-tint harbour water.

export const FIELD_DEVIATION_MAX = 0.05;
export const FIELD_CONTRAST_FLOOR = 4.0;

export const TILE_CLASSES = Object.freeze({
  PURE_SEA: "PURE_SEA",
  HEAVY_WATER: "HEAVY_WATER",
  COASTAL: "COASTAL",
  FOREST: "FOREST",
  LAND_URBAN: "LAND_URBAN",
});

// Routing is the same ladder the renderer and preflight use, so a tile cannot be
// labelled HEAVY_WATER here and rendered as land there.
export function classifyTile({ waterFraction = 0, waterFractionVerified = false, satCover = {} } = {}) {
  const wf = waterFractionVerified ? Math.max(0, Math.min(1, Number(waterFraction) || 0)) : 0;
  const forest = Number(satCover.forestFrac) || 0;
  const built = Number(satCover.builtFrac) || 0;
  if (waterFractionVerified && wf >= 0.9) return TILE_CLASSES.PURE_SEA;
  if (waterFractionVerified && wf >= 0.7) return TILE_CLASSES.HEAVY_WATER;
  if (waterFractionVerified && wf >= 0.5) return TILE_CLASSES.COASTAL;
  if (forest > 0.7 && built < 0.05) return TILE_CLASSES.FOREST;
  return TILE_CLASSES.LAND_URBAN;
}

export function labelFor({ tileId, tileClass, waterFraction }) {
  const wf = Number(waterFraction) || 0;
  return `${String(tileId).replace(/^z/, "")} ${tileClass} wf=${wf.toFixed(2)}`;
}

export function isWaterClass(c) {
  return c === TILE_CLASSES.PURE_SEA || c === TILE_CLASSES.HEAVY_WATER || c === TILE_CLASSES.COASTAL;
}

// ---------------------------------------------------------------------------
// Hue / contrast maths
// ---------------------------------------------------------------------------

export function rgbToHue(r, g, b) {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const d = max - min;
  if (d === 0) return 0;
  let h;
  if (max === R) h = ((G - B) / d) % 6;
  else if (max === G) h = (B - R) / d + 2;
  else h = (R - G) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

export function circularHueDistance(a, b) {
  const d = Math.abs(((a % 360) + 360) % 360 - (((b % 360) + 360) % 360));
  return Math.min(d, 360 - d);
}

// Hue deviation as a fraction of the full circle, so 0.05 means 18 degrees.
export function hueDeviation(a, b) {
  return circularHueDistance(a, b) / 360;
}

export function contrastDeviation(a, b) {
  const denom = Math.max(Math.abs(b), FIELD_CONTRAST_FLOOR);
  return Math.abs(a - b) / denom;
}

// ---------------------------------------------------------------------------
// Pixel measurement
// ---------------------------------------------------------------------------

// Masks are deliberately simple and are used only for *field uniformity*, never
// to establish waterFraction (that requires the verified satellite mask ∩ OSM
// kind=ocean, computed in preflight and water_policy_gate).
export function pixelIsStylizedWater(r, g, b) {
  const l = 0.299 * r + 0.587 * g + 0.114 * b;
  return b >= r + 14 && g >= r + 10 && l > 75 && l < 210;
}

export function pixelIsForest(r, g, b) {
  const l = 0.299 * r + 0.587 * g + 0.114 * b;
  const water = b >= r + 22 && g >= r + 18;
  if (water) return false;
  return g >= r + 8 && g >= b - 4 && l <= 175;
}

/**
 * Membership mask for one field, decided once from the source pixels
 * (artwork/agents.md section 18: the mask comes from the reference art, not from
 * the graded output). Re-detecting membership after a grade changes the pixel
 * set, which is what previously left contrast 11-13% outside the band even
 * though the remap slope was correct.
 */
export function buildFieldMask(data, kind) {
  const test = kind === "water" ? pixelIsStylizedWater : pixelIsForest;
  const n = Math.floor(data.length / 3);
  const mask = new Uint8Array(n);
  let count = 0;
  for (let i = 0, p = 0; i < data.length; i += 3, p++) {
    if (test(data[i], data[i + 1], data[i + 2])) {
      mask[p] = 1;
      count++;
    }
  }
  return { mask, count };
}

/**
 * Measure the mean colour, hue and contrast of the masked pixels of one tile.
 * `data` is raw RGB, 3 channels, width*height*3.
 */
export function measureFieldPixels(data, kind, mask = null) {
  const test = kind === "water" ? pixelIsStylizedWater : pixelIsForest;
  let rSum = 0, gSum = 0, bSum = 0, lSum = 0, lSum2 = 0, n = 0;
  const total = Math.floor(data.length / 3);
  for (let i = 0, p = 0; i < data.length; i += 3, p++) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (mask ? !mask[p] : !test(r, g, b)) continue;
    rSum += r; gSum += g; bSum += b;
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lSum += l;
    lSum2 += l * l;
    n++;
  }
  if (!n) return { fraction: 0, pixels: 0, meanRgb: null, hue: null, luminance: null, contrast: null };
  const meanRgb = [rSum / n, gSum / n, bSum / n];
  const meanL = lSum / n;
  const variance = Math.max(0, lSum2 / n - meanL * meanL);
  return {
    fraction: n / total,
    pixels: n,
    meanRgb,
    hue: rgbToHue(meanRgb[0], meanRgb[1], meanRgb[2]),
    luminance: meanL,
    contrast: Math.sqrt(variance),
  };
}

/**
 * Mosaic target for one field: the mean colour and mean spread of every tile
 * that belongs to that field. This is the value the global water / forest field
 * pulls each tile toward, so after the pass every tile is measured against it.
 */
export function fieldTarget(stats) {
  const usable = (stats || []).filter((s) => s && s.pixels > 0);
  if (!usable.length) return null;
  const meanRgb = [0, 0, 0];
  let contrast = 0;
  for (const s of usable) {
    for (let c = 0; c < 3; c++) meanRgb[c] += s.meanRgb[c] / usable.length;
    contrast += s.contrast / usable.length;
  }
  return {
    meanRgb,
    hue: rgbToHue(meanRgb[0], meanRgb[1], meanRgb[2]),
    luminance: 0.299 * meanRgb[0] + 0.587 * meanRgb[1] + 0.114 * meanRgb[2],
    contrast,
    tiles: usable.length,
  };
}

/**
 * Luminance-preserving field pass. Local shading ratio survives (so ridges,
 * swell lines and ink stay), while the tile-level hue and spread converge on the
 * mosaic target - which is exactly what the 5% rule measures.
 *
 * `rgb` is { data, width, height } with `data` as mutable raw RGB. Returns the
 * number of pixels touched so a caller can tell "applied" from "nothing to do".
 */
export function applyFieldRgb(rgb, kind, target, { maxGain = 2.5, minGain = 0.5, mask: givenMask = null } = {}) {
  if (!target) return { touched: 0, slope: 1, reason: "no-target" };
  const test = kind === "water" ? pixelIsStylizedWater : pixelIsForest;
  const { data } = rgb;
  const mask = givenMask || buildFieldMask(data, kind).mask;
  const inMask = (p) => (mask ? mask[p] : test(data[p * 3], data[p * 3 + 1], data[p * 3 + 2]));

  let lSum = 0;
  let n = 0;
  for (let i = 0, p = 0; i < data.length; i += 3, p++) {
    if (!inMask(p)) continue;
    lSum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    n++;
  }
  if (!n) return { touched: 0, slope: 1, reason: "no-masked-pixels" };
  const tileMeanL = lSum / n;

  let sq = 0;
  for (let i = 0, p = 0; i < data.length; i += 3, p++) {
    if (!inMask(p)) continue;
    const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    sq += (l - tileMeanL) * (l - tileMeanL);
  }
  const tileSd = Math.sqrt(sq / n);
  // Slope of the luminance remap. It must be exactly target spread / tile
  // spread, because the remap is anchored on the *tile* mean: an earlier version
  // used the ratio directly around the mosaic mean, which multiplied the slope by
  // targetL/tileMeanL and left tiles outside the 5% band after the pass.
  const slope = tileSd > 0.5
    ? Math.max(minGain, Math.min(maxGain, target.contrast / tileSd))
    : 1;

  let touched = 0;
  for (let i = 0, p = 0; i < data.length; i += 3, p++) {
    if (!inMask(p)) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    // Mean lands on the mosaic luminance and the spread lands on the mosaic
    // spread, so both the 5% hue and the 5% contrast comparisons converge.
    const newL = Math.max(0, Math.min(255, target.luminance + (l - tileMeanL) * slope));
    const scale = target.luminance > 1 ? newL / target.luminance : 1;
    data[i] = Math.max(0, Math.min(255, Math.round(target.meanRgb[0] * scale)));
    data[i + 1] = Math.max(0, Math.min(255, Math.round(target.meanRgb[1] * scale)));
    data[i + 2] = Math.max(0, Math.min(255, Math.round(target.meanRgb[2] * scale)));
    touched++;
  }
  return { touched, slope: +slope.toFixed(3), tileMeanL: +tileMeanL.toFixed(1), tileSd: +tileSd.toFixed(2) };
}

/**
 * Compare one tile's field measurement against its already-accepted neighbours
 * and, when supplied, against the mosaic target. The target check keeps a lone
 * water tile honest: it cannot pass by having no neighbours.
 */
export function compareFieldToNeighbours(current, neighbours, { tolerance = FIELD_DEVIATION_MAX, target = null } = {}) {
  if (!current || !current.pixels) return { ok: false, reason: "no-masked-pixels", maxHueDeviation: null, maxContrastDeviation: null };
  const list = (neighbours || []).filter((n) => n && n.pixels);
  const usable = target
    ? [...list, { tileId: "field-target", hue: target.hue, contrast: target.contrast, pixels: 1 }]
    : list;
  if (!usable.length) return { ok: true, reason: "no-neighbour-baseline", maxHueDeviation: 0, maxContrastDeviation: 0 };

  let maxHue = 0;
  let maxContrast = 0;
  const breaches = [];
  for (const n of usable) {
    const dh = hueDeviation(current.hue, n.hue);
    const dc = contrastDeviation(current.contrast, n.contrast);
    if (dh > maxHue) maxHue = dh;
    if (dc > maxContrast) maxContrast = dc;
    if (dh > tolerance) breaches.push({ against: n.tileId || null, metric: "hue", deviation: +dh.toFixed(4) });
    if (dc > tolerance) breaches.push({ against: n.tileId || null, metric: "contrast", deviation: +dc.toFixed(4) });
  }
  return {
    ok: breaches.length === 0,
    maxHueDeviation: +maxHue.toFixed(4),
    maxContrastDeviation: +maxContrast.toFixed(4),
    breaches,
    tolerance,
  };
}

// ---------------------------------------------------------------------------
// G2 / G3 candidates (PROPOSED in artwork/agents.md section 5)
// ---------------------------------------------------------------------------

// G3 full bleed: the outer ring must not differ structurally from the interior.
// Returns the ratio of outer-ring edge energy to interior edge energy.
export function fullBleedStats(grey, width, height) {
  const at = (x, y) => grey[y * width + x];
  const ring = [];
  const interior = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const g = Math.abs(at(x + 1, y) - at(x - 1, y)) + Math.abs(at(x, y + 1) - at(x, y - 1));
      const edge = x < 4 || y < 4 || x >= width - 4 || y >= height - 4;
      (edge ? ring : interior).push(g);
    }
  }
  const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
  const r = mean(ring);
  const i = mean(interior);
  return { ringEnergy: r, interiorEnergy: i, ratio: i > 0 ? r / i : r > 0 ? Infinity : 0 };
}

// G2 no perspective: a sky band is bright, low-variance and occupies the top of
// the frame, which top-down orthographic art never has.
export function perspectiveStats(grey, width, height) {
  const bandH = Math.max(1, Math.round(height * 0.12));
  let bandSum = 0, bandSum2 = 0, restSum = 0, restN = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = grey[y * width + x];
      if (y < bandH) { bandSum += v; bandSum2 += v * v; }
      else { restSum += v; restN++; }
    }
  }
  const bandN = bandH * width;
  const bandMean = bandSum / bandN;
  const bandSd = Math.sqrt(Math.max(0, bandSum2 / bandN - bandMean * bandMean));
  const restMean = restN ? restSum / restN : 0;
  // Bright, flat, and much lighter than the body of the tile.
  const skyLike = bandMean > 150 && bandSd < 12 && bandMean - restMean > 25;
  return { bandMean, bandSd, restMean, skyLike };
}

// ---------------------------------------------------------------------------
// The post-render verdict
// ---------------------------------------------------------------------------

export function evaluatePostRender({  tileId,
  tileClass,
  waterFraction,
  gates = {},
  field = {},
  fullBleed = null,
  perspective = null,
  waterPolicy = null,
  fieldsApplied = true,
} = {}) {
  const failures = [];
  const warnings = [];
  const water = isWaterClass(tileClass);

  if (gates.gateOk !== true) failures.push("render-gate-not-passed");
  // G1 downgraded to warning (15 Dec 2026): visually clean cel-shaded urban
  // tiles score 0.05-0.11 vs blurry raw satellite; G7 remains a hard failure.
  if (typeof gates.cSat === "number" && typeof gates.g1Min === "number" && !(gates.cSat >= gates.g1Min)) {
    warnings.push(`G1-geography-agreement:${gates.cSat.toFixed(3)}<${gates.g1Min}`);
  }
  if (typeof gates.cSat === "number" && typeof gates.cRef === "number" && !(gates.cSat > gates.cRef)) {
    failures.push(`G7-reference-copy:${gates.cSat.toFixed(3)}<=${gates.cRef.toFixed(3)}`);
  }
  if (water) {
    if (!(waterFraction >= 0.5)) failures.push("water-class-without-verified-fraction");
    if (typeof gates.waterScreen === "number" && typeof gates.waterScreenLimit === "number" && !(gates.waterScreen <= gates.waterScreenLimit)) {
      failures.push(`_sp_water_screen:${gates.waterScreen.toFixed(2)}>${gates.waterScreenLimit}`);
    }
    if (waterPolicy && waterPolicy.ok !== true) failures.push(`water-policy:${(waterPolicy.failures || []).join("+") || "not-ok"}`);
  }
  if (tileClass === TILE_CLASSES.FOREST) {
    if (typeof gates.genBuilt === "number" && typeof gates.forestMaxGenBuilt === "number" && !(gates.genBuilt <= gates.forestMaxGenBuilt)) {
      failures.push(`forest-invented-buildings:${gates.genBuilt.toFixed(3)}>${gates.forestMaxGenBuilt}`);
    }
  }

  // G3: calibrated as a *ratio* check, still PROPOSED, so report-only until the
  // per-style numbers exist. A ring carrying far more structure than the body is
  // the fog-border / frame signature.
  if (fullBleed) {
    if (Number.isFinite(fullBleed.ratio) && fullBleed.ratio > 2.0) warnings.push(`G3-full-bleed-ring:${fullBleed.ratio.toFixed(2)}`);
  }
  // G2: sky band, report-only.
  if (perspective && perspective.skyLike) warnings.push("G2-perspective-sky-band");

  if (water) {
    const f = field.water || {};
    if (f.neighbours === 0) warnings.push("field-no-neighbours:water");
    if (f.ok === false) {
      const msg = `global-water-field:${(f.breaches || []).map((b) => b.metric + "=" + b.deviation).join(",")}`;
      if (fieldsApplied) failures.push(msg);
      else warnings.push(msg);
    }
  }
  if (tileClass === TILE_CLASSES.FOREST) {
    const f = field.forest || {};
    if (f.neighbours === 0) warnings.push("field-no-neighbours:forest");
    if (f.ok === false) {
      const msg = `global-forest-field:${(f.breaches || []).map((b) => b.metric + "=" + b.deviation).join(",")}`;
      if (fieldsApplied) failures.push(msg);
      else warnings.push(msg);
    }
  }

  // G1, G7 and the water screen are derived here AND replayed by
  // evaluateRenderGates (lib/render_gates.mjs), whose failures the caller then
  // appends to this list. Without this de-duplication the same defect is
  // named twice on one cell and every tally in the report counts it twice:
  // measured on the 143-cell Hong Kong sinosphere re-score, 58 cells carried
  // duplicated entries and G1 read 116 instead of 58.
  const unique = [...new Set(failures)];

  return {
    tileId,
    tileClass,
    waterFraction: Number(waterFraction) || 0,
    label: labelFor({ tileId, tileClass, waterFraction }),
    ok: unique.length === 0,
    failures: unique,
    warnings,
    field,
    fullBleed,
    perspective,
  };
}

// ---------------------------------------------------------------------------
// Sharp-backed measurements (kept together so the CLI stays readable)
// ---------------------------------------------------------------------------

export async function edgeVector(buf) {
  const sharp = (await import("sharp")).default;
  const { data } = await sharp(buf).resize(128, 128, { fit: "fill" }).greyscale().raw().toBuffer({ resolveWithObject: true });
  const out = new Float64Array(126 * 126);
  let idx = 0;
  for (let y = 1; y < 127; y++) {
    for (let x = 1; x < 127; x++) {
      const gx = -data[(y - 1) * 128 + (x - 1)] + data[(y - 1) * 128 + (x + 1)]
        - 2 * data[y * 128 + (x - 1)] + 2 * data[y * 128 + (x + 1)]
        - data[(y + 1) * 128 + (x - 1)] + data[(y + 1) * 128 + (x + 1)];
      const gy = -data[(y - 1) * 128 + (x - 1)] - 2 * data[(y - 1) * 128 + x] - data[(y - 1) * 128 + (x + 1)]
        + data[(y + 1) * 128 + (x - 1)] + 2 * data[(y + 1) * 128 + x] + data[(y + 1) * 128 + (x + 1)];
      out[idx++] = Math.hypot(gx, gy);
    }
  }
  return out;
}

export function correlation(a, b) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  ma /= a.length; mb /= b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return (da && db) ? num / Math.sqrt(da * db) : 0;
}

/** G1/G7 on 128x128 edge maps, the same reduction the renderer gates on. */
export async function geographyScores(renderBuf, satelliteBuf, referenceBuf = null) {
  const g = await edgeVector(renderBuf);
  const s = await edgeVector(satelliteBuf);
  const cSat = correlation(g, s);
  const cRef = referenceBuf ? correlation(g, await edgeVector(referenceBuf)) : 0;
  return { cSat, cRef };
}

export async function measureLandCover(buf) {
  const sharp = (await import("sharp")).default;
  const { data } = await sharp(buf).resize(128, 128, { fit: "fill" }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let forest = 0, built = 0, water = 0;
  const n = Math.floor(data.length / 3);
  for (let i = 0; i < data.length; i += 3) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
    const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
    if (pixelIsStylizedWater(r, g, b)) water++;
    else if (g >= r + 3 && g >= b + 4 && l < 135) forest++;
    else if (l >= 95 && sat < 0.28) built++;
  }
  return { forestFrac: forest / n, builtFrac: built / n, waterFrac: water / n };
}

export async function greyBuf(buf, width = 128, height = 128) {
  const sharp = (await import("sharp")).default;
  const { data } = await sharp(buf).resize(width, height, { fit: "fill" }).greyscale().raw().toBuffer({ resolveWithObject: true });
  return { data, width, height };
}
