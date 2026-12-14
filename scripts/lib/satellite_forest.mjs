// scripts/lib/satellite_forest.mjs
//
// Separate satellite-derived forest canopy mask layer.
// Detects contiguous green forested mountain/woodland slopes while excluding
// verified/candidate water pixels and morphologically opening away isolated
// street trees so urban buildings and streets stay sharp.

function morph1D(mask, w, h, radius, isDilate) {
  if (radius <= 0) return mask;
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  const target = isDilate ? 1 : 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let hit = 0;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      for (let kx = x0; kx <= x1; kx++) {
        if (mask[row + kx] === target) { hit = 1; break; }
      }
      tmp[row + x] = isDilate ? hit : (hit ? 0 : 1);
    }
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let hit = 0;
      for (let ky = y0; ky <= y1; ky++) {
        if (tmp[ky * w + x] === target) { hit = 1; break; }
      }
      out[y * w + x] = isDilate ? hit : (hit ? 0 : 1);
    }
  }
  return out;
}

/**
 * Build a binary satellite forest mask (`255` = dense green forest canopy, `0` = not forest).
 * `rgb` is `{ data, width, height }` raw RGB/RGBA pixels.
 * `rawSatWaterMask` is an optional Uint8Array where `>= 128` marks water pixels to exclude.
 */
export function buildSatelliteForestMask(rgb, rawSatWaterMask = null) {
  const { data, width, height } = rgb;
  const n = width * height;
  const ch = Math.max(3, Math.round(data.length / n));
  const rawBin = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    if (rawSatWaterMask && rawSatWaterMask[i] >= 128) continue;
    const o = i * ch;
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    const isCanopy = l >= 8 && l <= 105 && g >= r + 4 && g >= b + 4;
    const isShadowCanopy = l >= 8 && l < 45 && g >= r + 2 && g >= b + 2;
    if (isCanopy || isShadowCanopy) rawBin[i] = 1;
  }

  // Open (erode then dilate, r=2) removes isolated courtyard/street trees;
  // Close (dilate then erode, r=2) fills tiny gaps inside forest slopes.
  const opened = morph1D(morph1D(rawBin, width, height, 2, false), width, height, 2, true);
  const closed = morph1D(morph1D(opened, width, height, 2, true), width, height, 2, false);

  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (closed[i] && !(rawSatWaterMask && rawSatWaterMask[i] >= 128)) {
      mask[i] = 255;
    }
  }
  return mask;
}
