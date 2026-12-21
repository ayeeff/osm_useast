// Permanent water-policy checks shared by rendering and splicing.
// No caller may weaken these checks or infer water from colour, brightness,
// `kind=ocean` anywhere in a cell, rendered output, or model judgement.

export const WATER_FRACTION_MODE_WATER = 0.50;
export const WATER_FRACTION_HEAVY_WATER = 0.70;
export const WATER_FRACTION_PURE_OPEN_SEA = 0.90;
export const WATER_FRACTION_SYNTHETIC_OPEN_SEA = 0.96;
export const WATER_SCREEN_RATIO = 1.5;
export const WATER_SCREEN_RATIO_COASTAL = 2.0;
export const COASTAL_GEN_BUILT_MARGIN = 0.14;
export const PURE_WATER_MAX_GEN_BUILT = 0.03;
export const PURE_WATER_MAX_GEN_FOREST = 0.03;
export const WATER_POLICY_PROVENANCE = "satellite water mask intersected with OSM kind=ocean";

export const INVENTED_LAND_ARTIFACTS = Object.freeze([
  "pier",
  "island",
  "causeway",
  "marina",
  "sea wall",
  "lawn",
  "building",
  "tower",
  "house",
  "road",
  "park",
]);

export function clampWaterFraction(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

// Coverage heuristics may reject a cell, but must never establish waterFraction.
// waterFraction itself requires WATER_POLICY_PROVENANCE and a verified source.
export function verifiedWaterFraction(jobOrCell) {
  const source = jobOrCell || {};
  if (source.waterMaskProvenance !== WATER_POLICY_PROVENANCE && source.waterMaskProvenance !== "satellite water mask ∩ OSM kind=ocean") return null;
  if (source.waterFractionVerified !== true) return null;
  const n = Number(source.waterFraction);
  if (!Number.isFinite(n)) return null;
  return clampWaterFraction(n);
}

async function edgeMean(buf) {
  const { data } = await sharpEdge(buf);
  let sum = 0, n = 0;
  for (let y = 0; y < 127; y++) {
    for (let x = 0; x < 127; x++) {
      const i = y * 128 + x;
      sum += Math.abs(data[i] - data[i + 1]) + Math.abs(data[i] - data[i + 128]);
      n++;
    }
  }
  return sum / n;
}

async function sharpEdge(buf) {
  // Lazy import keeps this module's pure checks testable without loading renderer.
  const sharp = (await import("sharp")).default;
  return sharp(buf).resize(128, 128, { fit: "fill" }).greyscale().raw().toBuffer({ resolveWithObject: true });
}

export async function waterScreenRatio(renderedBuf, satelliteBuf) {
  const renderedEdge = await edgeMean(renderedBuf);
  const satelliteEdge = await edgeMean(satelliteBuf);
  return satelliteEdge > 0 ? renderedEdge / satelliteEdge : renderedEdge > 0 ? Number.POSITIVE_INFINITY : 0;
}

export function evaluateWaterCellPolicy({
  mode,
  waterFraction,
  waterMaskProvenance,
  waterFractionVerified = false,
  pureOpenSea = false,
  hasBridgesOverWater = false,
  genCover = {},
  satCover = {},
  waterScreen = 0,
  visualInspectionApproved = false,
  rendererGateOk = false,
}) {
  const fraction = clampWaterFraction(waterFraction);
  const waterCell = mode === "water";
  const pureWater = waterCell && fraction >= WATER_FRACTION_PURE_OPEN_SEA && pureOpenSea && !hasBridgesOverWater;
  const heavyWater = waterCell && fraction >= WATER_FRACTION_HEAVY_WATER;
  const coastalWater = waterCell && fraction >= WATER_FRACTION_MODE_WATER;
  const genBuilt = Number(genCover.builtFrac) || 0;
  const genForest = Number(genCover.forestFrac) || 0;
  const satBuilt = Number(satCover.builtFrac) || 0;
  const screenLimit = pureWater ? WATER_SCREEN_RATIO : WATER_SCREEN_RATIO_COASTAL;

  const provenanceOk = waterMaskProvenance === WATER_POLICY_PROVENANCE || waterMaskProvenance === "satellite water mask ∩ OSM kind=ocean";
  const waterFractionOk = provenanceOk && waterFractionVerified === true;
  const routingOk = waterCell
    ? coastalWater
    : mode === "land" || mode === "forest"
      ? fraction < WATER_FRACTION_MODE_WATER
      : false;
  const inventedLand = waterCell && (
    pureWater
      ? genBuilt <= PURE_WATER_MAX_GEN_BUILT && genForest <= PURE_WATER_MAX_GEN_FOREST
      : heavyWater || coastalWater
        ? genBuilt <= satBuilt + COASTAL_GEN_BUILT_MARGIN
        : genBuilt <= satBuilt + COASTAL_GEN_BUILT_MARGIN
  );
  const waterScreenOk = waterCell ? Number.isFinite(waterScreen) && waterScreen <= screenLimit : true;
  const noExcessBuildings = !waterCell || genBuilt <= satBuilt + COASTAL_GEN_BUILT_MARGIN || pureWater && genBuilt <= PURE_WATER_MAX_GEN_BUILT;
  const inventedLandChecks = Object.freeze({
    pier: waterScreenOk && noExcessBuildings,
    island: waterScreenOk && noExcessBuildings,
    causeway: waterScreenOk && noExcessBuildings,
    marina: waterScreenOk && noExcessBuildings,
    seaWall: waterScreenOk && noExcessBuildings,
    lawn: pureWater ? genForest <= PURE_WATER_MAX_GEN_FOREST : noExcessBuildings,
    building: pureWater ? genBuilt <= PURE_WATER_MAX_GEN_BUILT : noExcessBuildings,
    tower: pureWater ? genBuilt <= PURE_WATER_MAX_GEN_BUILT : noExcessBuildings,
    house: pureWater ? genBuilt <= PURE_WATER_MAX_GEN_BUILT : noExcessBuildings,
    road: waterScreenOk && noExcessBuildings,
    park: pureWater ? genForest <= PURE_WATER_MAX_GEN_FOREST : noExcessBuildings,
  });

  const checks = {
    waterFractionOk,
    provenanceOk,
    routingOk,
    inventedLand,
    waterScreenOk,
    noExcessBuildings,
    inventedLandChecks,
    visualInspectionRequired: waterCell,
    visualInspectionApproved: waterCell ? visualInspectionApproved === true : true,
    rendererGateOk,
    inventedLandArtifacts: INVENTED_LAND_ARTIFACTS,
  };
  const failures = [];
  if (!rendererGateOk) failures.push("rendererGateOk");
  if (!waterCell) {
    // A cell containing verified open sea at the water-routing threshold may not
    // be rendered as land/forest. Smaller verified water inside a land cell does
    // not force water routing; invented water on verified land is checked
    // separately (renderer noFakeWater / noInventedLand). The previous test,
    // `fraction > 0 && !inventedLand`, could never pass any cell with a single
    // verified water pixel because `inventedLand` is false for non-water modes.
    if (fraction >= WATER_FRACTION_MODE_WATER) failures.push("non-water-cell-on-open-water");
  } else {
    if (!waterFractionOk) failures.push("waterFraction/satellite+OSM-kind-ocean");
    if (!routingOk) failures.push("waterFraction-routing");
    if (!inventedLand) failures.push("invented-land");
    if (!waterScreenOk) failures.push("_sp_water_screen");
    if (!noExcessBuildings) failures.push("genBuilt");
    if (!checks.visualInspectionApproved) failures.push("visual-inspection");
  }
  return { ok: failures.length === 0, checks, failures, fraction, pureWater, heavyWater, coastalWater, screenLimit };
}
