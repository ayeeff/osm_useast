// scripts/lib/water_claim_agreement.mjs
//
// Does the VERIFIED WATER CLAIM agree with what the imagery actually shows?
//
// The verified water fraction is the intersection of the satellite water mask
// with OSM kind=ocean (the permanent water policy). That intersection can be
// wrong for exactly one reason: the satellite mask calls water where the
// imagery shows land. On 12 Dec 2026 that produced two owner-reported Hong
// Kong defects:
//
//   14/13381/7140  claimed 26.0% water over 94% forest. The prompt said
//                  "26.0% of input_image_0 is verified open water", so the
//                  model painted a lake over grassland and built a temple
//                  complex on it.
//   14/13381/7141  claimed 9.7% water over 97% forest, so a clean render was
//                  rejected as a defect.
//
// The source cover map (32x32) and the verified water map (64x64) both travel
// in the preflight artifact, so this measurement needs no new data and no paid
// call: it is decidable BEFORE a single credit is spent.
//
// THE MEASUREMENT: of the blocks the verified water map claims as water, what
// share land on blocks the source cover classifier calls something other than
// water? Measured on the 135-cell Hong Kong set:
//
//   14/13378/7143  1.000   false claim over farmland
//   14/13381/7140  1.000   false claim over grassland
//   14/13381/7141  0.995   false claim over forest
//   14/13380/7141  0.977   false claim
//   14/13391/7147  0.859   false claim
//   14/13379/7142  0.698   false claim
//   14/13388/7142  0.333   the next cell down, and it is a true harbour cell
//
// The limit sits in that gap (GATE_LIMITS.maxWaterClaimOffClass). Genuine
// harbour cells measure 0.006-0.009: there the classifier and the claim agree.
//
// This module MEASURES. It never establishes a water fraction: the permanent
// water policy keeps waterFraction bound to the satellite-mask n OSM-ocean
// intersection. A disagreement here means the CLAIM is untrustworthy, and the
// gate rejects the cell. It never adjusts the fraction, and it never repairs a
// render.

import { KIND_WATER, KIND_WATER_ROUGH, decodeBlockMap } from "./cover_classify.mjs";

// A structure-grid block counts as claimed water when the verified water map
// covers at least this share of it.
export const WATER_CLAIM_BLOCK_MIN = 0.5;

const WATERISH = new Set([KIND_WATER, KIND_WATER_ROUGH]);

function toBytes(map) {
  if (!map) return null;
  if (map instanceof Uint8Array) return map;
  if (typeof map === "string") return decodeBlockMap(map);
  // A block map may arrive already decoded. decodeBlockMap expects base64,
  // so a decoded array must be passed through untouched.
  if (map.kinds) return map.kinds instanceof Uint8Array ? map.kinds : decodeBlockMap(map.kinds);
  if (map.water) return map.water instanceof Uint8Array ? map.water : decodeBlockMap(map.water);
  return null;
}

/**
 * Share of the verified water claim that the imagery does not support.
 *
 * `sourceCover` is { grid, kinds } - the flatness-first source classification.
 * `sourceWater` is { grid, water } - the verified water map. Both are base64
 * block maps in the preflight artifact; decoded arrays are accepted too.
 *
 * offClassShare is null when there is no claim to contradict.
 */
export function computeWaterClaimAgreement({ sourceCover = null, sourceWater = null } = {}) {
  const coverBytes = toBytes(sourceCover);
  const waterBytes = toBytes(sourceWater);
  const coverGrid = Number(sourceCover && sourceCover.grid) || 32;
  const structGrid = Number(sourceWater && sourceWater.grid) || 64;
  const base = {
    claimedBlocks: 0,
    offClassBlocks: 0,
    offClassShare: null,
    coverGrid,
    structGrid,
    measured: false,
  };
  if (!coverBytes || !waterBytes || !coverBytes.length || !waterBytes.length) return base;

  let claimed = 0;
  let off = 0;
  const rows = Math.min(structGrid, Math.floor(waterBytes.length / structGrid));
  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < structGrid; bx++) {
      const i = by * structGrid + bx;
      if (waterBytes[i] / 255 < WATER_CLAIM_BLOCK_MIN) continue;
      const cy = Math.min(coverGrid - 1, Math.floor((by * coverGrid) / structGrid));
      const cx = Math.min(coverGrid - 1, Math.floor((bx * coverGrid) / structGrid));
      const ci = cy * coverGrid + cx;
      if (ci >= coverBytes.length) continue;
      claimed++;
      if (!WATERISH.has(coverBytes[ci])) off++;
    }
  }
  return {
    claimedBlocks: claimed,
    offClassBlocks: off,
    offClassShare: claimed ? off / claimed : null,
    coverGrid,
    structGrid,
    measured: true,
  };
}
