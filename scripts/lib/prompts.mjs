// Prompt bodies for the Klein 4B render, moved out of fixwater_klein4b.mjs so
// preflight can audit the exact string that will be paid for.
//
// The four classes are deliberately disjoint noun sets (artwork/agents.md
// section 15 rules 4-6):
//   LAND       - urban, water-free (dark forest shadows read as fake ocean)
//   FOREST     - foliage only, no urban nouns, no water nouns
//   WATER_STYLE- coastal, mixed, water is allowed
//   WATER_ONLY - >= 70% verified water, zero building/tower/house/street words
//
// Every prompt ends with FULL_BLEED_CLAUSE. That clause is the F2 gate: a prompt
// without it is where the framed-picture and fog-border class shipped.

import { FULL_BLEED_CLAUSE, auditPrompt } from "./preflight.mjs";
import { THEMES } from "./themes.mjs";
import { classSafeThemeDetail } from "./hybrid_prompt.mjs";
import { decodeBlockMap } from "./cover_classify.mjs";
import { regionalUrbanBlock, regionForCity, REGIONAL_PRESETS } from "./regional_presets.mjs";

export { FULL_BLEED_CLAUSE, regionalUrbanBlock, regionForCity, REGIONAL_PRESETS };

export const NADIR_PREFIX =
  "Strict 90-degree vertical nadir satellite map illustration, flat top-down orthographic plan view looking straight down at the ground, zero 3D tilt, zero isometric projection. Exactly preserve the spatial layout, boundaries, and color regions of input_image_0.";

export const NADIR_SUFFIX =
  "Clean 2D vector cartography style, flat cel-shaded colors, overhead nadir perspective.";

export const AXONOMETRIC_25D_PREFIX =
  "High-angle 65-to-75-degree 2.5D axonometric top-down city map illustration preserving exact ground-plan footprint alignment, street grid coordinates, and color regions of input_image_0. Extrude ONLY urban buildings on land parcels with crisp rooftop detail and short shaded side facades scaled proportionally to footprint area and block density without vertical stretching or perspective vanishing points.";

export const AXONOMETRIC_25D_SUFFIX =
  "Crisp 2.5D axonometric city illustration, high-angle rooftop and short side-facade extrusion confined strictly to urban parcels, continuous edge-to-edge street alignment.";

export const UNIFIED_WATER_RULE =
  "Render ONLY the blue-masked regions as flat open sea and bay water; solid dry hillside ground everywhere outside the blue mask.";

const UNIFIED_URBAN_FOREST_RULES =
  "Follow every linear road, multi-lane highway, overpass, and bridge guide line in input_image_0 continuously across all four tile edges at the exact same pixel position, width, and angle without terminating, bending, or shifting alignment. Fill the entire urban and suburban footprint with dense, tightly packed rows of small individual residential houses, compact flat-roofed urban buildings, and narrow streets matching the exact built footprint — never replace residential blocks with empty grey plazas or large parks. Render all green regions strictly as a dense, unbroken mountain forest or park made exclusively of flat, round top-down circular leaf canopies with natural brown dirt clearings, rocky mountain ridges, and olive-green grassy slopes in any open terrain gaps; zero roads, zero buildings, zero tree trunks, and zero pointed conifer spires inside the green canopy. Completely dry inland terrain, solid ground everywhere.";

const UNIFIED_COASTAL_URBAN_FOREST_RULES =
  "Follow every linear road, multi-lane highway, overpass, and bridge guide line in input_image_0 continuously across all four tile edges and across water at the exact same pixel position, width, and angle without terminating, bending, or shifting alignment. Fill the entire urban and suburban footprint with dense, tightly packed rows of small individual residential houses, compact flat-roofed urban buildings, and narrow streets matching the exact built footprint — never replace residential blocks with empty grey plazas or large parks. Render all green and dark-earth regions across the hillside strictly as a dense, unbroken mountain forest or park made exclusively of flat, round top-down circular leaf canopies with natural brown dirt clearings, rocky slopes, and olive-green meadow patches in any forest gaps; zero roads, zero buildings, zero tree trunks, and zero pointed conifer spires inside the green canopy. Solid dry hillside ground everywhere outside the blue mask.";

function formatQuadrantRegion(ul, ur, ll, lr, minFrac = 0.35) {
  const hasUL = ul >= minFrac, hasUR = ur >= minFrac, hasLL = ll >= minFrac, hasLR = lr >= minFrac;
  const count = (hasUL ? 1 : 0) + (hasUR ? 1 : 0) + (hasLL ? 1 : 0) + (hasLR ? 1 : 0);
  if (count === 0) return "";
  if (count === 4) return "entire frame";
  if (hasUL && hasLL && !hasUR && !hasLR) return "entire left half";
  if (hasUR && hasLR && !hasUL && !hasLL) return "entire right half";
  if (hasUL && hasUR && !hasLL && !hasLR) return "entire top half";
  if (hasLL && hasLR && !hasUL && !hasUR) return "entire bottom half";
  const parts = [];
  if (hasUL) parts.push("upper-left");
  if (hasUR) parts.push("upper-right");
  if (hasLL) parts.push("lower-left");
  if (hasLR) parts.push("lower-right");
  return parts.join(" and ");
}

function quadrantMeans(arr, grid, predicate) {
  if (!arr || !grid || arr.length !== grid * grid) return null;
  const half = grid / 2;
  let ul = 0, ur = 0, ll = 0, lr = 0;
  let nUL = 0, nUR = 0, nLL = 0, nLR = 0;
  for (let y = 0; y < grid; y++) {
    for (let x = 0; x < grid; x++) {
      const hit = predicate(arr[y * grid + x]) ? 1 : 0;
      if (y < half) {
        if (x < half) { ul += hit; nUL++; } else { ur += hit; nUR++; }
      } else {
        if (x < half) { ll += hit; nLL++; } else { lr += hit; nLR++; }
      }
    }
  }
  return {
    ul: nUL ? ul / nUL : 0,
    ur: nUR ? ur / nUR : 0,
    ll: nLL ? ll / nLL : 0,
    lr: nLR ? lr / nLR : 0,
  };
}

function detectWaterEdges(arr, grid) {
  if (!arr || !grid || arr.length !== grid * grid) return [];
  let top = 0, bottom = 0, left = 0, right = 0;
  for (let i = 0; i < grid; i++) {
    if (arr[i] >= 128) top++;
    if (arr[(grid - 1) * grid + i] >= 128) bottom++;
    if (arr[i * grid] >= 128) left++;
    if (arr[i * grid + (grid - 1)] >= 128) right++;
  }
  const edges = [];
  if (top / grid >= 0.55) edges.push("top");
  if (right / grid >= 0.55) edges.push("right");
  if (bottom / grid >= 0.55) edges.push("bottom");
  if (left / grid >= 0.55) edges.push("left");
  return edges;
}

function joinList(items) {
  if (items.length <= 1) return items[0] || "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function detectSplitWaterPolygons(arr, grid, minFrac = 0.03) {
  if (!arr || !grid || arr.length !== grid * grid) return [];
  const n = grid * grid;
  const minCells = Math.max(4, Math.round(n * minFrac));
  const visited = new Uint8Array(n);
  const q = new Int32Array(n);
  const polys = [];
  for (let i = 0; i < n; i++) {
    if (arr[i] < 128 || visited[i]) continue;
    let head = 0, tail = 0, sumX = 0, sumY = 0;
    q[tail++] = i;
    visited[i] = 1;
    while (head < tail) {
      const cur = q[head++];
      const x = cur % grid, y = (cur - x) / grid;
      sumX += x; sumY += y;
      if (x > 0 && arr[cur - 1] >= 128 && !visited[cur - 1]) { visited[cur - 1] = 1; q[tail++] = cur - 1; }
      if (x < grid - 1 && arr[cur + 1] >= 128 && !visited[cur + 1]) { visited[cur + 1] = 1; q[tail++] = cur + 1; }
      if (y > 0 && arr[cur - grid] >= 128 && !visited[cur - grid]) { visited[cur - grid] = 1; q[tail++] = cur - grid; }
      if (y < grid - 1 && arr[cur + grid] >= 128 && !visited[cur + grid]) { visited[cur + grid] = 1; q[tail++] = cur + grid; }
    }
    if (tail >= minCells) {
      const cx = sumX / tail / grid;
      const cy = sumY / tail / grid;
      const v = cy < 0.5 ? "upper" : "lower";
      const h = cx < 0.5 ? "left" : "right";
      polys.push({ area: tail / n, label: `${v}-${h}` });
    }
  }
  polys.sort((a, b) => b.area - a.area);
  return polys;
}

export function describeSpatialAnchors({ sourceCover = null, sourceWater = null, promptClass = "LAND" } = {}) {
  if (promptClass === "WATER_ONLY" || promptClass === "WATER_STYLE") {
    const wArr = sourceWater && sourceWater.water ? decodeBlockMap(sourceWater.water) : null;
    const wGrid = sourceWater && sourceWater.grid ? Number(sourceWater.grid) : 0;
    const q = wArr && wGrid ? quadrantMeans(wArr, wGrid, (v) => v >= 128) : null;
    const region = q ? formatQuadrantRegion(q.ul, q.ur, q.ll, q.lr, 0.30) : "";
    const edges = wArr && wGrid ? detectWaterEdges(wArr, wGrid) : [];
    const polys = wArr && wGrid ? detectSplitWaterPolygons(wArr, wGrid) : [];
    const splitLabels = [...new Set(polys.slice(0, 3).map((p) => p.label))];
    const splitPhrase = polys.length >= 2 && splitLabels.length >= 2
      ? (promptClass === "WATER_ONLY"
        ? ` Both the ${joinList(splitLabels)} blue water sections are completely open, unobstructed, calm empty blue water.`
        : ` Both the ${joinList(splitLabels)} blue bay sections on either side of the causeway or bridge are completely open, unobstructed blue water with zero trees, zero islands, and zero land.`)
      : "";
    const edgePhrase = edges.length > 0
      ? (promptClass === "WATER_ONLY"
        ? ` Open blue water extends uninterrupted off the ${joinList(edges)} ${edges.length === 1 ? "edge" : "edges"} of the frame with no framing borders or enclosures along ${edges.length === 1 ? "that edge" : "those edges"}.`
        : ` Open blue water extends uninterrupted off the ${joinList(edges)} ${edges.length === 1 ? "edge" : "edges"} of the frame with no piers, seawalls, docks, jetties, or borders framing ${edges.length === 1 ? "that edge" : "those edges"}.`)
      : "";
    const openCorners = [];
    if (q) {
      if (q.ul >= 0.80) openCorners.push("top-left");
      if (q.ur >= 0.80) openCorners.push("top-right");
      if (q.ll >= 0.80) openCorners.push("bottom-left");
      if (q.lr >= 0.80) openCorners.push("bottom-right");
    }
    const cornerPhrase = openCorners.length > 0 && openCorners.length < 4
      ? (promptClass === "WATER_ONLY"
        ? ` The ${joinList(openCorners)} ${openCorners.length === 1 ? "corner is" : "corners are"} completely open blue sea water extending to the frame edge.`
        : ` The ${joinList(openCorners)} ${openCorners.length === 1 ? "corner is" : "corners are"} completely open blue sea water extending all the way to the frame edge with zero land, zero beaches, and zero trees.`)
      : "";
    if (!region && !edgePhrase && !splitPhrase && !cornerPhrase) return "";
    const base = region
      ? (promptClass === "WATER_ONLY"
        ? ` The ${region} is deep blue open water — keep it 100% calm and empty.`
        : ` The ${region} is deep blue open water — snap coastal edges cleanly to the concrete seawall shoreline and keep land strictly on the non-water side.`)
      : "";
    return `${base}${cornerPhrase}${splitPhrase}${edgePhrase}`;
  }
  const cArr = sourceCover && sourceCover.kinds ? decodeBlockMap(sourceCover.kinds) : null;
  const cGrid = sourceCover && sourceCover.grid ? Number(sourceCover.grid) : 0;
  const q = cArr && cGrid ? quadrantMeans(cArr, cGrid, (v) => v === 2) : null;
  const region = q ? formatQuadrantRegion(q.ul, q.ur, q.ll, q.lr, 0.35) : "";
  if (!region) return "";
  return promptClass === "FOREST"
    ? ` The ${region} green region is an unbroken, dense wild forest canopy with zero structures.`
    : ` The ${region} green region is an unbroken, dense wild forest canopy with zero roads and zero buildings; keep urban footprints strictly outside the textured green forest edge.`;
}

// Fixed global style tokens shared identically across all four prompt classes
// (LAND, FOREST, WATER_STYLE, WATER_ONLY) so lighting, saturation, outline
// weight, and palette never drift between adjacent tiles.
// Note: no water or building nouns appear here so preflight class audits pass.
export const GLOBAL_STYLE_TOKENS = {
  isometric:
    "SimCity pixel-art illustration, uniform 1:10000 map scale, fine-grain miniature scale matching reference, crisp uniform dark ink outlines, bright balanced daylight lighting, consistent saturation, clean cel-shaded flat colors",
  studioghibli:
    "hand-drawn Studio Ghibli cel-shaded illustration, uniform 1:10000 map scale, fine-grain miniature scale matching reference, uniform dark slate-teal outlines (#1e313d), warm balanced daylight lighting, cream-white (#f5f2e1), mossy meadow-green, terracotta (#cc6b47), and sandy-beige (#d6b68b) palette",
  cyberpunk:
    "bright overcast-daylight Cyberpunk pixel-art illustration, uniform 1:10000 map scale, fine-grain miniature scale matching reference, crisp thin outlines (#18212b), full-visibility overcast daylight with lifted open shadows and zero crushed blacks, desaturated slate-gray roadways, muted teal-green parkland, medium cool-gray ground across the whole frame with no beige or tan terrain, medium slate-blue and gunmetal (#3b4c5e, #54687a) upper surfaces with bright cyan (#00e5ff), magenta (#ff3385), and amber (#ffaa2b) accents restricted to upper surfaces, trim and window strips; preserve the overall brightness and contrast of input_image_0; do not darken the terrain or foliage",
  sinosphere:
    "bright daylight East Asian Sinosphere cel-shaded illustration, uniform 1:10000 map scale, fine-grain miniature scale matching reference, uniform dark outlines, balanced daylight lighting, dark-slate, lapis-teal, imperial-gold, warm stone, and emerald-jade palette",
  rainforest:
    "tropical solarpunk cel-shaded illustration, uniform 1:10000 map scale, fine-grain miniature scale matching reference, uniform dark outlines, warm balanced daylight lighting, warm timber, terracotta, lush emerald, coral-red, and warm stone palette",
};

export const WATER_STYLE_PROMPTS = {
  isometric:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.isometric}): sunlit flat rooftops, clean street grids matching input_image_0, sandy-beige roads, green parks, and calm uniform teal-blue open water.`,
  studioghibli:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.studioghibli}): crisp sunlit rooftops, clean street grids matching input_image_0, sandy-beige roads, lush parks, and calm mint-teal open water (#4db3a2).`,
  cyberpunk:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.cyberpunk}): crisp rooftops, dark asphalt roads (#2f3844) matching input_image_0, cool slate-teal parks, and calm deep steel-teal open water (#2b5769).`,
  sinosphere:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.sinosphere}): dark-slate and glazed rooftops, warm stone streets, grey asphalt highways matching input_image_0, flat round top-down circular green tree canopies, and clear jade-teal open water (#327e7c).`,
  rainforest:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.rainforest}): warm timber and terracotta roofs, lush emerald vines, dense tropical canopy with coral-red blossoms, warm stone paths matching input_image_0, and calm uniform turquoise-jade open water.`,
};

// Pure open-sea / >=70% water prompts: ZERO urban/building/tower/house/street-grid
// words so FLUX never invents an island on open harbour (section 15 rule 13).
export const WATER_ONLY_PROMPTS = {
  isometric:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.isometric}): calm uniform teal-blue open water and stylized coastal shorelines matching ONLY the real land visible in input_image_0.`,
  studioghibli:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.studioghibli}): calm uniform mint-teal open water (#4db3a2) and stylized coastal shorelines matching ONLY the real land visible in input_image_0.`,
  cyberpunk:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.cyberpunk}): calm deep steel-teal open water (#2b5769) and stylized coastal shorelines matching ONLY the real land visible in input_image_0.`,
  sinosphere:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.sinosphere}): clear jade-teal open water (#327e7c) and stylized coastal shorelines matching ONLY the real land visible in input_image_0.`,
  rainforest:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.rainforest}): calm uniform turquoise-jade open water and stylized coastal shorelines matching ONLY the real land visible in input_image_0.`,
};

// Pure inland urban/land prompts: ZERO water/ocean/sea/reservoir words so FLUX
// never paints teal patches onto dark mountain shadows (section 15 rule 6).
export const LAND_STYLE_PROMPTS = {
  isometric:
    `${AXONOMETRIC_25D_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.isometric}): crisp sunlit 2.5D rooftops with short shaded side facades, clean street grids matching input_image_0, sandy-beige roads, green parks, and dense emerald forested hills.`,
  studioghibli:
    `${AXONOMETRIC_25D_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.studioghibli}): crisp sunlit 2.5D rooftops with short shaded side facades, clean street grids matching input_image_0, sandy-beige roads, and lush green forested hills.`,
  cyberpunk:
    `${AXONOMETRIC_25D_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.cyberpunk}): crisp 2.5D rooftops with short lit side facades, dark asphalt roads (#2f3844) matching input_image_0, and cool slate-teal forested hills (#2a4c54, #34585c).`,
  sinosphere:
    `${AXONOMETRIC_25D_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.sinosphere}): dark-slate and glazed 2.5D rooftops with short timber/stone facades, warm stone avenues, grey asphalt highways matching input_image_0, and dense forested slopes made strictly of flat round top-down circular broadleaf canopies with zero side-view tree trunks.`,
  rainforest:
    `${AXONOMETRIC_25D_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.rainforest}): warm timber and terracotta 2.5D rooftops with short shaded facades, cascading emerald vines, dense tropical canopy with coral-red blossoms, and warm stone alleys matching input_image_0.`,
};

// Pure forest/mountain prompts: ZERO building words AND ZERO water words.
export const FOREST_STYLE_PROMPTS = {
  isometric:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.isometric}): dense layered dark-green and emerald tree canopies, contoured ridges, shaded wooded valleys, natural rock outcrops, and thin mountain trails.`,
  studioghibli:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.studioghibli}): lush sunlit meadow-green and deep-emerald flat round top-down circular leaf canopies with zero side-view tree trunks, grassy clearings, wooded ridges, and winding mountain paths.`,
  cyberpunk:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.cyberpunk}): layered cool slate-teal and muted emerald-teal flat round top-down circular tree canopies (#2a4c54, #34585c) with zero side-view trunks, contoured ridges, and wooded valleys.`,
  sinosphere:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.sinosphere}): layered lush jade-green and emerald flat round top-down circular broadleaf canopies with zero side-view tree trunks or conifer cones, shaded green valleys, and winding mountain trails.`,
  rainforest:
    `${NADIR_PREFIX} Match input_image_1 (${GLOBAL_STYLE_TOKENS.rainforest}): dense layered sunlit emerald-green tree canopies with tiny coral-red blossoms, mossy ridges, and wooded valleys.`,
};

export const PROMPTS_BY_CLASS = {
  LAND: LAND_STYLE_PROMPTS,
  FOREST: FOREST_STYLE_PROMPTS,
  WATER_STYLE: WATER_STYLE_PROMPTS,
  WATER_ONLY: WATER_ONLY_PROMPTS,
};

/**
 * Build the exact prompt that will be sent for this cell.
 * promptClass comes from preflight (lib/preflight.mjs promptClassFor), never
 * from the job file, so the routing and the wording cannot disagree.
 */
export function buildCellPrompt({ style, promptClass, mode, waterPctLabel, bridgesLabel = "no", hasVerifiedWater = false, hasMudflatWater = false, mudflatPctLabel = "", spatialAnchor = "", city = "" }) {
  const table = PROMPTS_BY_CLASS[promptClass];
  if (!table) throw new Error(`Unknown prompt class: ${promptClass}`);
  const styleBase = table[style];
  if (!styleBase) throw new Error(`No prompt for style=${style} class=${promptClass}`);
  const bridgeKeep = bridgesLabel === "yes"
    ? " Preserve ONLY the real bridges, piers, or causeways explicitly visible in input_image_0."
    : "";
  const mudflatNote = hasMudflatWater
    ? `, including shallow bay water areas (${mudflatPctLabel || "present"}) which must also be painted as calm flat stylized deep-blue open water`
    : "";
  const anchor = spatialAnchor ? ` ${spatialAnchor.trim()}` : "";
  const regionalBlock = regionalUrbanBlock(city);
  const regionalSuffix = regionalBlock ? ` ${regionalBlock}` : "";

  if (promptClass === "FOREST") {
    const waterClause = hasVerifiedWater
      ? ` CRITICAL: ${waterPctLabel} of input_image_0 is verified open water, clearly marked as blue rippled water bordered by a grey concrete seawall — keep it ONLY calm, empty, flat stylized water${mudflatNote} with NO structures on it.${bridgeKeep}`
      : "";
    return `${styleBase}${anchor} Render all green regions strictly as a dense, unbroken mountain forest made exclusively of flat, round top-down circular leaf canopies with natural brown dirt clearings, rocky ridges, and olive-green meadow patches in any forest gaps, preserving exact winding trails and shadows in the same positions, with zero tree trunks and zero pointed conifer spires.${waterClause} Solid dry mountain ground everywhere outside any blue mask. Use input_image_1 ONLY for tree linework and foliage palette. ${NADIR_SUFFIX} ${FULL_BLEED_CLAUSE}`;
  }
  if (promptClass === "LAND") {
    const body = hasVerifiedWater
      ? `${UNIFIED_WATER_RULE} ${UNIFIED_COASTAL_URBAN_FOREST_RULES} Scope 2.5D building extrusion strictly to land/urban parcels only; keep water flat and forest/parks as tree canopies.`
      : `${UNIFIED_URBAN_FOREST_RULES} Scope 2.5D building extrusion strictly to urban parcels only; keep parks and forest areas as flat tree canopies and clearings.`;
    return `${styleBase}${anchor} ${body}${regionalSuffix} Use input_image_1 ONLY for art style, roof extrusion scale, and palette. ${AXONOMETRIC_25D_SUFFIX} ${FULL_BLEED_CLAUSE}`;
  }
  if (promptClass === "WATER_ONLY") {
    const bridgeRule =
      bridgesLabel === "yes"
        ? "Preserve ONLY the real bridges, piers, or causeways explicitly visible in input_image_0."
        : "Keep all open water completely empty and calm.";
    const mudflatSentence = hasMudflatWater
      ? ` Shallow bay water areas (${mudflatPctLabel || "present"}) are calm open water — render them as flat empty stylized water with zero structures.`
      : "";
    return `${styleBase}${anchor} CRITICAL: ${waterPctLabel} of input_image_0 is verified open water marked as blue rippled water — keep all blue water areas 100% calm, empty, flat stylized water with zero structures inside, matching the natural shoreline edge.${mudflatSentence} ${bridgeRule} Use input_image_1 ONLY for palette and ink style; NEVER copy its layout or geometry. ${NADIR_SUFFIX} ${FULL_BLEED_CLAUSE}`;
  }
  // WATER_STYLE - coastal / mixed, water present but land dominates.
  const bridgeRule = bridgesLabel === "yes"
    ? " Preserve ONLY the real bridges, piers, or causeways explicitly visible in input_image_0."
    : "";
  const waterClause = ` CRITICAL: ${waterPctLabel} of input_image_0 is verified open water marked as blue rippled water bordered by a grey concrete seawall — keep all blue water areas 100% calm, empty, flat stylized water${mudflatNote} with ZERO structures inside.${bridgeRule}`;
  return `${styleBase}${anchor}${waterClause} ${UNIFIED_WATER_RULE} ${UNIFIED_COASTAL_URBAN_FOREST_RULES}${regionalSuffix} Use input_image_1 ONLY for style and palette. ${NADIR_SUFFIX} ${FULL_BLEED_CLAUSE}`;
}

// Retry prefixes. Only the failing constraint is restated, never softened
// (artwork/agents.md section 3, stage 3).
export function retryPrefix({ promptClass, failures = [] } = {}) {
  // A retry that restates the class instead of the failure spends a paid call
  // on the same mistake. 14/13370/7133 rendered a forest and temple complex
  // over a verified-water strip while the class prefix still said "coastline
  // lock", so the water-specific failures are named first.
  const list = (Array.isArray(failures) ? failures : []).map(String);
  if (list.some((f) => f.startsWith("G18-deep-dropped-water"))) {
    return "RESTORE THE OPEN WATER: verified open water was replaced by forest, land and buildings; keep every blue rippled water area water in its exact position up to the concrete seawall, with no land, trees, buildings, walls or structures on it.";
  }
  if (list.some((f) => f.startsWith("G12-dropped-water"))) {
    return "RESTORE THE OPEN WATER: the verified open water in input_image_0 was dropped; keep all blue water in place and draw land only where input_image_0 shows real land.";
  }
  if (list.some((f) => f.startsWith("G9-") || f.startsWith("G11-") || f.startsWith("G10-"))) {
    return "NO STRUCTURES ON WATER: the verified open water must stay flat, empty water; remove every invented building, pier, island, causeway, wall and lawn from it.";
  }
  if (promptClass === "FOREST") return "STRUCTURE LOCK: Keep the entire frame continuous natural tree canopy matching input_image_0 boundaries.";
  if (promptClass === "WATER_ONLY") return "OPEN WATER STRUCTURE LOCK: Keep all open water areas strictly empty and unobstructed matching input_image_0; draw land ONLY where input_image_0 shows real land.";
  if (promptClass === "WATER_STYLE") return "COASTLINE LOCK: Keep every shoreline exactly where input_image_0 shows it, with no invented land offshore.";
  return "STRICT GEOGRAPHY LOCK: Follow input_image_0 ONLY for all roads, building footprints, and canopy boundaries.";
}

/** The theme prompt for a cell, in the shape the hybrid builder expects. */
export function themePromptFor({ style, city, tileId }) {
  const theme = THEMES[style];
  if (!theme || typeof theme.prompt !== "function") return "";
  const tag = String(tileId || "").replace(/^z/, "").replace(/\//g, "-");
  return theme.prompt(String(city || "the city"), tag);
}

/**
 * The audited prompt for a cell: the class base plus the class-safe theme
 * detail. The audit runs on the FINAL string, so the wording that is paid for
 * is the wording that was judged. Every workflow builds its prompt here.
 */
export function buildAuditedCellPrompt({
  style,
  promptClass,
  mode,
  waterPctLabel,
  bridgesLabel = "no",
  themePrompt = "",
  bridgesOverWaterVerified = false,
  hasVerifiedWater = false,
  hasMudflatWater = false,
  mudflatPctLabel = "",
  sourceCover = null,
  sourceWater = null,
  city = "",
}) {
  const spatialAnchor = describeSpatialAnchors({ sourceCover, sourceWater, promptClass });
  const base = buildCellPrompt({ style, promptClass, mode, waterPctLabel, bridgesLabel, hasVerifiedWater, hasMudflatWater, mudflatPctLabel, spatialAnchor, city });
  const detail = themePrompt ? classSafeThemeDetail({ themePrompt, promptClass }) : "";
  const prompt = detail ? base + " Style detail: " + detail : base;
  const audit = auditPrompt({ promptClass, prompt, bridgesOverWaterVerified });
  return { prompt, base, detail, audit, ok: audit.ok === true };
}
