// Preflight policy for the FLUX.2 Klein 4B generation workflow.
//
// Every defect class measured in artwork v1-v5 was, in that history, repaired
// *after* the paid render by compositing or re-rendering. This module moves the
// same rules in front of the paid call, so a cell that would produce one of
// those defects is rejected before any credit is spent.
//
// The five classes and the rule ids that block them:
//
//   ocean        W1 verified-water-fraction, W2 open-sea-only, W3 no-kind-ocean-shortcut
//   water        W4 routing-thresholds, W5 water-free-land-prompt, W6 heavy-water-prompt
//   defect       G0 ground-truth-present, G1 geography-lock, C1 conditioning-order
//   fog-borders  F1 ref-aspect-not-1x1, F2 full-bleed-clause, F3 no-third-picture
//   pasted-block F4 ref-not-self, F5 ref-not-defect, F6 ref-not-global-style-sheet
//
// A gate may be reported as a warning only where the evidence says the wording
// is not the safety mechanism (see artwork/agents.md rule 12.6). Anything that
// decides water, geography, or conditioning is a hard failure.
//
// Nothing here calls the network, sharp, or the model. Callers measure, this
// module judges, so the rules stay testable without a paid call.

// v2: the preflight artifact now carries the flatness-first source
// classification and the verified water map, and the source-side gate set is
// applied here as well. A renderer must refuse a v1 artifact: it has none of
// the maps the positional gates compare against.
export const PREFLIGHT_VERSION = "preflight-v2";

// A cell with verified open sea that is not a water cell is COASTAL. It must
// be worded as coastal: a land or forest prompt over visible harbour is what
// makes the model build on the water. The permanent water thresholds below are
// untouched - this only chooses the wording for a cell that is not a water
// cell, so it never relaxes the water policy.
// Measured on the Hong Kong run: 14 cells were LAND class with verified water
// and 11 of them lost their water, because a LAND prompt carries no water word
// at all. At 0.01 even a thin stream earns water-aware wording - the three cells
// between 0.011 and 0.0199 lost their water too. The permanent water thresholds
// below are untouched, so this only restricts which cells may use a water-free
// prompt.
export const COASTAL_PROMPT_MIN_WATER = 0.01;

// The deterministic water plate may only stand in for a cell that has no land to
// lose: it fills the whole tile with flat water, so any real land would be
// erased. This is a rendering shortcut, not policy - WATER_FRACTION_PURE_OPEN_SEA
// is untouched, so the strict pure-water limits still apply to those cells.
export const PLATE_MAX_LAND_FRAC = 0.01;

// Forest cells keep the forest wording up to this verified-water fraction; above
// it they become coastal. Deliberately higher than COASTAL_PROMPT_MIN_WATER: a
// forest tile with a stream must not lose the forest prompt or the G8 gate - it
// gains the measured water clause instead.
export const FOREST_DEMOTE_MIN_WATER = 0.20;

// Forest routing threshold, applied to the flatness-first source cover.
// The previous hue-only measure put harbour water in the forest class (both
// are green in Sentinel-2), so this threshold is lower than the old 0.70.
export const FOREST_MIN_COVER = 0.55;

// The source built fraction is measured per 16x16 block, so it is finer and
// higher than the old pixel average. A forested slope with a bright road or
// a few roofs still measures below this.
export const FOREST_MAX_SOURCE_BUILT = 0.12;

// ---------------------------------------------------------------------------
// Water policy constants - re-exported so preflight and render can never drift
// ---------------------------------------------------------------------------
export {
  WATER_FRACTION_MODE_WATER,
  WATER_FRACTION_HEAVY_WATER,
  WATER_FRACTION_PURE_OPEN_SEA,
  WATER_FRACTION_SYNTHETIC_OPEN_SEA,
  WATER_SCREEN_RATIO,
  WATER_SCREEN_RATIO_COASTAL,
  COASTAL_GEN_BUILT_MARGIN,
  PURE_WATER_MAX_GEN_BUILT,
  PURE_WATER_MAX_GEN_FOREST,
  WATER_POLICY_PROVENANCE,
  INVENTED_LAND_ARTIFACTS,
  clampWaterFraction,
  verifiedWaterFraction,
  evaluateWaterCellPolicy,
} from "./water_policy_gate.mjs";

import {
  WATER_FRACTION_MODE_WATER,
  WATER_FRACTION_HEAVY_WATER,
  WATER_FRACTION_PURE_OPEN_SEA,
  COASTAL_GEN_BUILT_MARGIN,
  clampWaterFraction,
  verifiedWaterFraction,
  WATER_POLICY_PROVENANCE,
} from "./water_policy_gate.mjs";

// ---------------------------------------------------------------------------
// Ground-truth measurement limits
// ---------------------------------------------------------------------------

// A satellite tile is only ground truth when this share of its pixels is
// confidently water or confidently land. Measured on the v1-v5 repair: a
// 2,023-byte Qingdao placeholder sat entirely between sum 67 and 125, was read
// as a coastline, and painted a fake shore plus floating building debris.
export const SAT_MIN_CONFIDENT_FRAC = 0.20;
export const SAT_CONFIDENT_WATER_SUM = 45;
export const SAT_CONFIDENT_LAND_SUM = 165;

// artwork/agents.md section 3: satellite contrast and vector contrast both
// below 6 means the cell has no geography anywhere. That routes a cell to the
// water path; it never establishes waterFraction on its own.
export const SAT_CONTRAST_MIN = 6;

// G1 / G7 thresholds, calibrated on 91 known cyberpunk cells and re-measured on
// 16/16 Hong Kong tiles (artwork/agents.md section 15 rules 3 and 9).
// The urban limit was lowered 0.20 -> 0.12 on 12 Dec 2026: re-scored against
// 80 owner-labelled Hong Kong cells it trades one false reject for no extra
// false accept, and the cells that were failing G1 fail G11/G12/G14 anyway.
// G1_MIN_URBAN must equal GATE_LIMITS.g1MinUrban.
export const G1_MIN_URBAN = 0.12;
export const G1_MIN_FOREST = 0.12;

// Full-bleed clause. Every prompt class must carry it verbatim; a missing clause
// is how the fog-border and framed-picture class shipped.
export const FULL_BLEED_CLAUSE =
  "Output one top-down orthographic 1024x1024 full-bleed map tile edge to edge, with no borders, no frames, no text, no sky, and no horizon.";

// Conditioning rules: one ground truth, one style reference, never a third
// picture (artwork/agents.md section 4 rule 4).
export const MAX_PICTURES = 2;

// A 1:1 top-down style reference makes Klein 4B clone the reference as a
// spatial template: measured pass rate fell 87.5% -> 12.5% (section 15 rule 1).
export const STYLE_REF_FORBIDDEN_ASPECT = ["1:1", "1x1", "square"];
export const STYLE_REF_ALLOWED_ASPECT = ["16:9", "3:2", "2:1", "21:9"];

// A style reference that is a repo-root sheet is the documented cause of the
// whole pasted/pasted-block class. It is still accepted *only* at a wide aspect
// and only with a recorded warning, because that is the measured 16/16 recipe.
export const GLOBAL_STYLE_SHEET_PATTERN = /(^|[\\/])(?:[a-z0-9_-]*_ref(?:_[0-9]+x[0-9]+)?|[a-z0-9_-]*reference)\.(?:jpe?g|png|webp)$/i;

export const INLAND_MAX_GEN_WATER = 0.05;
export const FOREST_MAX_GEN_BUILT = 0.18;

// Printed per-call estimate used by the repository viewer, not an invoice
// (artwork/agents.md section 15 rule 9 step 4). Retry overhead measured at ~19%.
export const ESTIMATED_USD_PER_CELL = 0.00162;
export const ESTIMATED_RETRY_OVERHEAD = 0.19;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

export function classifyAspect(width, height) {
  if (!width || !height) return "unknown";
  const r = width / height;
  if (Math.abs(r - 1) <= 0.02) return "1:1";
  if (Math.abs(r - 16 / 9) <= 0.05) return "16:9";
  if (Math.abs(r - 3 / 2) <= 0.05) return "3:2";
  if (Math.abs(r - 2) <= 0.08) return "2:1";
  if (Math.abs(r - 21 / 9) <= 0.08) return "21:9";
  return `${width}x${height}`;
}

export function basename(p) {
  return String(p || "").split(/[\\/]/).pop() || "";
}

export function isGlobalStyleSheet(p) {
  return GLOBAL_STYLE_SHEET_PATTERN.test(String(p || ""));
}

export function isSelfReference(cellPath, refPath) {
  if (!cellPath || !refPath) return false;
  const a = basename(cellPath).replace(/\.(jpe?g|png|webp)$/i, "").toLowerCase();
  const b = basename(refPath).replace(/\.(jpe?g|png|webp)$/i, "").toLowerCase();
  if (!a || !b) return false;
  return a === b;
}

export function cellFromTileId(tileId) {
  const m = /^(?:z)?(\d{1,2})\/(\d+)\/(\d+)$/.exec(String(tileId || "").trim());
  if (!m) return null;
  return { z: Number(m[1]), x: Number(m[2]), y: Number(m[3]) };
}

export function isAdjacent(a, b) {
  if (!a || !b) return false;
  if (a.z !== b.z) return false;
  const dx = Math.abs(a.x - b.x);
  const dy = Math.abs(a.y - b.y);
  if (dx === 0 && dy === 0) return false;
  return dx <= 2 && dy <= 2;
}

// ---------------------------------------------------------------------------
// W1 / W2 / W3 - water provenance
// ---------------------------------------------------------------------------

// waterFraction may only come from a verified satellite mask intersected with
// OSM kind=ocean. `kind=ocean` anywhere in the cell, a colour threshold, a
// rendered pixel count, or the job's own allowWater flag are all insufficient.
export function verifyWaterProvenance(cell) {
  const c = cell || {};
  const failures = [];
  const provenanceOk =
    c.waterMaskProvenance === WATER_POLICY_PROVENANCE ||
    c.waterMaskProvenance === "satellite water mask ∩ OSM kind=ocean";

  if (!provenanceOk) failures.push("W1-provenance-missing-or-wrong");
  if (c.waterFractionVerified !== true) failures.push("W1-water-fraction-unverified");
  if (provenanceOk && c.waterFractionVerified === true) {
    const f = Number(c.waterFraction);
    if (!Number.isFinite(f)) failures.push("W1-water-fraction-not-numeric");
    else if (f < 0 || f > 1) failures.push("W1-water-fraction-out-of-range");
  }

  // A non-open-sea contribution (canal / river / stream / in-metro water) makes
  // the whole cell unverified for water routing. Open sea only, never relaxed.
  if (c.nonOceanWaterContribution === true) failures.push("W2-non-open-sea-water-in-mask");
  if (c.waterMaskKinds && Array.isArray(c.waterMaskKinds)) {
    const bad = c.waterMaskKinds.filter((k) => k !== "ocean");
    if (bad.length) failures.push(`W2-non-ocean-kinds:${bad.join("+")}`);
  }
  if (c.waterFractionSource && c.waterFractionSource !== "satellite-water-mask-intersect-osm-ocean") {
    failures.push(`W2-water-fraction-source:${c.waterFractionSource}`);
  }

  // kind=ocean present somewhere in the cell is not a water fraction.
  if (c.mode === "water" && c.waterFractionVerified !== true) failures.push("W3-kind-ocean-is-not-water");

  return { ok: failures.length === 0, failures };
}

// ---------------------------------------------------------------------------
// W4 / W6 - routing and prompt class
// ---------------------------------------------------------------------------

// Mirrors the renderer's routing exactly so preflight and render cannot disagree.
export function routeMode({
  requestedMode = "water",
  waterFraction = 0,
  waterFractionVerified = false,
  vectorPresent = false,
  satCover = {},
  hasBridgesOverWater = false,
} = {}) {
  const wf = clampWaterFraction(waterFraction);
  const forestFrac = Number(satCover.forestFrac) || 0;
  const builtFrac = Number(satCover.builtFrac) || 0;
  let mode = requestedMode;
  const reasons = [];

  // Fail closed: unverified water can never select a water render.
  if (mode === "water" && !waterFractionVerified) {
    mode = "land";
    reasons.push("unverified-water-to-land");
  }
  if (waterFractionVerified) {
    if (wf >= WATER_FRACTION_MODE_WATER) {
      if (mode !== "water") reasons.push("verified-water-overrides-mode");
      mode = "water";
    } else if (mode === "water") {
      const canForest = vectorPresent && forestFrac > FOREST_MIN_COVER && builtFrac < FOREST_MAX_SOURCE_BUILT && wf < 0.1;
      mode = canForest ? "forest" : "land";
      reasons.push("water-request-without-fraction");
    }
  }
  if (mode === "land" && forestFrac > FOREST_MIN_COVER && builtFrac < FOREST_MAX_SOURCE_BUILT) {
    if (!waterFractionVerified || wf < WATER_FRACTION_MODE_WATER) {
      mode = "forest";
      reasons.push("auto-forest");
    }
  }
  // A cell that is mostly verified open sea is never a pure forest cell. Below
  // FOREST_DEMOTE_MIN_WATER the cell stays forest and its prompt carries the
  // measured water clause instead: the forest wording is what keeps buildings
  // off a forest tile, and the clause is enough to keep a stream as water.
  if (mode === "forest" && waterFractionVerified && wf >= FOREST_DEMOTE_MIN_WATER) {
    mode = "land";
    reasons.push("coastal-not-forest");
  }
  if (waterFractionVerified && wf >= WATER_FRACTION_MODE_WATER && mode !== "water") {
    mode = "water";
    reasons.push("open-water-wins");
  }

  // `allowWater` requires verified OPEN SEA, not any verified droplet. It is set
// only when the verified open-sea fraction reaches the water-routing threshold;
// printed permanent policy says anything less cannot permit water rendering.
const allowWater = waterFractionVerified ? wf >= WATER_FRACTION_MODE_WATER : false;
  const pureOpenSea = mode === "water" && waterFractionVerified && wf >= WATER_FRACTION_PURE_OPEN_SEA && !hasBridgesOverWater;
  return { mode, allowWater, pureOpenSea, waterFraction: wf, reasons };
}

// W6: at >= 70% verified water the prompt must be building-free, because FLUX
// obeyed "towers and houses" in the water prompt and invented an island in
// Kowloon Bay (section 15 rule 13).
export function promptClassFor({ mode, waterFraction = 0, allowWater = false, waterFractionVerified = false }) {
  if (mode === "forest") return "FOREST";
  if (mode === "land") {
    // Coastal land: visible verified open sea, but the cell is not a water
    // cell. It still has to be worded as coastal, or the model paints over the
    // harbour with land.
    if (allowWater) return "WATER_STYLE";
    if (waterFractionVerified && waterFraction >= COASTAL_PROMPT_MIN_WATER) return "WATER_STYLE";
    return "LAND";
  }
  if (mode === "water") return waterFraction >= WATER_FRACTION_HEAVY_WATER ? "WATER_ONLY" : "WATER_STYLE";
  return "LAND";
}

export const WATER_WORDS = /\b(ocean|oceans|sea|seas|seafront|reservoir|reservoirs|coast|coasts|coastal|harbou?r|harbou?rs|bay|bays|gulf|gulfs|estuary|estuaries|river|rivers|lake|lakes|water|waterway|waterways|dock|docks|marina|marinas)\b/i;
export const LAND_OBJECT_WORDS = /\b(building|buildings|tower|towers|house|houses|street grid|street grids|city block|city blocks|park|parks|pier|pieres|piers|island|islands|causeway|causeways|marina|marinas|sea wall|sea walls|lawn|lawns|road|roads|roof|roofs|shopfront|shopfronts|lantern|lanterns|alley|alleys|plaza|plazas|temple|temples|eaves|wall|walls|stall|stalls|shop|shops|pagoda|pagodas|courtyard|courtyards)\b/i;

// The one legal place for pier/causeway words on a heavy-water cell: a verified
// bridge over water, where the prompt may preserve only what the ground truth
// shows. It never permits invention, so it is only exempted when
// hasBridgesOverWater came from the verified mask.
export const BRIDGE_CLAUSE = /Preserve ONLY the real bridges, piers, or causeways explicitly visible in input_image_0\./g;

// The measured water clause. It is the only water wording a FOREST prompt may
// carry, and W5 exempts exactly this sentence.
export const VERIFIED_WATER_CLAUSE = /CRITICAL: .*?on it\./g;

// F2 + W5 + W6: a prompt is only allowed into a paid call when it carries the
// full-bleed clause and its noun set matches its routing class.
export function auditPrompt({ promptClass, prompt, bridgesOverWaterVerified = false }) {
  const raw = String(prompt || "");
  const failures = [];
  const warnings = [];
  if (!raw.trim()) failures.push("F2-empty-prompt");
  if (!raw.includes(FULL_BLEED_CLAUSE)) failures.push("F2-missing-full-bleed-clause");

  if (promptClass === "LAND" || promptClass === "FOREST") {
    // A forest cell with verified water carries the measured clause; that one
    // sentence is exempt, everything else in the prompt is still scanned.
    const scan = promptClass === "FOREST" ? raw.replace(VERIFIED_WATER_CLAUSE, " ") : raw;
    const m = scan.match(WATER_WORDS);
    if (m) failures.push(`W5-water-word-in-inland-prompt:${m[1]}`);
  }
  if (promptClass === "WATER_ONLY") {
    let scan = raw;
    if (bridgesOverWaterVerified) {
      scan = scan.replace(BRIDGE_CLAUSE, " ");
      warnings.push("W6-bridge-clause-permitted-verified");
    }
    const m = scan.match(LAND_OBJECT_WORDS);
    if (m) failures.push(`W6-land-object-in-heavy-water-prompt:${m[1]}`);
  }
  // W7 - a coastal or water prompt must carry the verified-water clause. The
  // clause is the wording that keeps open water empty; without it the model
  // builds on the harbour.
  if (promptClass === "WATER_STYLE" && !raw.includes("verified open water")) {
    failures.push("W7-water-clause-missing");
  }
  return { ok: failures.length === 0, failures, warnings };
}

// ---------------------------------------------------------------------------
// G0 / G1 - ground truth and geography lock
// ---------------------------------------------------------------------------

export function evaluateGroundTruth({ satPresent, satConfidentFrac = 0, vectorPresent = false, satContrast = 0, vectorContrast = 0 } = {}) {
  const failures = [];
  const warnings = [];
  if (!satPresent) failures.push("G0-no-satellite-tile");
  if (!vectorPresent) failures.push("G0-no-vector-tile");
  if (satPresent && satConfidentFrac < SAT_MIN_CONFIDENT_FRAC) {
    failures.push(`G0-satellite-uninformative:${satConfidentFrac.toFixed(2)}<${SAT_MIN_CONFIDENT_FRAC}`);
  }
  const featureless = satContrast < SAT_CONTRAST_MIN && vectorContrast < SAT_CONTRAST_MIN;
  if (featureless && !satPresent) failures.push("G0-no-geography-anywhere");
  if (featureless && satPresent) warnings.push("G0-featureless-cell-route-to-water-prompt");
  return { ok: failures.length === 0, failures, warnings, featureless };
}

export function evaluateGeographyGate({ cSat = -1, cRef = 1, forest = false } = {}) {
  const g1Min = forest ? G1_MIN_FOREST : G1_MIN_URBAN;
  const failures = [];
  if (!(cSat >= g1Min)) failures.push(`G1-geography-agreement:${Number(cSat).toFixed(3)}<${g1Min}`);
  if (!(cSat > cRef)) failures.push(`G7-reference-copy:${Number(cSat).toFixed(3)}<=${Number(cRef).toFixed(3)}`);
  return { ok: failures.length === 0, failures, g1Min };
}

// ---------------------------------------------------------------------------
// C1 / F1 / F3-F6 - conditioning
// ---------------------------------------------------------------------------

export function evaluateConditioning({
  cellPath = "",
  picture1 = null,
  picture2 = null,
  pictures = 2,
  picture2Width = 0,
  picture2Height = 0,
  picture2TileId = "",
  cellTileId = "",
  defectQueue = [],
  picture1IsGroundTruth = true,
} = {}) {
  const failures = [];
  const warnings = [];

  if (!picture1) failures.push("C1-no-ground-truth-picture");
  if (!picture2) failures.push("C1-no-style-reference-picture");
  if (!picture1IsGroundTruth) failures.push("C1-picture1-is-not-ground-truth");
  if (Number(pictures) > MAX_PICTURES || Number(pictures) < MAX_PICTURES) failures.push(`F3-picture-count=${pictures}-must-be-2`);

  const aspect = classifyAspect(picture2Width, picture2Height);
  if (STYLE_REF_FORBIDDEN_ASPECT.includes(aspect)) failures.push(`F1-style-ref-aspect-${aspect}-clones-layout`);
  else if (!STYLE_REF_ALLOWED_ASPECT.includes(aspect) && aspect !== "unknown") warnings.push(`F1-style-ref-aspect-unexpected:${aspect}`);

  if (isSelfReference(cellPath, picture2)) failures.push("F4-style-ref-is-the-cell");

  const cell = cellFromTileId(cellTileId);
  const refCell = cellFromTileId(picture2TileId);
  const queued = (defectQueue || []).some((q) => {
    const t = typeof q === "string" ? q : q && (q.tileId || q.cell);
    if (!t) return false;
    return t === cellTileId || t === picture2TileId;
  });
  if (queued && picture2TileId && cellTileId && picture2TileId === cellTileId) failures.push("F5-style-ref-is-a-queued-defect-cell");
  else if (queued && picture2TileId) warnings.push("F5-style-ref-may-be-queued-defect");

  if (isGlobalStyleSheet(picture2)) {
    warnings.push("F6-global-style-sheet-accepted-wide-aspect-only");
  } else if (refCell && cell && !isAdjacent(cell, refCell)) {
    warnings.push("F6-style-ref-not-adjacent");
  }

  return { ok: failures.length === 0, failures, warnings, aspect };
}

// ---------------------------------------------------------------------------
// The per-cell verdict
// ---------------------------------------------------------------------------

export function evaluatePreflightCell(input = {}) {
  const cell = input.cell || input;
  const failures = [];
  const warnings = [];
  const add = (r) => {
    failures.push(...(r.failures || []));
    warnings.push(...(r.warnings || []));
  };

  const ground = evaluateGroundTruth({
    satPresent: cell.satPresent !== false,
    satConfidentFrac: Number(cell.satConfidentFrac) || 0,
    vectorPresent: cell.vectorPresent === true,
    satContrast: Number(cell.satContrast) || 0,
    vectorContrast: Number(cell.vectorContrast) || 0,
  });
  add(ground);

  const cond = evaluateConditioning({
    cellPath: cell.cellPath || cell.saveAs || "",
    picture1: cell.picture1 || cell.satFile || null,
    picture2: cell.picture2 || cell.picture2Path || cell.ref || null,
    pictures: Number.isFinite(cell.pictures) ? cell.pictures : 2,
    picture2Width: Number(cell.picture2Width) || 0,
    picture2Height: Number(cell.picture2Height) || 0,
    picture2TileId: cell.picture2TileId || "",
    cellTileId: cell.cellTileId || cell.tileId || "",
    defectQueue: cell.defectQueue || [],
    picture1IsGroundTruth: cell.picture1IsGroundTruth !== false,
  });
  add(cond);

  const water = verifyWaterProvenance({ ...cell, mode: cell.requestedMode || cell.mode });
  // Without verified provenance the cell can still be a legal *land* render;
  // it simply may never take the water path. Only a contradictory mask fails.
  const hardWaterFailures = water.failures.filter((f) => f.startsWith("W2"));
  failures.push(...hardWaterFailures);
  if (water.failures.some((f) => f.startsWith("W1"))) warnings.push("W1-water-fraction-not-verified-land-only");

  const route = routeMode({
    requestedMode: cell.requestedMode || cell.mode || "land",
    waterFraction: cell.waterFraction,
    waterFractionVerified: cell.waterFractionVerified === true,
    vectorPresent: cell.vectorPresent === true,
    satCover: cell.satCover || {},
    hasBridgesOverWater: cell.hasBridgesOverWater === true,
  });

  if (route.mode === "water" && cell.waterFractionVerified !== true) failures.push("W4-water-mode-without-verified-fraction");

  const promptClass = cell.promptClass || promptClassFor(route);
  if (cell.prompt) add(auditPrompt({ promptClass, prompt: cell.prompt, bridgesOverWaterVerified: cell.hasBridgesOverWater === true }));

  // Forest and terrain are the source-cover classes that are genuinely land.
  // A plate on a cell that has any of them would erase it.
  const plateCover = cell.satCover || {};
  const plateLandShare = Number(plateCover.forestFrac || 0) + Number(plateCover.terrainFrac || 0);
  const skipFlux = route.pureOpenSea === true && plateLandShare <= PLATE_MAX_LAND_FRAC;
  const renderPath = skipFlux ? "neighbour-sampled-water-plate" : "flux";

  const g1Min = promptClass === "FOREST" ? G1_MIN_FOREST : G1_MIN_URBAN;

  const verdict = {
    preflightVersion: PREFLIGHT_VERSION,
    tileId: cell.tileId || "",
    saveAs: cell.saveAs || "",
    style: cell.style || "",
    preflightOk: failures.length === 0,
    failures,
    warnings,
    mode: route.mode,
    requestedMode: cell.requestedMode || cell.mode || "land",
    promptClass,
    allowWater: route.allowWater,
    pureOpenSea: route.pureOpenSea,
    waterFraction: route.waterFraction,
    waterFractionVerified: cell.waterFractionVerified === true,
    waterMaskProvenance: cell.waterMaskProvenance || "",
    hasBridgesOverWater: cell.hasBridgesOverWater === true,
    satConfidentFrac: Number(cell.satConfidentFrac) || 0,
    satContrast: Number(cell.satContrast) || 0,
    vectorContrast: Number(cell.vectorContrast) || 0,
    vectorPresent: cell.vectorPresent === true,
    satPresent: cell.satPresent !== false,
    routeReasons: route.reasons,
    groundTruthVerified: ground.ok && route.mode !== "forest" ? true : ground.ok,
    renderPath,
    skipFlux,
    estimatedCalls: skipFlux ? 0 : 1,
    gates: {
      g1Min,
      g7: "gen~sat must exceed gen~ref",
      waterScreenLimit: route.pureOpenSea ? 1.5 : 2.0,
      genBuiltMargin: COASTAL_GEN_BUILT_MARGIN,
      inlandMaxGenWater: INLAND_MAX_GEN_WATER,
      forestMaxGenBuilt: FOREST_MAX_GEN_BUILT,
      visualInspectionRequired: route.mode === "water",
    },
    picture1: cell.picture1 || cell.satFile || null,
    picture2: cell.picture2 || cell.picture2Path || cell.ref || null,
    picture2Aspect: cond.aspect,
    pictures: Number.isFinite(cell.pictures) ? cell.pictures : 2,
  };
  return verdict;
}

// ---------------------------------------------------------------------------
// Batch summary and cost
// ---------------------------------------------------------------------------

export function summarisePreflight(cells = []) {
  const s = {
    total: cells.length,
    preflightOk: 0,
    failedClosed: 0,
    skipFlux: 0,
    fluxCells: 0,
    byMode: { land: 0, forest: 0, water: 0 },
    byPromptClass: {},
    failedCells: [],
  };
  for (const c of cells) {
    if (c.preflightOk) s.preflightOk++;
    else {
      s.failedClosed++;
      s.failedCells.push({ tileId: c.tileId, failures: c.failures });
    }
    if (c.skipFlux) s.skipFlux++;
    else s.fluxCells++;
    if (s.byMode[c.mode] !== undefined) s.byMode[c.mode]++;
    s.byPromptClass[c.promptClass] = (s.byPromptClass[c.promptClass] || 0) + 1;
  }
  // Only cells that cleared preflight and do not take the water-plate path cost
  // anything. A failed-closed cell is not a planned call, and counting it made the
  // report quote a price for work the gate had already refused.
  s.estimatedFluxCalls = cells.filter((c) => c.preflightOk && !c.skipFlux).length;
  s.estimatedCostUsd = estimateCostUsd(s.estimatedFluxCalls);
  return s;
}

export function estimateCostUsd(fluxCells, { perCellUsd = ESTIMATED_USD_PER_CELL, retryOverhead = ESTIMATED_RETRY_OVERHEAD } = {}) {
  const n = Math.max(0, Number(fluxCells) || 0);
  return +(n * perCellUsd * (1 + retryOverhead)).toFixed(4);
}

// ---------------------------------------------------------------------------
// The v1-v5 class table, kept next to the rules so a reader can audit coverage
// ---------------------------------------------------------------------------

export const DEFECT_CLASS_RULES = Object.freeze({
  ocean: ["W1", "W2", "W3"],
  water: ["W4", "W5", "W6"],
  defect: ["G0", "G1", "C1"],
  "fog-borders": ["F1", "F2", "F3"],
  "pasted-block": ["F4", "F5", "F6"],
});

export function ruleIdsForFailures(failures = []) {
  const ids = new Set();
  for (const f of failures) {
    const m = /^([A-Z]\d)/.exec(String(f));
    if (m) ids.add(m[1]);
  }
  return [...ids].sort();
}

export function classesCoveredByFailures(failures = []) {
  const ids = new Set(ruleIdsForFailures(failures));
  const out = [];
  for (const [cls, rules] of Object.entries(DEFECT_CLASS_RULES)) {
    if (rules.some((r) => ids.has(r))) out.push(cls);
  }
  return out;
}
