// scripts/lib/satellite_water.mjs
//
// Flatness-first satellite water detection.
//
// The previous rule was hue only:
//   sum <= 45 || (l < 85 && b >= g - 6 && b >= r + 6)
// It requires BLUE dominance. Hong Kong harbour is silt laden and
// GREEN dominant: harbour reads rgb(23,57,43), so b >= g - 6 fails and the
// harbour is invisible to the mask. Measured against OSM kind=ocean truth
// over the 135-cell Hong Kong set the old rule reached only 44.2% recall,
// which collapsed the verified water fraction of real harbour cells to zero:
// 22 cells with large verified ocean were routed to land or forest, the
// model was given a land prompt over open water, and it painted city blocks
// and forest onto the harbour.
//
// The replacement adds the term that actually separates water from land in
// this imagery: SURFACE TEXTURE. Open water is smooth; canopy, rubble and
// city are not. A 5x5 local standard deviation below 18 identifies a smooth
// surface, and the harbour then passes on colour even though it is green.
// Measured: recall 84.5% of OSM ocean area (old rule: 44.2%).
//
// The luminance cap was tightened from 110 to 70 on 12 Dec 2026. Pale flat
// farmland sits at luminance 88-108, so at 110 it passed and the mask called a
// field a lake; the verified claim then painted water over grassland and the
// model built a temple complex on it. True harbour reads p50 29-44 / p95 47-56.
// Measured over the 135-cell Hong Kong set at the cap sweep: mean recall of
// OSM ocean area 0.913 -> 0.871, harbour recall 0.984 -> 0.977, and the mean
// water fraction of the suspect cells 0.0797 -> 0.0188. No WATER_ONLY cell
// changed tier.
//
// This module decides what the satellite IMAGERY looks like. It never
// establishes a water fraction: the permanent policy keeps waterFraction
// bound to the intersection of this mask with OSM kind=ocean.

export const SAT_WATER_DARK_SUM = 45;   // very dark open water
export const SAT_WATER_L_MAX = 70;      // brighter than this is not harbour
export const SAT_WATER_STD_MAX = 18;     // 5x5 local standard deviation
export const SAT_WATER_CHROMA_MIN = 4;   // green or blue clearly over red
export const SAT_WATER_BG_MIN = -30;     // reject red-dominant pixels
export const SAT_WATER_RADIUS = 2;       // 5x5 window

/**
 * Local standard deviation of luminance over a (2r+1)^2 window.
 */
export function localStd(lum, w, h, r = SAT_WATER_RADIUS) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, s2 = 0, n = 0;
      for (let dy = -r; dy <= r; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -r; dx <= r; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const v = lum[yy * w + xx];
          s += v; s2 += v * v; n++;
        }
      }
      const m = s / n;
      out[y * w + x] = Math.sqrt(Math.max(0, s2 / n - m * m));
    }
  }
  return out;
}

/**
 * The per-pixel water test. `sd` is the local standard deviation of the
 * luminance over the 5x5 window around the pixel.
 */
export function isSatelliteWater(r, g, b, l, sd) {
  const sum = r + g + b;
  if (sum <= SAT_WATER_DARK_SUM) return true;
  // Legacy blue-dominant sea, kept so no previously verified cell regresses.
  if (l < 85 && b >= g - 6 && b >= r + 6) return true;
  // Shallow turquoise / green-teal estuary sea: smooth, brighter than deep
  // harbour (L 70..125), clearly green-teal (g >= r + 8 and b >= r, so warm
  // yellow-green farmland where r > b never qualifies).
  if (l < 125 && sd <= 14 && g >= r + 8 && b >= r && b >= g - 35) return true;
  // Flatness-first harbour: smooth, dark enough, and chromatic (green or
  // blue clearly above red) so grey concrete and asphalt never qualify.
  if (l >= SAT_WATER_L_MAX) return false;
  if (sd > SAT_WATER_STD_MAX) return false;
  if (!(g >= r + SAT_WATER_CHROMA_MIN || b >= r + SAT_WATER_CHROMA_MIN)) return false;
  if (b < g + SAT_WATER_BG_MIN) return false;
  return true;
}

/**
 * Shallow silty/mudflat bay water: very smooth, warm olive/brownish-tan,
 * intersected downstream with OSM kind=ocean so dry land never qualifies.
 */
export function isShallowMudflatWater(r, g, b, l, sd) {
  if (sd > 12) return false;
  if (l < 45 || l >= 135) return false;
  if (r >= b + 4 && g >= b + 4 && (r - b) <= 75 && Math.abs(r - g) <= 28) return true;
  // Ultra-smooth murky olive-green shallow bay water (e.g. Deep Bay estuary),
  // intersected downstream with OSM kind=ocean so dry land never qualifies.
  if (sd <= 8 && g >= r + 15 && g >= b + 20 && (g - r) <= 55 && (g - b) <= 60 && Math.abs(r - b) <= 25) return true;
  return false;
}

/**
 * Build the satellite water mask for one tile.
 * `rgb` is { data, width, height } with `data` as raw RGB (3 channels).
 * Returns a Uint8Array of width*height: 255 = deep/harbour water,
 * 192 = shallow mudflat water, 0 = not water.
 */
export function buildSatelliteWaterMask(rgb) {
  const { data, width, height } = rgb;
  const n = width * height;
  const ch = data.length / n;
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * ch;
    lum[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  }
  const sd = localStd(lum, width, height);
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * ch;
    const r = data[o], g = data[o + 1], b = data[o + 2];
    if (isSatelliteWater(r, g, b, lum[i], sd[i])) mask[i] = 255;
    else if (isShallowMudflatWater(r, g, b, lum[i], sd[i])) mask[i] = 192;
  }
  return mask;
}
