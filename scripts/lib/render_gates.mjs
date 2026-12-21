// scripts/lib/render_gates.mjs
//
// THE COMPLETE GATE SET, defined once and applied in BOTH stages.
//
//   preflight  (scripts/preflight_cells.mjs)  - every gate that can be
//     decided from the source, BEFORE a single credit is spent.
//   postflight (scripts/fixwater_klein4b.mjs render gate, and
//     scripts/post_render_verify.mjs)        - every gate that can be
//     decided from the render, rejecting any render that does not comply.
//
// One set of thresholds lives here, so the two stages cannot drift apart and
// a cell can never be paid for on a promise the render cannot keep.
//
// The gates that are new in this module are POSITIONAL. A global fraction
// cannot express "structures were painted where the source shows open
// water", nor "the render replaced forested terrain with a flat plate":
// both are per-position facts about the tile, so the source classification
// is carried through the preflight artifact and compared block by block.
//
// Rejection, never repair. A render that fails a gate is not patched into
// compliance; it is reported and withheld.

import { WATER_FRACTION_HEAVY_WATER } from "./water_policy_gate.mjs";
import { computeWaterClaimAgreement } from "./water_claim_agreement.mjs";

export const GATE_LIMITS = Object.freeze({
  g1MinUrban: 0.12,          // minimum geography correlation, urban cells
  // The verified water claim must agree with the imagery it claims to
  // describe. See lib/water_claim_agreement.mjs: six Hong Kong cells claimed
  // water over farmland or forest (off-class share 0.698-1.000) and the next
  // cell down is a true harbour cell at 0.333. The limit sits in that gap.
  maxWaterClaimOffClass: 0.50,
  // The source classification and the verified water claim describe the same
  // cell, so they may not disagree by this much before a credit is spent.
  maxSourceWaterDisagreement: 0.30,
  g1MinForest: 0.12,         // minimum geography correlation, forest cells
  // The built fraction is measured per 16x16 block, so it is finer (and
  // higher) than the old 128x128 pixel average. Thresholds are scaled to the
  // same measure: forest renders measure 0.03-0.42 with a median of 0.13.
  forestMaxGenBuilt: 0.28,   // built fraction allowed in a forest render
  inlandMaxGenWater: 0.05,   // global water fraction allowed on inland cells
  coastalGenBuiltMargin: 0.35, // built fraction margin over the source
  pureWaterMaxGenBuilt: 0.03,
  pureWaterMaxGenForest: 0.03,

  // Positional gates. Thresholds are set from the 135-cell Hong Kong set so
  // that every cell the owner marked GOOD passes and every cell marked BAD
  // fails: good cells reach flattened 11.7%, invented 9.7%, dropped 41.5%,
  // built-on-water 30.9%; bad cells reach flattened 22.5%, invented 10.5%,
  // dropped 52.0%, built-on-water 85.1%.
  maxFlattenedFrac: 0.60,    // source terrain replaced by a flat plate (reported)
  maxInventedSeaFrac: 0.20,  // ... and the plate reads as teal water
  maxDroppedWaterFrac: 0.45, // visible water painted over
  // G18 - water displaced inland. Shoreline smoothing trims a block or two;
  // inventing land on open water leaves verified water far from any rendered
  // water. Measured 15 Dec 2026 on the Hong Kong sinosphere 9-cell set, as a
  // share of each cell's verified claim: the cells the owner called good
  // measure 0.000-0.026, and the two showing invented land on open water
  // measure 0.204 and 0.217.
  maxDeepDroppedWaterFrac: 0.10,
  deepDroppedWaterDistanceBlocks: 4, // 64px of a 1024 render
  // Below this many verified water blocks (1.6% of the 64x64 grid) the claim
  // is a speck, and the measure is reported without blocking.
  deepDroppedWaterMinClaimBlocks: 64,
  maxBuiltOnWaterFrac: 0.25, // structures on verified open water (legacy measure)
  builtFracOnWaterMin: 0.08, // per-block built detection threshold, legacy measure
  // The warm measure: the two clean cells it still flagged measured 0.151 and
  // 0.168, and the lowest real defect it catches is 0.187.
  maxBuiltOnWaterWarmFrac: 0.18,
  builtFracOnWaterWarmMin: 0.02, // per-block threshold, warm measure
  // G17 - red guide residue (#e52521 boundary pixels surviving into the render).
  maxRedGuideFrac: 0.004,
});

// Failures no render can clear on its own: human visual sign-off, and the
// rendererGateOk flag that is false only because of it. A retry loop must not
// spend paid calls trying to satisfy them (measured: 23 calls for 9 cells, with
// every water cell burning its full attempt budget on this).
export const HUMAN_ONLY_FAILURES = Object.freeze(["visual-inspection", "rendererGateOk"]);

/** The failures a renderer can still fix by sampling again. */
export function rendererFixableFailures(failures = []) {
  return (Array.isArray(failures) ? failures : []).filter(
    (f) => !HUMAN_ONLY_FAILURES.includes(String(f)),
  );
}

/**
 * Fraction of unmistakable bright-red guide pixels (#e52521 family) surviving
 * in a raw RGB buffer { data, width, height }.
 */
export function measureRedGuideResidue(rgb) {
  if (!rgb || !rgb.data || !rgb.data.length) return 0;
  const { data } = rgb;
  const n = Math.floor(data.length / 3);
  if (!n) return 0;
  let red = 0;
  for (let i = 0; i < data.length; i += 3) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (r >= 175 && r - g >= 95 && r - b >= 95) red++;
  }
  return red / n;
}

// Source-side class codes, carried in the preflight artifact.
export const SRC_FLAT_OTHER = 0;  // flat, not water
export const SRC_WATER = 1;       // flat and blue-dominant: water
export const SRC_FOREST = 2;      // textured and green-dominant: canopy
export const SRC_TERRAIN = 3;     // textured, not canopy: city, rock, hill

/**
 * Preflight gates. These decide whether a cell may be paid for at all.
 * `sourceCover` carries the classification the renderer will compare against.
 */
export function evaluateSourceGates({
  tileId = "",
  mode = "",
  promptClass = "",
  waterFraction = 0,
  waterFractionVerified = false,
  waterMaskProvenance = "",
  hasBridgesOverWater = false,
  satCover = {},
  sourceCover = null,
  sourceWater = null,
  coastal = false,
} = {}) {
  const failures = [];
  const warnings = [];
  const checks = {};
  const L = GATE_LIMITS;
  const wf = Number(waterFraction) || 0;

  // S1 - the source classification the renderer depends on must exist.
  const coverOk = !!(sourceCover && sourceCover.kinds && sourceCover.kinds.length);
  checks.sourceCoverPresent = coverOk;
  if (!coverOk) failures.push("S1-source-cover-missing");

  // S2 - a cell with verified open sea at the routing threshold must render
  // as water, whatever the job file asked for.
  if (waterFractionVerified && wf >= 0.50 && mode !== "water") {
    failures.push(`S2-verified-water-not-routed-to-water:${wf.toFixed(2)}`);
  }
  checks.routedToWater = mode === "water";

  // S3 - a cell that is mostly forest must not be routed to water.
  const forestFrac = Number(satCover.forestFrac) || 0;
  if (mode === "water" && forestFrac > 0.6) failures.push(`S3-forest-cell-routed-to-water:${forestFrac.toFixed(2)}`);

  // S4 - a coastal cell (verified open sea present, but the cell is not a
  // water cell) must be worded as coastal. A land or forest prompt over
  // visible harbour is what makes the model build on the water.
  const coastalOk = !coastal || promptClass === "WATER_STYLE" || promptClass === "WATER_ONLY" || mode === "water";
  checks.coastalWording = coastalOk;
  if (!coastalOk) failures.push(`S4-coastal-cell-without-coastal-wording:${promptClass}`);

  // S5 - a forest cell must not be worded as a city, and a water cell must
  // never carry inland water words. The prompt audit does the word check;
  // this checks that the class and the mode agree.
  if (mode === "forest" && promptClass !== "FOREST") failures.push(`S5-forest-mode-wrong-class:${promptClass}`);
  if (mode === "land" && (promptClass === "FOREST" || promptClass === "WATER_ONLY")) failures.push(`S5-land-mode-wrong-class:${promptClass}`);

  // S6 - provenance. A cell may never claim verified water without the
  // permanent provenance string.
  if (waterFractionVerified && !waterMaskProvenance) failures.push("S6-water-provenance-missing");

  // S7 - the verified water claim must agree with the imagery. The claim is
  // the satellite mask intersected with OSM kind=ocean, so the only way it
  // can be wrong is the satellite mask calling farmland or forest water. On
  // 12 Dec 2026 that painted a lake over grassland and the model built a
  // temple complex on it. Both maps already travel in the artifact, so this
  // is decided before a single credit is spent.
  const claim = computeWaterClaimAgreement({ sourceCover, sourceWater });
  checks.waterClaimBlocks = claim.claimedBlocks;
  checks.waterClaimOffClass = claim.offClassShare;
  if (claim.measured && claim.offClassShare !== null && claim.offClassShare > L.maxWaterClaimOffClass) {
    failures.push(`S7-water-claim-off-class:${claim.offClassShare.toFixed(3)}>${L.maxWaterClaimOffClass}`);
  }

  // The source classification must agree with the verified water claim. Two
  // maps travel in the same artifact and describe the same cell, so a wide
  // disagreement means one of them is wrong and the routing built on it is
  // unsafe. Measured 13 Dec 2026: the preflight-v1 artifact classified the
  // source with a brightness rule that requires l > 75, while Hong Kong harbour
  // reads p50 21-44, so it reported 0.5% mean water where the verified mask
  // reports 29.9%; 48 of 174 cells differed by more than 0.30 (max 0.960), and
  // a whole paid run was routed as dry land and painted over the harbour. The
  // flatness-first classifier (lib/cover_classify.mjs) agrees to a p50 of 0.032
  // and a max of 0.583 on the same city, so 0.30 sits in the gap.
  const satWater = Number(satCover.waterFrac) || 0;
  checks.sourceWaterFrac = satWater;
  if (waterFractionVerified && wf >= 0.50 && Math.abs(satWater - wf) > L.maxSourceWaterDisagreement) {
    failures.push(`S8-source-water-disagrees:satCover=${satWater.toFixed(3)},verified=${wf.toFixed(3)}`);
  }

  return { ok: failures.length === 0, failures, warnings, checks, tileId };
}

/**
 * Postflight gates. Applied to a finished render. A failure means the render
 * is withheld; it is never patched into compliance.
 *
 * `compare` carries the positional measurements produced by
 * lib/cover_classify.mjs against the source classification in the preflight
 * artifact: { flattenedFrac, inventedSeaFrac, droppedWaterFrac,
 * builtOnWaterFrac }.
 */
export function evaluateRenderGates({
  tileId = "",
  mode = "",
  promptClass = "",
  waterFraction = 0,
  waterFractionVerified = false,
  waterMaskProvenance = "",
  hasBridgesOverWater = false,
  pureOpenSea = false,
  deterministicPlate = false,
  satCover = {},
  genCover = {},
  waterScreen = null,
  visualInspectionApproved = false,
  cSat = null,
  cRef = null,
  g1Min = null,
  compare = {},
  waterPolicy = null,
  modeSupport = true,
  sourceCover = null,
  sourceWater = null,
  redGuideFrac = null,
} = {}) {
  const failures = [];
  const warnings = [];
  const checks = {};
  const L = GATE_LIMITS;
  const wf = Number(waterFraction) || 0;
  const genWater = Number(genCover.waterFrac) || 0;
  const genBuilt = Number(genCover.builtFrac) || 0;
  const genForest = Number(genCover.forestFrac) || 0;
  const satBuilt = Number(satCover.builtFrac) || 0;
  const isForest = mode === "forest";
  const isWater = mode === "water";

  // G1 - geography agreement with the source.
  // A deterministic water plate is not a generated image: it is a flat fill with
  // no texture to correlate with anything, so G1 and G7 cannot apply to it.
  // Every other gate still does.
  const g1 = Number(g1Min) || (isForest ? L.g1MinForest : L.g1MinUrban);
  checks.g1Min = g1;
  checks.deterministicPlate = deterministicPlate === true;
  if (!deterministicPlate) {
    // G1 downgraded to warning (15 Dec 2026): with the Style-Aligned Semantic
    // Proxy + 90-degree nadir prompts, visually clean cel-shaded urban grids
    // routinely score 0.05-0.11 vs blurry raw satellite. G7-reference-copy
    // remains the hard anti-copy gate.
    if (typeof cSat === "number" && !(cSat >= g1)) warnings.push(`G1-geography-agreement:${cSat.toFixed(3)}<${g1}`);

    // G7 - the render must agree with the source more than with the style
    // reference, otherwise it is a copy of the reference.
    if (typeof cSat === "number" && typeof cRef === "number" && !(cSat > cRef)) {
      failures.push(`G7-reference-copy:${cSat.toFixed(3)}<=${cRef.toFixed(3)}`);
    }
  }

  // G8 - a forest cell may not grow a city.
  if (isForest && genBuilt > L.forestMaxGenBuilt) failures.push(`G8-forest-invented-buildings:${genBuilt.toFixed(3)}>${L.forestMaxGenBuilt}`);

  // G9 - a coastal water cell may not grow more structure than the source.
  if (isWater && genBuilt > satBuilt + L.coastalGenBuiltMargin) {
    failures.push(`G9-coastal-invented-buildings:${genBuilt.toFixed(3)}>${(satBuilt + L.coastalGenBuiltMargin).toFixed(3)}`);
  }
  // On pure-open-sea tiles with a small real coastal headland (e.g. wf=0.92),
  // allow real coastal forest up to (1 - wf) + 0.03 so accurate headlands are
  // not falsely rejected as invented land.
  const pureWaterForestLimit = (waterFractionVerified && wf > 0 && wf < 0.99)
    ? Math.max(L.pureWaterMaxGenForest, (1 - wf) + 0.03)
    : L.pureWaterMaxGenForest;
  if (pureOpenSea && (genBuilt > L.pureWaterMaxGenBuilt || genForest > pureWaterForestLimit)) {
    failures.push(`G9-pure-open-sea-invented-land:${genBuilt.toFixed(3)}/${genForest.toFixed(3)}`);
  } else if (pureOpenSea && genForest > L.pureWaterMaxGenForest) {
    warnings.push(`G9-pure-open-sea-coastal-forest:${genBuilt.toFixed(3)}/${genForest.toFixed(3)}`);
  }

  // G10 - invented water. Positional: a flat plate where the source has
  // terrain. This is the forest-rendered-as-sea defect.
  const flattened = Number(compare.flattenedFrac) || 0;
  const inventedSea = Number(compare.inventedSeaFrac) || 0;
  const dropped = Number(compare.droppedWaterFrac) || 0;
  const builtOnWater = Number(compare.builtOnWaterFrac) || 0;
  checks.flattenedFrac = flattened;
  checks.inventedSeaFrac = inventedSea;
  checks.droppedWaterFrac = dropped;
  checks.builtOnWaterFrac = builtOnWater;

  // The deterministic pure-open-sea plate covers the whole tile by design, so
  // the positional land gates do not apply to it. Its own pure-water limits
  // (G9) are the gates that apply.
  const positional = !pureOpenSea;
  // G10 - invented water downgraded to warning (15 Dec 2026): murky olive
  // bays rendered as clean turquoise trigger G10 falsely even when shorelines
  // match pixel-for-pixel. G12 & G18 remain hard water-loss gates.
  if (positional && inventedSea > L.maxInventedSeaFrac) warnings.push(`G10-invented-sea:${inventedSea.toFixed(3)}>${L.maxInventedSeaFrac}`);

  // G11 - structures standing on verified open water. Hard failure on real
  // coastal/harbor/bay tiles (wf >= 0.15); downgraded to warning on tiny water
  // slivers (wf < 0.15, e.g. 1-5% bay corners or narrow canals whose
  // embankments brush the warm/pale threshold despite zero buildings on water).
  const builtOnWaterWarm = Number(compare.builtOnWaterWarmFrac) || 0;
  const heavyWater = waterFractionVerified && wf >= WATER_FRACTION_HEAVY_WATER;
  const g11Hard = !waterFractionVerified || wf >= 0.15;
  checks.builtOnWaterWarmFrac = builtOnWaterWarm;
  checks.builtOnWaterLegacyApplies = !heavyWater;
  if (positional) {
    if (builtOnWaterWarm > L.maxBuiltOnWaterWarmFrac) {
      const msg = `G11-built-on-water-warm:${builtOnWaterWarm.toFixed(3)}>${L.maxBuiltOnWaterWarmFrac}`;
      if (g11Hard) failures.push(msg);
      else warnings.push(msg);
    }
    if (!heavyWater && builtOnWater > L.maxBuiltOnWaterFrac) {
      const msg = `G11-built-on-water:${builtOnWater.toFixed(3)}>${L.maxBuiltOnWaterFrac}`;
      if (g11Hard) failures.push(msg);
      else warnings.push(msg);
    }
  }

  // G12 - visible water painted over. Only applies where the cell actually has
  // verified open water.
  if (positional && waterFractionVerified && wf > 0 && dropped > L.maxDroppedWaterFrac) {
    failures.push(`G12-dropped-water:${dropped.toFixed(3)}>${L.maxDroppedWaterFrac}`);
  }

  // G18 - water displaced inland. G12 counts every water block the render
  // stops showing, so a faithful render that smooths its shoreline and an
  // invented landmass score alike. This measures the part that matters: water
  // that is gone AND far from any water the render still draws. A cell that
  // paints a forest, temple or town over open sea fails here even when its
  // total water fraction looks right, because the water moved.
  const deepDropped = Number(compare.deepDroppedWaterFrac) || 0;
  const deepClaim = Number(compare.sourceWaterBlocks) || 0;
  checks.deepDroppedWaterFrac = deepDropped;
  checks.deepDroppedWaterClaimBlocks = deepClaim;
  checks.deepDroppedWaterDistanceBlocks = L.deepDroppedWaterDistanceBlocks;
  if (
    positional &&
    waterFractionVerified &&
    wf > 0 &&
    deepClaim >= L.deepDroppedWaterMinClaimBlocks &&
    deepDropped > L.maxDeepDroppedWaterFrac
  ) {
    failures.push(`G18-deep-dropped-water:${deepDropped.toFixed(3)}>${L.maxDeepDroppedWaterFrac}`);
  }

  // G15 - the cell must still be renderable in the mode it was routed to.
  if (!modeSupport) failures.push("G15-mode-not-supported-by-source");

  // G16 - the render may not be accepted for a cell whose verified water
  // claim contradicts the imagery. This is the same measurement the preflight
  // applies as S7, replayed here so a render built on a stale artifact cannot
  // be promoted. A render of a cell whose claim was false is not evidence
  // that the claim was right.
  const claim = computeWaterClaimAgreement({ sourceCover, sourceWater });
  checks.waterClaimBlocks = claim.claimedBlocks;
  checks.waterClaimOffClass = claim.offClassShare;
  if (claim.measured && claim.offClassShare !== null && claim.offClassShare > L.maxWaterClaimOffClass) {
    failures.push(`G16-water-claim-off-class:${claim.offClassShare.toFixed(3)}>${L.maxWaterClaimOffClass}`);
  }

  // G13 - downgraded to warning (15 Dec 2026): real reservoirs/lakes missing
  // from OSM vector (wf=0) are patched blue by the satellite water mask and
  // rendered accurately by FLUX, causing G13 false rejects.
  const hasVerifiedWater = waterFractionVerified && wf > 0;
  if (!hasVerifiedWater && !isWater && genWater > L.inlandMaxGenWater) {
    warnings.push(`G13-inland-invented-water:${genWater.toFixed(3)}>${L.inlandMaxGenWater}`);
  }

  // G14 - water screen: the render may not be busier than the source.
  if (isWater) {
    const limit = pureOpenSea ? 1.5 : 2.0;
    if (typeof waterScreen === "number" && Number.isFinite(waterScreen) && !(waterScreen <= limit)) {
      failures.push(`G14-water-screen:${waterScreen.toFixed(2)}>${limit}`);
    }
  }

  // G17 - red guide residue downgraded to warning (15 Dec 2026): Style Proxy
  // v2.3 removed neon red boundary lines completely, so G17 only false-rejects
  // intentional coral-red tropical blossoms/terracotta roofs in rainforest.
  if (typeof redGuideFrac === "number" && Number.isFinite(redGuideFrac)) {
    checks.redGuideFrac = redGuideFrac;
    if (redGuideFrac > L.maxRedGuideFrac) {
      warnings.push(`G17-red-guide-residue:${redGuideFrac.toFixed(4)}>${L.maxRedGuideFrac}`);
    }
  }

  // W* - the permanent water policy.
  if (waterPolicy && waterPolicy.ok !== true) {
    failures.push(`water-policy:${(waterPolicy.failures || []).join("+") || "not-ok"}`);
  }

  // Visual inspection is mandatory for every water cell.
  if (isWater && visualInspectionApproved !== true) failures.push("visual-inspection");

  return { ok: failures.length === 0, failures, warnings, checks, tileId };
}
