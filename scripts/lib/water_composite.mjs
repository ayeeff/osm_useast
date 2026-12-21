/**
 * scripts/lib/water_composite.mjs
 *
 * Deterministic verified-open-sea composite.
 *
 * A paid image model cannot be trusted to leave verified open water empty: on the
 * 13 Dec 2026 Hong Kong sinosphere set, 36 of 143 cells drew structures on water
 * that the verified mask says is sea, and 24 dropped water the mask says is there.
 * Wording did not fix it - WATER_ONLY prompts still carried 10 of those cells.
 *
 * This module removes that failure class by construction instead of by prompt: it
 * rebuilds the verified mask as satellite water mask INTERSECTED with OSM
 * `kind=ocean`, and paints only those pixels with the global-coordinate water
 * field from water_mask.mjs. Model art survives on land. Invented land on verified
 * open water cannot survive, because those pixels are overwritten.
 *
 * Measured 13 Dec 2026 on the 41 cells that this pass was proven against:
 *   G11 built-on-water 27 -> 0, G11 legacy 15 -> 0, G9 coastal 5 -> 0,
 *   G12 dropped water 24 -> 5, water screen 15 -> 4, 0 cells worse,
 *   G1 median +0.229, no cell pushed below the G1 limit. 0 paid calls.
 *
 * Fail closed. The mask this pass paints with must agree with the water fraction
 * the preflight stage verified. A disagreement means one of the two is wrong, so
 * the cell is NOT painted and the caller must withhold it. Reservoir, canal and
 * inland water are never painted: the mask is ocean-only by construction (§2).
 */

import sharp from "sharp";
import { buildZ14WaterMask, applyWaterMaskToTile } from "./water_mask.mjs";
import {
  applyFieldRgb,
  buildFieldMask,
  measureFieldPixels,
  fieldTarget,
  pixelIsStylizedWater,
} from "./post_render.mjs";

/** Re-derived mask may differ from the verified preflight fraction by at most this. */
export const WATER_COMPOSITE_MASK_DELTA = 0.06;

/** The verified mask is built at z14, matching the preflight and the satellite band. */
export const WATER_COMPOSITE_ZOOM = 14;

/** Everything except `composited` is a refusal; only `mask-mismatch` is a hard failure. */
export const COMPOSITE_STATUSES = Object.freeze({
  COMPOSITED: "composited",
  NOT_VERIFIED: "water-not-verified",
  NO_VERIFIED_WATER: "no-verified-water",
  SOURCES_UNAVAILABLE: "sources-unavailable",
  NO_SATELLITE_MASK: "no-satellite-mask-tile",
  MASK_EMPTY: "mask-empty",
  MASK_MISMATCH: "mask-mismatch",
  MASK_BUILD_FAILED: "mask-build-failed",
});

/**
 * Pure guard so the refusal logic is testable without sharp or PMTiles.
 * `apply` is true only when a verified claim, a non-empty mask, and agreement.
 */
export function evaluateCompositeGuard({
  maskWaterFraction = 0,
  verifiedWaterFraction = 0,
  verified = false,
  limit = WATER_COMPOSITE_MASK_DELTA,
} = {}) {
  const mask = Number(maskWaterFraction) || 0;
  const verifiedFrac = Number(verifiedWaterFraction) || 0;
  const delta = Math.abs(mask - verifiedFrac);
  if (!verified) return { apply: false, status: COMPOSITE_STATUSES.NOT_VERIFIED, delta };
  if (verifiedFrac <= 0) return { apply: false, status: COMPOSITE_STATUSES.NO_VERIFIED_WATER, delta };
  if (mask <= 0) return { apply: false, status: COMPOSITE_STATUSES.MASK_EMPTY, delta };
  if (delta > limit) return { apply: false, status: COMPOSITE_STATUSES.MASK_MISMATCH, delta };
  return { apply: true, status: COMPOSITE_STATUSES.COMPOSITED, delta };
}

/**
 * Satellite water mask tile for one cell, as a 0/1 byte map at `size`.
 * Nearest-neighbour upscale: the mask must keep its own edges, not gain
 * interpolated ones that would soften the coastline into invented water.
 * Returns null when the archive has no tile for the cell - absence fails closed.
 */
export async function loadSatelliteMaskAt(satelliteWaterMaskPm, x, y, size, zoom = WATER_COMPOSITE_ZOOM) {
  if (!satelliteWaterMaskPm) return null;
  let tile = null;
  try {
    tile = await satelliteWaterMaskPm.getZxy(zoom, x, y);
  } catch {
    return null;
  }
  if (!tile || !tile.data) return null;
  const { data } = await sharp(Buffer.from(tile.data))
    .resize(size, size, { fit: "fill", kernel: "nearest" })
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const out = new Uint8Array(size * size);
  for (let i = 0; i < out.length; i++) out[i] = data[i] >= 128 ? 1 : 0;
  return out;
}

/**
 * Composite verified open sea over a rendered tile.
 *
 * @returns {{ apply: boolean, status: string, buf: Buffer, maskWaterFraction: number,
 *             verifiedWaterFraction: number, delta: number, hasBridgesOverWater: boolean }}
 */
export async function compositeVerifiedOpenSea({
  renderBuf,
  x,
  y,
  styleKey,
  size = 1024,
  vectorPm = null,
  satelliteWaterMaskPm = null,
  verifiedWaterFraction = 0,
  verified = false,
  limit = WATER_COMPOSITE_MASK_DELTA,
  waterTarget = null,
} = {}) {
  const base = {
    apply: false,
    status: COMPOSITE_STATUSES.SOURCES_UNAVAILABLE,
    buf: renderBuf,
    maskWaterFraction: 0,
    verifiedWaterFraction: Number(verifiedWaterFraction) || 0,
    delta: 0,
    hasBridgesOverWater: false,
  };
  if (!verified) return { ...base, status: COMPOSITE_STATUSES.NOT_VERIFIED };
  if ((Number(verifiedWaterFraction) || 0) <= 0) return { ...base, status: COMPOSITE_STATUSES.NO_VERIFIED_WATER };
  if (!vectorPm || !satelliteWaterMaskPm) return base;

  const satMask = await loadSatelliteMaskAt(satelliteWaterMaskPm, x, y, size);
  if (!satMask) return { ...base, status: COMPOSITE_STATUSES.NO_SATELLITE_MASK };

  let built = null;
  try {
    // oceanOnly=true is not optional: this is the line that keeps reservoirs,
    // canals and in-metro waterways out of the paint (the permanent water policy).
    built = await buildZ14WaterMask(vectorPm, x, y, size, true, satMask);
  } catch {
    return { ...base, status: COMPOSITE_STATUSES.MASK_BUILD_FAILED };
  }
  if (!built) return { ...base, status: COMPOSITE_STATUSES.MASK_BUILD_FAILED };

  const guard = evaluateCompositeGuard({
    maskWaterFraction: built.waterFraction,
    verifiedWaterFraction,
    verified: true,
    limit,
  });
  const out = {
    ...base,
    apply: guard.apply,
    status: guard.status,
    maskWaterFraction: built.waterFraction,
    delta: guard.delta,
    hasBridgesOverWater: !!built.hasBridgesOverWater,
  };
  if (!guard.apply) return out;

  const paintedMask = new Uint8Array(size * size);
  for (let i = 0; i < paintedMask.length; i++) paintedMask[i] = built.mask[i] >= 128 ? 1 : 0;

  // Palette match (AGENTS section 18 rule 4, and section 20 rule 6). The designed
  // water palettes are darker and greener than the water a paid model actually
  // produces for this style: measured 13 Dec 2026, painted sinosphere water read
  // lum 85-90 against 152-157 for the FLUX water it replaced. Left alone, that
  // darkening flips boundary blocks to "forest" in the render classifier, which
  // turned G12 into a false "dropped water" failure on 9 cells that had passed
  // before the composite.
  //
  // The target is always MEASURED, never invented. A caller with a whole render
  // set should pass the set-wide target (the mosaic mean of the tiles it does not
  // paint), so every painted tile lands on one colour. With no caller target, the
  // default is the tile's OWN surviving water - the model art outside the painted
  // mask - which is leakage-free (it is this tile, this model, this style) and
  // still keeps hue continuity inside the cell. A pure-sea tile has no surviving
  // water, so it keeps the style palette; it has no neighbouring art to clash
  // with inside its own frame.
  let target = waterTarget;
  let targetSource = waterTarget ? "caller" : "none";
  if (!target) {
    const { data, info } = await sharp(renderBuf)
      .resize(size, size, { fit: "fill" })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels === 3) {
      const surviveMask = new Uint8Array(size * size);
      for (let p = 0; p < surviveMask.length; p++) {
        if (paintedMask[p]) continue;
        const o = p * 3;
        if (pixelIsStylizedWater(data[o], data[o + 1], data[o + 2])) surviveMask[p] = 1;
      }
      const own = measureFieldPixels(data, "water", surviveMask);
      if (
        own.pixels >= 2500 &&
        own.meanRgb &&
        pixelIsStylizedWater(own.meanRgb[0], own.meanRgb[1], own.meanRgb[2])
      ) {
        target = fieldTarget([own]);
        targetSource = "own-surviving-water";
      }
    }
  }

  let composited = await applyWaterMaskToTile(renderBuf, built.mask, x, y, styleKey, size);

  let repainted = false;
  let fieldApplied = null;
  if (target) {
    const { data, info } = await sharp(composited)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    // maxGain 1: land the mean colour on the measured water, but never ADD local
    // contrast. Two measured reasons. (1) Section 2 wants calm empty water, not
    // re-detailed water. (2) `_sp_water_screen` / G14 compare the render's edge
    // density with the satellite's, so amplifying the painted swells reads as
    // invented structure: measured 13 Dec 2026, contrast-matching the painted
    // water lifted screen failures from 5 to 18 cells. Flat-but-correctly-coloured
    // water satisfies the classifier and the screen at once.
    fieldApplied = applyFieldRgb(
      { data, width: info.width, height: info.height },
      "water",
      target,
      { mask: paintedMask, maxGain: 1 },
    );
    repainted = fieldApplied.touched > 0;
    composited = await sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
      .jpeg({ quality: 92 })
      .toBuffer();
  }

  return { ...out, buf: composited, repainted, targetSource, waterTarget: target, fieldApplied };
}
