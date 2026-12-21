// scripts/lib/iso3d_semantic_color.mjs
//
// Semantic terrain colour lock for iso3d deterministic proxies.
//
// VEG_MASK (green) and WATER_MASK (blue) are extracted from the source base
// tile before proxying (lib/iso3d_tile_proxy.mjs) and must keep a semantic hue
// band in EVERY style:
//   green  lock band 80..150 deg, QA band 75..155 deg
//   water  lock band 185..235 deg, QA band 180..240 deg
// Styles only modulate saturation and value, never hue:
//   studioghibli bright pastel, cyberpunk deep teal-olive / deep teal water,
//   sinosphere muted sage, isometric crisp mid-green/blue, rainforest lush
//   emerald / deep aqua. Greyscale/AO shading is restricted to built/road
//   regions; the lock below is applied after all greyscale passes and skips
//   BUILT_MASK so building boxes keep their ink and roof tones.
import { ISO3D_STYLES } from "./iso3d_prompts.mjs";

export const ISO3D_SEMANTIC_DEFAULT_STYLE = "neutral";
export const ISO3D_SEMANTIC_HUE_BANDS = Object.freeze({
  green: Object.freeze([80, 150]),
  water: Object.freeze([185, 235]),
});
export const ISO3D_SEMANTIC_QA_BANDS = Object.freeze({
  green: Object.freeze([75, 155]),
  water: Object.freeze([180, 240]),
});
export const ISO3D_SEMANTIC_MIN_SAT = 0.08;
export const ISO3D_SEMANTIC_MIN_HUE_BAND_FRACTION = 0.80;

// Neutral/default semantic paint: exact RGB used by prior v25 builders
// ([112,152,98] green, [116,160,198] water). Hue stays in the lock bands.
export const ISO3D_SEMANTIC_DEFAULT_RGB = Object.freeze({
  green: Object.freeze([112, 152, 98]),
  water: Object.freeze([116, 160, 198]),
});

// Per-style HSV semantic targets. Hue is frozen in the lock band; saturation
// and value carry the style modulation.
export const ISO3D_SEMANTIC_STYLE_TINTS = Object.freeze({
  studioghibli: Object.freeze({
    green: Object.freeze({ hue: 104, sat: 0.42, val: 0.84 }),
    water: Object.freeze({ hue: 200, sat: 0.42, val: 0.88 }),
  }),
  cyberpunk: Object.freeze({
    green: Object.freeze({ hue: 138, sat: 0.46, val: 0.46 }),
    water: Object.freeze({ hue: 208, sat: 0.64, val: 0.54 }),
  }),
  sinosphere: Object.freeze({
    green: Object.freeze({ hue: 118, sat: 0.30, val: 0.66 }),
    water: Object.freeze({ hue: 196, sat: 0.34, val: 0.74 }),
  }),
  isometric: Object.freeze({
    green: Object.freeze({ hue: 110, sat: 0.52, val: 0.66 }),
    water: Object.freeze({ hue: 207, sat: 0.50, val: 0.70 }),
  }),
  rainforest: Object.freeze({
    green: Object.freeze({ hue: 142, sat: 0.64, val: 0.54 }),
    water: Object.freeze({ hue: 190, sat: 0.58, val: 0.58 }),
  }),
});

export function clamp01(v) {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export function rgbToHsv(r, g, b) {
  const rr = r / 255, gg = g / 255, bb = b / 255;
  const mx = Math.max(rr, gg, bb), mn = Math.min(rr, gg, bb), d = mx - mn;
  let h = 0;
  if (d > 1e-9) {
    if (mx === rr) h = ((gg - bb) / d) % 6;
    else if (mx === gg) h = (bb - rr) / d + 2;
    else h = (rr - gg) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { hue: h, sat: mx > 0 ? d / mx : 0, val: mx };
}

export function hsvToRgb(h, s, v) {
  let hh = ((Number(h) || 0) % 360 + 360) % 360;
  const ss = clamp01(Number(s) || 0), vv = clamp01(Number(v) || 0);
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r = 0, g = 0, b = 0;
  if (hh < 60) { r = c; g = x; }
  else if (hh < 120) { r = x; g = c; }
  else if (hh < 180) { g = c; b = x; }
  else if (hh < 240) { g = x; b = c; }
  else if (hh < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

export function rgbToHex(rgb) {
  return "#" + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}

const PAINT_CACHE = new Map();

/** Resolve the semantic green/water paint (hue, sat, val, exact RGB, hex). */
export function iso3dSemanticPaint(style = null) {
  const key = style && STYLE_TINTS_HAS(style) ? style : ISO3D_SEMANTIC_DEFAULT_STYLE;
  if (PAINT_CACHE.has(key)) return PAINT_CACHE.get(key);
  let paint;
  if (key === ISO3D_SEMANTIC_DEFAULT_STYLE) {
    const gHsv = rgbToHsv(...ISO3D_SEMANTIC_DEFAULT_RGB.green);
    const wHsv = rgbToHsv(...ISO3D_SEMANTIC_DEFAULT_RGB.water);
    paint = Object.freeze({
      style: key,
      neutral: true,
      green: Object.freeze({ hue: gHsv.hue, sat: gHsv.sat, val: gHsv.val, rgb: Object.freeze([...ISO3D_SEMANTIC_DEFAULT_RGB.green]), hex: rgbToHex(ISO3D_SEMANTIC_DEFAULT_RGB.green) }),
      water: Object.freeze({ hue: wHsv.hue, sat: wHsv.sat, val: wHsv.val, rgb: Object.freeze([...ISO3D_SEMANTIC_DEFAULT_RGB.water]), hex: rgbToHex(ISO3D_SEMANTIC_DEFAULT_RGB.water) }),
    });
  } else {
    const t = ISO3D_SEMANTIC_STYLE_TINTS[key];
    const mk = (c) => {
      const rgb = hsvToRgb(c.hue, c.sat, c.val);
      return Object.freeze({ hue: c.hue, sat: c.sat, val: c.val, rgb: Object.freeze(rgb), hex: rgbToHex(rgb) });
    };
    paint = Object.freeze({ style: key, neutral: false, green: mk(t.green), water: mk(t.water) });
  }
  PAINT_CACHE.set(key, paint);
  return paint;
}

function STYLE_TINTS_HAS(style) {
  return ISO3D_STYLES.includes(style) && Object.prototype.hasOwnProperty.call(ISO3D_SEMANTIC_STYLE_TINTS, style);
}

/** Base semantic RGB for one style/kind ("green" | "water"). */
export function iso3dSemanticRgb(style, kind) {
  if (kind !== "green" && kind !== "water") throw new Error("iso3d-semantic-color: kind must be green or water");
  return [...iso3dSemanticPaint(style)[kind].rgb];
}

/** Resample a binary/byte mask with nearest-neighbour sampling. */
/**
 * Strict geometry assertion before proxy compositing: canvas aspect must match
 * the source tile and every provided mask array must have exactly W*H entries.
 * Throws on any shape/stride mismatch instead of compositing misaligned
 * quadrants (source raster vs VEG/WATER/BUILT masks vs proxy canvas).
 */
export function assertIso3dProxyShapes({
  raw = null,
  rawLength = null,
  width,
  height,
  sourceWidth = null,
  sourceHeight = null,
  masks = {},
  label = "iso3d-proxy",
} = {}) {
  const W = Math.round(Number(width) || 0);
  const H = Math.round(Number(height) || 0);
  if (!W || !H) throw new Error(label + ": bad canvas size " + width + "x" + height);
  const N = W * H;
  const rl = rawLength != null ? rawLength : (raw && Number.isFinite(raw.length) ? raw.length : null);
  if (rl != null && rl !== N * 3) throw new Error(label + ": rgb length " + rl + " != " + (N * 3) + " for " + W + "x" + H);
  const srcW = Number(sourceWidth), srcH = Number(sourceHeight);
  if (srcW > 0 && srcH > 0) {
    const want = srcW / srcH;
    const got = W / H;
    const tol = 2 / Math.min(W, H) + 1e-6;
    if (Math.abs(got - want) > tol) {
      throw new Error(label + ": canvas aspect " + W + "x" + H + " != source aspect " + srcW + "x" + srcH);
    }
  }
  const names = ["water", "green", "dark", "cream", "road", "building", "nodata", "waterMask", "vegMask", "builtMask"];
  for (const name of names) {
    const m = masks ? masks[name] : null;
    if (m && typeof m.length === "number" && m.length !== N) {
      throw new Error(label + ": mask " + name + " length " + m.length + " != " + N + " for " + W + "x" + H);
    }
  }
  return { width: W, height: H, pixels: N };
}

export function resampleMaskNearest(mask, sw, sh, dw, dh) {
  if (!mask || !sw || !sh || !dw || !dh) return null;
  if (sw === dw && sh === dh) return mask;
  const out = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor((y * sh) / dh));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.floor((x * sw) / dw));
      out[y * dw + x] = mask[sy * sw + sx] ? 1 : 0;
    }
  }
  return out;
}

/**
 * Lock VEG_MASK and WATER_MASK pixels to the style semantic hue band.
 * Returns a new buffer (input is not mutated). Pixels inside BUILT_MASK are
 * left untouched so building roofs, walls and ink strokes stay intact.
 * Green keeps luminance texture from the pre-lock pixel (value/sat modulated ->
 * hue stays exact); water is a flat per-style semantic plane unless
 * options.preserveWaterLuma is true (deterministic terrain plates).
 */
export function applyIso3dSemanticColorRgb({
  data,
  width,
  height,
  masks = {},
  style = null,
  options = {},
} = {}) {
  const W = Math.round(Number(width) || 0);
  const H = Math.round(Number(height) || 0);
  const N = W * H;
  if (!W || !H || !data || data.length < N * 3) throw new Error("iso3d-semantic-color: rgb buffer/size mismatch");
  const paint = iso3dSemanticPaint(style);
  const out = Buffer.from(data);
  const water = masks && masks.water && masks.water.length >= N ? masks.water : null;
  const green = masks && masks.green && masks.green.length >= N ? masks.green : null;
  const building = masks && masks.building && masks.building.length >= N ? masks.building : null;
  const preserveWater = options.preserveWaterLuma === true;
  const preserveGreen = options.preserveGreenLuma !== false;
  let waterPixels = 0, greenPixels = 0, buildingSkipped = 0;
  const wRgb = paint.water.rgb, gRgb = paint.green.rgb;
  for (let p = 0; p < N; p++) {
    const i = p * 3;
    if (building && building[p]) { buildingSkipped++; continue; }
    if (water && water[p]) {
      if (preserveWater) {
        const l = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
        if (paint.neutral) {
          const k = 0.88 + 0.24 * l;
          out[i] = Math.max(0, Math.min(255, Math.round(wRgb[0] * k)));
          out[i + 1] = Math.max(0, Math.min(255, Math.round(wRgb[1] * k)));
          out[i + 2] = Math.max(0, Math.min(255, Math.round(wRgb[2] * k)));
        } else {
          const val = clamp01(paint.water.val * (0.88 + 0.24 * l));
          const c = hsvToRgb(paint.water.hue, paint.water.sat, val);
          out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2];
        }
      } else {
        out[i] = wRgb[0]; out[i + 1] = wRgb[1]; out[i + 2] = wRgb[2];
      }
      waterPixels++;
      continue;
    }
    if (green && green[p]) {
      if (preserveGreen) {
        const l = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
        if (paint.neutral) {
          const k = 0.78 + 0.44 * l;
          out[i] = Math.max(0, Math.min(255, Math.round(gRgb[0] * k)));
          out[i + 1] = Math.max(0, Math.min(255, Math.round(gRgb[1] * k)));
          out[i + 2] = Math.max(0, Math.min(255, Math.round(gRgb[2] * k)));
        } else {
          const sat = clamp01(paint.green.sat * (0.90 + 0.20 * l));
          const val = clamp01(paint.green.val * (0.72 + 0.56 * l));
          const c = hsvToRgb(paint.green.hue, sat, val);
          out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2];
        }
      } else {
        out[i] = gRgb[0]; out[i + 1] = gRgb[1]; out[i + 2] = gRgb[2];
      }
      greenPixels++;
    }
  }
  const t = (n) => Math.round(n * 100) / 100;
  return {
    data: out,
    width: W,
    height: H,
    style: paint.style,
    masks: { ...masks, width: W, height: H },
    stats: {
      semanticColorLocked: true,
      semanticColorStyle: paint.style,
      semanticStyleModulated: paint.neutral !== true,
      semanticGreenPixels: greenPixels,
      semanticWaterPixels: waterPixels,
      semanticBuildingSkippedPixels: buildingSkipped,
      greenHue: t(paint.green.hue),
      greenSat: Math.round(paint.green.sat * 1000) / 1000,
      waterHue: t(paint.water.hue),
      waterSat: Math.round(paint.water.sat * 1000) / 1000,
      greenRgb: [...gRgb],
      waterRgb: [...wRgb],
    },
  };
}
