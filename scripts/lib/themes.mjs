/**
 * scripts/lib/themes.mjs
 *
 * Theme configurations for Cloudflare Workers AI (@cf/black-forest-labs/flux-2-klein-9b)
 * direct-to-R2 full-PMTiles-area isometric city generation.
 */

export const THEMES = {
  studioghibli: {
    suffix: "studioghibli",
    label: "Studio Ghibli 3D Pixel Art",
    styleRef: "studioghibli_ref.jpg",
    styleMime: "image/jpeg",
    stateFile: "state/r2-full-studioghibli.json",
    bg: { r: 214, g: 182, b: 139, alpha: 1 },
    alreadyOnR2: [],
    prompt: (slug, quad) =>
      `Transform image 0 (orthographic isometric city map of ${slug}, tile ${quad}) into the exact crisp ` +
      `hand-drawn Studio Ghibli pixel-art and cel-shaded architectural style and color palette of image 1. ` +
      `Keep every road, intersection, river, coastline, railway, park, and city block in the exact same position ` +
      `and orientation as image 0 so adjacent tiles stitch seamlessly. Render crisp, distinct 3D isometric buildings ` +
      `(not a blur) with dark slate-teal outlines (#1e313d), sunlit cream-white stucco walls (#f5f2e1), cool ` +
      `slate-teal shaded sides (#446273), mossy meadow-green and mint-teal rooftops (#6ea855, #4db3a2), ` +
      `occasional warm terracotta brick roofs (#cc6b47), calm warm sandy-beige roads (#d6b68b), mint-teal water ` +
      `(#4db3a2), and lush stepped green park trees with marigold orange flowers (#e8a848). ` +
      `Full-bleed edge-to-edge isometric map tile, no borders, no frames, no text, no sky horizon.`,
    safePrompt: (slug) =>
      `Hand-painted architectural isometric map illustration of ${slug} in soft Studio Ghibli watercolor and cel-shaded style matching image 1, preserving the exact streets, parks, rivers, and buildings of image 0. Calm sandy roads, mint-teal water, cream buildings, green trees, no text, no borders.`,
  },

  cyberpunk: {
    suffix: "cyberpunk",
    label: "Cyberpunk Night City 3D Pixel Art",
    styleRef: "cyberpunk_ref.jpg",
    styleMime: "image/jpeg",
    stateFile: "state/r2-full-cyberpunk.json",
    bg: { r: 46, g: 58, b: 72, alpha: 1 },
    alreadyOnR2: [],
    prompt: (slug, quad) =>
      `Transform image 0 (orthographic isometric city map of ${slug}, tile ${quad}) into the exact crisp ` +
      `Cyberpunk 2077 Night City architectural pixel-art style and color palette of image 1 under even, glare-free ` +
      `overcast twilight lighting. Keep every road, intersection, river, coastline, railway, park, and city block in ` +
      `the exact same position and orientation as image 0 so adjacent tiles stitch seamlessly. Render crisp, evenly lit ` +
      `3D isometric futuristic megabuildings with slate-blue and gunmetal steel-concrete facades (#3b4c5e, #54687a, ` +
      `#738494), crisp 1px dark architectural outlines (#18212b), vibrant neon cyan (#00e5ff), hot magenta (#ff3385), ` +
      `and warm amber (#ffaa2b) holographic billboards and lit window grids, industrial yellow rooftop cranes (#c9972c), ` +
      `clean medium-dark slate asphalt avenues (#2f3844) with crisp lane markings, and deep steel-teal waterways (#2b5769). ` +
      `Even, matte, balanced mid-tone contrast — strictly NO sun glare, NO lens flare, NO bloom, NO blown-out white or ` +
      `yellow highlights, and never pitch-black. Full-bleed edge-to-edge isometric map tile, no borders, no frames, ` +
      `no text labels, no sky horizon.`,
    safePrompt: (slug) =>
      `Evenly lit, glare-free isometric pixel-art Cyberpunk Night City map illustration of ${slug} matching the slate-blue megabuildings, crisp dark outlines, and vibrant cyan, magenta, and amber neon signs of image 1, strictly preserving the exact roads, rivers, parks, and building blocks of image 0. Balanced mid-tone exposure, no sun glare, no bloom, no text, no borders.`,
  },

  sinosphere: {
    suffix: "sinosphere",
    label: "Sinosphere Modern Chinese 3D Pixel Art",
    styleRef: "sinosphere_ref.jpg",
    styleMime: "image/jpeg",
    stateFile: "state/r2-full-sinosphere.json",
    bg: { r: 196, g: 192, b: 184, alpha: 1 },
    modulate: { brightness: 1.08, saturation: 1.05 },
    alreadyOnR2: [],
    prompt: (slug, quad) =>
      `Transform image 0 (orthographic isometric city map of ${slug}, tile ${quad}) into the exact crisp ` +
      `contemporary modern Chinese architectural pixel-art style (Suzhou Museum of Contemporary Art by BIG and ` +
      `Zhuhai Opera House feel) and sunlit warm champagne-steel, pearl-white, and jade-water palette of image 1. ` +
      `Keep every road, intersection, river, coastline, railway, park, and city block in the exact same position ` +
      `and orientation as image 0 so adjacent tiles stitch seamlessly. Render crisp, distinct 3D isometric ` +
      `modern Chinese buildings across varied heights: low-rise pavilions with sweeping upturned curved roofs clad ` +
      `in rippled glass and warm brushed stainless steel (#d8d2c7, #9aa4ad, #e6dcc8) linked by glazed "lang" ` +
      `corridors around landscaped sculpture courtyards, mid-rise sculptural pearl-white scallop-shell civic halls ` +
      `(#f2ede2), tall contemporary Chinese skyscrapers with curved cantilevered steel-and-glass crown eaves and ` +
      `sky-courtyard setbacks, and occasional heritage vermilion-red tiled pavilions (#b83b2b) along stone ` +
      `waterfront bridges. Clean pale-granite plazas and boulevards, clear jade-teal rivers and harbors (#3b8c88), ` +
      `and sculpted pine and pink sakura courtyard gardens. Bright, well-lit golden-hour daylight — never overly dark. ` +
      `Full-bleed edge-to-edge isometric map tile, no borders, no frames, no text, no sky horizon.`,
    safePrompt: (slug) =>
      `Bright sunlit isometric pixel-art contemporary Chinese architectural city map of ${slug} matching the sweeping curved stainless-steel pavilion roofs, glazed lang corridors, sculptural white shell landmarks, and sleek modern towers of image 1, strictly preserving the exact roads, rivers, parks, and building footprints of image 0. No text, no borders.`,
  },

  isometric: {
    suffix: "isometric",
    label: "Isometric.nyc SimCity 3D Pixel Art",
    styleRef: "isometric_ref.jpg",
    styleMime: "image/jpeg",
    stateFile: "state/r2-full-isometric.json",
    bg: { r: 220, g: 213, b: 194, alpha: 1 },
    alreadyOnR2: [],
    prompt: (slug, quad) =>
      `Transform image 0 (orthographic isometric city map of ${slug}, tile ${quad}) into the exact crisp ` +
      `isometric.nyc / classic SimCity 2000-3000 daylight architectural pixel-art illustration style of image 1. ` +
      `Keep every road, intersection, river, coastline, railway, park, and city block in the exact same position ` +
      `and orientation as image 0 so adjacent tiles stitch seamlessly. Render razor-sharp, distinct 3D isometric ` +
      `buildings with clean 1px dark architectural outlines, crisp window grids, varied concrete, limestone, brick, ` +
      `and glass-curtain-wall facades, detailed rooftop HVAC units and water towers, clean sunlit asphalt avenues ` +
      `with lane markings, lush bright green pixel-art park trees, and crisp blue-teal rivers and harbors. ` +
      `Full-bleed edge-to-edge isometric map tile, no borders, no frames, no text, no sky horizon.`,
    safePrompt: (slug) =>
      `Crisp daylight isometric pixel-art architectural city map illustration of ${slug} in classic SimCity / isometric.nyc style matching image 1, strictly preserving the exact roads, rivers, parks, and buildings of image 0. No text, no borders.`,
  },

  rainforest: {
    suffix: "rainforest",
    baseSuffix: "studioghibli",
    label: "Rainforest Vertical Forest Timber Habitat 3D Pixel Art",
    styleRef: "rainforest_ref.jpg",
    styleMime: "image/jpeg",
    stateFile: "state/r2-full-rainforest.json",
    bg: { r: 214, g: 190, b: 150, alpha: 1 },
    alreadyOnR2: [],
    prompt: (slug, quad) =>
      `Transform image 0 (orthographic isometric city map of ${slug}, tile ${quad}) into the exact crisp ` +
      `Chinese vertical-forest timber habitat pixel-art architectural style (Liuzhou Forest City / Bosco Verticale towers ` +
      `crossed with Atlassian Central Sydney mass-timber frames) and bright clear daylight palette of image 1. ` +
      `Keep every road, intersection, river, coastline, railway, park, and city block in the exact same position ` +
      `and orientation as image 0 so adjacent tiles stitch seamlessly. Render crisp, distinct 3D isometric ` +
      `mass-timber towers with exposed honey-blonde glulam frames (#d9a86c, #c48a4e, #e8c48f) and staggered cantilevered balconies ` +
      `where every balcony and terrace is planted with large trees, shrubs and cascading vines so the whole facade reads as a living vertical forest (#2d6e36, #4fa347, #8bc34a), ` +
      `pale diagonal bracing struts and ring beams (#e6e2d8), glass curtain walls between the timber frames, ` +
      `stepped sky-garden terraces planted with lush trees and cascading greenery, curved ribbon-edge floor plates, ` +
      `slim steel railings, rooftop solar panels and timber pergolas, timber skybridges linking towers, ` +
      `dark warm-ink outlines (#2b2118), warm stone and pale concrete streets with street trees, small parks, ` +
      `and clear turquoise-blue rivers and harbors with timber boardwalks. ` +
      `Full-bleed edge-to-edge isometric map tile, no borders, no frames, no text, no sky horizon.`,
    safePrompt: (slug) =>
      `Crisp daylight isometric pixel-art architectural city map illustration of ${slug} in carbon-sequestering mass-timber habitat style (exposed glulam frames, diagonal bracing, green sky-garden terraces) matching image 1, strictly preserving the exact roads, rivers, parks, and building footprints of image 0. No text, no borders.`,
  },
};

// Tall-building reinterpretation (no layout lock): downtown inputs contain
// 100-300 m towers that low-rise style refs (pagodas, huts, cottages) cannot
// depict literally. Tell the model to redraw tall footprints as the style's own
// tall structures instead of just recolouring the skyscraper silhouettes.
const TALL_STRUCTURE_HINT = {
  studioghibli:
    "Redraw every tall tower in image 0 as a tall hand-painted Ghibli structure with stepped roofs, clock-tower or aqueduct-like towers and green rooftop gardens, never as a plain recoloured skyscraper.",
  cyberpunk:
    "Redraw every tall tower in image 0 as a towering cyberpunk megablock with stacked neon-lit setbacks, antenna spires and holographic billboards.",
  sinosphere:
    "Redraw every tall tower in image 0 as a sleek contemporary Chinese skyscraper with warm champagne-steel and rippled glass curtain walls, sweeping upturned cantilevered crown eaves, sky-courtyard setbacks, or sculptural pearl-white shell forms, never as a plain grey box.",
  isometric:
    "Redraw every tall tower in image 0 as a detailed isometric skyscraper with stepped setbacks, rooftop spires and crisp window grids.",
  rainforest:
    "Redraw every tall tower in image 0 as a tall vertical-forest timber tower with exposed glulam frame, pale bracing and every balcony and terrace planted with trees and hanging vines, never as a plain concrete skyscraper.",
};
for (const [key, hint] of Object.entries(TALL_STRUCTURE_HINT)) {
  const t = THEMES[key];
  if (!t || t.__tallHint) continue;
  const base = t.prompt;
  t.prompt = (slug, quad) => `${base(slug, quad)} ${hint}`;
  t.__tallHint = true;
}
