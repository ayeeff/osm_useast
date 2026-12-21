// scripts/lib/iso3d_deterministic.mjs
//
// Deterministic vector/shader renderer for near-empty tiles.
//
// WHY THIS EXISTS
// The Klein 4B endpoint has no mask / denoise / strength control, so a sparse
// tile (z15/7325_14549: 3% dark tree clumps, 6% forest) is restyled by
// diffusion with the same prompt scaffold as a dense one and the model invents
// hero buildings and colour-shifted blocks. Below a small source built-coverage
// threshold diffusion is the wrong tool: the tile has almost no fabric to
// restyle. This module routes those LAND / WATER_STYLE tiles to a deterministic
// 2.5D vector plate instead:
//   - source built blocks that carry real building material -> ink-framed
//     gable roof/wall house clusters with cast shadows and yard trees, kept
//     inside the source footprint;
//   - source built blocks that are dark olive/green clumps (tree cover, not
//     buildings: low mean luma, green not below red, green above blue) ->
//     tree cover: classifySourceBuiltBlocks moves them out of the built truth
//     into treeMask so the gate no longer demands buildings there;
//   - source canopy blocks (pixelIsForest share >= minBlockForestShare) and
//     tree blocks -> scattered round tree crowns (jittered lattice driven by
//     the smoothed canopy density field) with contact shadows, so the cover
//     reads as trees instead of grid squares;
//   - source water pixels inside the water mask -> flat style water tone;
//   - everything else -> a smooth ground ramp from the blurred source-block
//     luma plus soft mottling and deterministic micro-grain.
// Tree crowns are irregular lobed silhouettes (3/5/7 harmonics + leaf-scale
// edge jitter) with mixed leaf-cluster tones, branch gaps and height-shaded
// highlights, sitting on a dark understory base inside each tree / canopy
// block. Both sides of the block boundary are feathered by a fractal-noise
// lobe 4-12 px wide: the understory fades in behind it and a low-alpha fringe,
// soft dappled cast shadow and leaf-litter / grass-tuft speckles fade out over
// neighbouring ground blocks, so the rectilinear block mask never shows as a
// straight pixel staircase and ground blocks stay under the gate's structure
// cv threshold. Every style palette is chosen OUTSIDE
// that style's ISO3D_WATER_ENVELOPES so no ground / roof / wall / canopy pixel
// (or 4x4 downsample blend) counts as invented water. Same source + style ->
// identical bytes. Zero paid calls.
import { pixelIsIso3dWater } from "./iso3d_gate.mjs";
import { pixelIsForest } from "./post_render.mjs";
import { iso3dSemanticRgb } from "./iso3d_semantic_color.mjs";

export const ISO3D_DETERMINISTIC_DEFAULTS = Object.freeze({
  // Below this source built share (and on LAND / WATER_STYLE only) the tile is
  // rendered deterministically instead of through FLUX.
  maxBuilt: 0.08,
  // A non-water, non-built block with at least this pixelIsForest share is
  // rendered as canopy cover.
  minBlockForestShare: 0.35,
  grid: 16,
  // Ground micro-grain: max +/- RGB shift (same delta on R, G and B).
  groundGrain: 4,
  // Soft ground mottling amplitude (same delta on R, G and B).
  groundMottle: 3,
  // Water ripple: max +/- RGB shift (kept inside the water envelope).
  waterRipple: 2,
  roofShade: 0.80,
  wallShade: 0.86,
  // Tree-crown lattice: cell spacing and radius as fractions of one gate-grid
  // block (size / grid; 64px at 1024/16). A candidate crown is planted when
  // canopyDensity + (hash - 0.5) * densityNoise >= densityThreshold.
  treeCellFrac: 0.145,
  treeRadiusMinFrac: 0.085,
  treeRadiusMaxFrac: 0.148,
  treeDensityThreshold: 0.22,
  treeDensityNoise: 0.18,
  // Density value given to a tree block (dark clump block) in the canopy field.
  treeDensity: 0.72,
  // A source built block with mean luma below this and g >= r - 8, g >= b + 8
  // is tree cover, not buildings.
  treeLumaMax: 128,
  // Crown outline: irregular organic silhouette from 3/5/7-lobe harmonics plus
  // leaf-scale edge jitter (fractions of the crown radius) so crowns are never
  // flat vector circles.
  crownLobeAmp: 0.16,
  crownEdgeJitter: 0.10,
  // Leaf-cluster colour mixing between adjacent canopy tones (0..1) and the
  // darkening of branching gaps inside a crown.
  crownClusterMix: 0.55,
  crownGapDarken: 0.80,
  // Forest-edge feather (px at 1024, scaled with output size): a fractal-noise
  // lobe 4-12 px wide breaks the rectilinear tree / canopy block boundary on
  // both sides. fringeAlphaMax is the max blend alpha into a neighbouring
  // ground block; fringeSpecklePx / fringeShadowMax are the extra reach (px at
  // 1024) of leaf-litter and wild grass-tuft speckles and of the soft dappled
  // cast shadow falling out of the canopy; fringeShadow is the darkening cap.
  fringeMinPx: 4,
  fringeMaxPx: 12,
  fringeAlphaMax: 0.28,
  fringeSpecklePx: 8,
  fringeShadowMax: 14,
  fringeShadow: 0.08,
  // Organic carve of the rectilinear block edge (px at 1024): a fractal-noise
  // contour eats up to carveMaxPx into the tree / canopy block edge so the
  // visible foliage boundary meanders and never reads as a straight pixel
  // staircase; edgeFeatherPx softens that contour and the understory fade.
  carveMaxPx: 12,
  edgeFeatherPx: 5,
  // Width (px at 1024) of the moss / soil rim just outside the carved foliage
  // contour; farther out the carved gap returns to plain ground colour so no
  // rectangular block sleeve shows.
  mossBandPx: 5,
  // Understory base inside tree / canopy blocks: crown gaps read as shadowed
  // foliage and branch gaps, not bare ground. Multiplier on the canopy tones.
  understoryShade: 0.54,
  // v24 pure terrain: render zero building structures (built blocks never draw
  // houses) and replicate the interior terrain into a border-zeroing collar so
  // tiles never bleed structures across seams.
  zeroStructures: false,
  // v25: suppress building structures only (forest canopy plates keep tree /
  // canopy rendering); barrenMode switches the pure terrain palette to natural
  // warm sand/rock/scrub tones that the QA structure detector exempts.
  zeroBuilt: false,
  barrenMode: false,
  borderCollarPx: 0,
  // v24 pure terrain texture amplitude multiplier (palette-matched terrain
  // grain, field patches, grass flecks and water ripples; keeps block cv under
  // the structure threshold while meeting the style unrendered contrast floor).
  pureTextureAmp: 2.6,
  seed: 0x51ed270b,
});

// Style palettes for the deterministic plate (RGB bytes). Colours are picked
// from the same style families as the swatches / infill palettes but verified
// against ISO3D_WATER_ENVELOPES: no roof, wall, ink, canopy or ground colour is
// classified as style water, and every canopy colour keeps g >= r + 5 and
// g >= b + 12 so its block reads as green cover, not structure.
export const DET_STYLE_PALETTES = Object.freeze({
  studioghibli: Object.freeze({
    water: Object.freeze(iso3dSemanticRgb("studioghibli", "water")),
    ink: Object.freeze([30, 49, 61]),
    roofs: Object.freeze([[198, 118, 92], [214, 170, 132], [140, 160, 160], [172, 120, 96]].map((c) => Object.freeze(c))),
    walls: Object.freeze([[233, 217, 176], [226, 210, 190], [220, 214, 196], [236, 222, 190]].map((c) => Object.freeze(c))),
    canopies: Object.freeze([[86, 140, 78], [70, 124, 70], [104, 150, 88], [58, 108, 66]].map((c) => Object.freeze(c))),
    ground: Object.freeze([[118, 136, 96], [132, 148, 106], [146, 158, 118], [158, 168, 126]].map((c) => Object.freeze(c))),
  }),
  cyberpunk: Object.freeze({
    water: Object.freeze(iso3dSemanticRgb("cyberpunk", "water")),
    ink: Object.freeze([24, 33, 43]),
    roofs: Object.freeze([[70, 84, 104], [58, 70, 96], [110, 76, 104], [96, 104, 120]].map((c) => Object.freeze(c))),
    walls: Object.freeze([[168, 180, 194], [148, 162, 178], [186, 194, 204], [136, 152, 170]].map((c) => Object.freeze(c))),
    canopies: Object.freeze([[78, 134, 98], [66, 122, 86], [88, 140, 104], [72, 128, 92]].map((c) => Object.freeze(c))),
    ground: Object.freeze([[148, 157, 168], [158, 166, 176], [168, 175, 184], [178, 184, 192]].map((c) => Object.freeze(c))),
  }),
  sinosphere: Object.freeze({
    water: Object.freeze(iso3dSemanticRgb("sinosphere", "water")),
    ink: Object.freeze([47, 58, 68]),
    roofs: Object.freeze([[74, 88, 104], [96, 104, 112], [112, 92, 82], [60, 74, 90]].map((c) => Object.freeze(c))),
    walls: Object.freeze([[232, 220, 196], [214, 200, 172], [224, 214, 198], [206, 194, 172]].map((c) => Object.freeze(c))),
    canopies: Object.freeze([[72, 116, 80], [58, 100, 70], [88, 126, 86], [50, 90, 64]].map((c) => Object.freeze(c))),
    ground: Object.freeze([[126, 134, 114], [142, 146, 124], [160, 158, 132], [176, 166, 140]].map((c) => Object.freeze(c))),
  }),
  isometric: Object.freeze({
    water: Object.freeze(iso3dSemanticRgb("isometric", "water")),
    ink: Object.freeze([43, 58, 63]),
    roofs: Object.freeze([[186, 166, 138], [150, 152, 150], [172, 150, 124], [136, 142, 144]].map((c) => Object.freeze(c))),
    walls: Object.freeze([[238, 228, 204], [226, 214, 188], [232, 220, 196], [216, 204, 180]].map((c) => Object.freeze(c))),
    canopies: Object.freeze([[84, 136, 86], [66, 118, 76], [102, 148, 92], [58, 108, 72]].map((c) => Object.freeze(c))),
    ground: Object.freeze([[142, 136, 118], [158, 150, 128], [174, 164, 138], [190, 178, 150]].map((c) => Object.freeze(c))),
  }),
  rainforest: Object.freeze({
    water: Object.freeze(iso3dSemanticRgb("rainforest", "water")),
    ink: Object.freeze([30, 42, 34]),
    roofs: Object.freeze([[188, 100, 72], [206, 128, 86], [166, 86, 60], [214, 158, 110]].map((c) => Object.freeze(c))),
    walls: Object.freeze([[236, 220, 190], [224, 202, 168], [238, 226, 200], [220, 198, 166]].map((c) => Object.freeze(c))),
    canopies: Object.freeze([[72, 146, 80], [44, 112, 64], [88, 150, 84], [54, 130, 72]].map((c) => Object.freeze(c))),
    ground: Object.freeze([[72, 114, 70], [86, 128, 78], [100, 140, 86], [116, 152, 96]].map((c) => Object.freeze(c))),
  }),
});

// v25 barren terrain palettes: every colour keeps the warm earth hue family
// (r >= g + 4, g >= b + 6) so the QA structure detector recognises natural
// barren terrain while invented neutral/ink structures still fail.
export const DET_BARREN_PALETTES = Object.freeze({
  isometric: Object.freeze({ sand: Object.freeze([212, 184, 146]), rock: Object.freeze([182, 164, 138]), scrub: Object.freeze([168, 150, 112]), snow: Object.freeze([240, 236, 228]) }),
  studioghibli: Object.freeze({ sand: Object.freeze([222, 198, 160]), rock: Object.freeze([190, 172, 144]), scrub: Object.freeze([178, 160, 122]), snow: Object.freeze([244, 240, 232]) }),
  cyberpunk: Object.freeze({ sand: Object.freeze([190, 172, 148]), rock: Object.freeze([160, 148, 128]), scrub: Object.freeze([150, 136, 110]), snow: Object.freeze([224, 228, 236]) }),
  sinosphere: Object.freeze({ sand: Object.freeze([214, 190, 152]), rock: Object.freeze([182, 164, 138]), scrub: Object.freeze([170, 152, 116]), snow: Object.freeze([240, 236, 226]) }),
  rainforest: Object.freeze({ sand: Object.freeze([204, 176, 136]), rock: Object.freeze([174, 156, 128]), scrub: Object.freeze([158, 140, 104]), snow: Object.freeze([236, 234, 224]) }),
});

/**
 * True when a tile should bypass diffusion and use the deterministic plate:
 * LAND or WATER_STYLE with source built share strictly below maxBuilt (default
 * 0.08). FOREST and WATER_ONLY stay on the model path (they have no sparse
 * built fabric to protect), and dense tiles stay on the model path.
 */
export function isDeterministicEligible({
  cls,
  builtFrac = 0,
  maxBuilt = ISO3D_DETERMINISTIC_DEFAULTS.maxBuilt,
} = {}) {
  if (cls !== "LAND" && cls !== "WATER_STYLE") return false;
  const b = Number(builtFrac);
  const m = Number(maxBuilt);
  if (!Number.isFinite(b) || b < 0 || !Number.isFinite(m) || m <= 0) return false;
  return b < m;
}

// Deterministic 0..1 hash for a pixel / cell coordinate.
export function detHash2(x, y, seed) {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(seed | 0, 2246822519)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

// Smooth value noise in 0..1: lattice hashes interpolated with a smoothstep.
function smoothNoise2(x, y, period, seed) {
  const gx = Math.floor(x / period), gy = Math.floor(y / period);
  const fx = x / period - gx, fy = y / period - gy;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = detHash2(gx, gy, seed), b = detHash2(gx + 1, gy, seed);
  const c = detHash2(gx, gy + 1, seed), d = detHash2(gx + 1, gy + 1, seed);
  const top = a + (b - a) * u;
  const bot = c + (d - c) * u;
  return top + (bot - top) * v;
}

// Fractal (multi-octave) value noise in 0..1: organic boundary contours for
// the forest-edge feather instead of a straight block line.
function fbmNoise2(x, y, period, seed, octaves = 3) {
  let amp = 0.5, sum = 0, norm = 0, p = period;
  for (let i = 0; i < octaves; i++) {
    sum += amp * smoothNoise2(x, y, p, seed + i * 1013);
    norm += amp;
    amp *= 0.5;
    p *= 0.5;
  }
  return sum / norm;
}

function clampByte(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function shade(rgb, k) {
  return [clampByte(rgb[0] * k), clampByte(rgb[1] * k), clampByte(rgb[2] * k)];
}

function rampColor(ramp, t) {
  const u = (t <= 0 ? 0 : t >= 1 ? 1 : t) * (ramp.length - 1);
  const i = Math.min(ramp.length - 2, Math.floor(u));
  const f = u - i;
  const a = ramp[i], b = ramp[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[i];
}

/**
 * Separate source built-mask blocks into real building footprint blocks and
 * tree-cover blocks. Sparse tiles often carry dark olive/green clumps (trees
 * or woodland) that the flat cover classifier flags as structure because they
 * are not bright-green forest pixels; they are not buildings. A block is
 * tree cover when its mean colour is dark (luma < treeLumaMax) and green is
 * not below red and clearly above blue.
 *
 * Returns kept builtMask (houses), treeMask (tree clumps) and block counts.
 */
export function classifySourceBuiltBlocks({
  rgb,
  builtMask = null,
  grid = ISO3D_DETERMINISTIC_DEFAULTS.grid,
  options = {},
} = {}) {
  const O = { ...ISO3D_DETERMINISTIC_DEFAULTS, ...options };
  const G = grid;
  if (builtMask && builtMask.grid !== G) throw new Error("iso3d-deterministic: builtMask grid mismatch");
  const keptData = new Uint8Array(G * G);
  const treeData = new Uint8Array(G * G);
  if (!builtMask || !builtMask.data) {
    return { builtMask: { grid: G, data: keptData }, treeMask: { grid: G, data: treeData }, builtBlocks: 0, treeBlocks: 0 };
  }
  if (!rgb || !rgb.data || !rgb.width || !rgb.height) throw new Error("iso3d-deterministic: missing source rgb");
  const { data, width, height } = rgb;
  const sr = new Float64Array(G * G), sg = new Float64Array(G * G), sb = new Float64Array(G * G);
  const cnt = new Uint32Array(G * G);
  for (let y = 0; y < height; y++) {
    const by = Math.min(G - 1, Math.floor((y * G) / height));
    for (let x = 0; x < width; x++) {
      const bx = Math.min(G - 1, Math.floor((x * G) / width));
      const i = by * G + bx;
      const p = (y * width + x) * 3;
      sr[i] += data[p]; sg[i] += data[p + 1]; sb[i] += data[p + 2]; cnt[i]++;
    }
  }
  let builtBlocks = 0, treeBlocks = 0;
  for (let i = 0; i < G * G; i++) {
    if (!builtMask.data[i]) continue;
    const n = cnt[i] || 1;
    const mr = sr[i] / n, mg = sg[i] / n, mb = sb[i] / n;
    const l = 0.299 * mr + 0.587 * mg + 0.114 * mb;
    const treeLike = l < O.treeLumaMax && mg >= mr - 8 && mg >= mb + 8;
    if (treeLike) { treeData[i] = 255; treeBlocks++; }
    else { keptData[i] = 255; builtBlocks++; }
  }
  return { builtMask: { grid: G, data: keptData }, treeMask: { grid: G, data: treeData }, builtBlocks, treeBlocks };
}

// Per-block house + yard tree primitives for a real building footprint block.
function makeBuiltPrims(bx, by, pal, seed) {
  const h = detHash2(bx, by, seed ^ 0x51a7);
  const variant = Math.floor(h * 3) % 3;
  const r0 = pal.roofs[Math.floor(detHash2(bx, by, seed ^ 0x1193) * 4) % 4];
  const r1 = pal.roofs[Math.floor(detHash2(bx + 3, by + 5, seed ^ 0x1193) * 4) % 4];
  const w0 = pal.walls[Math.floor(detHash2(bx, by, seed ^ 0x2c71) * 4) % 4];
  const w1 = pal.walls[Math.floor(detHash2(bx + 7, by + 2, seed ^ 0x2c71) * 4) % 4];
  const houses = [], trees = [];
  if (variant === 0) {
    houses.push({ x0: 0.12, y0: 0.14, x1: 0.60, y1: 0.56, roof: r0, wall: w0, ridge: "h" });
    houses.push({ x0: 0.66, y0: 0.34, x1: 0.90, y1: 0.64, roof: r1, wall: w1, ridge: "v" });
    trees.push({ cx: 0.80, cy: 0.16, r: 0.10, ci: 0 });
    trees.push({ cx: 0.20, cy: 0.78, r: 0.12, ci: 2 });
  } else if (variant === 1) {
    houses.push({ x0: 0.08, y0: 0.12, x1: 0.44, y1: 0.50, roof: r0, wall: w0, ridge: "v" });
    houses.push({ x0: 0.52, y0: 0.22, x1: 0.92, y1: 0.58, roof: r1, wall: w1, ridge: "h" });
    trees.push({ cx: 0.26, cy: 0.76, r: 0.11, ci: 1 });
    trees.push({ cx: 0.74, cy: 0.82, r: 0.13, ci: 3 });
  } else {
    houses.push({ x0: 0.12, y0: 0.14, x1: 0.74, y1: 0.38, roof: r0, wall: w0, ridge: "h" });
    houses.push({ x0: 0.12, y0: 0.42, x1: 0.42, y1: 0.72, roof: r0, wall: w0, ridge: "v" });
    houses.push({ x0: 0.58, y0: 0.48, x1: 0.88, y1: 0.74, roof: r1, wall: w1, ridge: "h" });
    trees.push({ cx: 0.84, cy: 0.22, r: 0.10, ci: 2 });
  }
  return { houses, trees };
}

function houseColor(u, v, h, pal, inkLight) {
  if (u < h.x0 || u > h.x1 || v < h.y0 || v > h.y1) return null;
  const bw = 0.024;
  if (u < h.x0 + bw || u > h.x1 - bw || v < h.y0 + bw || v > h.y1 - bw) return pal.ink;
  const w0 = h.x1 - h.x0, h0 = h.y1 - h.y0;
  const wallH = Math.max(0.09 * h0, 0.025);
  const wallTop = h.y1 - wallH;
  if (v < wallTop) {
    if (h.ridge === "h") {
      const mid = (h.y0 + wallTop) / 2;
      if (Math.abs(v - mid) < 0.018) return pal.ink;
      return v < mid ? h.roof : shade(h.roof, 0.80);
    }
    const mid = (h.x0 + h.x1) / 2;
    if (Math.abs(u - mid) < 0.018) return pal.ink;
    return u < mid ? h.roof : shade(h.roof, 0.80);
  }
  if (Math.abs(v - wallTop) < 0.016) return pal.ink;
  const c = u < (h.x0 + h.x1) / 2 ? h.wall : shade(h.wall, 0.86);
  const wf = (u - h.x0) / w0;
  const vf = (v - wallTop) / wallH;
  const cols = Math.max(2, Math.round(w0 / 0.09));
  const cx = wf * cols;
  const fx = cx - Math.floor(cx);
  if (vf > 0.28 && vf < 0.74 && fx > 0.34 && fx < 0.66) return inkLight;
  return c;
}

function treeColor(u, v, t, pal) {
  const dx = u - t.cx, dy = v - t.cy;
  const ang = Math.atan2(dy, dx);
  const rr = t.r * (1 + 0.14 * Math.sin(3 * ang + t.cx * 41) + 0.08 * Math.sin(5 * ang + t.cy * 67) + 0.05 * Math.sin(7 * ang + t.cx * 113));
  if (dx * dx + dy * dy > rr * rr) return null;
  const dist = Math.sqrt(dx * dx + dy * dy) / rr;
  const base = pal.canopies[t.ci % 4];
  if (dist > 0.82) return shade(base, 0.72);
  const light = (-dx - dy) / (rr * 1.2);
  const k = Math.max(0.78, Math.min(1.10, 0.94 + 0.16 * light));
  return shade(base, k);
}

/**
 * Pure RGB core: rgb { data, width, height } (source at any square size, e.g.
 * 256) -> deterministic 2.5D plate { data: Buffer RGB, width: size, height:
 * size, stats }.
 *
 * builtMask / waterMask / treeMask are byte block maps { grid, data } on the
 * same gate grid the batch and gate use (0 = absent). When treeMask is null
 * and builtMask is supplied, tree-like built blocks are detected with
 * classifySourceBuiltBlocks automatically.
 */
export function renderIso3dDeterministicRgb({
  rgb,
  style,
  builtMask = null,
  waterMask = null,
  treeMask = null,
  grid = ISO3D_DETERMINISTIC_DEFAULTS.grid,
  size = 1024,
  options = {},
} = {}) {
  const pal = style && DET_STYLE_PALETTES[style];
  if (!pal) throw new Error("iso3d-deterministic: unknown style: " + style);
  if (!rgb || !rgb.data || !rgb.width || !rgb.height) throw new Error("iso3d-deterministic: missing source rgb");
  const O = { ...ISO3D_DETERMINISTIC_DEFAULTS, ...options };
  const G = grid;
  if (builtMask && builtMask.grid !== G) throw new Error("iso3d-deterministic: builtMask grid mismatch");
  if (waterMask && waterMask.grid !== G) throw new Error("iso3d-deterministic: waterMask grid mismatch");
  if (treeMask && treeMask.grid !== G) throw new Error("iso3d-deterministic: treeMask grid mismatch");
  if (!Number.isFinite(size) || size < G * 2) throw new Error("iso3d-deterministic: bad size: " + size);

  if (treeMask === null) {
    const split = classifySourceBuiltBlocks({ rgb, builtMask, grid: G, options: O });
    builtMask = split.builtMask;
    treeMask = split.treeMask;
  }

  const { data: src, width: sw, height: sh } = rgb;
  const nSrc = sw * sh;
  const srcWater = new Uint8Array(nSrc);
  const srcForest = new Uint8Array(nSrc);
  for (let p = 0; p < nSrc; p++) {
    const r = src[p * 3], g = src[p * 3 + 1], b = src[p * 3 + 2];
    if (pixelIsIso3dWater(r, g, b)) srcWater[p] = 1;
    else if (pixelIsForest(r, g, b)) srcForest[p] = 1;
  }

  // Per-block source statistics on the G x G gate grid.
  const bTot = new Uint32Array(G * G);
  const bWater = new Uint32Array(G * G);
  const bForest = new Uint32Array(G * G);
  const bLumaSum = new Float64Array(G * G);
  for (let y = 0; y < sh; y++) {
    const by = Math.min(G - 1, Math.floor((y * G) / sh));
    for (let x = 0; x < sw; x++) {
      const bx = Math.min(G - 1, Math.floor((x * G) / sw));
      const p = y * sw + x;
      const i = by * G + bx;
      bTot[i]++;
      if (srcWater[p]) bWater[i]++;
      if (srcForest[p]) bForest[i]++;
      bLumaSum[i] += 0.299 * src[p * 3] + 0.587 * src[p * 3 + 1] + 0.114 * src[p * 3 + 2];
    }
  }

  const kinds = new Array(G * G);
  let builtBlocks = 0, canopyBlocks = 0, treeBlocks = 0, waterBlocks = 0, groundBlocks = 0;
  const canopyDensity = new Float32Array(G * G);
  for (let i = 0; i < G * G; i++) {
    const water = !!(waterMask && waterMask.data && waterMask.data[i] !== 0);
    const built = !O.zeroStructures && !O.zeroBuilt && !!(builtMask && builtMask.data && builtMask.data[i] !== 0);
    const tree = !O.zeroStructures && !!(treeMask && treeMask.data && treeMask.data[i] !== 0);
    const forestShare = bTot[i] ? bForest[i] / bTot[i] : 0;
    if (water) { kinds[i] = "water"; waterBlocks++; }
    else if (built) { kinds[i] = "built"; builtBlocks++; }
    else if (tree) { kinds[i] = "tree"; treeBlocks++; canopyDensity[i] = Math.max(forestShare, O.treeDensity); }
    else if (!O.zeroStructures && forestShare >= O.minBlockForestShare) { kinds[i] = "canopy"; canopyBlocks++; canopyDensity[i] = forestShare; }
    else { kinds[i] = "ground"; groundBlocks++; }
  }

  // Ground luminance field: block mean luma of non-water pixels for ground and
  // water blocks; built / canopy / tree blocks take the ground median so bright
  // roofs do not bleed a light patch into the surrounding fields.
  const groundLumas = [];
  for (let i = 0; i < G * G; i++) {
    const k = kinds[i];
    if (k !== "ground" && k !== "water") continue;
    const nonWater = bTot[i] - bWater[i];
    const l = nonWater > 0 ? bLumaSum[i] / bTot[i] : 0;
    groundLumas.push(l);
  }
  groundLumas.sort((a, b) => a - b);
  const p5 = percentile(groundLumas, 0.05);
  const p95 = percentile(groundLumas, 0.95);
  const lumaSpan = p95 - p5;
  const medianLuma = percentile(groundLumas, 0.5);
  const field = new Float32Array(G * G * 3);
  for (let i = 0; i < G * G; i++) {
    const k = kinds[i];
    let l;
    if (k === "ground" || k === "water") {
      const nonWater = bTot[i] - bWater[i];
      l = nonWater > 0 ? bLumaSum[i] / bTot[i] : medianLuma;
    } else {
      l = medianLuma;
    }
    const t = lumaSpan > 1e-6 ? (l - p5) / lumaSpan : 0.5;
    const c = rampColor(pal.ground, t);
    field[i * 3] = c[0]; field[i * 3 + 1] = c[1]; field[i * 3 + 2] = c[2];
  }
  // Two 3x3 box passes smooth the field so ground stays below the structure
  // cv threshold even across neighbouring field tones.
  for (let pass = 0; pass < 2; pass++) {
    const prev = Float32Array.from(field);
    for (let y = 0; y < G; y++) {
      for (let x = 0; x < G; x++) {
        let sr = 0, sg = 0, sb = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.min(G - 1, Math.max(0, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.min(G - 1, Math.max(0, x + dx));
            const o = (yy * G + xx) * 3;
            sr += prev[o]; sg += prev[o + 1]; sb += prev[o + 2]; n++;
          }
        }
        const o = (y * G + x) * 3;
        field[o] = sr / n; field[o + 1] = sg / n; field[o + 2] = sb / n;
      }
    }
  }
  if (O.barrenMode) {
    const bp = DET_BARREN_PALETTES[style] || DET_BARREN_PALETTES.isometric;
    for (let i = 0; i < G * G; i++) {
      const o = i * 3;
      const l = 0.299 * field[o] + 0.587 * field[o + 1] + 0.114 * field[o + 2];
      const t = Math.max(0, Math.min(1, (l - 85) / 120));
      const c = rampColor([bp.scrub, bp.sand], t);
      field[o] = c[0]; field[o + 1] = c[1]; field[o + 2] = c[2];
    }
  }

  const out = Buffer.alloc(size * size * 3);
  const waterOut = new Uint8Array(size * size);
  const seed = O.seed | 0;
  const inkLight = shade(pal.ink, 1.15);
  const bs = size / G;
  // Built blocks sit on a wall-toned courtyard / hardstanding instead of green
  // ground so the block stays non-green (structure) for every style.
  const courtyardBase = shade(pal.walls[0], 0.82);
  const isTreeKind = new Uint8Array(G * G);
  for (let i = 0; i < G * G; i++) isTreeKind[i] = kinds[i] === "tree" || kinds[i] === "canopy" ? 1 : 0;

  const sampleField = (x, y, out3) => {
    const gx = Math.min(G - 1, Math.max(0, ((x + 0.5) / size) * G - 0.5));
    const gy = Math.min(G - 1, Math.max(0, ((y + 0.5) / size) * G - 0.5));
    const ix0 = Math.floor(gx), iy0 = Math.floor(gy);
    const ix1 = Math.min(G - 1, ix0 + 1), iy1 = Math.min(G - 1, iy0 + 1);
    const tx = gx - ix0, ty = gy - iy0;
    const o00 = (iy0 * G + ix0) * 3, o10 = (iy0 * G + ix1) * 3;
    const o01 = (iy1 * G + ix0) * 3, o11 = (iy1 * G + ix1) * 3;
    for (let c = 0; c < 3; c++) {
      const top = field[o00 + c] + (field[o10 + c] - field[o00 + c]) * tx;
      const bot = field[o01 + c] + (field[o11 + c] - field[o01 + c]) * tx;
      out3[c] = top + (bot - top) * ty;
    }
  };
  const sampleDensity = (x, y) => {
    const gx = Math.min(G - 1, Math.max(0, ((x + 0.5) / size) * G - 0.5));
    const gy = Math.min(G - 1, Math.max(0, ((y + 0.5) / size) * G - 0.5));
    const ix0 = Math.floor(gx), iy0 = Math.floor(gy);
    const ix1 = Math.min(G - 1, ix0 + 1), iy1 = Math.min(G - 1, iy0 + 1);
    const tx = gx - ix0, ty = gy - iy0;
    const v00 = canopyDensity[iy0 * G + ix0], v10 = canopyDensity[iy0 * G + ix1];
    const v01 = canopyDensity[iy1 * G + ix0], v11 = canopyDensity[iy1 * G + ix1];
    const top = v00 + (v10 - v00) * tx;
    const bot = v01 + (v11 - v01) * tx;
    return top + (bot - top) * ty;
  };

  // Pass 1: ground base + water pixels.
  for (let y = 0; y < size; y++) {
    const by = Math.min(G - 1, Math.floor((y * G) / size));
    const sy = Math.min(sh - 1, Math.floor((y * sh) / size));
    for (let x = 0; x < size; x++) {
      const bx = Math.min(G - 1, Math.floor((x * G) / size));
      const sx = Math.min(sw - 1, Math.floor((x * sw) / size));
      const o = (y * size + x) * 3;
      const kind = kinds[by * G + bx];
      if (kind === "water" && srcWater[sy * sw + sx]) {
        waterOut[y * size + x] = 1;
        const d = Math.round((detHash2(x, y, seed ^ 0x5aa5) * 2 - 1) * O.waterRipple);
        out[o] = clampByte(pal.water[0] + d);
        out[o + 1] = clampByte(pal.water[1] + d);
        out[o + 2] = clampByte(pal.water[2] + d);
        continue;
      }
      const base = [0, 0, 0];
      if (kind === "built") { base[0] = courtyardBase[0]; base[1] = courtyardBase[1]; base[2] = courtyardBase[2]; }
      else sampleField(x, y, base);
      const m1 = smoothNoise2(x, y, 56, seed ^ 0x71a3);
      const m2 = smoothNoise2(x + 9, y + 4, 22, seed ^ 0x3d27);
      const mottle = ((m1 - 0.5) * 1.4 + (m2 - 0.5) * 0.8) * 2 * O.groundMottle;
      const d = Math.round((detHash2(x, y, seed ^ 0x3c6e) * 2 - 1) * O.groundGrain + mottle);
      out[o] = clampByte(base[0] + d);
      out[o + 1] = clampByte(base[1] + d);
      out[o + 2] = clampByte(base[2] + d);
    }
  }

  // Pass 1.5: forest-edge treatment. The rectilinear tree / canopy block mask
  // is warped into an organic canopy contour: a fractal-noise carve up to
  // carveMaxPx eats into the block edge (ground bays, scalloped peninsulas, a
  // wavy boundary instead of a straight staircase) and a dark understory base
  // fades in behind that contour; outside, the same noise projects a feathered
  // 4-12 px fringe, a soft dappled cast shadow and sparse leaf-litter / wild
  // grass-tuft speckles onto neighbouring ground blocks.
  const pxScale = size / 1024;
  let hasTreeBlocks = false;
  for (let i = 0; i < G * G; i++) if (isTreeKind[i]) { hasTreeBlocks = true; break; }
  let distInMap = null, distOutMap = null;
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const edgePeriod = Math.max(3, 34 * pxScale);
  const edgeDetailPeriod = Math.max(2, 11 * pxScale);
  // Multi-scale organic edge field (coarse canopy lobes + finer leaf lobes).
  const edgeNoiseAt = (x, y) => {
    const a = fbmNoise2(x, y, edgePeriod, seed ^ 0x4e17, 4);
    const b = fbmNoise2(x + 37, y + 11, edgeDetailPeriod, seed ^ 0x4f28, 2);
    return a * 0.7 + b * 0.3;
  };
  // How far inside a tree / canopy block the boundary is carved back (px).
  const carveAt = (x, y) => {
    const t = clamp01((edgeNoiseAt(x, y) - 0.24) / 0.5);
    return O.carveMaxPx * pxScale * t * t * (3 - 2 * t);
  };
  const sampleDistMap = (map, x, y) => {
    const gx = Math.min(size - 1.001, Math.max(0, x)), gy = Math.min(size - 1.001, Math.max(0, y));
    const ix = Math.floor(gx), iy = Math.floor(gy), tx = gx - ix, ty = gy - iy;
    const i00 = iy * size + ix, i10 = i00 + 1, i01 = i00 + size, i11 = i01 + 1;
    const top = map[i00] * (1 - tx) + map[i10] * tx;
    const bot = map[i01] * (1 - tx) + map[i11] * tx;
    return top + (bot - top) * ty;
  };
  // Signed depth of the carved forest interior at a pixel (negative = outside).
  const forestDepthAt = (x, y) => {
    if (!distInMap) return -1;
    const bx = Math.min(G - 1, Math.floor((x * G) / size));
    const by = Math.min(G - 1, Math.floor((y * G) / size));
    if (!isTreeKind[by * G + bx]) return -1;
    return sampleDistMap(distInMap, x, y) - carveAt(x, y);
  };
  if (hasTreeBlocks && (O.fringeAlphaMax > 0 || O.fringeShadow > 0 || O.understoryShade > 0)) {
    const fringeMin = Math.max(2, O.fringeMinPx * pxScale);
    const fringeMax = Math.max(fringeMin + 1, O.fringeMaxPx * pxScale);
    const speckleMax = fringeMax + Math.max(2, O.fringeSpecklePx * pxScale);
    const shadowReach = Math.max(2, O.fringeShadowMax * pxScale);
    const shadowMax = fringeMax + shadowReach;
    const cut = Math.max(shadowMax, (O.carveMaxPx + 20) * pxScale) + 8 * pxScale + 2;
    const INF = cut + 2;
    const distIn = new Float32Array(size * size);
    const distOut = new Float32Array(size * size);
    distInMap = distIn;
    distOutMap = distOut;
    for (let y = 0; y < size; y++) {
      const by = Math.min(G - 1, Math.floor((y * G) / size));
      const row = y * size;
      for (let x = 0; x < size; x++) {
        const t = isTreeKind[by * G + Math.min(G - 1, Math.floor((x * G) / size))];
        const pi = row + x;
        distIn[pi] = t ? INF : 0;
        distOut[pi] = t ? 0 : INF;
      }
    }
    // Chamfer 3-4 distance transforms (two passes each, capped at cut): distIn
    // = distance inside tree blocks to the nearest non-tree pixel; distOut =
    // distance outside to the nearest tree pixel.
    const D = 1.41421356;
    for (let y = 0; y < size; y++) {
      const row = y * size;
      for (let x = 0; x < size; x++) {
        const i = row + x;
        let a = distIn[i];
        if (a > 0) {
          if (x > 0) a = Math.min(a, distIn[i - 1] + 1);
          if (y > 0) {
            const up = i - size;
            a = Math.min(a, distIn[up] + 1);
            if (x > 0) a = Math.min(a, distIn[up - 1] + D);
            if (x < size - 1) a = Math.min(a, distIn[up + 1] + D);
          }
          distIn[i] = a > INF ? INF : a;
        }
        let b = distOut[i];
        if (b > 0) {
          if (x > 0) b = Math.min(b, distOut[i - 1] + 1);
          if (y > 0) {
            const up = i - size;
            b = Math.min(b, distOut[up] + 1);
            if (x > 0) b = Math.min(b, distOut[up - 1] + D);
            if (x < size - 1) b = Math.min(b, distOut[up + 1] + D);
          }
          distOut[i] = b > INF ? INF : b;
        }
      }
    }
    for (let y = size - 1; y >= 0; y--) {
      const row = y * size;
      for (let x = size - 1; x >= 0; x--) {
        const i = row + x;
        let a = distIn[i];
        if (a > 0) {
          if (x < size - 1) a = Math.min(a, distIn[i + 1] + 1);
          if (y < size - 1) {
            const dn = i + size;
            a = Math.min(a, distIn[dn] + 1);
            if (x > 0) a = Math.min(a, distIn[dn - 1] + D);
            if (x < size - 1) a = Math.min(a, distIn[dn + 1] + D);
          }
          distIn[i] = a > INF ? INF : a;
        }
        let b = distOut[i];
        if (b > 0) {
          if (x < size - 1) b = Math.min(b, distOut[i + 1] + 1);
          if (y < size - 1) {
            const dn = i + size;
            b = Math.min(b, distOut[dn] + 1);
            if (x > 0) b = Math.min(b, distOut[dn - 1] + D);
            if (x < size - 1) b = Math.min(b, distOut[dn + 1] + D);
          }
          distOut[i] = b > INF ? INF : b;
        }
      }
    }
    const undA = pal.canopies[3], undB = pal.canopies[1];
    const toneA = pal.canopies[1], toneB = pal.canopies[3];
    const edgeFeatherPx = Math.max(2, O.edgeFeatherPx * pxScale);
    const carveFull = O.carveMaxPx * pxScale + edgeFeatherPx;
    for (let y = 0; y < size; y++) {
      const by = Math.min(G - 1, Math.floor((y * G) / size));
      for (let x = 0; x < size; x++) {
        const bx = Math.min(G - 1, Math.floor((x * G) / size));
        const pi = y * size + x;
        const o = pi * 3;
        const kind = kinds[by * G + bx];
        if (kind === "tree" || kind === "canopy") {
          if (O.understoryShade <= 0) continue;
          const d = distIn[pi];
          if (d <= 0) continue;
          // Carve the rectilinear block edge back along the organic contour:
          // pixels inside the carved zone keep their ground base colour.
          let a;
          if (d >= carveFull) a = 1;
          else {
            const edge = d - carveAt(x, y);
            if (edge <= 0) {
              // Carved gap: a narrow moss / soil rim just outside the organic
              // foliage contour (natural ground-moss transition); farther out
              // the gap stays plain ground colour so the block rectangle never
              // shows as a tinted sleeve.
              const mossT = clamp01(1 + edge / Math.max(2, O.mossBandPx * pxScale));
              if (mossT <= 0) continue;
              const m0 = pal.canopies[2];
              const gm = 0.42 * mossT;
              out[o] = clampByte(out[o] * (1 - gm) + m0[0] * 0.86 * gm);
              out[o + 1] = clampByte(out[o + 1] * (1 - gm) + m0[1] * 0.86 * gm);
              out[o + 2] = clampByte(out[o + 2] * (1 - gm) + m0[2] * 0.86 * gm);
              continue;
            }
            const reach = clamp01(edge / edgeFeatherPx);
            a = reach * reach * (3 - 2 * reach);
          }
          if (a <= 0) continue;
          const n1 = smoothNoise2(x, y, Math.max(3, 16 * pxScale), seed ^ 0x6b11);
          const n2 = smoothNoise2(x + 5, y + 3, Math.max(2, 6.5 * pxScale), seed ^ 0x7c22);
          const tone = clamp01(n1 * 0.65 + n2 * 0.35);
          const uk = O.understoryShade * (0.88 + 0.24 * n2);
          const ur = (undA[0] + (undB[0] - undA[0]) * tone) * uk;
          const ug = (undA[1] + (undB[1] - undA[1]) * tone) * uk;
          const ub = (undA[2] + (undB[2] - undA[2]) * tone) * uk;
          out[o] = clampByte(out[o] * (1 - a) + ur * a);
          out[o + 1] = clampByte(out[o + 1] * (1 - a) + ug * a);
          out[o + 2] = clampByte(out[o + 2] * (1 - a) + ub * a);
          continue;
        }
        if (kind !== "ground" || waterOut[pi]) continue;
        const dOut = distOut[pi];
        if (dOut <= 0 || dOut > shadowMax) continue;
        // Distance from the carved organic canopy contour, not from the
        // rectilinear block edge, so fringe / shadow / speckles follow the
        // meandering foliage line.
        const d = dOut + carveAt(x, y);
        if (d > shadowMax) continue;
        const fn = edgeNoiseAt(x, y);
        const R = fringeMin + (fringeMax - fringeMin) * clamp01((fn - 0.18) / 0.64);
        // 1) soft dappled cast shadow falling from the canopy edge onto ground.
        if (O.fringeShadow > 0 && d <= R + shadowReach) {
          const dap = smoothNoise2(x + 17, y + 5, Math.max(2, 11 * pxScale), seed ^ 0xa47d);
          const sh = 1 - clamp01(d / (R + shadowReach));
          const k = 1 - O.fringeShadow * sh * Math.max(0, (dap - 0.30) / 0.70);
          if (k < 1) {
            out[o] = clampByte(out[o] * k);
            out[o + 1] = clampByte(out[o + 1] * k);
            out[o + 2] = clampByte(out[o + 2] * k);
          }
        }
        // 2) feathered understory fringe with a lobed, leaf-speckled alpha.
        if (O.fringeAlphaMax > 0 && d < R + 1) {
          const reach = clamp01(1 - d / (R + 1));
          const feather = reach * reach * (3 - 2 * reach);
          const leafN = smoothNoise2(x + 11, y + 7, Math.max(1.5, 4.5 * pxScale), seed ^ 0x5f28);
          const a = feather * O.fringeAlphaMax * (0.55 + 0.45 * leafN);
          if (a > 0) {
            const toneMix = smoothNoise2(x, y, Math.max(2, 9 * pxScale), seed ^ 0x6039);
            const k = 0.74 + 0.20 * leafN;
            const fr = (toneA[0] + (toneB[0] - toneA[0]) * toneMix) * k;
            const fg = (toneA[1] + (toneB[1] - toneA[1]) * toneMix) * k;
            const fb = (toneA[2] + (toneB[2] - toneA[2]) * toneMix) * k;
            out[o] = clampByte(out[o] * (1 - a) + fr * a);
            out[o + 1] = clampByte(out[o + 1] * (1 - a) + fg * a);
            out[o + 2] = clampByte(out[o + 2] * (1 - a) + fb * a);
          }
          continue;
        }
        // 3) sparse leaf litter / wild grass-tuft speckles just outside the lobe.
        if (O.fringeAlphaMax > 0 && d <= speckleMax) {
          const h = detHash2(x, y, seed ^ 0x714a);
          const patch = smoothNoise2(x + 3, y + 9, Math.max(2, 10 * pxScale), seed ^ 0x825b);
          if (h < 0.06 + 0.07 * patch) {
            const a = 0.10 + 0.10 * detHash2(x + 1, y + 1, seed ^ 0x936c);
            const g0 = pal.canopies[2];
            out[o] = clampByte(out[o] * (1 - a) + g0[0] * 0.92 * a);
            out[o + 1] = clampByte(out[o + 1] * (1 - a) + g0[1] * 0.92 * a);
            out[o + 2] = clampByte(out[o + 2] * (1 - a) + g0[2] * 0.92 * a);
          }
        }
      }
    }
  }

  // Pass 2: tree crowns on a jittered lattice driven by the canopy density.
  // Each crown is an irregular lobed silhouette (3/5/7 harmonics + leaf-scale
  // edge jitter) with mixed leaf-cluster tones, branch-gap darkening and a
  // height-driven highlight, so no crown reads as a flat vector circle.
  const crowns = [];
  const cell = Math.max(4, bs * O.treeCellFrac);
  const cols = Math.ceil(size / cell) + 1, rows = Math.ceil(size / cell) + 1;
  const maxLobe = 1 + O.crownLobeAmp + 0.05 + O.crownEdgeJitter;
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const h = detHash2(gx, gy, seed ^ 0x1f2e);
      const px = gx * cell + (detHash2(gx, gy, seed ^ 0x2a4b) - 0.5) * cell * 0.9;
      const py = gy * cell + (detHash2(gx, gy, seed ^ 0x3b5c) - 0.5) * cell * 0.9;
      if (px < 0 || py < 0 || px >= size || py >= size) continue;
      const dv = sampleDensity(px, py);
      if (dv <= 0.005) continue;
      if (dv + (h - 0.5) * O.treeDensityNoise < O.treeDensityThreshold) continue;
      const rad = bs * (O.treeRadiusMinFrac + detHash2(gx + 5, gy + 9, seed ^ 0x4c6d) * (O.treeRadiusMaxFrac - O.treeRadiusMinFrac));
      // The whole lobed crown must fit inside the carved forest contour (when
      // the edge pass runs) or the tree / canopy block union otherwise, so no
      // crown is sliced straight along a block boundary; the forest edge is the
      // scalloped silhouette of the outermost crowns plus the carved understory
      // contour and feathered fringe painted in pass 1.5.
      let fits = true;
      if (distInMap) {
        if (forestDepthAt(px, py) < rad * 0.2) fits = false;
        for (let k = 0; fits && k < 16; k++) {
          const ang = (k / 16) * Math.PI * 2;
          const qx = Math.min(size - 1.001, Math.max(0, px + Math.cos(ang) * rad * maxLobe * 1.02));
          const qy = Math.min(size - 1.001, Math.max(0, py + Math.sin(ang) * rad * maxLobe * 1.02));
          if (forestDepthAt(qx, qy) < 0.5) fits = false;
        }
      } else {
        for (let k = 0; k < 16; k++) {
          const ang = (k / 16) * Math.PI * 2;
          const qx = Math.min(size - 1, Math.max(0, px + Math.cos(ang) * rad * maxLobe * 1.02));
          const qy = Math.min(size - 1, Math.max(0, py + Math.sin(ang) * rad * maxLobe * 1.02));
          const qbi = Math.min(G - 1, Math.floor((qy * G) / size)) * G + Math.min(G - 1, Math.floor((qx * G) / size));
          if (!isTreeKind[qbi]) { fits = false; break; }
        }
      }
      if (!fits) continue;
      const ci = Math.floor(h * 4) % 4;
      crowns.push({
        x: px, y: py, r: rad, ci,
        ci2: (ci + 1 + (Math.floor(detHash2(gx + 8, gy + 4, seed ^ 0x6e8f) * 3) % 3)) % 4,
        ph: detHash2(gx + 2, gy + 7, seed ^ 0x5d7e),
        ph2: detHash2(gx + 4, gy + 1, seed ^ 0x6e8f),
        ph3: detHash2(gx + 9, gy + 3, seed ^ 0x7f90),
        hgt: 0.88 + 0.18 * detHash2(gx + 6, gy + 8, seed ^ 0x81a1),
      });
    }
  }
  // Paint lower crowns first, taller crowns on top (varying canopy heights).
  crowns.sort((a, b) => a.hgt - b.hgt || a.x - b.x || a.y - b.y);
  const shDx = Math.round(bs * 0.04), shDy = Math.round(bs * 0.05);
  // Contact shadows first (only inside tree / canopy blocks and on land).
  for (const c of crowns) {
    const off = 1 + (c.hgt - 0.88) * 1.2;
    const sx0 = c.x + shDx * off, sy0 = c.y + shDy * off;
    const x0 = Math.max(0, Math.floor(sx0 - c.r)), x1 = Math.min(size - 1, Math.ceil(sx0 + c.r));
    const y0 = Math.max(0, Math.floor(sy0 - c.r)), y1 = Math.min(size - 1, Math.ceil(sy0 + c.r));
    for (let py = y0; py <= y1; py++) {
      const dx = py + 0.5 - sy0;
      for (let px = x0; px <= x1; px++) {
        const dy = px + 0.5 - sx0;
        if (dx * dx + dy * dy > c.r * c.r) continue;
        const pi = py * size + px;
        if (waterOut[pi]) continue;
        const bi = Math.min(G - 1, Math.floor((py * G) / size)) * G + Math.min(G - 1, Math.floor((px * G) / size));
        if (!isTreeKind[bi]) continue;
        const o = pi * 3;
        out[o] = clampByte(out[o] * 0.80);
        out[o + 1] = clampByte(out[o + 1] * 0.80);
        out[o + 2] = clampByte(out[o + 2] * 0.80);
      }
    }
  }
  // Crowns (full inside tree / canopy blocks, on top of the understory base).
  for (const c of crowns) {
    const baseA = pal.canopies[c.ci];
    const baseB = pal.canopies[c.ci2];
    const bound = c.r * maxLobe;
    const x0 = Math.max(0, Math.floor(c.x - bound)), x1 = Math.min(size - 1, Math.ceil(c.x + bound));
    const y0 = Math.max(0, Math.floor(c.y - bound)), y1 = Math.min(size - 1, Math.ceil(c.y + bound));
    const lobeK = (c.r * O.crownEdgeJitter);
    for (let py = y0; py <= y1; py++) {
      const dy = py + 0.5 - c.y;
      for (let px = x0; px <= x1; px++) {
        const pi = py * size + px;
        if (waterOut[pi]) continue;
        const bi = Math.min(G - 1, Math.floor((py * G) / size)) * G + Math.min(G - 1, Math.floor((px * G) / size));
        if (!isTreeKind[bi]) continue;
        const dx = px + 0.5 - c.x;
        const d2 = dx * dx + dy * dy;
        if (d2 > bound * bound) continue;
        const rr = Math.sqrt(d2);
        const ang = Math.atan2(dy, dx);
        const lobes = 1
          + O.crownLobeAmp * (0.62 * Math.sin(3 * ang + c.ph * 6.2832) + 0.38 * Math.sin(5 * ang + c.ph2 * 6.2832))
          + 0.05 * Math.sin(7 * ang + c.ph3 * 6.2832);
        const edgeN = smoothNoise2(px + c.ph * 23, py + c.ph2 * 31, Math.max(1.5, 3.2 * pxScale), seed ^ 0x92b2);
        const rEff = c.r * lobes + (edgeN - 0.5) * 2 * lobeK;
        if (rr > rEff) continue;
        const dist = rr / rEff;
        const light = (-dx - dy) / (rEff * 1.4142);
        let k = c.hgt * (0.94 + 0.13 * light);
        // Branching gaps and sunlit leaf clusters break the flat disc.
        const gapN = smoothNoise2(px + 13, py + 3, Math.max(2, 5.5 * pxScale), seed ^ 0xb4d4);
        if (gapN > 0.62 && dist > 0.22) k *= O.crownGapDarken;
        else if (gapN < 0.36 && light > 0.05) k *= 1.07;
        if (dist > 0.84) k *= 0.80;
        k = Math.max(0.56, Math.min(1.16, k));
        const mixT = Math.max(0, Math.min(1, (edgeN - 0.5) * 1.3 + 0.5)) * O.crownClusterMix;
        const cr = clampByte((baseA[0] + (baseB[0] - baseA[0]) * mixT) * k);
        const cg = clampByte((baseA[1] + (baseB[1] - baseA[1]) * mixT) * k);
        const cb = clampByte((baseA[2] + (baseB[2] - baseA[2]) * mixT) * k);
        const o = pi * 3;
        out[o] = cr; out[o + 1] = cg; out[o + 2] = cb;
      }
    }
  }

  // Pass 3: real building footprint blocks (house clusters + yard trees).
  // zeroStructures suppresses every built block (pure open terrain plates);
  // zeroBuilt suppresses buildings only so forest canopy plates keep trees.
  if (!O.zeroStructures && !O.zeroBuilt) for (let by = 0; by < G; by++) {
    for (let bx = 0; bx < G; bx++) {
      if (kinds[by * G + bx] !== "built") continue;
      const x0 = Math.round((bx * size) / G), x1 = Math.round(((bx + 1) * size) / G);
      const y0 = Math.round((by * size) / G), y1 = Math.round(((by + 1) * size) / G);
      const bw = x1 - x0, bh = y1 - y0;
      const prims = makeBuiltPrims(bx, by, pal, seed);
      const shadowX = 0.055, shadowY = 0.065;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const pi = y * size + x;
          if (waterOut[pi]) continue;
          const u = (x - x0 + 0.5) / bw, v = (y - y0 + 0.5) / bh;
          let hc = null;
          for (const h of prims.houses) {
            hc = houseColor(u, v, h, pal, inkLight);
            if (hc) break;
          }
          if (!hc) {
            let shadowed = false;
            for (const h of prims.houses) {
              if (u >= h.x0 + shadowX && u <= h.x1 + shadowX && v >= h.y0 + shadowY && v <= h.y1 + shadowY) { shadowed = true; break; }
            }
            if (shadowed) {
              const o = pi * 3;
              out[o] = clampByte(out[o] * 0.80);
              out[o + 1] = clampByte(out[o + 1] * 0.80);
              out[o + 2] = clampByte(out[o + 2] * 0.80);
            }
            for (const t of prims.trees) {
              const tc = treeColor(u, v, t, pal);
              if (tc) { hc = tc; break; }
            }
          }
          if (hc) {
            const o = pi * 3;
            out[o] = hc[0]; out[o + 1] = hc[1]; out[o + 2] = hc[2];
          }
        }
      }
    }
  }

  // v24 pure terrain texture pass: palette-matched terrain grain, field
  // patches, grass flecks and water ripples over open ground/water blocks (no
  // buildings). Deterministic and zero-structure; applied before the collar.
  if (O.zeroStructures) {
    const amp = Math.max(0, Number(O.pureTextureAmp) || 0);
    const seedT = (O.seed | 0) ^ 0x7e3c;
    const can = pal.canopies;
    for (let y = 0; y < size; y++) {
      const by = Math.min(G - 1, Math.floor((y * G) / size));
      for (let x = 0; x < size; x++) {
        const p = y * size + x;
        const o = p * 3;
        const kind = kinds[by * G + Math.min(G - 1, Math.floor((x * G) / size))];
        if (kind !== "ground" && kind !== "water") continue;
        const grain = (detHash2(x, y, seedT ^ 0x61) - 0.5) * 2;
        const fine = (detHash2(x + 7, y + 3, seedT ^ 0x72) - 0.5) * 2;
        if (waterOut[p]) {
          const waveN = smoothNoise2(x + 3, y + 1, Math.max(2, 5 * pxScale), seedT ^ 0x11);
          const w2 = smoothNoise2(x, y + 9, Math.max(4, 13 * pxScale), seedT ^ 0x22);
          const wave = (waveN - 0.5) * 2;
          const d = (wave * 0.55 + (w2 - 0.5) * 0.9 + grain * 0.55 + fine * 0.35) * amp;
          let rr = out[o] + d * 15;
          let gg = out[o + 1] + d * 14;
          let bb = out[o + 2] + d * 13;
          if (waveN > 0.64) {
            const a = Math.min(0.4, (waveN - 0.64) * 1.5) * amp;
            rr = rr * (1 - a) + Math.min(255, pal.water[0] * 1.15 + 12) * a;
            gg = gg * (1 - a) + Math.min(255, pal.water[1] * 1.15 + 12) * a;
            bb = bb * (1 - a) + Math.min(255, pal.water[2] * 1.15 + 12) * a;
          }
          out[o] = clampByte(rr); out[o + 1] = clampByte(gg); out[o + 2] = clampByte(bb);
          continue;
        }
        if (O.barrenMode) {
          const bp = DET_BARREN_PALETTES[style] || DET_BARREN_PALETTES.isometric;
          const bna = smoothNoise2(x, y, Math.max(6, 14 * pxScale), seedT ^ 0x33);
          const bnb = smoothNoise2(x + 11, y + 7, Math.max(11, 31 * pxScale), seedT ^ 0x44);
          const bnc = smoothNoise2(x + 5, y + 13, Math.max(20, 64 * pxScale), seedT ^ 0x55);
          const bnf = smoothNoise2(x + 3, y + 2, Math.max(2.5, 5 * pxScale), seedT ^ 0x66);
          const tNoise = (bna - 0.5) * 1.0 + (bnb - 0.5) * 0.8 + (bnc - 0.5) * 0.5 + (bnf - 0.5) * 0.5;
          const relMap = { isometric: 0.22, studioghibli: 0.24, cyberpunk: 0.18, sinosphere: 0.26, rainforest: 0.32 };
          const rel = (relMap[style] || 0.22) * amp;
          const k = Math.max(0.6, Math.min(1.38, 1 + tNoise * rel));
          let rr = out[o] * k, gg = out[o + 1] * k, bb = out[o + 2] * k;
          if (bnb > 0.62) {
            const al = Math.min(0.34, (bnb - 0.62) * 1.4) * Math.min(1, amp);
            rr = rr * (1 - al) + bp.rock[0] * al;
            gg = gg * (1 - al) + bp.rock[1] * al;
            bb = bb * (1 - al) + bp.rock[2] * al;
          }
          if (bnc > 0.58) {
            const al = Math.min(0.28, (bnc - 0.58) * 1.2) * Math.min(1, amp);
            rr = rr * (1 - al) + bp.scrub[0] * al;
            gg = gg * (1 - al) + bp.scrub[1] * al;
            bb = bb * (1 - al) + bp.scrub[2] * al;
          }
          const gd = (grain * 0.5 + fine * 0.4) * amp * 7;
          out[o] = clampByte(rr + gd); out[o + 1] = clampByte(gg + gd); out[o + 2] = clampByte(bb + gd);
          continue;
        }
        const na = smoothNoise2(x, y, Math.max(6, 12 * pxScale), seedT ^ 0x33);
        const nb = smoothNoise2(x + 11, y + 7, Math.max(10, 27 * pxScale), seedT ^ 0x44);
        const nc = smoothNoise2(x + 5, y + 13, Math.max(18, 58 * pxScale), seedT ^ 0x55);
        const nf = smoothNoise2(x + 3, y + 2, Math.max(2.5, 5 * pxScale), seedT ^ 0x66);
        const tNoise = (na - 0.5) * 1.05 + (nb - 0.5) * 0.85 + (nc - 0.5) * 0.55 + (nf - 0.5) * 0.55;
        const relMap = { isometric: 0.19, studioghibli: 0.21, cyberpunk: 0.15, sinosphere: 0.24, rainforest: 0.35 };
        const rel = (relMap[style] || 0.20) * amp;
        const greenBlendMap = { isometric: 0.38, studioghibli: 0.10, cyberpunk: 0.62, sinosphere: 0.38, rainforest: 0.06 };
        const gb = greenBlendMap[style] || 0.25;
        const gc = can[(x + y) & 3] || can[0];
        const baseR = out[o] * (1 - gb) + gc[0] * gb;
        const baseG = out[o + 1] * (1 - gb) + gc[1] * gb;
        const baseB = out[o + 2] * (1 - gb) + gc[2] * gb;
        const k = Math.max(0.55, Math.min(1.45, 1 + tNoise * rel));
        let rr = baseR * k, gg = baseG * k, bb = baseB * k;
        const patch = nb, big = nc;
        const grassMask = Math.max(0, (patch - 0.5) * 2 * 0.55 + (big - 0.5) * 2 * 0.45);
        if (grassMask > 0.12) {
          const c = can[(x + y) & 3] || can[0];
          const al = Math.min(0.34, (grassMask - 0.12) * 0.55) * Math.min(1, amp);
          rr = rr * (1 - al) + c[0] * al;
          gg = gg * (1 - al) + c[1] * al;
          bb = bb * (1 - al) + c[2] * al;
        }
        if (patch > 0.62) {
          const c = can[(x * 3 + y) & 3] || can[0];
          const al = Math.min(0.30, (patch - 0.62) * 1.3) * Math.min(1, amp);
          rr = rr * (1 - al) + c[0] * 0.9 * al;
          gg = gg * (1 - al) + c[1] * 0.9 * al;
          bb = bb * (1 - al) + c[2] * 0.9 * al;
        }
        if (big > 0.60) {
          const al = Math.min(0.22, (big - 0.60) * 0.9) * Math.min(1, amp);
          const dry = can[(x * 5 + y) & 3] || can[0];
          rr = rr * (1 - al) + Math.min(255, dry[0] * 1.16) * al;
          gg = gg * (1 - al) + Math.min(255, dry[1] * 1.12) * al;
          bb = bb * (1 - al) + Math.min(255, dry[2] * 1.08) * al;
        }
        out[o] = clampByte(rr); out[o + 1] = clampByte(gg); out[o + 2] = clampByte(bb);
      }
    }
  }

  // v24 pure terrain border-zeroing collar: replicate the interior terrain into
  // the outer collar band (no trees / structures enter the collar) so tile
  // seams never show cross-tile bleeding.
  const collar = Math.max(0, Math.round(Number(O.borderCollarPx) || 0));
  if (collar > 0) {
    const cl = Math.max(1, Math.min(Math.floor(size / 2) - 1, collar));
    const before = Buffer.from(out);
    const beforeWater = Uint8Array.from(waterOut);
    const tmp3 = [0, 0, 0];
    const mirror = (v) => (v < cl ? 2 * cl - 1 - v : (v >= size - cl ? 2 * (size - cl - 1) + 1 - v : v));
    for (let y = 0; y < size; y++) {
      const cy = mirror(y);
      for (let x = 0; x < size; x++) {
        if (x >= cl && x < size - cl && y >= cl && y < size - cl) continue;
        const cx = mirror(x);
        const p = y * size + x;
        const q = cy * size + cx;
        const qKind = kinds[Math.min(G - 1, Math.floor((cy * G) / size)) * G + Math.min(G - 1, Math.floor((cx * G) / size))];
        const o = p * 3;
        if (qKind === "tree" || qKind === "canopy") {
          // Mirror the rendered canopy texture into the collar (forest plates
          // are all canopy; sampling the ground field would paint a non-green
          // ground tone into the corners and trip the pure QA structure check).
          out[o] = before[q * 3]; out[o + 1] = before[q * 3 + 1]; out[o + 2] = before[q * 3 + 2];
          waterOut[p] = 0;
        } else {
          out[o] = before[q * 3]; out[o + 1] = before[q * 3 + 1]; out[o + 2] = before[q * 3 + 2];
          waterOut[p] = beforeWater[q];
        }
      }
    }
  }

  return {
    data: out,
    width: size,
    height: size,
    stats: {
      renderer: "deterministic",
      zeroStructures: !!O.zeroStructures,
      zeroBuilt: !!O.zeroBuilt,
      barrenMode: !!O.barrenMode,
      borderCollarPx: collar,
      style,
      size,
      grid: G,
      builtBlocks,
      treeBlocks,
      canopyBlocks,
      waterBlocks,
      groundBlocks,
      builtBlockFrac: +(builtBlocks / (G * G)).toFixed(4),
      treeBlockFrac: +(treeBlocks / (G * G)).toFixed(4),
      canopyBlockFrac: +(canopyBlocks / (G * G)).toFixed(4),
    },
  };
}
