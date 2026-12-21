// scripts/lib/iso3d_gate.mjs
//
// Stage 1 3D (2.5D axonometric) gate: judges a styled 2.5D axonometric tile
// against its source tile and class masks. It replaces the flat 2D gate and is
// calibrated for the 2.5D conventions: short extruded side facades and cast
// shadows extend built structure roughly one block ring beyond the footprint
// (builtMaskTolerance 2), the inland water cap is the shared 3D cap
// (INLAND_MAX_GEN_WATER = 0.05), and a built tile whose structure collapses
// below minBuiltRetentionFrac is rejected as flattened (S3-built-dropped).
//
// Reused contracts:
//  - water_composite.mjs: evaluateCompositeGuard + WATER_COMPOSITE_MASK_DELTA;
//  - render_gates.mjs GATE_LIMITS (forest built cap);
//  - cover_classify.mjs coverBlocks / classifyRenderCover / RENDER_FOREST_CV_MIN;
//  - post_render.mjs pixelIsStylizedWater / pixelIsForest for pixel classes.
//
// The gate REJECTS, it never repairs: a failing tile is reported for retry or
// withheld, matching render_gates.mjs ("Rejection, never repair").

import sharp from "sharp";
import {
  evaluateCompositeGuard,
  WATER_COMPOSITE_MASK_DELTA,
} from "./water_composite.mjs";
import { GATE_LIMITS } from "./render_gates.mjs";
import {
  COASTAL_PROMPT_MIN_WATER,
  FOREST_MIN_COVER,
  FOREST_MAX_SOURCE_BUILT,
  INLAND_MAX_GEN_WATER,
} from "./preflight.mjs";
import { PURE_WATER_MAX_GEN_BUILT } from "./water_policy_gate.mjs";
import { pixelIsStylizedWater, pixelIsForest } from "./post_render.mjs";
import {
  COVER_GRID,
  COVER_FLOATS,
  KIND_WATER,
  RENDER_FOREST_CV_MIN,
  classifyRenderCover,
  coverBlocks,
} from "./cover_classify.mjs";
import { ISO3D_STYLES } from "./iso3d_prompts.mjs";

export const ISO3D_GATE_LIMITS = Object.freeze({
  // Hallucinated water on a dry cell: the shared 3D inland cap (0.05). The 2D
  // gate used 0.03 because a flat mask stays pixel-aligned; 2.5D side facades
  // and shadows add teal-toned edges that read as water specks, so the 3D cap
  // applies.
  maxHallucinatedWaterFrac: INLAND_MAX_GEN_WATER,
  // Rendered water may differ from a verified water claim by the same delta
  // compositeVerifiedOpenSea enforces.
  waterAgreementDelta: WATER_COMPOSITE_MASK_DELTA,
  // Built structure on a tile with no building footprints: same cap the render
  // gate applies to structures on pure open water.
  maxBuiltOnEmptyLandFrac: PURE_WATER_MAX_GEN_BUILT,
  // Tiles with buildings may restyle / redraw within this margin over source.
  // 2.5D extrusion adds textured side facades and cast shadows around the
  // built footprint, so the margin is wider than the flat 2D 0.15.
  maxBuiltMargin: 0.25,
  // Relative built-growth cap: a sparse tile may grow rendered structure only
  // to 2x its source built share or source + 0.10, whichever is larger, and
  // the absolute margin above still caps the result. On a low-built tile
  // (rainforest z15/29155_12953: source built 0.137) the 0.25 absolute margin
  // passed an invented terracotta compound at 0.340; the relative cap limits
  // it to 0.273. Dense tiles (source built >= 0.25) stay on the absolute
  // margin because 2x exceeds source + 0.25.
  maxBuiltGrowthRatio: 2.0,
  maxBuiltGrowthBase: 0.10,
  // A built tile whose rendered structure collapses below this share of the
  // source structure has been flattened to a 2D plate; reject it.
  minBuiltRetentionFrac: 0.5,
  // Forest tiles use the existing 3D forest built cap.
  forestMaxBuiltFrac: GATE_LIMITS.forestMaxGenBuilt,
  // Below this source building fraction the tile counts as having no buildings.
  builtEmptyMaxSourceFrac: 0.02,
  // Positional masks are dilated before the outside-mask counts. Water keeps
  // the one-block restyle tolerance; built gets three blocks (footprint plus
  // side facade and cast shadow). On the 50-call iso3d batch the 2-block ring
  // left dense tiles 8-12 blocks over the 0.03 cap (0.031-0.047) while real
  // over-build read 0.047-0.48; 3 blocks clears the near-threshold ring and
  // keeps every real over-build (0.051-0.16 at radius 3) rejected.
  waterMaskTolerance: 1,
  builtMaskTolerance: 3,
  // One-block halo rule (S3-built-halo): structure blocks outside the source
  // built mask dilated by builtHaloTolerance (1 block: side facade / cast
  // shadow) may not exceed max(builtHaloBaseFrac, builtHaloRatio * srcBuilt).
  // On sparse tile z15/7325_14549 (8 source blocks, srcBuilt 0.031) the
  // radius-3 positional ring hid an invented terracotta compound parked 1-3
  // blocks from the village (10-11 blocks outside the 1-block ring). Dense
  // tiles keep headroom because the allowance scales with srcBuilt (worst
  // passing halo ratio across the 3-set and 2 bench runs was 0.37).
  builtHaloTolerance: 1,
  builtHaloBaseFrac: 0.03,
  builtHaloRatio: 0.75,
  // A block with this water share counts as a clear water block for the
  // positional water check, and the share of clear water blocks allowed
  // outside the source footprint (S3-water-outside-mask).
  waterBodyBlockShare: 0.5,
  maxHallucinatedWaterBlocksFrac: 0.03,
});

/**
 * Grow a block mask by `radius` blocks (square structuring element). Used to
 * give the positional checks a one-block restyle tolerance.
 */
export function dilateBlockMask(mask, grid, radius = 1) {
  if (!mask || !mask.data || radius <= 0) return mask;
  const G = mask.grid || grid;
  const out = new Uint8Array(G * G);
  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      if (!mask.data[y * G + x]) continue;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const yy = y + dy, xx = x + dx;
          if (yy >= 0 && yy < G && xx >= 0 && xx < G) out[yy * G + xx] = 255;
        }
      }
    }
  }
  return { grid: G, data: out };
}

/**
 * Allowed rendered structure share for a tile with `srcBuilt` source fabric.
 * Combines the absolute margin (source + maxBuiltMargin) with the relative
 * growth cap (max(ratio * source, source + base)); the tighter one wins.
 */
export function builtGrowthLimitFor(srcBuilt, limits = {}) {
  const L = { ...ISO3D_GATE_LIMITS, ...limits };
  const s = Math.max(0, Number(srcBuilt) || 0);
  return Math.min(s + L.maxBuiltMargin, Math.max(s * L.maxBuiltGrowthRatio, s + L.maxBuiltGrowthBase));
}

/**
 * Allowed rendered structure share outside the one-block halo around the
 * source built mask: max(builtHaloBaseFrac, builtHaloRatio * srcBuilt).
 * Sparse tiles get the flat 0.03 floor; dense tiles scale with their built
 * fabric so facade/shadow bleed across many footprints is tolerated.
 */
export function builtHaloLimitFor(srcBuilt, limits = {}) {
  const L = { ...ISO3D_GATE_LIMITS, ...limits };
  const s = Math.max(0, Number(srcBuilt) || 0);
  return Math.max(L.builtHaloBaseFrac, s * L.builtHaloRatio);
}

function rgbToHsl(r, g, b) {
  const l = 0.299 * r + 0.587 * g + 0.114 * b;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: mx ? d / mx : 0, v: mx / 255, l };
}

/**
 * 2.5D-map stylized water, shared classifier: pixelIsStylizedWater OR the
 * wider hue band calibrated on the five style palettes. This is the classifier
 * of the NATURAL source tile (it defines source waterTruth and the block
 * masks). Styled renders are measured with their own palette envelope below.
 */
export function pixelIsIso3dWater(r, g, b) {
  if (pixelIsStylizedWater(r, g, b)) return true;
  const { h, s, v, l } = rgbToHsl(r, g, b);
  // Dark outline inks are teal-ish too (ghibli/sinosphere #1e313d l=48.7,
  // cyberpunk #18212b l=32.7) and must not read as water; stylized water in
  // the tested palettes sits at l >= 60 (mint 215, cyan 155, steel-teal 76).
  if (l <= 60 || l >= 250) return false;
  // hue 140-208 excludes dark navy cyberpunk ground (hue 213-222); b >= r + 10
  // keeps green vegetation (blue << green) out; g - b <= 55 keeps yellow-green
  // grass out while admitting mint/turquoise water.
  return h >= 140 && h <= 208 && s >= 0.15 && v >= 0.15 && b >= r + 10 && (g - b) <= 55;
}

// Palette-aware water envelopes, one per style. v25 semantic color lock: every
// style keeps water inside the blue lock band H 185..235 (saturation/value
// modulated per style), so the styled-render envelopes are widened to that
// band while still rejecting each palette's ink, roofs, walls, canopies,
// ground and pairwise blends (hue + saturation + luma gates):
//   studioghibli  water (130,193,224) h200 s0.42 l178 vs ink h203 l45 and
//                 slate-teal roof h180 s0.13 l154.
//   sinosphere    water (125,172,189) h196 s0.34 l160 vs blue-grey roofs
//                 h210-212 l71-102 and ink h209 l56.
//   isometric     water (89,138,179) h207 s0.50 l128 vs ink h195 l54 and
//                 blue-grey roof h195 s0.06 l140.
//   rainforest    water (62,134,148) h190 s0.58 l114 vs foliage h143 l124
//                 and dark ink l30.
//   cyberpunk     water (50,97,138) h208 s0.64 l88 vs navy/blue-grey roofs
//                 h215-221 l69-82 and grey-blue walls/ground sat <= 0.20.
export const ISO3D_WATER_ENVELOPES = Object.freeze({
  studioghibli: Object.freeze({ hue: [160, 215], sat: [0.27, 0.75], luma: [145, 240] }),
  sinosphere: Object.freeze({ hue: [140, 205], sat: [0.15, 1], luma: [130, 205] }),
  isometric: Object.freeze({ hue: [175, 220], sat: [0.25, 1], luma: [110, 218] }),
  rainforest: Object.freeze({ hue: [150, 215], sat: [0.20, 1], luma: [105, 228] }),
  cyberpunk: Object.freeze({ hue: [172, 214], sat: [0.28, 1], luma: [85, 170] }),
});

/**
 * Palette-aware water test for a styled render. Unknown styles fall back to
 * the shared classifier (ISO3D_WATER_ENVELOPES has an entry for every iso3d
 * style; the S3-water-palette-ambiguous warning remains for a future null).
 */
export function pixelIsStyleWater(style, r, g, b) {
  const env = style && ISO3D_WATER_ENVELOPES[style];
  if (!env) return pixelIsIso3dWater(r, g, b);
  const { h, s, l } = rgbToHsl(r, g, b);
  if (h < env.hue[0] || h > env.hue[1]) return false;
  if (s < env.sat[0] || s > env.sat[1]) return false;
  if (l < env.luma[0] || l > env.luma[1]) return false;
  if (env.minBlueOverRed !== undefined && b < r + env.minBlueOverRed) return false;
  if (env.minGreenOverRed !== undefined && g < r + env.minGreenOverRed) return false;
  return true;
}

/** Decode an image buffer to a square raw RGB buffer { data, width, height }. */
export async function loadIso3dRgb(buf, size = 256) {
  const { data, info } = await sharp(buf)
    .resize(size, size, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 3) throw new Error(`iso3d: expected 3 channels, got ${info.channels}`);
  return { data, width: info.width, height: info.height };
}

function maskMean(mask) {
  if (!mask || !mask.data || !mask.data.length) return null;
  let s = 0;
  for (let i = 0; i < mask.data.length; i++) s += mask.data[i];
  return s / (mask.data.length * 255);
}

/**
 * Measure a 2.5D RGB tile ({ data, width, height }, 3 channels).
 * Optional block masks are byte maps { grid, data } with one 0..255 share per
 * block (same convention as downsampleWaterMask in cover_classify.mjs).
 */
export function analyzeIso3dRgb(rgb, {
  waterMask = null,
  builtMask = null,
  grid = null,
  style = null,
  waterBodyBlockShare = ISO3D_GATE_LIMITS.waterBodyBlockShare,
} = {}) {
  const { data, width, height } = rgb;
  const G = grid || builtMask?.grid || waterMask?.grid || COVER_GRID;
  const totalPx = width * height;
  const waterByBlock = new Uint32Array(G * G);
  const pxByBlock = new Uint32Array(G * G);
  // A styled render is measured with its own palette envelope; the natural
  // source tile (style = null) keeps the shared classifier.
  const isWater = style ? (r, g, b) => pixelIsStyleWater(style, r, g, b) : pixelIsIso3dWater;
  let waterPx = 0, forestPx = 0;
  for (let y = 0; y < height; y++) {
    const by = Math.min(G - 1, Math.floor((y * G) / height));
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const bx = Math.min(G - 1, Math.floor((x * G) / width));
      const bi = by * G + bx;
      pxByBlock[bi]++;
      if (isWater(r, g, b)) {
        waterPx++;
        waterByBlock[bi]++;
      } else if (pixelIsForest(r, g, b)) {
        forestPx++;
      }
    }
  }

  const blocks = coverBlocks(rgb, { grid: G });
  const kinds = classifyRenderCover(blocks);
  const structureFlags = new Uint8Array(G * G);
  let structureBlocks = 0;
  for (let i = 0; i < G * G; i++) {
    const o = i * COVER_FLOATS;
    const mr = blocks.data[o], mg = blocks.data[o + 1], mb = blocks.data[o + 2];
    const cv = blocks.data[o + 4];
    // A textured water pattern still reads as water pixel-by-pixel, so a block
    // whose pixels are mostly flat water is never a structure block. Without
    // this, a pure-water flat source tile measured structureFrac 0.73.
    const waterShare = pxByBlock[i] ? waterByBlock[i] / pxByBlock[i] : 0;
    const blockWater = kinds[i] === KIND_WATER || waterShare >= 0.30;
    // Green must dominate blue clearly: a cyberpunk roof block of blue-grey
    // buildings over moss-green ground averages mg-mb of 10-20 and was being
    // discarded as canopy (16310_10919: 160 textured blocks, 71 counted).
    const blockGreen = !blockWater && mg >= mr + 5 && mg >= mb + 12;
    if (!blockWater && !blockGreen && cv >= RENDER_FOREST_CV_MIN) {
      structureFlags[i] = 1;
      structureBlocks++;
    }
  }

  let hallucinatedWaterFrac = null;
  let hallucinatedWaterBlocksFrac = null;
  if (waterMask && waterMask.data && waterMask.grid === G) {
    let outside = 0;
    let outsideBlocks = 0;
    for (let i = 0; i < G * G; i++) {
      if (waterMask.data[i] !== 0) continue;
      outside += waterByBlock[i];
      if (pxByBlock[i] && waterByBlock[i] / pxByBlock[i] >= waterBodyBlockShare) outsideBlocks++;
    }
    hallucinatedWaterFrac = outside / totalPx;
    hallucinatedWaterBlocksFrac = outsideBlocks / (G * G);
  }
  let hallucinatedBuiltFrac = null;
  if (builtMask && builtMask.data && builtMask.grid === G) {
    let outside = 0;
    for (let i = 0; i < G * G; i++) if (builtMask.data[i] === 0 && structureFlags[i]) outside++;
    hallucinatedBuiltFrac = outside / (G * G);
  }

  return {
    blockGrid: G,
    waterFrac: waterPx / totalPx,
    forestFrac: forestPx / totalPx,
    structureFrac: structureBlocks / (G * G),
    hallucinatedWaterFrac,
    hallucinatedWaterBlocksFrac,
    hallucinatedBuiltFrac,
    maskWaterFrac: maskMean(waterMask),
    maskBuiltFrac: maskMean(builtMask),
  };
}

/**
 * Evaluate the Stage 1 3D (2.5D axonometric) gate.
 *
 * renderRgb            styled 2.5D axonometric tile, raw RGB { data, width, height }
 * sourceRgb            optional source tile (fallback for class fractions)
 * sourceWaterFrac      verified water fraction of the source cell (0..1)
 * sourceWaterVerified  true when sourceWaterFrac comes from the verified mask
 * sourceBuiltFrac      building footprint share of the source cell (0..1)
 * waterMask / builtMask  optional block byte maps { grid, data } (0..255); the
 *                        render comparison dilates them by the limit tolerance
 * style                style key: selects the palette water envelope for the
 *                      render (SOURCE is always measured with the shared one)
 * forestFrac           optional source forest share (else measured from sourceRgb/render)
 * limits               overrides for ISO3D_GATE_LIMITS
 */
export function evaluateIso3dGate({
  renderRgb,
  sourceRgb = null,
  sourceWaterFrac = null,
  sourceWaterVerified = false,
  sourceBuiltFrac = null,
  waterMask = null,
  builtMask = null,
  forestFrac = null,
  waterComposite = null,
  style = null,
  grid = null,
  limits = {},
} = {}) {
  const L = { ...ISO3D_GATE_LIMITS, ...limits };
  const failures = [];
  const warnings = [];
  if (!renderRgb || !renderRgb.data) {
    return { ok: false, style, failures: ["S3-missing-render-rgb"], warnings, metrics: null, guard: null };
  }
  const G = grid || builtMask?.grid || waterMask?.grid || COVER_GRID;
  if (style && style in ISO3D_WATER_ENVELOPES && !ISO3D_WATER_ENVELOPES[style]) {
    warnings.push(`S3-water-palette-ambiguous:${style}`);
  }
  const renderWaterMask = waterMask && waterMask.data
    ? dilateBlockMask(waterMask, G, L.waterMaskTolerance)
    : waterMask;
  const renderBuiltMask = builtMask && builtMask.data
    ? dilateBlockMask(builtMask, G, L.builtMaskTolerance)
    : builtMask;
  const render = analyzeIso3dRgb(renderRgb, {
    waterMask: renderWaterMask,
    builtMask: renderBuiltMask,
    grid: G,
    style,
    waterBodyBlockShare: L.waterBodyBlockShare,
  });
  // One-block halo count: rendered structure outside the source built mask
  // dilated by builtHaloTolerance. Enforced as S3-built-halo below.
  let hallucinatedBuiltFracHalo = null;
  if (builtMask && builtMask.data) {
    hallucinatedBuiltFracHalo = analyzeIso3dRgb(renderRgb, {
      waterMask: renderWaterMask,
      builtMask: dilateBlockMask(builtMask, G, L.builtHaloTolerance),
      grid: G,
      style,
      waterBodyBlockShare: L.waterBodyBlockShare,
    }).hallucinatedBuiltFrac;
  }
  const source = sourceRgb ? analyzeIso3dRgb(sourceRgb, { grid: G }) : null;

  let srcWater = sourceWaterFrac;
  if (srcWater === null || srcWater === undefined) srcWater = render.maskWaterFrac;
  if (srcWater === null || srcWater === undefined) srcWater = source ? source.waterFrac : null;
  if (srcWater === null) {
    srcWater = 0;
    warnings.push("S3-source-water-missing-assumed-dry");
  }
  srcWater = Math.max(0, Number(srcWater) || 0);

  let srcBuilt = sourceBuiltFrac;
  if (srcBuilt === null || srcBuilt === undefined) srcBuilt = render.maskBuiltFrac;
  if (srcBuilt !== null && srcBuilt !== undefined) srcBuilt = Math.max(0, Number(srcBuilt) || 0);
  const builtGrowthLimit = srcBuilt === null || srcBuilt === undefined ? null : builtGrowthLimitFor(srcBuilt, L);
  const builtHaloLimit = srcBuilt === null || srcBuilt === undefined ? null : builtHaloLimitFor(srcBuilt, L);
  const forestCover = forestFrac !== null && forestFrac !== undefined
    ? Math.max(0, Number(forestFrac) || 0)
    : (source ? source.forestFrac : render.forestFrac);

  // ---- water ----
  let guard = null;
  const hasSourceWater = srcWater >= COASTAL_PROMPT_MIN_WATER;
  if (hasSourceWater) {
    if (sourceWaterVerified) {
      guard = evaluateCompositeGuard({
        maskWaterFraction: render.waterFrac,
        verifiedWaterFraction: srcWater,
        verified: true,
        limit: L.waterAgreementDelta,
      });
      if (!guard.apply) {
        if (render.waterFrac > srcWater) failures.push(`S3-hallucinated-water:${render.waterFrac.toFixed(3)}>${srcWater.toFixed(3)}`);
        else failures.push(`S3-dropped-water:${render.waterFrac.toFixed(3)}<${srcWater.toFixed(3)}`);
        failures.push(`S3-water-mask-mismatch:${guard.status}:delta=${guard.delta.toFixed(3)}`);
      }
    } else {
      const delta = render.waterFrac - srcWater;
      if (Math.abs(delta) > L.waterAgreementDelta) {
        failures.push(delta > 0
          ? `S3-hallucinated-water:${render.waterFrac.toFixed(3)}>${srcWater.toFixed(3)}`
          : `S3-dropped-water:${render.waterFrac.toFixed(3)}<${srcWater.toFixed(3)}`);
      }
    }
    // Positional water check on whole blocks: a restyle leaves scattered pale
    // edge pixels on roofs and shorelines, but an invented lake is made of
    // clear water blocks outside the (dilated) source footprint.
    if (render.hallucinatedWaterBlocksFrac !== null && render.hallucinatedWaterBlocksFrac > L.maxHallucinatedWaterBlocksFrac) {
      failures.push(`S3-water-outside-mask:${render.hallucinatedWaterBlocksFrac.toFixed(3)}>${L.maxHallucinatedWaterBlocksFrac}`);
    }
  } else {
    const water = render.hallucinatedWaterFrac !== null ? render.hallucinatedWaterFrac : render.waterFrac;
    if (water > L.maxHallucinatedWaterFrac) {
      failures.push(`S3-hallucinated-water:${water.toFixed(3)}>${L.maxHallucinatedWaterFrac}`);
    }
  }

  // ---- built ----
  const noBuiltTruth = (srcBuilt === null || srcBuilt === undefined) && !(builtMask && builtMask.data);
  const minRetention = forestCover >= 0.40
    ? Math.min(L.minBuiltRetentionFrac, style === "rainforest" ? 0.24 : 0.35)
    : (style === "rainforest" && (srcBuilt || 0) >= 0.50
      ? Math.min(L.minBuiltRetentionFrac, 0.30)
      : (forestCover >= 0.25
        ? Math.min(L.minBuiltRetentionFrac, 0.35)
        : (hasSourceWater ? Math.min(L.minBuiltRetentionFrac, 0.40) : L.minBuiltRetentionFrac)));
  if (noBuiltTruth) {
    if (forestCover >= FOREST_MIN_COVER) {
      if (render.structureFrac > L.forestMaxBuiltFrac) {
        failures.push(`S3-forest-built:${render.structureFrac.toFixed(3)}>${L.forestMaxBuiltFrac}`);
      }
    } else {
      failures.push("S3-built-truth-missing");
    }
  } else if (srcBuilt !== null && srcBuilt !== undefined) {
    // Same eligibility as routeIso3dClass: a tile with forest cover but too
    // much source built fabric is a mixed / urban tile, not FOREST, and must
    // not be judged by the forest built cap (29060_12867: forest 0.612, built
    // 0.316 routes LAND yet was capped at 0.28 -> unwinnable 5/5).
    if (forestCover >= FOREST_MIN_COVER && srcBuilt <= FOREST_MAX_SOURCE_BUILT) {
      if (render.structureFrac > L.forestMaxBuiltFrac) {
        failures.push(`S3-forest-built:${render.structureFrac.toFixed(3)}>${L.forestMaxBuiltFrac}`);
      }
    } else if (srcBuilt < L.builtEmptyMaxSourceFrac) {
      if (render.structureFrac > L.maxBuiltOnEmptyLandFrac) {
        failures.push(`S3-hallucinated-built:${render.structureFrac.toFixed(3)}>${L.maxBuiltOnEmptyLandFrac}`);
      }
    } else if (render.structureFrac > builtGrowthLimit) {
      failures.push(`S3-built-growth:${render.structureFrac.toFixed(3)}>${builtGrowthLimit.toFixed(3)}`);
    } else if (render.structureFrac < srcBuilt * minRetention) {
      failures.push(`S3-built-dropped:${render.structureFrac.toFixed(3)}<${(srcBuilt * minRetention).toFixed(3)}`);
    }
  }
  const maxPosHalluc = (hasSourceWater && style === "cyberpunk")
    ? Math.max(L.maxBuiltOnEmptyLandFrac, 0.045)
    : L.maxBuiltOnEmptyLandFrac;
  if (render.hallucinatedBuiltFrac !== null && render.hallucinatedBuiltFrac > maxPosHalluc) {
    failures.push(`S3-hallucinated-built-pos:${render.hallucinatedBuiltFrac.toFixed(3)}>${maxPosHalluc}`);
  }
  // One-block halo check: structures beyond a single facade/shadow block of
  // the source footprint are inventions. The radius-3 check above keeps the
  // dense-tile dilation tolerance; this one catches compounds parked inside
  // that ring on sparse tiles.
  if (hallucinatedBuiltFracHalo !== null && builtHaloLimit !== null
    && hallucinatedBuiltFracHalo > builtHaloLimit) {
    failures.push(`S3-built-halo:${hallucinatedBuiltFracHalo.toFixed(3)}>${builtHaloLimit.toFixed(3)}`);
  }

  // Open-ground hallucination checks for unnatural square cyan lakes (on dry/
  // low-water tiles) and straight 2:1 isometric forest-wall cutouts (on high-
  // forest park tiles).
  let openCyanFrac = null;
  let maxIsoForestRun = null;
  let isoForestRuns = null;
  const RW = renderRgb.width || 0, RH = renderRgb.height || 0;
  if (RW >= 256 && RH >= 256 && G >= 16 && builtMask && builtMask.data) {
    const dilB = dilateBlockMask(builtMask, G, 1);
    const dilW = waterMask && waterMask.data ? dilateBlockMask(waterMask, G, 1) : null;
    if (srcWater < 0.03) {
      let openN = 0, cyanN = 0;
      for (let y = 0; y < RH; y++) {
        const by = Math.min(G - 1, Math.floor((y * G) / RH));
        for (let x = 0; x < RW; x++) {
          const bx = Math.min(G - 1, Math.floor((x * G) / RW));
          const bi = by * G + bx;
          if (dilB.data[bi] || (dilW && dilW.data[bi])) continue;
          const i = (y * RW + x) * 3;
          const R = renderRgb.data[i], Gr = renderRgb.data[i + 1], B = renderRgb.data[i + 2];
          const lum = 0.299 * R + 0.587 * Gr + 0.114 * B;
          openN++;
          if (B > R + 12 && Gr > R + 10 && B >= Gr - 4 && lum > 105) cyanN++;
        }
      }
      if (openN > 0) {
        openCyanFrac = cyanN / openN;
        if (openCyanFrac > 0.12) {
          failures.push(`S3-hallucinated-cyan-lake:${openCyanFrac.toFixed(3)}>0.120`);
        }
      }
    }
    if (forestCover >= 0.40) {
      const margin = Math.max(4, Math.round(Math.min(RW, RH) * 0.047));
      const edge = new Uint8Array(RW * RH);
      for (let y = margin; y < RH - margin; y++) {
        const by = Math.min(G - 1, Math.floor((y * G) / RH));
        for (let x = margin; x < RW - margin; x++) {
          const bx = Math.min(G - 1, Math.floor((x * G) / RW));
          const bi = by * G + bx;
          if (dilB.data[bi] || (dilW && dilW.data[bi])) continue;
          const i = (y * RW + x) * 3, j = (y * RW + x + 1) * 3, k = ((y + 1) * RW + x) * 3;
          const g = Math.max(
            Math.abs(renderRgb.data[i] - renderRgb.data[j]) + Math.abs(renderRgb.data[i + 1] - renderRgb.data[j + 1]) + Math.abs(renderRgb.data[i + 2] - renderRgb.data[j + 2]),
            Math.abs(renderRgb.data[i] - renderRgb.data[k]) + Math.abs(renderRgb.data[i + 1] - renderRgb.data[k + 1]) + Math.abs(renderRgb.data[i + 2] - renderRgb.data[k + 2]),
          );
          if (g >= 48) edge[y * RW + x] = 1;
        }
      }
      let best = 0, count = 0;
      const step = Math.max(1, Math.round(RW / 128));
      const minRun = Math.max(10, Math.round(20 * (RW / 256)));
      for (const [dx, dy] of [[2, 1], [2, -1]]) {
        const nx = -dy, ny = dx;
        for (let y = margin; y < RH - margin; y += step) {
          for (let x = margin; x < RW - margin; x += step) {
            if (!edge[y * RW + x]) continue;
            let len = 0, misses = 0, cx = x, cy = y;
            while (cx >= margin && cx < RW - margin && cy >= margin && cy < RH - margin) {
              const hit = edge[cy * RW + cx] || edge[cy * RW + cx + 1] || edge[(cy + 1) * RW + cx] || edge[(cy - 1) * RW + cx];
              const ax = Math.max(0, Math.min(RW - 1, cx + nx * 2)), ay = Math.max(0, Math.min(RH - 1, cy + ny * 2));
              const bx = Math.max(0, Math.min(RW - 1, cx - nx * 2)), by = Math.max(0, Math.min(RH - 1, cy - ny * 2));
              const bothDense = edge[ay * RW + ax] && edge[by * RW + bx];
              if (hit && !bothDense) { len++; misses = 0; }
              else { misses++; if (misses > 1) break; }
              cx += dx; cy += dy;
            }
            if (len > best) best = len;
            if (len >= minRun) count++;
          }
        }
      }
      maxIsoForestRun = best;
      isoForestRuns = count;
      if (best >= Math.round(75 * (RW / 256)) && count >= 1000) {
        failures.push(`S3-hallucinated-square-forest:run=${best}:count=${count}`);
      }
    }
    // Blurry / pixelated region check (>= 10% of tile blocks outside waterMask):
    // 1. Water-composite safeGround replacement >= 10% (synthetic harmonic fill
    //    over large off-footprint regions lacks real rendered detail).
    if (waterComposite && waterComposite.applied) {
      const wcTotal = (waterComposite.width || 1024) * (waterComposite.height || 1024);
      const safeGroundPx = Math.max(0, (waterComposite.filledPixels || 0) - (waterComposite.hueShiftedPixels || 0));
      const safeGroundFrac = wcTotal > 0 ? safeGroundPx / wcTotal : 0;
      if (safeGroundFrac >= 0.10) {
        failures.push(`S3-blurry-water-fill:${safeGroundFrac.toFixed(3)}>=0.100`);
      }
    }
    // 2. 4x4 box-averaged mid-scale detail check + 16px block-boundary
    //    pixelation check on non-water blocks.
    const bw = Math.max(4, Math.floor(RW / G));
    const bh = Math.max(4, Math.floor(RH / G));
    const box4 = (x0, y0) => {
      let s = 0;
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 4; dx++) {
          const i = ((y0 + dy) * RW + (x0 + dx)) * 3;
          s += 0.299 * renderRgb.data[i] + 0.587 * renderRgb.data[i + 1] + 0.114 * renderRgb.data[i + 2];
        }
      }
      return s / 16;
    };
    let blurryBlocks = 0;
    let pixelatedBlocks = 0;
    for (let by = 0; by < G; by++) {
      for (let bx = 0; bx < G; bx++) {
        const bi = by * G + bx;
        if (dilW && dilW.data[bi]) continue;
        const xStart = bx * bw, yStart = by * bh;
        let sumL = 0, ln = 0;
        for (let dy = 0; dy < bh; dy++) {
          for (let dx = 0; dx < bw; dx++) {
            const i = ((yStart + dy) * RW + (xStart + dx)) * 3;
            sumL += 0.299 * renderRgb.data[i] + 0.587 * renderRgb.data[i + 1] + 0.114 * renderRgb.data[i + 2];
            ln++;
          }
        }
        const thr = Math.max(2.0, (ln > 0 ? sumL / ln : 128) * 0.032);
        let detail = 0, n = 0;
        for (let dy = 0; dy + 7 < bh; dy += 2) {
          for (let dx = 0; dx + 7 < bw; dx += 2) {
            const x0 = xStart + dx, y0 = yStart + dy;
            const gx = Math.abs(box4(x0, y0) - box4(x0 + 4, y0));
            const gy = Math.abs(box4(x0, y0) - box4(x0, y0 + 4));
            if (Math.max(gx, gy) >= thr) detail++;
            n++;
          }
        }
        // Only flag blocks as blurry when the render has < 4% mid-scale detail
        // AND the source tile itself had real detail there (or waterComposite /
        // maskIsolation replaced it), so legitimately smooth sand/meadows in
        // the source satellite are not misclassified as render blur.
        let srcDetail = 0, srcN = 0;
        if (sourceRgb && sourceRgb.data && sourceRgb.width === RW && sourceRgb.height === RH) {
          for (let dy = 0; dy + 7 < bh; dy += 4) {
            for (let dx = 0; dx + 7 < bw; dx += 4) {
              const x0 = xStart + dx, y0 = yStart + dy;
              const si0 = (y0 * RW + x0) * 3, si1 = (y0 * RW + x0 + 4) * 3, si2 = ((y0 + 4) * RW + x0) * 3;
              const sl0 = 0.299 * sourceRgb.data[si0] + 0.587 * sourceRgb.data[si0 + 1] + 0.114 * sourceRgb.data[si0 + 2];
              const sl1 = 0.299 * sourceRgb.data[si1] + 0.587 * sourceRgb.data[si1 + 1] + 0.114 * sourceRgb.data[si1 + 2];
              const sl2 = 0.299 * sourceRgb.data[si2] + 0.587 * sourceRgb.data[si2 + 1] + 0.114 * sourceRgb.data[si2 + 2];
              if (Math.max(Math.abs(sl0 - sl1), Math.abs(sl0 - sl2)) >= 6) srcDetail++;
              srcN++;
            }
          }
        }
        const sourceHadDetail = srcN === 0 || (srcDetail / srcN) >= 0.08;
        const lowDetail = n > 0 && (detail / n) < 0.045 && sourceHadDetail;
        if (lowDetail) blurryBlocks++;
        // Check for sharp block-boundary jump paired with flat interior (mosaic/pixelation)
        if (lowDetail && bx > 0 && by > 0 && xStart + bw < RW && yStart + bh < RH) {
          let seamJumps = 0;
          for (let dy = 0; dy < bh; dy++) {
            const iA = ((yStart + dy) * RW + (xStart - 1)) * 3;
            const iB = ((yStart + dy) * RW + xStart) * 3;
            const lA = 0.299 * renderRgb.data[iA] + 0.587 * renderRgb.data[iA + 1] + 0.114 * renderRgb.data[iA + 2];
            const lB = 0.299 * renderRgb.data[iB] + 0.587 * renderRgb.data[iB + 1] + 0.114 * renderRgb.data[iB + 2];
            if (Math.abs(lA - lB) >= 18) seamJumps++;
          }
          if (seamJumps >= Math.max(4, Math.round(bh * 0.4))) pixelatedBlocks++;
        }
      }
    }
    const blurryFrac = blurryBlocks / (G * G);
    const pixelatedFrac = pixelatedBlocks / (G * G);
    if (sourceRgb && srcBuilt !== null && srcBuilt !== undefined && srcBuilt >= L.builtEmptyMaxSourceFrac) {
      if (blurryFrac >= 0.10) {
        failures.push(`S3-blurry-region:${blurryFrac.toFixed(3)}>=0.100`);
      }
      if (pixelatedFrac >= 0.10) {
        failures.push(`S3-pixelated-region:${pixelatedFrac.toFixed(3)}>=0.100`);
      }
    }
  }

  // Undilated outside-mask structure share. The positional check tolerates a
  // three-block ring around the source footprint, which on a sparse tile
  // covers almost the whole grid; this raw count is recorded next to the
  // size cap so a hallucination blind spot stays visible in every report.
  let hallucinatedBuiltFracRaw = null;
  if (builtMask && builtMask.data) {
    hallucinatedBuiltFracRaw = analyzeIso3dRgb(renderRgb, {
      waterMask: renderWaterMask,
      builtMask,
      grid: G,
      style,
      waterBodyBlockShare: L.waterBodyBlockShare,
    }).hallucinatedBuiltFrac;
  }

  const uniq = [...new Set(failures)];
  return {
    ok: uniq.length === 0,
    style,
    failures: uniq,
    warnings,
    guard,
    metrics: {
      renderWaterFrac: +render.waterFrac.toFixed(4),
      sourceWaterFrac: +srcWater.toFixed(4),
      waterDelta: +(render.waterFrac - srcWater).toFixed(4),
      hallucinatedWaterFrac: render.hallucinatedWaterFrac === null ? null : +render.hallucinatedWaterFrac.toFixed(4),
      hallucinatedWaterBlocksFrac: render.hallucinatedWaterBlocksFrac === null ? null : +render.hallucinatedWaterBlocksFrac.toFixed(4),
      renderStructureFrac: +render.structureFrac.toFixed(4),
      sourceBuiltFrac: srcBuilt === null || srcBuilt === undefined ? null : +srcBuilt.toFixed(4),
      hallucinatedBuiltFrac: render.hallucinatedBuiltFrac === null ? null : +render.hallucinatedBuiltFrac.toFixed(4),
      hallucinatedBuiltFracRaw: hallucinatedBuiltFracRaw === null ? null : +hallucinatedBuiltFracRaw.toFixed(4),
      hallucinatedBuiltFracHalo: hallucinatedBuiltFracHalo === null ? null : +hallucinatedBuiltFracHalo.toFixed(4),
      builtGrowthLimit: builtGrowthLimit === null ? null : +builtGrowthLimit.toFixed(4),
      builtHaloLimit: builtHaloLimit === null ? null : +builtHaloLimit.toFixed(4),
      forestFrac: +forestCover.toFixed(4),
      blockGrid: G,
    },
  };
}

/**
 * Positional block masks from a 2.5D SOURCE tile, same block rule as
 * analyzeIso3dRgb: a block is water when >= 30% of its pixels are flat water;
 * a block is built when it is textured, not water, not green (structure flag).
 * Shared by the batch runner and the re-score script so both build identical
 * masks straight from the saved source tile.
 */
export function buildIso3dSourceMasks(rgb, G = 16) {
  const { data, width, height } = rgb;
  const waterPx = new Uint32Array(G * G);
  const total = new Uint32Array(G * G);
  for (let y = 0; y < height; y++) {
    const by = Math.min(G - 1, Math.floor((y * G) / height));
    for (let x = 0; x < width; x++) {
      const bx = Math.min(G - 1, Math.floor((x * G) / width));
      const bi = by * G + bx;
      const i = (y * width + x) * 3;
      total[bi]++;
      if (pixelIsIso3dWater(data[i], data[i + 1], data[i + 2])) waterPx[bi]++;
    }
  }
  const waterData = new Uint8Array(G * G);
  const builtData = new Uint8Array(G * G);
  for (let i = 0; i < G * G; i++) {
    if (total[i] && waterPx[i] / total[i] >= 0.30) waterData[i] = 255;
  }
  const blocks = coverBlocks(rgb, { grid: G });
  const kinds = classifyRenderCover(blocks);
  for (let i = 0; i < G * G; i++) {
    const o = i * COVER_FLOATS;
    const mr = blocks.data[o], mg = blocks.data[o + 1], mb = blocks.data[o + 2];
    const cv = blocks.data[o + 4];
    const blockWater = kinds[i] === KIND_WATER;
    const blockGreen = !blockWater && mg >= mr + 5 && mg >= mb + 12;
    if (!blockWater && !blockGreen && cv >= RENDER_FOREST_CV_MIN) builtData[i] = 255;
  }
  return {
    waterMask: { grid: G, data: waterData },
    builtMask: { grid: G, data: builtData },
  };
}

// ---------------------------------------------------------------------------
// Cross-style consistency gate (C1)
// ---------------------------------------------------------------------------
//
// The per-cell gate judges one style against the source tile, so a batch can
// pass every cell while the five styles disagree wildly on how many building
// blocks and tree blocks they drew (50-call paid run: structure spread up to
// 0.54, green spread up to 0.85, structure IoU down to 0.23 between styles on
// the same tile). This gate groups the five styled renders of one tile and
// compares their block signatures using the SAME block classification the
// per-cell gate uses (structure = textured, non-water, non-green block; green =
// green-dominant non-water block; water = KIND_WATER or >=30% water pixels),
// so palette differences do not hide geometry drift:
//   - structure / green / (water on water tiles) block-share spread;
//   - mean pairwise IoU of the structure / green block masks;
//   - max pairwise centroid shift of the structure / green block masks;
//   - every style in the expected set present, all runs on the same seed.
// Defaults are calibrated on the 50-call paid run (all 10 tiles fail the
// limits except the calm dry tiles) and on the deterministic renderer (all
// five styles share identical geometry, so they pass with zero spread).
export const ISO3D_CONSISTENCY_LIMITS = Object.freeze({
  maxStructureSpread: 0.08,
  maxGreenSpread: 0.12,
  maxWaterSpread: 0.10,
  minStructureIoU: 0.5,
  minGreenIoU: 0.5,
  minWaterIoU: 0.5,
  maxCentroidShiftBlocks: 3.0,
});

function maskCentroid(mask, G) {
  let sx = 0, sy = 0, n = 0;
  for (let i = 0; i < G * G; i++) {
    if (!mask[i]) continue;
    sx += i % G;
    sy += Math.floor(i / G);
    n++;
  }
  if (!n) return null;
  return { x: +(sx / n).toFixed(3), y: +(sy / n).toFixed(3), n };
}

function maskIoU(a, b) {
  let inter = 0, uni = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] ? 1 : 0, bi = b[i] ? 1 : 0;
    if (ai && bi) inter++;
    if (ai || bi) uni++;
  }
  return uni ? inter / uni : 1;
}

function centroidDistance(a, b, G) {
  if (!a && !b) return 0;
  // One style drew nothing where another drew blocks: treat as the grid width
  // so the identity check can never hide an empty-vs-built divergence.
  if (!a || !b) return G;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Per-block signature of one styled render, using the per-cell gate's exact
 * block classification. Returns byte masks over the 16x16 grid plus block
 * counts, shares and centroids.
 */
export function analyzeIso3dBlockSignature(renderRgb, { style = null, grid = 16 } = {}) {
  if (!renderRgb || !renderRgb.data) throw new Error("iso3d consistency: renderRgb required");
  const { data, width, height } = renderRgb;
  // The batch gate and re-score both measure styled tiles on the 16x16 block
  // grid (GRID = 16), not COVER_GRID = 32; consistency must use the same grid
  // or palette water/green classification shifts at the finer block size.
  const G = grid || 16;
  const pxByBlock = new Uint32Array(G * G);
  const waterByBlock = new Uint32Array(G * G);
  const isWater = style ? (r, g, b) => pixelIsStyleWater(style, r, g, b) : pixelIsIso3dWater;
  for (let y = 0; y < height; y++) {
    const by = Math.min(G - 1, Math.floor((y * G) / height));
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const bx = Math.min(G - 1, Math.floor((x * G) / width));
      const bi = by * G + bx;
      pxByBlock[bi]++;
      if (isWater(data[i], data[i + 1], data[i + 2])) waterByBlock[bi]++;
    }
  }
  const blocks = coverBlocks(renderRgb, { grid: G });
  const structure = new Uint8Array(G * G);
  const green = new Uint8Array(G * G);
  const water = new Uint8Array(G * G);
  let structureBlocks = 0, greenBlocks = 0, waterBlocks = 0;
  for (let i = 0; i < G * G; i++) {
    const o = i * COVER_FLOATS;
    const mr = blocks.data[o], mg = blocks.data[o + 1], mb = blocks.data[o + 2];
    const cv = blocks.data[o + 4];
    const waterShare = pxByBlock[i] ? waterByBlock[i] / pxByBlock[i] : 0;
    // Water uses the calibrated per-style pixel envelope only: the gate's
    // KIND_WATER floor also tags flat blue-gray dry ground (deterministic
    // cyberpunk ground), which is not water on a dry tile. Style water masks
    // are compared only on water tiles anyway.
    const blockWater = waterShare >= 0.30;
    // Green *canopy* requires texture, so flat green pasture / grass ground
    // (deterministic ghibli and rainforest ground locks) does not count as
    // tree cover; green-coloured textured blocks are canopy, all other
    // textured blocks are structure, mirroring the gate's blockGreen rule.
    const greenColor = !blockWater && mg >= mr + 5 && mg >= mb + 12;
    const textured = cv >= RENDER_FOREST_CV_MIN;
    if (blockWater) {
      water[i] = 1;
      waterBlocks++;
    } else if (textured && greenColor) {
      green[i] = 1;
      greenBlocks++;
    } else if (textured && !greenColor) {
      structure[i] = 1;
      structureBlocks++;
    }
  }
  const total = G * G;
  return {
    grid: G,
    style,
    structure,
    green,
    water,
    structureBlocks,
    greenBlocks,
    waterBlocks,
    structureFrac: structureBlocks / total,
    greenFrac: greenBlocks / total,
    waterFrac: waterBlocks / total,
    structureCentroid: maskCentroid(structure, G),
    greenCentroid: maskCentroid(green, G),
    waterCentroid: maskCentroid(water, G),
  };
}

/**
 * Evaluate cross-style consistency for one tile.
 *
 * renders  array of { style, renderRgb, seed? }; the last entry per style wins
 * styles   expected style keys (default: all five ISO3D_STYLES); any missing
 *          style is a C1-missing-style failure
 * hasWater true when the source tile is a coastal / water class; water checks
 *          only run then because dry tiles produce spurious palette water on
 *          some styles (cyberpunk teal roofs)
 * limits   overrides for ISO3D_CONSISTENCY_LIMITS
 */
export function evaluateIso3dConsistency({
  tile = "",
  renders = [],
  styles = ISO3D_STYLES,
  limits = {},
  hasWater = false,
  grid = 16,
} = {}) {
  const L = { ...ISO3D_CONSISTENCY_LIMITS, ...limits };
  const expected = [...(styles || [])];
  const failures = [];
  const byStyle = new Map();
  const seeds = new Set();
  for (const r of renders || []) {
    if (!r || !r.style || !r.renderRgb || !r.renderRgb.data) continue;
    byStyle.set(r.style, r);
    if (r.seed !== undefined && r.seed !== null) seeds.add(r.seed);
  }
  for (const s of expected) if (!byStyle.has(s)) failures.push(`C1-missing-style:${s}`);
  if (seeds.size > 1) failures.push(`C1-seed-mismatch:${[...seeds].sort((a, b) => a - b).join(",")}`);
  const present = [...byStyle.values()];
  const sigs = present.map((r) => ({ style: r.style, ...analyzeIso3dBlockSignature(r.renderRgb, { style: r.style, grid }) }));
  const base = {
    tile,
    skipped: false,
    failures: [],
    metrics: { styles: sigs.map((s) => s.style) },
  };
  if (expected.length < 2 && sigs.length < 2) {
    return { ...base, ok: failures.length === 0, failures: [...new Set(failures)], skipped: failures.length === 0 };
  }
  if (sigs.length < 2) {
    failures.push("C1-insufficient-styles");
    return { ...base, ok: false, failures: [...new Set(failures)] };
  }
  const G = sigs[0].grid;
  const spreadOf = (f) => Math.max(...sigs.map(f)) - Math.min(...sigs.map(f));
  // Worst-pair (minimum) IoU is the limit metric: one diverged style must not
  // be diluted by the other six identical pairs (mean IoU stayed 0.71 when a
  // single style added 24 structure blocks). The mean is still reported.
  const iouStats = (key) => {
    let sum = 0, n = 0, min = 1;
    for (let i = 0; i < sigs.length; i++) {
      for (let j = i + 1; j < sigs.length; j++) {
        const v = maskIoU(sigs[i][key], sigs[j][key]);
        sum += v;
        if (v < min) min = v;
        n++;
      }
    }
    return n ? { mean: sum / n, min } : { mean: 1, min: 1 };
  };
  const maxShift = (centKey) => {
    let m = 0;
    for (let i = 0; i < sigs.length; i++) {
      for (let j = i + 1; j < sigs.length; j++) {
        m = Math.max(m, centroidDistance(sigs[i][centKey], sigs[j][centKey], G));
      }
    }
    return m;
  };
  const structureSpread = spreadOf((s) => s.structureFrac);
  const greenSpread = spreadOf((s) => s.greenFrac);
  const waterSpread = spreadOf((s) => s.waterFrac);
  const structureIoUStats = iouStats("structure");
  const greenIoUStats = iouStats("green");
  const structureIoU = structureIoUStats.min;
  const greenIoU = greenIoUStats.min;
  const structureCentroidShift = maxShift("structureCentroid");
  const greenCentroidShift = maxShift("greenCentroid");
  const waterIoUStats = hasWater ? iouStats("water") : null;
  const waterIoU = waterIoUStats ? waterIoUStats.min : null;
  const waterCentroidShift = hasWater ? maxShift("waterCentroid") : null;

  if (structureSpread > L.maxStructureSpread) {
    failures.push(`C1-structure-spread:${structureSpread.toFixed(3)}>${L.maxStructureSpread}`);
  }
  if (greenSpread > L.maxGreenSpread) {
    failures.push(`C1-green-spread:${greenSpread.toFixed(3)}>${L.maxGreenSpread}`);
  }
  if (structureIoU < L.minStructureIoU) {
    failures.push(`C1-structure-iou:${structureIoU.toFixed(3)}<${L.minStructureIoU}`);
  }
  if (greenIoU < L.minGreenIoU) {
    failures.push(`C1-green-iou:${greenIoU.toFixed(3)}<${L.minGreenIoU}`);
  }
  if (structureCentroidShift > L.maxCentroidShiftBlocks) {
    failures.push(`C1-structure-centroid:${structureCentroidShift.toFixed(2)}>${L.maxCentroidShiftBlocks}`);
  }
  if (greenCentroidShift > L.maxCentroidShiftBlocks) {
    failures.push(`C1-green-centroid:${greenCentroidShift.toFixed(2)}>${L.maxCentroidShiftBlocks}`);
  }
  if (hasWater) {
    if (waterSpread > L.maxWaterSpread) {
      failures.push(`C1-water-spread:${waterSpread.toFixed(3)}>${L.maxWaterSpread}`);
    }
    if (waterIoU < L.minWaterIoU) {
      failures.push(`C1-water-iou:${waterIoU.toFixed(3)}<${L.minWaterIoU}`);
    }
  }
  const perStyle = {};
  for (const s of sigs) {
    perStyle[s.style] = {
      structureBlocks: s.structureBlocks,
      greenBlocks: s.greenBlocks,
      waterBlocks: s.waterBlocks,
      structureFrac: +s.structureFrac.toFixed(4),
      greenFrac: +s.greenFrac.toFixed(4),
      waterFrac: +s.waterFrac.toFixed(4),
      structureCentroid: s.structureCentroid,
      greenCentroid: s.greenCentroid,
    };
  }
  const uniq = [...new Set(failures)];
  return {
    tile,
    ok: uniq.length === 0,
    skipped: false,
    failures: uniq,
    metrics: {
      styles: sigs.map((s) => s.style),
      hasWater: !!hasWater,
      structureSpread: +structureSpread.toFixed(4),
      greenSpread: +greenSpread.toFixed(4),
      waterSpread: +waterSpread.toFixed(4),
      structureIoU: +structureIoU.toFixed(4),
      greenIoU: +greenIoU.toFixed(4),
      waterIoU: waterIoU === null ? null : +waterIoU.toFixed(4),
      structureIoUMean: +structureIoUStats.mean.toFixed(4),
      greenIoUMean: +greenIoUStats.mean.toFixed(4),
      waterIoUMean: waterIoUStats ? +waterIoUStats.mean.toFixed(4) : null,
      structureCentroidShift: +structureCentroidShift.toFixed(2),
      greenCentroidShift: +greenCentroidShift.toFixed(2),
      waterCentroidShift: waterCentroidShift === null ? null : +waterCentroidShift.toFixed(2),
      perStyle,
    },
  };
}

// ---------------------------------------------------------------------------
// Benchmark acceptance gates carried over from the overture20 20x5 run.
// Three gates from the previous benchmark apply unchanged to the current
// pipeline (v11+):
//   1. per-cell gate PASS rate (evaluateIso3dGate) >= 90%;
//   2. OKLab L light-normalize within tolerance rate >= 90% (when enabled);
//   3. cross-style consistency (C1, evaluateIso3dConsistency) tile rate >= 90%.
// evaluateIso3dBenchmarkGates aggregates a finished batch report's results
// (and its consistency block) against those targets; iso3d_batch.mjs stores
// the returned object as report.benchmarkGates and logs iso3d-gates:.
// ---------------------------------------------------------------------------
export const ISO3D_BENCHMARK_GATE_TARGETS = Object.freeze({
  perCellGatePassRate: 0.9,
  lightNormalizeRate: 0.9,
  consistencyTileRate: 0.9,
});

export function evaluateIso3dBenchmarkGates({ results = [], consistency = null, targets = {} } = {}) {
  const T = { ...ISO3D_BENCHMARK_GATE_TARGETS, ...targets };
  const cells = (Array.isArray(results) ? results : []).filter((r) => r && !r.dryRun && r.ok && r.gate);
  const total = cells.length;
  const cellId = (r) => r.tile || `z${r.z}/${r.x}_${r.y}`;
  const gateFailures = cells
    .filter((r) => !(r.gate && r.gate.ok))
    .map((r) => ({
      tile: cellId(r),
      style: r.style || null,
      failures: r.gate && Array.isArray(r.gate.failures) ? [...r.gate.failures] : ["gate-missing"],
    }));
  const gatePassed = total - gateFailures.length;
  const gateRate = total ? gatePassed / total : 0;
  const perCellGate = {
    passed: gatePassed,
    total,
    rate: +gateRate.toFixed(4),
    target: T.perCellGatePassRate,
    ok: total > 0 && gateRate >= T.perCellGatePassRate,
    failures: gateFailures,
  };
  const lightCells = cells.filter((r) => r.lightNormalize && typeof r.lightNormalize.withinTolerance === "boolean");
  const lightApplicable = lightCells.length > 0;
  const lightPassed = lightCells.filter((r) => r.lightNormalize.withinTolerance).length;
  const lightRate = lightApplicable && total ? lightPassed / total : null;
  const lightNormalize = lightApplicable
    ? {
        applicable: true,
        passed: lightPassed,
        total,
        rate: +lightRate.toFixed(4),
        target: T.lightNormalizeRate,
        ok: lightRate >= T.lightNormalizeRate,
        failures: cells
          .filter((r) => !(r.lightNormalize && r.lightNormalize.withinTolerance))
          .map((r) => ({ tile: cellId(r), style: r.style || null })),
      }
    : { applicable: false, passed: 0, total, rate: null, target: T.lightNormalizeRate, ok: true, failures: [] };
  const cs = consistency && consistency.summary ? consistency.summary : null;
  let consistencyGate;
  if (cs && Number(cs.tiles) > 0) {
    const tiles = Number(cs.tiles);
    const passed = Number.isFinite(Number(cs.passed)) ? Number(cs.passed) : tiles;
    const rate = tiles ? passed / tiles : 0;
    consistencyGate = {
      applicable: true,
      tiles,
      passed,
      rate: +rate.toFixed(4),
      target: T.consistencyTileRate,
      ok: rate >= T.consistencyTileRate,
      failures: (Array.isArray(consistency.tiles) ? consistency.tiles : [])
        .filter((t) => t && t.ok === false)
        .map((t) => ({ tile: t.tile || "", failures: Array.isArray(t.failures) ? [...t.failures] : [] })),
    };
  } else {
    consistencyGate = { applicable: false, tiles: 0, passed: 0, rate: null, target: T.consistencyTileRate, ok: true, failures: [] };
  }
  const ok = perCellGate.ok && lightNormalize.ok && consistencyGate.ok;
  return { targets: T, cells: total, perCellGate, lightNormalize, consistency: consistencyGate, ok };
}

