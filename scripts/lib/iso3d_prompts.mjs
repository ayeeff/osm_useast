// scripts/lib/iso3d_prompts.mjs
//
// Stage 1 of the 3D (2.5D axonometric) Klein workflow: class-conditional
// AXONOMETRIC 2.5D top-down prompt builder for the five styles, plus the
// 3D prompt audit. Replaces the flat2d Stage 1 builder: buildings extrude
// into short shaded side facades (AXONOMETRIC_25D_PREFIX), water stays flat,
// forest stays flat round canopies, and no prompt may ask for a flat 2D map.
//
// The class routing is the same measured ladder as preflight (routeIso3dClass):
//   FOREST keeps the forest wording while verified water stays below
//   FOREST_DEMOTE_MIN_WATER; heavy water is WATER_ONLY; any coastal water is
//   WATER_STYLE; dry land is LAND.
//
// Reuses from prompts.mjs: AXONOMETRIC_25D_PREFIX, AXONOMETRIC_25D_SUFFIX,
// UNIFIED_WATER_RULE, GLOBAL_STYLE_TOKENS. Reuses from preflight.mjs:
// FULL_BLEED_CLAUSE, auditPrompt, WATER_WORDS, LAND_OBJECT_WORDS and the
// forest/coastal routing thresholds.

import {
  AXONOMETRIC_25D_PREFIX,
  AXONOMETRIC_25D_SUFFIX,
  UNIFIED_WATER_RULE,
  GLOBAL_STYLE_TOKENS,
} from "./prompts.mjs";
import {
  FULL_BLEED_CLAUSE,
  auditPrompt,
  WATER_WORDS,
  LAND_OBJECT_WORDS,
  COASTAL_PROMPT_MIN_WATER,
  FOREST_MIN_COVER,
  FOREST_MAX_SOURCE_BUILT,
  FOREST_DEMOTE_MIN_WATER,
} from "./preflight.mjs";
import { WATER_FRACTION_HEAVY_WATER } from "./water_policy_gate.mjs";

export const ISO3D_STYLES = Object.freeze([
  "studioghibli",
  "cyberpunk",
  "sinosphere",
  "isometric",
  "rainforest",
]);

export const ISO3D_CLASSES = Object.freeze(["LAND", "FOREST", "WATER_STYLE", "WATER_ONLY"]);

// Building footprint share below which a tile is treated as having no buildings.
export const ISO3D_BUILT_MIN_FRAC = 0.02;

// Built share below which a built tile is "sparse": its prompt carries the
// sparse-ground clause (only ~X% built, no invented city on the open rest).
export const SPARSE_BUILT_MAX_FRAC = 0.3;

// Built share at/above which a built tile is "dense": its prompt carries the
// dense built-fabric clause. The 50-cell both-bench run left the upper-left
// quadrant as a bare street grid on 5655_13120 (source 99% built; render
// structure 0.887 studioghibli, 0.742 isometric), so dense tiles state that
// every block in every quadrant must carry extruded buildings.
export const DENSE_BUILT_MIN_FRAC = 0.75;

export function denseBuiltClause(builtPct) {
  return `DENSE BUILT FABRIC: about ${builtPct}% of input_image_0 is built-up blocks \u2014 extrude 2.5D buildings on every block across the ENTIRE frame including the top-left, top-right, bottom-left and bottom-right corners; every block shown built in input_image_0 must carry its own extruded buildings, with no empty quadrant, no blank grid area, and no bare street left without buildings.`;
}

// Source green cover at/above which a LAND or WATER_STYLE prompt adds the
// park tree clause. Measured forestFrac on the 50-cell runs ranges 0.01-0.43;
// 0.05 keeps small shrubs out while covering park lawns (z15/9630_12287 has
// forestFrac 0.2475 and rendered bare green parkland in every style except
// rainforest, whose style surface alone names a dense canopy).
export const PARK_TREE_MIN_COVER = 0.05;

// Style-neutral park tree clause shared by LAND and WATER_STYLE prompts.
// Kept free of water nouns so dry LAND audits (W5) stay clean, and free of
// the forbidden pine/sakura/cherry triggers.
export const PARK_TREE_CLAUSE =
  "PARK TREES: every green park, lawn, or vegetated parcel visible in input_image_0 must be filled with organic clusters of top-down aerial broadleaf tree canopies in the style foliage palette, with visible branching gaps, varied canopy heights and matte leafy texture; do not leave green parcels as bare turf, empty green fill, or treeless grass; use strictly top-down aerial crowns with zero side-view tree trunks and zero conifer spires; no flat vector circles and no synthetic plastic foliage.";

// Sparse-tile botanical tree clause. A sparse built tile keeps the rectilinear
// tree / shrub mask of input_image_0; FLUX.2 [klein] reads hard rectilinear
// edges literally at low denoise and drifts into flat colour fills or synthetic
// blobs at high denoise. This describes irregular botanical silhouettes, canopy
// physics and the ground transition explicitly, with inline avoidance terms
// (the endpoint has no negative-prompt field). Kept free of water words, built
// nouns, pine/sakura/cherry triggers and SPARSE_FORBIDDEN_RE phrases.
export const SPARSE_TREE_CANOPY_CLAUSE =
  "SPARSE TREE CANOPY: render the trees and shrubs visible in input_image_0 as an aerial orthographic view of natural deciduous trees, clusters of irregular shrubs, and wild understory foliage matched to the surrounding lighting: organic, feathery leaf clusters, visible branching gaps, varying canopy heights, and uneven rounded crowns of mixed olive, deep forest green, and muted sage leaves; add soft dappled cast shadows falling onto the ground, scattered leaf litter, small wild grass tufts, and natural soil and moss transition edges fading into the open ground; matte foliage under neutral overcast daylight, no pixel grid, no sharp straight borders, no pixel art, no blocky edges, no square hedges, no flat vector circles, no glossy plastic leaves, no synthetic turf.";

// Framing vegetation directives for the two styles whose priors suppress
// organic greenery (studioghibli keeps cream plaster ground clean; cyberpunk
// favors smooth cool-grey concrete). Each clause is placement-anchored to
// roadsides, lot edges and building yards so the style adds framing greenery
// around the existing footprints without covering the open ground or
// occluding any building. Free of water nouns (W5), pine/sakura/cherry
// triggers and SPARSE_FORBIDDEN_RE phrases. Appended only to built LAND and
// WATER_STYLE prompts.
export const STYLE_FRINGE_VEGETATION = Object.freeze({
  studioghibli:
    "FRAMING VEGETATION: add scattered deciduous trees, rounded green shrubs, and wild grass clusters along roadsides and around building yards, soft dappled cast shadows; keep every planting at roadside, lot-edge or yard scale so the open ground stays mostly clear and no canopy hides any building footprint.",
  cyberpunk:
    "FRAMING VEGETATION: add sparse urban street trees, concrete planter beds with muted dark-green foliage, and moss/weeds along road edges and lot perimeters, with clearly visible dark-green and olive-green leaf clusters contrasting the cool-gray ground; keep every planting at roadside or perimeter scale so the open ground stays mostly clear and no canopy hides any building footprint.",
});

export function styleFringeVegetationClause(style) {
  const clause = STYLE_FRINGE_VEGETATION[style];
  return clause ? " " + clause : "";
}

// Per-style open-ground description for sparse tiles. The five styles drift
// across sage green, slate blue-grey, warm tan, taupe and saturated green; the
// exact ground surface is stated so the foliage wording never re-tints the
// empty lower ground.
export const SPARSE_GROUND_LOCKS = Object.freeze({
  studioghibli: "dry muted olive-sage pasture grass",
  cyberpunk: "sunlit green tree-lined parks and warm concrete ground",
  sinosphere: "pale warm beige-olive open ground",
  isometric: "warm sandy-beige open ground",
  rainforest: "lush medium-green tropical grass",
});

export function sparseGroundLockClause(style) {
  const desc = SPARSE_GROUND_LOCKS[style];
  if (!desc) return "";
  return `GROUND LOCK: keep all open ground exactly as ${desc}, with the same brightness, hue and tonal balance as input_image_0; do not re-tint, brighten, or darken the empty lower ground, and add no objects on it.`;
}

// The former bottom-right inventory-infill clause ("In the bottom-right
// quadrant, populate the empty interstitial ground lots ... with gable-roofed
// houses") was removed: it instructed FLUX to invent a new suburban housing
// cluster in the bottom-right quadrant of mid-density tiles, producing
// unprompted hero structures on sparse rows such as z15/19183_13475. Mid-density
// prompts keep the count lock and extrusion clauses only; candidate-house
// stamping (--infill-houses) remains an input_image_0 preprocessing feature
// with no prompt side.

// Tile life-details clauses: tiny styled life on the rendered tile (cars and
// pedestrians on the roads/walkways, boats on open water), matching the life
// details of the regenerated class references. Class-safe variants: LAND omits
// every water noun (W5), WATER_ONLY keeps only the boats sentence and a
// building-free tail (W6), FOREST stays pure canopy (empty string).
export const TILE_CARS_CLAUSE =
  "Populate the gray roads with small, crisp, sharp-edged cars aligned parallel to the lane markings with subtle contact shadows, styled to match the scene.";
export const TILE_PEDESTRIANS_LAND_CLAUSE =
  "Add tiny, cleanly rendered pedestrians walking along sidewalks, pedestrian walkways, and park paths, dressed in clothing matching the scene's style.";
export const TILE_PEDESTRIANS_WATER_CLAUSE =
  "Add tiny, cleanly rendered pedestrians walking along sidewalks, waterfront walkways, and park paths, dressed in clothing matching the scene's style.";
export const TILE_BOATS_CLAUSE =
  "On any open water bodies present, place a few small, distinct boats and watercraft aligned with the shoreline and channel direction with soft ripples and contact shadows, styled to match the scene and kept well clear of land and bridges.";
export const TILE_SHARP_TAIL_BUILT =
  "Keep surface edges and material textures crisp and consistent in scale with the existing buildings.";
export const TILE_SHARP_TAIL_GROUND =
  "Keep surface edges and material textures crisp and consistent in scale with the existing map features.";

export function tileLifeClause(cls, hasBuilt = true) {
  const tail = hasBuilt ? TILE_SHARP_TAIL_BUILT : TILE_SHARP_TAIL_GROUND;
  if (cls === "LAND") return `${TILE_CARS_CLAUSE} ${TILE_PEDESTRIANS_LAND_CLAUSE} ${tail}`;
  if (cls === "WATER_STYLE") return `${TILE_CARS_CLAUSE} ${TILE_PEDESTRIANS_WATER_CLAUSE} ${TILE_BOATS_CLAUSE} ${tail}`;
  if (cls === "WATER_ONLY") return `${TILE_BOATS_CLAUSE} ${TILE_SHARP_TAIL_GROUND}`;
  return "";
}

// Photographic 2.5D prefix/suffix for built LAND rows (dense + non-sparse).
// Kept local to iso3d so the shared prompts.mjs illustration wording used by
// other pipelines stays untouched; the audit anchor is EXTRUSION_CLAUSE and
// the dense-sparse guards, not this wording.
export const ISO3D_PHOTO_BUILT_PREFIX =
  "High-angle 65-to-75-degree 2.5D axonometric top-down city aerial photograph preserving exact ground-plan footprint alignment, street grid coordinates, and color regions of input_image_0. Extrude ONLY urban buildings on land parcels with natural rooftop materials and short shaded side facades scaled proportionally to footprint area and block density without vertical stretching or perspective vanishing points.";

export const ISO3D_PHOTO_BUILT_SUFFIX =
  "Photographic 2.5D axonometric tile, high-angle rooftop and short side-facade extrusion confined strictly to urban parcels, continuous edge-to-edge street alignment.";

// 2.5D prefixes/suffixes without any building noun, used on tiles with no
// building footprint (sparse LAND, FOREST) and on open water. Keeping them
// noun-free is what makes S3-built-noun-without-footprint enforceable.
export const AXONOMETRIC_25D_GROUND_PREFIX =
  "High-angle 65-to-75-degree 2.5D aerial photograph preserving exact ground-plan footprint alignment, street layout coordinates and color regions of input_image_0. Keep all ground surfaces at ground level with zero extruded structures.";

export const AXONOMETRIC_25D_GROUND_SUFFIX =
  "Natural 2.5D aerial photograph, high-angle plan-aligned ground surfaces with matte photographic surface texture, continuous edge-to-edge coverage.";

export const AXONOMETRIC_25D_WATER_PREFIX =
  "High-angle 65-to-75-degree 2.5D aerial photograph preserving exact shoreline alignment and color regions of input_image_0. Keep the entire frame at water level with zero extruded structures.";

export const AXONOMETRIC_25D_WATER_SUFFIX =
  "Natural 2.5D aerial photograph, high-angle plan-aligned open water surface with fine wave texture and sky-fill reflections, continuous edge-to-edge coverage.";

// Sparse built-fabric template (0 < built < SPARSE_BUILT_MAX_FRAC). On a tile
// that is only a few percent built, the dense-city style wording ("clean
// street grids", whole-frame ground overrides, "city illustration") fought the
// sparse guard and each style invented a different settlement (z15/7325_14549
// at 3% built: sinosphere 0.457, cyberpunk 0.207, isometric 0.141, rainforest
// 0.078 structure share vs a 0.131 limit). Sparse prompts therefore lock the
// existing footprints at the start and at the end, state that style affects
// palette / outlines / lighting only, and use style tokens and surfaces with
// the grid and whole-frame terrain claims removed.
export const AXONOMETRIC_25D_SPARSE_PREFIX =
  "High-angle 65-to-75-degree 2.5D aerial photograph preserving exact ground-plan footprint alignment and color regions of input_image_0. Most of the frame is open ground; extrude short 2.5D blocks ONLY on the few existing footprints, scaled proportionally to footprint area, with natural roof planes and short shaded side walls, and keep every other parcel open.";

export const AXONOMETRIC_25D_SPARSE_SUFFIX =
  "Natural 2.5D aerial photograph, high-angle rooftop and short side-facade extrusion confined strictly to the existing footprints, preserving the open ground around them exactly as in input_image_0; keep the style to palette, surface materials and lighting only.";

export const SPARSE_STYLE_SCOPE_CLAUSE =
  "STYLE SCOPE: the art style affects palette, surface materials, and lighting only; it does not change building count, building size, placement, road layout, or the terrain type of open ground.";

// Cross-style COUNT LOCK shared by every style. The five styles are independent
// FLUX generations, so any density / architecture / vegetation-quantity noun in
// a style prompt ("clean street grids", "lush green parks", "dense tropical
// canopy") biased that style's building and tree counts. The count lock is
// style-neutral and class-safe (no water nouns on LAND/FOREST, no land or built
// nouns on WATER_ONLY) and pins counts/size/position to input_image_0.
export const COUNT_LOCK_CLAUSES = Object.freeze({
  LAND:
    "COUNT LOCK: keep the exact number, footprint size and position of every structure, road, parcel, park and vegetation feature visible in input_image_0 unchanged; the art style affects palette, surface materials and lighting only and must not add, remove, enlarge, shrink or relocate any structure, road, parcel or vegetation.",
  FOREST:
    "COUNT LOCK: keep the exact number, footprint size, position and extent of every canopy cluster, clearing, ridge and ground feature visible in input_image_0 unchanged; the art style affects palette, surface materials and lighting only and must not add, remove, enlarge, shrink or relocate any foliage or terrain.",
  WATER_STYLE:
    "COUNT LOCK: keep the exact number, footprint size and position of every structure, road, parcel, vegetation feature and shoreline visible in input_image_0 unchanged; the art style affects palette, surface materials and lighting only and must not add, remove, enlarge, shrink or relocate any structure, vegetation or shoreline.",
  WATER_ONLY:
    "COUNT LOCK: keep the exact number, size, position and extent of every shoreline, channel, open-water area and ripple pattern visible in input_image_0 unchanged; the art style affects palette, surface materials and lighting only and must not add, remove, enlarge, shrink or relocate any shoreline or open-water feature.",
});

export function countLockClause(cls) {
  return COUNT_LOCK_CLAUSES[cls] || "";
}

export const SPARSE_LOCK_REQUIRED = /FOOTPRINT LOCK:/;
export const SPARSE_SCOPE_REQUIRED =
  /STYLE SCOPE: the art style affects palette, surface materials,? and lighting only/i;
export const SPARSE_FORBIDDEN_RE =
  /\b(clean street grids?|across the whole frame|warm stone streets?|street alignment|edge-to-edge street alignment)\b/i;

export function sparseFootprintLock(builtFrac, restLabel = "open ground") {
  const frac = Math.max(0, Math.min(1, Number(builtFrac) || 0));
  const pct = Math.round(frac * 100);
  const blocks = Math.max(1, Math.round(frac * 256));
  return `FOOTPRINT LOCK: input_image_0 shows built structures on only about ${blocks} of 256 grid blocks (about ${pct}% of the frame). Render ONLY those existing footprints at the same positions, same sizes and same shapes, and keep every other block as ${restLabel} exactly as input_image_0 shows it.`;
}

export function sparseRetryLockClause(builtFrac) {
  const frac = Math.max(0, Math.min(1, Number(builtFrac) || 0));
  const pct = Math.round(frac * 100);
  const blocks = Math.max(1, Math.round(frac * 256));
  return `STRICT RETRY LOCK: a previous attempt invented buildings on open ground; this attempt must draw ONLY the ${blocks} existing footprint blocks (about ${pct}% of the frame) at their existing size, and leave at least ${100 - pct}% of the frame as open ground, fields and vegetation in their original layout; do NOT add any building, house, tower, block, street or paved lot that is not already visible in input_image_0.`;
}

// Per-quadrant location anchor for sparse built tiles, built from the same
// 16x16 built mask the gate uses. Placed after PRESERVE_ONLY_CLAUSE in the
// prompt so the model gets the footprints' position, not just their share.
export function describeSparseBuiltAnchor(builtMask) {
  if (!builtMask || !builtMask.data) return "";
  const G = builtMask.grid || 16;
  const half = Math.floor(G / 2);
  const quads = [
    ["upper-left", 0, 0],
    ["upper-right", half, 0],
    ["lower-left", 0, half],
    ["lower-right", half, half],
  ];
  const counts = quads.map(([name, x0, y0]) => {
    let c = 0;
    for (let y = 0; y < half; y++) {
      for (let x = 0; x < half; x++) if (builtMask.data[(y0 + y) * G + (x0 + x)]) c++;
    }
    return { name, c };
  });
  const total = counts.reduce((s, q) => s + q.c, 0);
  if (!total) return "";
  const hit = counts.filter((q) => q.c > 0);
  const empty = counts.filter((q) => q.c === 0).map((q) => q.name);
  const where = hit.map((q) => `${q.name} quadrant (${q.c} block${q.c === 1 ? "" : "s"})`).join(" and ");
  const emptyText = empty.length
    ? empty.length === 1
      ? `; the ${empty[0]} quadrant is entirely open ground`
      : `; the ${empty.slice(0, -1).join(", ")} and ${empty[empty.length - 1]} quadrants are entirely open ground`
    : "";
  return `Built footprints sit only in the ${where}${emptyText} (${total} of ${G * G} grid blocks).`;
}

// Canonical preserve-only sentence. Deliberately noun-neutral: it states the
// constraint without naming any forbidden object, so it survives every class
// noun audit (W5/W6) and is required by auditIso3dPrompt.
export const PRESERVE_ONLY_CLAUSE =
  "Restyle ONLY the features already visible in input_image_0; do not add, invent, enlarge, or relocate any content.";

// The 3D extrusion clause required for every built 2.5D prompt.
export const EXTRUSION_CLAUSE =
  "Extrude ONLY the building footprints already visible in input_image_0 into 2.5D blocks with crisp rooftops and short shaded side facades, scaled proportionally to footprint area and block density; leave every parcel without a building as plain open ground.";

// Audit anchor for EXTRUSION_CLAUSE (S3-missing-3d-extrusion).
export const EXTRUSION_REQUIRED =
  /Extrude ONLY the building footprints already visible in input_image_0 into 2\.5D blocks/i;

// LAND dry-negation clause paired with <style>_ref_land.jpg. It names the
// forbidden water objects in negation, so auditIso3dPrompt strips this exact
// sentence before the W5 noun scan. Any water noun outside it still fails W5.
export const DRY_LAND_CLAUSE =
  "Use input_image_1 (palette and surface swatch card) ONLY for dry palette, surface materials and lighting; it is a colour and material swatch with no scene, so NEVER copy or invent layout or geometry from it. Do not paint any water, sea, bay, harbour, river, lake, pond, shoreline, beach, or blue-teal wet patch anywhere on the tile.";

// Per-style roof material hints for the proxy roof-plane synthesis clause.
export const PROXY_ROOF_HINTS = Object.freeze({
  isometric: "warm terracotta clay and sandy-beige tile",
  studioghibli: "weathered terracotta and muted clay tile",
  cyberpunk: "slate-gray metal and composite panel",
  sinosphere: "dark slate and glazed charcoal-gray tile",
  rainforest: "warm terracotta and timber shingle",
});

// Proxy conditioning prompts keep the layout lock concise and shift the focus
// from copying the input plate to synthesizing roof planes: every marked
// footprint becomes a pitched gable or hip roof with a ridge line, sloped
// planes, eave overhangs with short cast shadows and varied roof materials,
// while the no-extra-building constraint stays explicit so sparse rows never
// re-trigger the invented-subdivision hallucination.
export function proxyRoofClause(style, { footprintCount = 0 } = {}) {
  const hint = PROXY_ROOF_HINTS[style] || "varied roof materials and tones";
  const count = Number.isFinite(Number(footprintCount)) && Number(footprintCount) > 0
    ? ` (exactly ${Math.round(Number(footprintCount))} marked footprints)`
    : "";
  return `ROOF SYNTHESIS: render every footprint marked on the input plate as a building with a pitched gable or hip roof — a clear ridge line, two or more visible sloped roof planes meeting at the ridge, crisp eave overhangs with short cast shadows, and varied ${hint} roof materials and tones across neighbouring roofs — with short shaded side walls beneath each roof. Even the smallest footprint must read as a pitched gable roof with a visible central ridge and two sloped roof planes, never a plain flat-topped cube. Keep every footprint at its exact position, size and count${count}, keep the open ground plain between them, and do not add, invent, merge or relocate any extra building, town, village or building cluster.`;
}

// Low-detail retry clause appended when interior roof-detail QA routes a flat
// proxy copy back through the style workflow (building_mask detached).
export function proxyDetailRetryClause(style) {
  const hint = PROXY_ROOF_HINTS[style] || "varied roof materials and tones";
  return `DETAIL RETRY: the previous attempt left flat, uniform roof slabs. Replace every flat slab with an articulated pitched gable or hip roof — a clearly visible crisp dark ridge line, separate sloped roof planes with a clearly lit side and a clearly shaded side, crisp dark eave lines, overlapping eave edges with short cast shadows, and visible panel seams, texture and varied ${hint} roof materials and tones. Keep every footprint at its exact position, size and count, keep the open ground plain between them, and add no extra buildings, town, village or building cluster.`;
}

// Building / tower nouns that may not appear when the tile has no building
// footprint (S3-built-noun-without-footprint). Narrower than LAND_OBJECT_WORDS:
// roads and parks are legitimate on an empty parcel, buildings are not.
export const BUILT_OBJECT_WORDS =
  /\b(building|buildings|tower|towers|skyscraper|skyscrapers|megabuilding|megabuildings|megablock|megablocks|high-rise|high-rises|highrise|highrises|house|houses|rooftop|rooftops|roof|roofs|facade|facades|crane|cranes|city block|city blocks)\b/i;

// 3D extrusion wording that a built 2.5D prompt must carry.
export const EXTRUSION_WORDS =
  /\b(2\.5D|3D|isometric|extrud\w*|axonometric|side facade|side facades)\b/i;

// Flat 2D wording that must not leak into a 3D prompt (S3-flat-2d-wording).
// "top-down" alone is allowed because 2.5D axonometric prompts stay top-down
// in plan; only explicit flat/nadir/2D phrasing is rejected.
export const FLAT2D_WORDS =
  /\b(flat 2D|2D map|flat map|flat top-down|flat nadir|strictly nadir|strict 90-degree|2D surface styling|zero 3D tilt|zero isometric projection)\b/i;

// ---------------------------------------------------------------------------
// Photoreal aerial vocabulary. The source plates are flat colour vector
// renders, so abstract words like "lifelike/realistic/detailed" do not give
// Klein physical cues. These class-safe clauses describe an actual aerial
// drone orthophoto: late-afternoon sunlight, atmospheric haze, physically
// based matte materials, neutral highlights with cool blue-grey sky fill in
// shadows, warm sunlit planes, contact AO and no flat vector fills / black
// outlines / plastic sheen. Material clauses are split by class so LAND and
// FOREST stay free of water nouns (W5), WATER_ONLY stays free of land/object
// nouns (W6) and footprint-free tiles carry no built nouns.
export const PHOTOREAL_AERIAL_CLAUSE =
  "High-resolution aerial drone orthophoto in natural late-afternoon sunlight, slight atmospheric haze, physically based matte materials, neutral daylight highlights with cooler blue-grey sky fill in shadows and slightly warmer sunlit planes, natural contact ambient occlusion, subtle color variation across adjacent surfaces, soft lens roll-off; no flat vector fills, no black outlines, no plastic sheen.";

export const PHOTOREAL_LAND_MATERIAL_CLAUSE =
  "Textured weathered asphalt roads with faint tire wear, painted lane markings and curb drainage; uneven residential roofs in terracotta tile, standing-seam metal and weathered slate with visible ridge lines, eaves, HVAC units and skylights; organic deciduous trees and irregular hedgerows with varied olive and deep forest canopy tones, visible branching gaps, and soft dappled shadows across patchy grass, dirt paths and manicured lawns; natural contact ambient occlusion where structures meet the ground and subtle color variation across adjacent roofs and yards.";

export const PHOTOREAL_EMPTY_LAND_MATERIAL_CLAUSE =
  "Textured weathered asphalt road surfaces with faint tire wear, painted lane markings and curb drainage; organic deciduous trees and irregular hedgerows with varied olive and deep forest canopy tones, visible branching gaps, and soft dappled shadows across patchy grass, dirt paths, manicured lawns and exposed soil; natural contact ambient occlusion where surfaces meet the ground and subtle color variation across adjacent parcels.";

export const PHOTOREAL_FOREST_MATERIAL_CLAUSE =
  "Organic deciduous and broadleaf trees and irregular hedgerows with varied olive and deep forest canopy tones, visible branching gaps, soft dappled shadows across patchy grass, ferns, mossy ground, dirt paths and rocky ridges; natural contact ambient occlusion where surfaces meet the ground and subtle color variation across adjacent canopies.";

export const PHOTOREAL_WATER_MATERIAL_CLAUSE =
  "Natural open water with subtle wind ripples, fine wave texture, soft sun glitter and sky-fill reflections, varied deep teal and turquoise tones; natural contact shading along the edges and subtle color variation across the surface.";

export function photorealClause({ cls = "LAND", hasBuilt = false } = {}) {
  let material;
  if (cls === "WATER_ONLY") material = PHOTOREAL_WATER_MATERIAL_CLAUSE;
  else if (cls === "FOREST") material = PHOTOREAL_FOREST_MATERIAL_CLAUSE;
  else if (cls === "WATER_STYLE") {
    material = (hasBuilt ? PHOTOREAL_LAND_MATERIAL_CLAUSE : PHOTOREAL_EMPTY_LAND_MATERIAL_CLAUSE) + " " + PHOTOREAL_WATER_MATERIAL_CLAUSE;
  } else material = hasBuilt ? PHOTOREAL_LAND_MATERIAL_CLAUSE : PHOTOREAL_EMPTY_LAND_MATERIAL_CLAUSE;
  return PHOTOREAL_AERIAL_CLAUSE + " " + material;
}

// Photographic style tokens used across every class. They keep the five style
// palettes and lighting identities (warm daylight, cool cyberpunk overcast,
// etc.) while using physical material/lighting vocabulary only; no SimCity /
// pixel-art / cel-shaded illustration, ink-outline or flat-color wording.
// Kept free of water words, built nouns and land-object nouns so the class
// audits (W5/W6/S3-built-noun-without-footprint) stay clean on every class.
export const ISO3D_PHOTO_STYLE_TOKENS = Object.freeze({
  isometric:
    "natural late-afternoon aerial drone photograph, neutral daylight, warm sandy-beige and pale limestone tones, weathered terracotta and slate tones, weathered grey lanes, muted olive-green parkland, physically based matte materials",
  studioghibli:
    "soft warm late-afternoon aerial photograph, cream-white plaster tones, mossy meadow-green, terracotta and weathered clay tones, sandy-beige paths, gentle golden sunlight with cool sky-fill shadows",
  cyberpunk:
    "bright overcast-daylight Cyberpunk aerial photograph, full-visibility overcast daylight with lifted open shadows and zero crushed blacks, desaturated slate-gray roadways, muted teal-green parkland, medium cool-gray ground across the whole frame with no beige or tan terrain, medium slate-blue and gunmetal (#3b4c5e, #54687a) upper surfaces with bright cyan (#00e5ff), magenta (#ff3385), and amber (#ffaa2b) accents restricted to upper surfaces, trim and window strips; preserve the overall brightness and contrast of input_image_0; do not darken the terrain or foliage",
  sinosphere:
    "bright late-afternoon aerial photograph of an East Asian city, dark-slate, lapis-teal, imperial-gold, warm stone and emerald-jade tones, physically based matte materials",
  rainforest:
    "warm late-afternoon aerial photograph of a tropical town, warm timber, terracotta, emerald foliage, coral-red blossom accents and warm stone tones, humid atmospheric depth",
});

// 2.5D surfaces per style. `built` is used only when the tile has building
// footprints; `empty` never names a building, tower, roof, or facade.
export const ISO3D_SURFACES = Object.freeze({
  isometric: {
    built: "sunlit terracotta tile and weathered slate rooftops with visible ridge lines and short shaded side walls, pale limestone and sandy-beige paving, weathered grey lanes with faint tire wear, muted olive-green parkland and natural tree canopies in late-afternoon light",
    empty: "pale limestone and sandy-beige open ground, weathered grey lanes with faint tire wear, muted olive-green grass and wild scrub with natural soft shadows",
  },
  studioghibli: {
    built: "warm late-afternoon terracotta clay and weathered timber rooftops with visible ridge lines and short shaded side walls, cream-white plaster walls, sandy-beige lanes and path edges, mossy meadow-green parkland and soft deciduous canopies",
    empty: "cream-white and sandy-beige open ground, mossy meadow-green grass, weathered sandy paths and soft deciduous foliage",
  },
  cyberpunk: {
    built: "bright overcast-daylight slate-blue and gunmetal rooftops with short sunlit and shaded side facades over medium cool-gray open ground matching the restyled upper districts (no beige or tan terrain), desaturated slate-gray roadways (#4f5a68) matching input_image_0, muted teal-green parkland, deep olive-teal tree clusters, and bright cyan, amber and magenta accents restricted to rooftops, trim and window strips",
    empty: "medium cool-gray open ground, desaturated slate-gray roadways (#4f5a68) matching input_image_0, muted teal-green parkland and deep olive-teal tree clusters",
  },
  sinosphere: {
    built: "bright late-afternoon dark-slate and glazed charcoal-grey rooftops with short shaded side facades, warm stone paving, weathered grey paved lanes matching input_image_0, and emerald-jade tree canopies",
    empty: "warm stone open ground and paving, weathered grey paved lanes matching input_image_0, emerald-jade grass and tree canopies",
  },
  rainforest: {
    built: "warm late-afternoon timber and terracotta rooftops with short shaded side facades, emerald tropical foliage accents, coral-red blossom accents, and warm stone paths matching input_image_0",
    empty: "warm stone paths and open ground matching input_image_0, with emerald tropical foliage accents and coral-red blossom accents",
  },
});

// Sparse-tile surfaces: same palette families as ISO3D_SURFACES.built, but
// without "clean street grids", "warm stone streets" or whole-frame terrain
// claims that contradict a sparse source tile.
export const ISO3D_SPARSE_SURFACES = Object.freeze({
  isometric:
    "sunlit terracotta and weathered slate rooftops with visible ridge lines and short shaded side walls, weathered grey lanes, muted olive-green vegetation and natural tree canopies in late-afternoon light",
  studioghibli:
    "warm late-afternoon terracotta clay and weathered timber rooftops with visible ridge lines and short shaded side walls, sandy-beige lanes, mossy green vegetation and soft deciduous canopies",
  cyberpunk:
    "bright overcast-daylight slate-blue and gunmetal rooftops with short sunlit and shaded side facades, desaturated slate-gray roadways (#4f5a68) on the existing roads, muted teal-green vegetation, deep olive-teal tree clusters, and bright cyan, amber and magenta accents restricted to rooftops, trim and window strips; medium cool-gray ground only on existing built surfaces, keeping open ground in input_image_0's natural colors",
  sinosphere:
    "bright late-afternoon dark-slate and glazed charcoal-grey rooftops with short shaded side facades, weathered grey paved lanes, and emerald-jade tree canopies",
  rainforest:
    "warm late-afternoon timber and terracotta rooftops with short shaded side facades, emerald tropical foliage accents with coral-red blossom accents, and warm stone paths",
});

// Sparse-tile style tokens: GLOBAL_STYLE_TOKENS with the cyberpunk whole-frame
// ground override scoped to existing built surfaces. Other styles keep their
// token verbatim (the sparse surface removes the remaining grid / street
// claims).
export const ISO3D_SPARSE_STYLE_TOKENS = Object.freeze(
  Object.fromEntries(
    ISO3D_STYLES.map((style) => [
      style,
      style === "cyberpunk"
        ? ISO3D_PHOTO_STYLE_TOKENS.cyberpunk.replace(
            "medium cool-gray ground across the whole frame with no beige or tan terrain",
            "medium cool-gray ground limited to the existing built surfaces (no beige or tan on built blocks; keep fields, scrub and vegetation in input_image_0's natural tones)"
          )
        : ISO3D_PHOTO_STYLE_TOKENS[style],
    ])
  )
);

// Proxy-row style tokens: same palette identities as ISO3D_PHOTO_STYLE_TOKENS
// but layout-neutral (no "East Asian city" / "tropical town" nouns that made
// independent per-style FLUX calls invent town clusters on sparse rows).
export const ISO3D_PROXY_STYLE_TOKENS = Object.freeze({
  isometric: ISO3D_PHOTO_STYLE_TOKENS.isometric,
  studioghibli: ISO3D_PHOTO_STYLE_TOKENS.studioghibli,
  cyberpunk: ISO3D_PHOTO_STYLE_TOKENS.cyberpunk,
  sinosphere: ISO3D_PHOTO_STYLE_TOKENS.sinosphere.replace("photograph of an East Asian city", "photograph with an East Asian palette"),
  rainforest: ISO3D_PHOTO_STYLE_TOKENS.rainforest.replace("photograph of a tropical town", "photograph with a tropical palette"),
});

// Proxy rows on sparse built tiles keep the layout-neutral proxy tokens but
// scope cyberpunk's whole-frame ground override to the existing built
// surfaces: the sparse audit (SPARSE_FORBIDDEN_RE) rejects "across the whole
// frame" on sparse tiles, and proxy + sparse tiles (built < 0.30, e.g.
// z15/16349_10925 at 0.293) route through both paths at once.
export const ISO3D_PROXY_SPARSE_STYLE_TOKENS = Object.freeze({
  ...ISO3D_PROXY_STYLE_TOKENS,
  cyberpunk: ISO3D_SPARSE_STYLE_TOKENS.cyberpunk,
});

// Target open-water colour per style. Aligned with the palette swatch cards
// (lib/iso3d_swatches.mjs) and the gate's per-style water envelopes. Cyberpunk
// uses a brighter cyan-teal (#1c9aa6, hue ~185) so the water tone separates
// from the navy-blue roofs (#154158 / #29526f, hue ~200-205) in the envelope.
// Studioghibli uses a saturated aqua-teal (#5fc4b0, hue ~168 s0.52) instead of
// pale mint, which the model also used for dry open fields on coastal tiles.
export const ISO3D_WATER_HEX = Object.freeze({
  isometric: "#60b3c3",
  studioghibli: "#5fc4b0",
  cyberpunk: "#1c9aa6",
  sinosphere: "#7faa92",
  rainforest: "#67a792",
});

export const ISO3D_WATER_SURFACES = Object.freeze({
  isometric: `calm uniform teal-blue open water (${ISO3D_WATER_HEX.isometric}) with subtle wind ripples, fine wave texture and soft sky-fill reflections`,
  studioghibli: `calm uniform aqua-teal open water (${ISO3D_WATER_HEX.studioghibli}) with subtle wind ripples, fine wave texture and soft sky-fill reflections`,
  cyberpunk: `calm steel-teal open water (${ISO3D_WATER_HEX.cyberpunk}) with subtle wind ripples, fine wave texture and soft sky-fill reflections`,
  sinosphere: `clear jade-teal open water (${ISO3D_WATER_HEX.sinosphere}) with subtle wind ripples, fine wave texture and soft sky-fill reflections`,
  rainforest: `calm uniform turquoise-jade open water (${ISO3D_WATER_HEX.rainforest}) with subtle wind ripples, fine wave texture and soft sky-fill reflections`,
});

/**
 * Route a 3D (2.5D axonometric) cell to its prompt class from measured class
 * fractions. Mirrors the preflight ordering: forest keeps the forest wording
 * while its verified water stays below FOREST_DEMOTE_MIN_WATER; heavy water
 * is WATER_ONLY; any coastal water is WATER_STYLE; dry land is LAND.
 */
export function routeIso3dClass({ waterFrac = 0, forestFrac = 0, builtFrac = 0 } = {}) {
  const water = Math.max(0, Number(waterFrac) || 0);
  const forest = Math.max(0, Number(forestFrac) || 0);
  const built = Math.max(0, Number(builtFrac) || 0);
  if (
    forest >= FOREST_MIN_COVER &&
    built <= FOREST_MAX_SOURCE_BUILT &&
    water < FOREST_DEMOTE_MIN_WATER
  ) {
    return "FOREST";
  }
  if (water >= WATER_FRACTION_HEAVY_WATER) return "WATER_ONLY";
  if (water >= COASTAL_PROMPT_MIN_WATER) return "WATER_STYLE";
  return "LAND";
}

function pctLabel(waterFrac, waterPctLabel) {
  if (waterPctLabel) return String(waterPctLabel);
  const pct = Math.round(Math.max(0, Number(waterFrac) || 0) * 100);
  return pct + "%";
}

/**
 * Audit a Stage 1 3D (2.5D axonometric) prompt.
 *  - runs the shared preflight audit (F2 full-bleed, W5 water nouns on
 *    LAND/FOREST, W6 land nouns on WATER_ONLY, W7 verified-water clause);
 *  - S3-flat-2d-wording: no flat 2D / nadir wording may appear;
 *  - S3-missing-3d-extrusion: a built LAND/WATER_STYLE prompt carries EXTRUSION_CLAUSE;
 *  - S3-built-noun-without-footprint: no built noun when hasBuilt is false;
 *  - S3-missing-preserve-clause: the canonical preserve-only sentence is present;
 *  - S3-water-class-without-water: a water class always has water.
 */
export function auditIso3dPrompt({
  prompt,
  promptClass,
  hasBuilt = false,
  builtFrac = 0,
  hasWater = true,
  bridgesOverWaterVerified = false,
} = {}) {
  const raw = String(prompt || "");
  // The LAND dry-negation clause names water only to forbid it; strip the exact
  // clause before the shared W5 noun scan.
  const baseScan = promptClass === "LAND" ? raw.replace(DRY_LAND_CLAUSE, " ") : raw;
  const base = auditPrompt({ promptClass, prompt: baseScan, bridgesOverWaterVerified });
  const failures = [...base.failures];
  const warnings = [...base.warnings];

  if (!ISO3D_CLASSES.includes(promptClass)) failures.push("S3-unknown-class");

  const flat = raw.match(FLAT2D_WORDS);
  if (flat) failures.push(`S3-flat-2d-wording:${flat[1]}`);

  if ((promptClass === "LAND" || promptClass === "WATER_STYLE") && hasBuilt) {
    if (!EXTRUSION_REQUIRED.test(raw)) failures.push("S3-missing-3d-extrusion");
  }
  if (!hasBuilt) {
    const m = raw.match(BUILT_OBJECT_WORDS);
    if (m) failures.push(`S3-built-noun-without-footprint:${m[1]}`);
  }
  if (!raw.includes(PRESERVE_ONLY_CLAUSE)) failures.push("S3-missing-preserve-clause");
  const sparseBuilt = hasBuilt && (promptClass === "LAND" || promptClass === "WATER_STYLE") && builtFrac >= ISO3D_BUILT_MIN_FRAC && builtFrac < SPARSE_BUILT_MAX_FRAC;
  if (sparseBuilt) {
    if (!SPARSE_LOCK_REQUIRED.test(raw)) failures.push("S3-sparse-missing-footprint-lock");
    if (!SPARSE_SCOPE_REQUIRED.test(raw)) failures.push("S3-sparse-missing-style-scope");
    const conflict = raw.match(SPARSE_FORBIDDEN_RE);
    if (conflict) failures.push(`S3-sparse-style-conflict:${conflict[1]}`);
  }
  if ((promptClass === "WATER_STYLE" || promptClass === "WATER_ONLY") && !hasWater) {
    failures.push("S3-water-class-without-water");
  }
  return { ok: failures.length === 0, failures: [...new Set(failures)], warnings };
}

/**
 * Build the 3D (2.5D axonometric) Stage 1 prompt for one tile.
 * Returns { style, promptClass, hasBuilt, hasWater, prompt, audit, ok }.
 * With strict=false the caller receives a failing audit instead of a throw;
 * strict (default) throws before any paid call can use an unaudited prompt.
 */
export function buildIso3dPrompt({
  style,
  promptClass = null,
  waterFrac = 0,
  forestFrac = 0,
  builtFrac = 0,
  waterPctLabel = "",
  bridgesLabel = "no",
  hasVerifiedWater = null,
  spatialAnchor = "",
  retryLock = false,
  proxyGeometry = false,
  proxyFootprintCount = 0,
  proxyDetailRetry = false,
  strict = true,
} = {}) {
  if (!ISO3D_STYLES.includes(style)) throw new Error(`Unknown iso3d style: ${style}`);
  const cls = promptClass || routeIso3dClass({ waterFrac, forestFrac, builtFrac });
  if (!ISO3D_CLASSES.includes(cls)) throw new Error(`Unknown prompt class: ${cls}`);

  const water = Math.max(0, Number(waterFrac) || 0);
  const built = Math.max(0, Number(builtFrac) || 0);
  const hasWater = hasVerifiedWater !== null ? !!hasVerifiedWater : water >= COASTAL_PROMPT_MIN_WATER;
  const hasBuilt = built >= ISO3D_BUILT_MIN_FRAC && (cls === "LAND" || cls === "WATER_STYLE");
  const sparseBuilt = hasBuilt && built < SPARSE_BUILT_MAX_FRAC;
  const styleTokenTable = proxyGeometry
    ? (sparseBuilt ? ISO3D_PROXY_SPARSE_STYLE_TOKENS : ISO3D_PROXY_STYLE_TOKENS)
    : (sparseBuilt ? ISO3D_SPARSE_STYLE_TOKENS : ISO3D_PHOTO_STYLE_TOKENS);
  const tokens = `Match the palette and surface swatch card in input_image_1 (${styleTokenTable[style]}).`;
  const proxyClause = proxyGeometry
    ? proxyRoofClause(style, { footprintCount: proxyFootprintCount }) + (proxyDetailRetry ? " " + proxyDetailRetryClause(style) : "")
    : "";
  const dryLandClause = DRY_LAND_CLAUSE;
  const photoClause = photorealClause({ cls, hasBuilt });
  const anchor = spatialAnchor ? ` ${String(spatialAnchor).trim()}` : "";
  const pct = pctLabel(water, waterPctLabel);
  const bridgesOverWaterVerified = bridgesLabel === "yes";
  const bridgeRule = bridgesOverWaterVerified
    ? " Preserve ONLY the real bridges, piers, or causeways explicitly visible in input_image_0."
    : "";

  const prefix = hasBuilt ? (sparseBuilt ? AXONOMETRIC_25D_SPARSE_PREFIX : ISO3D_PHOTO_BUILT_PREFIX) : AXONOMETRIC_25D_GROUND_PREFIX;
  const suffix = hasBuilt ? (sparseBuilt ? AXONOMETRIC_25D_SPARSE_SUFFIX : ISO3D_PHOTO_BUILT_SUFFIX) : AXONOMETRIC_25D_GROUND_SUFFIX;
  const surface = hasBuilt ? (sparseBuilt ? ISO3D_SPARSE_SURFACES[style] : ISO3D_SURFACES[style].built) : ISO3D_SURFACES[style].empty;
  const footprintLock = sparseBuilt ? sparseFootprintLock(built, cls === "WATER_STYLE" ? "open ground, fields, vegetation and water" : "open ground, fields and vegetation") : "";
  const styleScope = sparseBuilt ? SPARSE_STYLE_SCOPE_CLAUSE : "";
  const retryClause = sparseBuilt && retryLock ? sparseRetryLockClause(built) : "";
  const waterSurface = ISO3D_WATER_SURFACES[style];
  const builtPct = Math.max(0, Math.min(100, Math.round(built * 100)));
  // Coastal prompts keep an explicit share for water in both coverage sentences
  // so "the rest" never tells the model to turn a small bay into dry land.
  const restLand = cls === "WATER_STYLE"
    ? "open ground, water, roads, parks and vegetation"
    : "open ground, roads, parks and vegetation";
  const builtClause = hasBuilt
    ? ` ${EXTRUSION_CLAUSE} Built structures cover about ${builtPct}% of input_image_0; leave the remaining ${100 - builtPct}% as ${restLand} with no added structures.`
    : " Leave every parcel without existing structures as plain open ground.";
  // Sparse built tile: the model still filled open ground with new city blocks
  // on the 50-call v2 batch (19234_13526 desert, 7353_14597 scrub, 9657_12334
  // field) in the more illustrative styles, so the share is stated again.
  const sparseClause = hasBuilt && built < SPARSE_BUILT_MAX_FRAC
    ? ` IMPORTANT: built structures occupy only about ${builtPct}% of input_image_0 and the rest is ${cls === "WATER_STYLE" ? "open ground or water" : "open ground"}. Do NOT add or invent buildings, blocks, houses, towers or streets outside those existing footprints; keep at least ${100 - builtPct}% of the frame as ${cls === "WATER_STYLE" ? "open ground, fields, desert, scrub, vegetation or water" : "open ground, fields, desert, scrub and vegetation"} exactly where input_image_0 shows them.`
    : "";

  const denseClause = hasBuilt && built >= DENSE_BUILT_MIN_FRAC
    ? " " + denseBuiltClause(builtPct)
    : "";
  // Life details only where an existing urban fabric can host them: on sparse
  // built tiles (built < SPARSE_BUILT_MAX_FRAC) the cars/pedestrians wording
  // made FLUX invent a whole street grid and town on empty ground (z15/19187_13540
  // and z15/7325_14549 failed built-growth/halo on every seed, while the same
  // tiles passed without the clause). WATER_ONLY keeps its boats sentence.
  const lifeAllowed = !proxyGeometry && (cls === "WATER_ONLY" || (cls !== "FOREST" && hasBuilt && built >= SPARSE_BUILT_MAX_FRAC));
  const lifeClause = lifeAllowed ? tileLifeClause(cls, hasBuilt) : "";
  const greenCover = Math.max(0, Number(forestFrac) || 0);
  const parkTrees = greenCover >= PARK_TREE_MIN_COVER
    ? " " + (sparseBuilt ? SPARSE_TREE_CANOPY_CLAUSE : PARK_TREE_CLAUSE) + (cls === "WATER_STYLE"
        ? (sparseBuilt
          ? " Keep the foliage on the land parcels shown in input_image_0, not as a fringe along the water's edge."
          : " Keep the canopies on the green land parcels, not as a fringe along the water's edge.")
        : "")
    : "";
  // Placement-anchored framing vegetation for the two styles whose priors
  // suppress organic greenery (studioghibli, cyberpunk) on built rows.
  const fringeVegetation = hasBuilt ? styleFringeVegetationClause(style) : "";
  // Sparse tiles lock the open-ground surface per style so the foliage wording
  // never re-tints the empty lower ground.
  const groundLock = sparseBuilt ? " " + sparseGroundLockClause(style) : "";
  // Style-neutral count lock carried by every class and every style: pins the
  // number, footprint size and position of scene features to input_image_0 so
  // palette/linework styles cannot change the built / canopy massing.
  const countLock = countLockClause(cls);
  let prompt;
  if (cls === "LAND") {
    prompt = [
      prefix,
      footprintLock.trim(),
      tokens,
      `2.5D photographic surface materials: ${surface}.`,
      photoClause,
      styleScope.trim(),
      builtClause.trim(),
      sparseClause.trim(),
      retryClause.trim(),
      denseClause.trim(),
      parkTrees.trim(),
      fringeVegetation.trim(),
      groundLock.trim(),
      "The entire tile is dry solid ground.",
      PRESERVE_ONLY_CLAUSE,
      countLock,
      proxyClause.trim(),
      anchor.trim(),
      dryLandClause,
      suffix,
      FULL_BLEED_CLAUSE,
      lifeClause.trim(),
    ]
      .filter(Boolean)
      .join(" ");
  } else if (cls === "FOREST") {
    const waterClause = hasWater
      ? ` CRITICAL: ${pct} of input_image_0 is verified open water — keep it ONLY calm, empty, flat stylized water with NO structures on it.`
      : "";
    prompt = [
      AXONOMETRIC_25D_GROUND_PREFIX,
      tokens,
      `2.5D photographic surface materials: ${surface}.`,
      photoClause,
      "Render all green regions as dense, unbroken top-down aerial broadleaf tree canopies with matte leafy texture, natural dirt clearings and rocky ridges; zero structures, zero side-view trunks, zero conifer spires.",
      waterClause.trim(),
      "Solid dry ground everywhere outside any marked blue area.",
      PRESERVE_ONLY_CLAUSE,
      countLock,
      anchor.trim(),
      "Use input_image_1 (palette and surface swatch card) ONLY for canopy structure, foliage palette and surface tones; it is a colour and material swatch with no scene, so NEVER copy or invent layout or geometry from it.",
      AXONOMETRIC_25D_GROUND_SUFFIX,
      FULL_BLEED_CLAUSE,
    ]
      .filter(Boolean)
      .join(" ");
  } else if (cls === "WATER_ONLY") {
    const waterClause = hasWater
      ? ` CRITICAL: ${pct} of input_image_0 is verified open water — keep all blue water areas 100% calm, open, flat stylized water with ZERO structures inside. Keep water covering that same ${pct} share in the same location: never shrink, widen, or add water.`
      : "";
    prompt = [
      AXONOMETRIC_25D_WATER_PREFIX,
      tokens,
      `2.5D photographic surface materials: ${waterSurface} filling the regions marked as water in input_image_0, with natural shoreline edges matching input_image_0.`,
      photoClause,
      waterClause.trim(),
      "Keep all open water calm and open, with no structures on it.",
      bridgeRule.trim(),
      PRESERVE_ONLY_CLAUSE,
      countLock,
      anchor.trim(),
      "Use input_image_1 (palette and surface swatch card) ONLY for water colour, surface texture and lighting style; it is a colour and material swatch with no scene, so NEVER copy or invent layout or geometry from it. Do not widen or decorate the shoreline: no beach, no sand, no rocks, no trees, no land strip along the water's edge.",
      AXONOMETRIC_25D_WATER_SUFFIX,
      FULL_BLEED_CLAUSE,
      lifeClause.trim(),
    ]
      .filter(Boolean)
      .join(" ");
  } else {
    // WATER_STYLE - coastal / mixed, water present, land and water both styled.
    prompt = [
      prefix,
      footprintLock.trim(),
      tokens,
      `2.5D photographic surface materials: ${surface}, and ${waterSurface} where input_image_0 shows water.`,
      photoClause,
      styleScope.trim(),
      builtClause.trim(),
      sparseClause.trim(),
      retryClause.trim(),
      denseClause.trim(),
      parkTrees.trim(),
      fringeVegetation.trim(),
      groundLock.trim(),
      `CRITICAL: ${pct} of input_image_0 is verified open water marked as blue rippled water — keep all blue water areas 100% calm, open, flat stylized water with ZERO structures inside. Keep water covering that same ${pct} share in the same location: never shrink, widen, or add water.`,
      bridgeRule.trim(),
      UNIFIED_WATER_RULE,
      "Keep all remaining land dry solid ground.",
      PRESERVE_ONLY_CLAUSE,
      countLock,
      proxyClause.trim(),
      anchor.trim(),
      "Use input_image_1 (palette and surface swatch card) ONLY for style, surface palette, lighting and water palette; it is a colour and material swatch with no scene, so NEVER copy or invent layout or geometry from it. Keep the water boundary exactly where input_image_0 shows it: do not widen, shrink, or reshape the water; no rocks or tree fringe along the water's edge.",
      suffix,
      FULL_BLEED_CLAUSE,
      lifeClause.trim(),
    ]
      .filter(Boolean)
      .join(" ");
  }

  const audit = auditIso3dPrompt({
    prompt,
    promptClass: cls,
    hasBuilt,
    builtFrac: built,
    hasWater,
    bridgesOverWaterVerified,
  });
  if (strict && !audit.ok) {
    throw new Error(`iso3d prompt audit failed for ${style}/${cls}: ${audit.failures.join(", ")}`);
  }
  return { style, promptClass: cls, hasBuilt, hasWater, prompt, audit, ok: audit.ok };
}

// Class-specific style-ref life clauses consumed by scripts/iso3d_gen_refs.mjs:
// land/coast refs get crisp cars on the gray roads plus tiny styled pedestrians,
// water refs get a few small boats, forest refs stay pure canopy (empty string).
export const REF_TRAFFIC_CLAUSE =
  "Populate the gray roads with small, crisp, sharp-edged cars aligned parallel to the lane markings with subtle contact shadows, styled to match the scene. Add tiny, cleanly rendered pedestrians walking along sidewalks, waterfront walkways, and park paths, dressed in clothing matching the scene's style. Keep all outlines, edges, and textures sharp and consistent in scale with the existing buildings.";

export const REF_WATER_BOATS_CLAUSE =
  "Place a few small, distinct boats and watercraft in the open water, spaced apart and aligned with the gentle channel direction and ripple lines, with soft ripples and contact shadows, styled to match the scene and kept well clear of land and bridges. Keep all outlines, edges, and textures sharp and consistent in scale with the existing buildings. Do not add any shoreline, land, pier, dock, beach, bridge, island, or horizon - keep every boat fully inside the open water away from the frame edges.";

export function refSceneDetailClause(kind) {
  if (kind === "land" || kind === "coast") return REF_TRAFFIC_CLAUSE;
  if (kind === "water") return REF_WATER_BOATS_CLAUSE;
  return "";
}

// ---------------------------------------------------------------------------
// 4-stage decoupled fan-out prompt (Stage 2): short style-native restyle
// instruction conditioned on structure_map.png (input_image_0) + the style's
// master reference image (input_image_1). Stripped of the legacy GIS/swatch
// palette wording and class-specific material lists.
// ---------------------------------------------------------------------------
export const ISO3D_FANOUT_STYLE_TOKENS = Object.freeze({
  isometric:
    "crisp classic isometric pixel-art city illustration: sharp 1px dark outlines, sunlit varied rooftops, clean asphalt avenues, bright green pixel-art trees, clear blue-teal water",
  studioghibli:
    "hand-painted Studio Ghibli watercolor cel-shaded illustration: soft warm sunlight, cream-white plaster walls, mossy meadow greens, abundant lush green tree canopies, gentle slate-teal ink lines, terracotta clay roofs",
  cyberpunk:
    "even-lit daylight cyberpunk city: uniform light, no corner glow, gunmetal, concrete and yellow-ochre towers, teal steel, cyan and magenta neon, ink lines, green palm trees",
  sinosphere:
    "contemporary Chinese architectural illustration: sweeping upturned curved roofs, pearl-white scallop-shell civic halls, champagne-steel and rippled glass towers, jade-teal water, lush green pine trees, sakura gardens",
  rainforest:
    "lush vertical-forest timber habitat illustration: exposed honey-blonde glulam frames, cantilevered balconies cascading with emerald greenery, timber skybridges, coral-red blossom accents, dense tropical canopy",
});

// v19 locked style tokens: palette / material / linework only. Used on
// sparse, coastal, suburban and empty routes so urban hero-complex wording
// (civic halls, towers, megastructures, skybridges, avenues, courtyard
// gardens, waterways) cannot overwrite the individual footprints.
export const ISO3D_FANOUT_STYLE_TOKENS_LOCKED = Object.freeze({
  isometric:
    "crisp classic isometric pixel-art illustration: sharp 1px dark outlines, sunlit varied roof palette, bright green foliage accents, blue-teal tint",
  studioghibli:
    "hand-painted Studio Ghibli watercolor cel-shaded illustration: cream-white plaster tones, abundant leafy green trees, mossy palette, gentle slate-teal ink lines, terracotta accents",
  cyberpunk:
    "even-lit daylight cyberpunk: uniform light, no corner glow, concrete, gunmetal and yellow-ochre trim, cyan and magenta neon, ink lines, green palm trees",
  sinosphere:
    "contemporary Chinese architectural illustration: sweeping roofline palette, pearl-white and champagne-steel tones, rippled glass accents, jade-teal tint, lush green pine trees, sakura accents",
  rainforest:
    "lush tropical timber illustration: honey-blonde glulam tones, emerald foliage accents, coral-red blossom palette, dense canopy texture",
});

// v23 dense high-rise two-tier style clauses: on dense built tiles the priors
// of studioghibli / rainforest / isometric collapse urban fabric into low
// villages, forest floors or scattered boxes, so dense tiles get an explicit
// mid/high-rise continuous-block directive while sparse/coastal tiles keep
// the locked palette-only tokens.
export const ISO3D_FANOUT_DENSE_HIGHRISE_CLAUSES = Object.freeze({
  studioghibli:
    "Dense high-rise district: keep every tower as a mid- or high-rise with cream plaster facades, terracotta roof accents, rooftop gardens, balconies, abundant green street trees and shaded street canyons; no low cottages or village clusters.",
  cyberpunk:
    "Dense high-rise district: even-lit daylight gunmetal and yellow-ochre towers with layered podiums, neon signs, street canyons, green rooftop gardens and palm trees; uniform lighting, no corner glow.",
  sinosphere:
    "Dense high-rise district: continuous urban blocks with tall glass and steel towers, curved roof crowns, podiums, abundant green street trees and shaded street canyons; do not dissolve blocks into open plazas.",
  isometric:
    "Dense high-rise district: continuous urban blocks with a street grid, tall towers rising from podiums, bright green street trees and crisp shaded street canyons; no isolated scattered boxes.",
  rainforest:
    "Dense high-rise district: keep every tower as a mid- or high-rise timber tower with cascading balconies, rooftop gardens, skybridges and shaded street canyons; no low huts or forest-floor villages.",
});

// v24 six-tier tileset clauses: the batch passes tilesetTier from
// lib/iso3d_tiers.mjs so suburban, midrise, waterfront and pure tiles cannot
// inherit dense high-rise or sparse-coastal priors.
export const ISO3D_FANOUT_TIER_CLAUSES = Object.freeze({
  DENSE_HIGHRISE: ISO3D_FANOUT_DENSE_HIGHRISE_CLAUSES,
  SPARSE_COASTAL: Object.freeze({
    isometric: "",
    studioghibli: "",
    cyberpunk: "",
    sinosphere: "",
    rainforest: "",
  }),
  SUBURBAN_LOWRISE: Object.freeze({
    isometric: "Suburban low-rise: detached low-rise houses and cottages with pitched or flat modest 1-2 story roofs, dense rounded bright-green trees across yards and parks, no multi-story towers and no merged compounds.",
    studioghibli: "Suburban low-rise: detached low-rise houses and cottages with pitched or flat modest 1-2 story roofs, abundant lush green trees and gardens between every building, no multi-story towers and no merged compounds.",
    cyberpunk: "Suburban low-rise: detached low-rise houses with modest 1-2 story roofs, lit lanes, abundant emerald-green yard and park trees between every building, no multi-story towers and no merged compounds.",
    sinosphere: "Suburban low-rise: detached low-rise houses with modest 1-2 story pitched or flat roofs, abundant green pine trees and courtyards between every building, no multi-story towers and no merged compounds.",
    rainforest: "Suburban low-rise: detached low-rise houses and timber cottages with modest 1-2 story roofs, yard separation with garden trees between every building, no multi-story towers and no merged compounds.",
  }),
  URBAN_MIDRISE_GRID: Object.freeze({
    isometric: "Mid-rise street grid: continuous 2-6 story street blocks, consistent cornice lines, ground-floor retail, abundant bright-green street trees and parks, clean street canyons; no floating cottages, park-village clusters or isolated boxes.",
    studioghibli: "Mid-rise street grid: continuous 2-6 story street blocks, consistent cornice lines, ground-floor retail, abundant leafy green street trees and park canopies, clean street canyons; no floating cottages or park-village priors, no isolated boxes.",
    cyberpunk: "Mid-rise street grid: continuous 2-6 story street blocks, consistent cornice lines, ground-floor retail, abundant emerald-green street trees and park canopies, clean street canyons; no floating cottages, park-village clusters or isolated blocks.",
    sinosphere: "Mid-rise street grid: continuous 2-6 story street blocks, consistent cornice lines, ground-floor retail and street frontage, clean street canyons; no floating cottages or park-village priors, no isolated boxes.",
    rainforest: "Mid-rise street grid: continuous 2-6 story street blocks, consistent cornice lines, ground-floor retail and street frontage, clean street canyons; no floating cottages or park-village priors, no forest-floor villages.",
  }),
  MIXED_WATERFRONT_CANAL: Object.freeze({
    isometric: "Mixed waterfront: distinct seawall and promenade boundary along the water mask, low-to-mid-rise structures flush with land footprints, shoreline foam and ripple cues on the water surface only; preserve water surface, do not convert water into sand or plazas.",
    studioghibli: "Mixed waterfront: distinct seawall and promenade boundary along the water mask, low-to-mid-rise waterfront buildings flush with land footprints, shoreline foam and ripple cues on the water surface only; preserve water surface, do not convert water into sand or plazas.",
    cyberpunk: "Mixed waterfront: distinct seawall and promenade boundary along the water mask, low-to-mid-rise waterfront blocks flush with land footprints, neon ripple cues on the water surface only; preserve water surface, do not convert water into sand or plazas.",
    sinosphere: "Mixed waterfront: distinct seawall and promenade boundary along the water mask, low-to-mid-rise waterfront structures flush with land footprints, canal foam and ripple cues on the water surface only; preserve water surface, do not convert water into sand or plazas.",
    rainforest: "Mixed waterfront: distinct seawall and promenade boundary along the water mask, low-to-mid-rise waterfront buildings flush with land footprints, shoreline foam and ripple cues on the water surface only; preserve water surface, do not convert water into sand or plazas.",
  }),
  PURE_WATER_OPEN_TERRAIN: Object.freeze({
    isometric: "Empty open terrain and water: zero buildings, towers, domes or timber structures; continuous textured terrain and water to the tile edges.",
    studioghibli: "Empty open terrain and water: zero buildings, towers, domes or timber structures; continuous painted terrain and water to the tile edges.",
    cyberpunk: "Empty open terrain and water: zero buildings, towers, domes or timber structures; continuous textured terrain and water to the tile edges.",
    sinosphere: "Empty open terrain and water: zero buildings, towers, domes or timber structures; continuous terrain and water surface to the tile edges.",
    rainforest: "Empty open terrain and water: zero buildings, towers, domes or timber structures; continuous tropical terrain and water to the tile edges.",
  }),
  FOREST_CANOPY: Object.freeze({
    isometric: "Forest canopy: uninterrupted multilayer tree cover in the style foliage tones, rounded crowns and shaded understory, zero buildings, zero roads, zero clearings except existing open ground.",
    studioghibli: "Forest canopy: dense hand-painted woodland canopy in mossy green palettes with layered rounded crowns and soft cast shadows, zero buildings, zero roads, zero clearings except existing open ground.",
    cyberpunk: "Forest canopy: dense dark-green urban woodland canopy with cool-tinted foliage clusters and shadowed understory, zero buildings, zero roads, zero clearings except existing open ground.",
    sinosphere: "Forest canopy: continuous layered woodland canopy in muted ink-green palette, rounded pine and broadleaf crowns, zero buildings, zero roads, zero clearings except existing open ground.",
    rainforest: "Forest canopy: dense tropical rainforest canopy with layered large crowns, blossom accents and deep green understory, zero buildings, zero roads, zero clearings except existing open ground.",
  }),
  LOGISTICS_INDUSTRIAL_PORT: Object.freeze({
    isometric: "Industrial logistics district: low 1-2 story flat-roofed warehouses and sheds, paved loading yards and parking aprons, linear container and rail rows, cranes and docks along any water edge; no towers, no residential roofs, no street canyon or courtyard blocks.",
    studioghibli: "Industrial logistics district: low 1-2 story flat-roofed warehouses and sheds, paved loading yards, container and rail rows, cranes and docks along any water edge; no towers, no residential roofs, no street canyon or courtyard blocks.",
    cyberpunk: "Industrial logistics district: low 1-2 story flat-roofed warehouse blocks and sheds with lit loading docks, paved yards, container stacks and rail rows; no towers, no residential roofs, no street canyon or courtyard blocks.",
    sinosphere: "Industrial logistics district: low 1-2 story flat-roofed warehouses and sheds, paved loading yards, container rows, cranes and docks along any water edge; no towers, no residential roofs, no street canyon or courtyard blocks.",
    rainforest: "Industrial logistics district: low 1-2 story flat-roofed timber-and-metal warehouses and sheds, paved yards, container rows, docks along any water edge; no towers, no residential roofs, no street canyon or courtyard blocks.",
  }),
  BARREN_OPEN_TERRAIN: Object.freeze({
    isometric: "Open barren terrain: empty desert, rock or scrub ground with continuous dry earth texture and subtle ridgelines; zero buildings, towers, domes or structures.",
    studioghibli: "Open barren terrain: empty sunlit desert, rock or dry scrub ground with soft painted earth texture; zero buildings, towers, domes or structures.",
    cyberpunk: "Open barren terrain: empty dusty rock and scrub wasteland with gritty ground texture; zero buildings, towers, domes or structures.",
    sinosphere: "Open barren terrain: empty desert, rocky plateau or dry scrub with ink-wash earth texture; zero buildings, towers, domes or structures.",
    rainforest: "Open barren terrain: empty dry scrub, exposed rock or sandy clearing with natural earth texture; zero buildings, towers, domes or structures.",
  }),
  INSTITUTIONAL_CAMPUS: Object.freeze({
    isometric: "Institutional campus: large freestanding pavilions and halls with internal courtyards and plazas, lawns, tree clusters and pale paths; no row houses, no dense street walls, no towers.",
    studioghibli: "Institutional campus: large freestanding plaster halls and pavilions with internal courtyards, green lawns, rounded trees and winding paths; no row houses, no dense street walls, no towers.",
    cyberpunk: "Institutional campus: large freestanding civic and campus blocks with internal courts, paved plazas, planted lawns and sparse trees; no row houses, no dense street walls, no towers.",
    sinosphere: "Institutional campus: large freestanding halls and pavilions with internal courtyards, gardens, tree clusters and stone paths; no row houses, no dense street walls, no towers.",
    rainforest: "Institutional campus: large freestanding timber pavilions with internal courtyards, garden lawns, tropical trees and paths; no row houses, no dense street walls, no towers.",
  }),
  HISTORIC_ROW_LOWRISE: Object.freeze({
    isometric: "Historic low-rise row fabric: attached 1-3 story townhouses with continuous row roofs, party walls, fine-grain lanes and small courtyards; no high-rise towers, no modern mega-blocks.",
    studioghibli: "Historic low-rise row fabric: attached 1-3 story plaster townhouses with continuous tiled row roofs, party walls and narrow lanes; no high-rise towers, no modern mega-blocks.",
    cyberpunk: "Historic low-rise row fabric: attached 1-3 story brick townhouses with continuous row roofs, party walls, narrow lanes and small courtyards; no high-rise towers, no modern mega-blocks.",
    sinosphere: "Historic low-rise row fabric: attached 1-3 story row houses with continuous dark-tile roofs, party walls, narrow lanes and courtyards; no high-rise towers, no modern mega-blocks.",
    rainforest: "Historic low-rise row fabric: attached 1-3 story timber shophouses with continuous roofs, party walls and narrow lanes; no high-rise towers, no modern mega-blocks.",
  }),
  WATER_DOMINANT_ARCHIPELAGO: Object.freeze({
    isometric: "Water-dominant archipelago: small islands and piers with low-to-mid-rise structures flush with land, hard seawall edges and shoreline foam cues; preserve open water everywhere, no mainland street grid, no bridges or plazas over water.",
    studioghibli: "Water-dominant archipelago: small painted islands and piers with low-to-mid-rise houses flush with land, hard seawall edges and soft ripples; preserve open water everywhere, no mainland street grid, no bridges or plazas over water.",
    cyberpunk: "Water-dominant archipelago: small island blocks and pier structures with low-to-mid-rise buildings flush with land, hard seawall edges and neon ripples; preserve open water everywhere, no mainland street grid, no bridges or plazas over water.",
    sinosphere: "Water-dominant archipelago: small islands and piers with low-to-mid-rise buildings flush with land, hard seawall edges and canal ripple cues; preserve open water everywhere, no mainland street grid, no bridges or plazas over water.",
    rainforest: "Water-dominant archipelago: small tropical islands and piers with low-to-mid-rise structures flush with land, hard seawall edges and shoreline ripples; preserve open water everywhere, no mainland street grid, no bridges or plazas over water.",
  }),
});

export const ISO3D_FANOUT_TIER_LOCKS = Object.freeze({
  SPARSE_COASTAL: "Scale lock: micro-scale 1-story footprints matching dot area, no multi-story villas, no towers, contained strictly inside tile edges; input_image_1 palette/texture only.",
  SUBURBAN_LOWRISE: "Height lock: detached 1-2 story houses only, no towers and no merged compounds; input_image_1 palette/texture only.",
  URBAN_MIDRISE_GRID: "Height lock: continuous 2-6 story street blocks with cornice lines; input_image_1 palette/texture only.",
  MIXED_WATERFRONT_CANAL: "Height lock: low-to-mid-rise waterfront buildings flush with land footprints, preserve water surface; input_image_1 palette/texture only.",
  PURE_WATER_OPEN_TERRAIN: "Scale lock: zero buildings, zero towers, zero domes and no timber structures, terrain and water only; input_image_1 palette/texture only.",
  FOREST_CANOPY: "Zero-structure lock: forest canopy only, zero buildings, zero towers, zero roads; input_image_1 palette/texture only.",
  LOGISTICS_INDUSTRIAL_PORT: "Height lock: low 1-2 story flat industrial sheds only, no towers or residential blocks; input_image_1 palette/texture only.",
  BARREN_OPEN_TERRAIN: "Scale lock: zero buildings, zero towers, terrain only; input_image_1 palette/texture only.",
  INSTITUTIONAL_CAMPUS: "Height lock: low-to-mid-rise campus pavilions with lawns and paths, no towers or row houses; input_image_1 palette/texture only.",
  HISTORIC_ROW_LOWRISE: "Height lock: attached 1-3 story row houses with party walls, no towers; input_image_1 palette/texture only.",
  WATER_DOMINANT_ARCHIPELAGO: "Height lock: low-to-mid-rise island structures flush with land, preserve open water, no mainland grid or bridges; input_image_1 palette/texture only.",
});

// v19 anti-hallucination negative: no invented pavilions, ponds, plazas or
// diagonal roads beyond the individual footprints in input_image_0.
export const ISO3D_FANOUT_NO_HALLUCINATION_DIRECTIVE =
  "no pavilions, ponds, plazas or diagonal roads";

export const ISO3D_FANOUT_PROMPT_MAX_CHARS = 1400;

// Explicit surface directives for non-built regions on COASTAL_SPARSE tiles
// (water, open land, and the dry-land guard when the plate has no open water).
export const ISO3D_FANOUT_SURFACE_DIRECTIVES = Object.freeze({
  water: "deep stylized coastal water, soft ripples, shoreline foam, style-matched reflections",
  openLand: "textured beach, grass scrub, low promenade paving; keep shoreline water",
  dry: "keep dry land dry with ground texture; no painted sea or lakes",
  texture: "paint ground texture (grass, sand, paving, shadows) on every open parcel; never flat fills",
});

// v14 biome-tier directives: input_image_1 is the biome reference matched to
// the measured building coverage (lib/iso3d_sparse_refs.mjs biomeRefName).
export const ISO3D_FANOUT_BIOME_DIRECTIVES = Object.freeze({
  URBAN_DENSE: "",
  SUBURBAN_MIXED: "input_image_1 palette: low-rise suburban tones; no towers, domes or high-rises.",
  EMPTY_PLAINS_COASTAL: "input_image_1 palette: open plains and shore tones; zero buildings, towers, domes or timber.",
});

// v17 scale-locked prompting: the style reference is palette/texture only and
// every sparse/coastal/suburban building stays a micro-scale 1-story footprint.
export const ISO3D_FANOUT_SCALE_LOCK_DIRECTIVE =
  "Scale lock: micro-scale 1-story footprints matching dot area, no multi-story villas, no towers, contained strictly inside tile edges; input_image_1 palette/texture only.";

export const ISO3D_FANOUT_EMPTY_SCALE_LOCK_DIRECTIVE =
  "Scale lock: no buildings, no multi-story villas, no towers, all surfaces contained strictly inside tile edges; input_image_1 palette/texture only.";

// v18 1:1 box-to-roof layout lock: one separate structure per outlined box,
// flush edges, no compounds and no road/plaza reclassification.
export const ISO3D_FANOUT_LAYOUT_LOCK_DIRECTIVE =
  "strict 1-to-1 footprint alignment, roofs flush with box edges, separate structures per box, no merging boxes into one compound, do not turn boxes into roads";

// v15 Stage 1 geometry-only pass (two-stage fan-out): renders the structure
// plate into a clean neutral architectural base with NO style reference
// (input_image_0 = structure_map.png only, input_image_1 omitted), so the
// buildings and open ground exist before any style/biome reference is applied.
export const ISO3D_GEOMETRY_PASS_PROMPT_MAX_CHARS = 900;
export const ISO3D_GEOMETRY_PASS_PROMPT =
  "Render the 2.5D axonometric map structure plate in input_image_0 as a clean neutral architectural base model: extrude footprints as micro-scale low 1-story blocks (height well under width), no multi-story villas or towers, contained strictly inside tile edges; strict 1-to-1 footprint alignment, roofs flush with box edges, separate structures per box, no merging boxes into one compound, do not turn boxes into roads; no pavilions, courtyards, ponds, plazas or diagonal roads; keep every road centerline as a plain grey lane and marked water as calm flat water; keep open ground plain and empty between outlined footprints; add no buildings, towers, domes, timber frames, landmarks, trees or vehicle clusters not outlined in input_image_0; neutral light-grey and white materials, soft daylight shading, crisp full-bleed isometric map view; no text, no borders, no frame.";

export function auditIso3dGeometryPassPrompt({ prompt = ISO3D_GEOMETRY_PASS_PROMPT, maxChars = ISO3D_GEOMETRY_PASS_PROMPT_MAX_CHARS } = {}) {
  const failures = [];
  const text = String(prompt || "");
  if (!text.trim()) failures.push("empty");
  if (text.length > maxChars) failures.push("too-long");
  if (!text.includes("input_image_0")) failures.push("missing-input0");
  if (text.includes("input_image_1")) failures.push("unexpected-input1");
  if (/#[0-9a-f]{6}/i.test(text)) failures.push("hex-palette-wording");
  if (/swatch/i.test(text)) failures.push("swatch-wording");
  if (/\bGIS\b/i.test(text)) failures.push("gis-wording");
  if (/photo(graph)?|aerial drone/i.test(text)) failures.push("photo-wording");
  if (!text.includes("no pavilions, courtyards, ponds, plazas or diagonal roads")) failures.push("missing-negative-layout");
  return { ok: failures.length === 0, failures, length: text.length };
}

export function buildIso3dGeometryPassPrompt({ strict = true, maxChars = ISO3D_GEOMETRY_PASS_PROMPT_MAX_CHARS } = {}) {
  const prompt = ISO3D_GEOMETRY_PASS_PROMPT;
  const audit = auditIso3dGeometryPassPrompt({ prompt, maxChars });
  if (strict && !audit.ok) throw new Error("iso3d geometry pass prompt audit failed: " + audit.failures.join(", "));
  return { prompt, audit, ok: audit.ok };
}
export function auditIso3dFanoutPrompt({ prompt, style = null, promptClass = "LAND", maxChars = ISO3D_FANOUT_PROMPT_MAX_CHARS } = {}) {
  const failures = [];
  const text = String(prompt || "");
  if (!text.trim()) failures.push("empty");
  if (text.length > maxChars) failures.push("too-long");
  if (!text.includes("input_image_0")) failures.push("missing-input0");
  if (!text.includes("input_image_1")) failures.push("missing-input1");
  if (style && ISO3D_FANOUT_STYLE_TOKENS[style] && !text.includes(ISO3D_FANOUT_STYLE_TOKENS[style]) && !(ISO3D_FANOUT_STYLE_TOKENS_LOCKED[style] && text.includes(ISO3D_FANOUT_STYLE_TOKENS_LOCKED[style]))) failures.push("missing-style-tokens");
  if (!text.includes("no pavilions, ponds, plazas or diagonal roads")) failures.push("missing-negative-layout");
  if (/#[0-9a-f]{6}/i.test(text)) failures.push("hex-palette-wording");
  if (/\bGIS\b/i.test(text)) failures.push("gis-wording");
  if (/photo(graph)?|aerial drone/i.test(text)) failures.push("photo-wording");
  return { ok: failures.length === 0, failures, length: text.length };
}

export function buildIso3dFanoutPrompt({
  style,
  promptClass = "LAND",
  waterFrac = 0,
  builtFrac = 0,
  forestFrac = 0,
  densityClass = null,
  route = "STANDARD",
  biomeTier = null,
  tilesetTier = null,
  geometrySource = "structure",
  strict = true,
} = {}) {
  if (!ISO3D_STYLES.includes(style)) throw new Error(`Unknown iso3d style: ${style}`);
  const cls = ISO3D_CLASSES.includes(promptClass) ? promptClass : "LAND";
  const water = Math.max(0, Number(waterFrac) || 0);
  const built = Math.max(0, Number(builtFrac) || 0);
  const density = densityClass || (built >= SPARSE_BUILT_MAX_FRAC ? "DENSE" : "SPARSE");
  const tier = tilesetTier && ISO3D_FANOUT_TIER_CLAUSES[tilesetTier] ? tilesetTier : null;
  const tierClause = tier && ISO3D_FANOUT_TIER_CLAUSES[tier] ? (ISO3D_FANOUT_TIER_CLAUSES[tier][style] || "") : "";
  const tierLock = tier ? (ISO3D_FANOUT_TIER_LOCKS[tier] || "") : "";
  const coastal = tier ? (tier === "SPARSE_COASTAL" && route === "COASTAL_SPARSE") : route === "COASTAL_SPARSE";
  // v19: sparse / coastal / suburban / empty routes are style-locked to
  // palette, material and linework tokens only, never urban hero complexes.
  const lockedStyle = tier
    ? (tier === "SPARSE_COASTAL" || tier === "SUBURBAN_LOWRISE" || tier === "FOREST_CANOPY" || tier === "BARREN_OPEN_TERRAIN" || tier === "PURE_WATER_OPEN_TERRAIN" || biomeTier === "EMPTY_PLAINS_COASTAL")
    : (coastal || density === "SPARSE" || biomeTier === "SUBURBAN_MIXED" || biomeTier === "EMPTY_PLAINS_COASTAL");
  const tokens = lockedStyle ? ISO3D_FANOUT_STYLE_TOKENS_LOCKED[style] : ISO3D_FANOUT_STYLE_TOKENS[style];
  const renderInput = geometrySource === "render";
  const hasWater = cls === "WATER_STYLE" || cls === "WATER_ONLY" || water >= COASTAL_PROMPT_MIN_WATER;
  const D = ISO3D_FANOUT_SURFACE_DIRECTIVES;
  const biomeDirective = biomeTier && ISO3D_FANOUT_BIOME_DIRECTIVES[biomeTier] ? ISO3D_FANOUT_BIOME_DIRECTIVES[biomeTier] : "";
  const refKind = "palette and linework swatch";
  const baseClause = renderInput
    ? `Restyle the rendered 2.5D map in input_image_0 as ${tokens}; input_image_1 (${refKind}) palette, texture, linework only, never layout.`
    : `Restyle input_image_0 axonometric map structure plate as ${tokens}; input_image_1 (${refKind}) palette, texture, linework only, never layout.`;
  const layoutClause = `Layout lock: ${ISO3D_FANOUT_LAYOUT_LOCK_DIRECTIVE}.`;
  const keepClause = renderInput
    ? `Keep every building, roof, road and water from input_image_0 in place; add no new buildings; ${ISO3D_FANOUT_NO_HALLUCINATION_DIRECTIVE}. ${layoutClause}`
    : `Keep every footprint, road and water in input_image_0 in place and size; ${ISO3D_FANOUT_NO_HALLUCINATION_DIRECTIVE}. ${layoutClause}`;
  const tileDense = tier
    ? (tier === "DENSE_HIGHRISE" || tier === "URBAN_MIDRISE_GRID" || tier === "MIXED_WATERFRONT_CANAL" || tier === "LOGISTICS_INDUSTRIAL_PORT" || tier === "INSTITUTIONAL_CAMPUS" || tier === "HISTORIC_ROW_LOWRISE" || tier === "WATER_DOMINANT_ARCHIPELAGO")
    : density === "DENSE";
  const tileClause = cls === "FOREST"
    ? "Render the green areas as dense unbroken tree canopy with no buildings."
    : renderInput
      ? (coastal
          ? "Sparse coastal: keep only input_image_0 buildings, open land open, no skylines."
          : tileDense
            ? "dense built tile: keep the input_image_0 urban fabric and refine roofs/facades without changing layout."
            : "sparse tile: keep open land open, do not add new building clusters.")
      : (coastal
          ? "Sparse coastal: draw only outlined footprints, open land open, no skylines."
          : tileDense
            ? "dense built tile: fill the existing urban fabric with detailed buildings."
            : "sparse tile: keep open land open, do not add new building clusters.");
  const denseHighRise = tier
    ? tier === "DENSE_HIGHRISE"
    : (!coastal && cls !== "FOREST" && density === "DENSE" && biomeTier !== "SUBURBAN_MIXED" && biomeTier !== "EMPTY_PLAINS_COASTAL");
  const scaleLock = tierLock || (biomeTier === "EMPTY_PLAINS_COASTAL" || (built < ISO3D_BUILT_MIN_FRAC && biomeTier !== "SUBURBAN_MIXED")
    ? ISO3D_FANOUT_EMPTY_SCALE_LOCK_DIRECTIVE
    : ((style === "sinosphere" && denseHighRise) ? "" : (coastal || density === "SPARSE" || biomeTier === "SUBURBAN_MIXED" ? ISO3D_FANOUT_SCALE_LOCK_DIRECTIVE : "")));
  const parkTile = cls !== "FOREST" && Math.max(0, Number(forestFrac) || 0) >= 0.40;
  const denseClause = denseHighRise ? (ISO3D_FANOUT_DENSE_HIGHRISE_CLAUSES[style] || "") : "";
  const activeTierClause = denseClause || tierClause;
  const parkLockClause = parkTile
    ? (style === "rainforest"
      ? "Upper contoured roofs are bare terracotta and timber with zero canopy cover; scatter natural trees across open park."
      : style === "studioghibli"
        ? "Upper contoured cluster roofs are warm terracotta, timber, and stone, never green foliage; keep the lower green park open."
        : style === "sinosphere"
          ? "Keep dense multi-story pearl-white, champagne-steel, and rippled-glass buildings with crisp ink-lined upturned curved roofs, fine window grids, and sakura accents filling the entire upper contoured cluster; keep the lower open green park free of buildings or roads."
          : "Keep dense multi-story buildings filling the entire upper contoured urban cluster; leave the open green park free of buildings or roads.")
    : (tier === "MIXED_WATERFRONT_CANAL"
      ? (style === "isometric" || style === "rainforest" || style === "sinosphere"
        ? "Water strictly top-left of seawall; lower-right flat is dry tan sand, zero lower water."
        : "Water only in upper channel; dry flats stay tan earth, never flooded.")
      : "");
  const parts = [
    baseClause,
    keepClause,
    tileClause,
    activeTierClause,
    parkLockClause,
    ...(coastal
      ? [
          hasWater
            ? `Surface materials - water: ${D.water}. Open land: ${D.openLand}.`
            : `Surface materials - open land: ${D.openLand}. ${D.dry}.`,
          hasWater ? "Keep the marked water areas open, calm and free of buildings." : "Keep dry land dry with no painted water.",
          `${D.texture}.`,
        ]
      : [hasWater ? "Keep the marked water areas open, calm and free of buildings." : "Keep dry land dry with no painted water."]),
    biomeDirective,
    scaleLock,
    "Full-bleed isometric map art; no text, no borders, no frame.",
  ];
  const prompt = parts.filter(Boolean).join(" ");
  const audit = auditIso3dFanoutPrompt({ prompt, style, promptClass: cls, maxChars: ISO3D_FANOUT_PROMPT_MAX_CHARS });
  if (strict && !audit.ok) throw new Error(`iso3d fanout prompt audit failed for ${style}/${cls}: ${audit.failures.join(", ")}`);
  return { style, promptClass: cls, densityClass: density, route: coastal ? "COASTAL_SPARSE" : "STANDARD", biomeTier: biomeTier || null, tilesetTier: tier, tierClause: activeTierClause || null, geometrySource: renderInput ? "render" : "structure", hasBuilt: built >= ISO3D_BUILT_MIN_FRAC, hasWater, lockedStyle, styleTokens: tokens, denseHighRise: !!denseClause, denseClause: denseClause || null, layoutLock: ISO3D_FANOUT_LAYOUT_LOCK_DIRECTIVE, scaleLock: scaleLock || null, prompt, audit, ok: audit.ok };
}

export {

  WATER_WORDS,

  LAND_OBJECT_WORDS,

  AXONOMETRIC_25D_PREFIX,

  AXONOMETRIC_25D_SUFFIX,

};
