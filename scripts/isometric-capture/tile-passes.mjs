// Pixel pass helpers for the native base-tile capture:
//   applySimcityPassNode  the legacy 2x pixel-grid + Bayer dither + RGB Sobel look
//   applyBoxlinePass      sharp 1024->512 Lanczos colour + building-mask ink outlines
// Kept out of capture-base-tiles-native.mjs to keep that script under the
// repo's ~500-line ceiling.
const BAYER_4X4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const SUNLIT_LUTS = [1.14, 1.07, 1.0].map((scale) => {
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = Math.min(250, Math.round(Math.pow(v / 255, 0.72) * 255 * scale));
  }
  return lut;
});
const clampByte = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

export function unpremultiplyInPlace(buf) {
  for (let i = 0; i < buf.length; i += 4) {
    const a = buf[i + 3];
    if (a > 0 && a < 255) {
      const k = 255 / a;
      buf[i] = Math.min(255, Math.round(buf[i] * k));
      buf[i + 1] = Math.min(255, Math.round(buf[i + 1] * k));
      buf[i + 2] = Math.min(255, Math.round(buf[i + 2] * k));
    }
  }
}

export function applySimcityPassNode(rgba, w, h, nightMode = false) {
  const sw = Math.max(1, Math.floor(w / 2));
  const sh = Math.max(1, Math.floor(h / 2));
  const src = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const sy = y * 2 * w;
    for (let x = 0; x < sw; x++) {
      const si = (sy + x * 2) * 4;
      const di = (y * sw + x) * 4;
      src[di] = rgba[si];
      src[di + 1] = rgba[si + 1];
      src[di + 2] = rgba[si + 2];
      src[di + 3] = 255;
    }
  }

  const dst = new Uint8ClampedArray(sw * sh * 4);
  const step = 20;
  const stride = sw * 4;
  const [lutR, lutG, lutB] = SUNLIT_LUTS;

  for (let y = 0; y < sh; y++) {
    const bayerRow = (y & 3) * 4;
    for (let x = 0; x < sw; x++) {
      const p = y * stride + x * 4;
      let r = src[p];
      let g = src[p + 1];
      let b = src[p + 2];

      let edgeMag = 0;
      if (x > 0 && x < sw - 1 && y > 0 && y < sh - 1) {
        const tl = p - stride - 4, t = p - stride, tr = p - stride + 4;
        const l = p - 4, ri = p + 4;
        const bl = p + stride - 4, bo = p + stride, br = p + stride + 4;
        for (let c = 0; c < 3; c++) {
          const gx = -src[tl + c] + src[tr + c] - 2 * src[l + c] + 2 * src[ri + c] - src[bl + c] + src[br + c];
          const gy = -src[tl + c] - 2 * src[t + c] - src[tr + c] + src[bl + c] + 2 * src[bo + c] + src[br + c];
          const m = Math.abs(gx) + Math.abs(gy);
          if (m > edgeMag) edgeMag = m;
        }
      }

      if (nightMode) {
        const isWarmLit = r > 185 && g > 155 && b < 150;
        if (!isWarmLit) {
          r = Math.round(r * 0.45);
          g = Math.round(g * 0.52);
          b = Math.round(b * 0.72 + 18);
        }
      } else {
        r = lutR[r];
        g = lutG[g];
        b = lutB[b];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        r = Math.min(250, clampByte(Math.round(luma + (r - luma) * 1.15)));
        g = Math.min(250, clampByte(Math.round(luma + (g - luma) * 1.14)));
        b = Math.min(250, clampByte(Math.round(luma + (b - luma) * 1.12)));
      }

      const threshold = (BAYER_4X4[bayerRow + (x & 3)] / 16 - 0.5) * (step * 0.72);
      r = clampByte(Math.round((r + threshold) / step) * step);
      g = clampByte(Math.round((g + threshold) / step) * step);
      b = clampByte(Math.round((b + threshold) / step) * step);

      if (edgeMag > 50) {
        const strength = Math.min(1, (edgeMag - 50) / 185);
        const shade = 1 - strength * 0.62;
        r = Math.round(r * shade);
        g = Math.round(g * shade * 0.98);
        b = Math.round(b * shade * 0.94);
      }

      dst[p] = r;
      dst[p + 1] = g;
      dst[p + 2] = b;
      dst[p + 3] = 255;
    }
  }

  // Nearest-neighbor 2x upscale back to w x h
  const out = Buffer.allocUnsafe(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(sh - 1, y >> 1) * stride;
    for (let x = 0; x < w; x++) {
      const si = sy + Math.min(sw - 1, x >> 1) * 4;
      const di = (y * w + x) * 4;
      out[di] = dst[si];
      out[di + 1] = dst[si + 1];
      out[di + 2] = dst[si + 2];
      out[di + 3] = 255;
    }
  }
  return out;
}

const lanczos3 = (x) => {
  if (x === 0) return 1;
  const ax = Math.abs(x);
  if (ax >= 3) return 0;
  const px = Math.PI * x;
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
};

// Separable Lanczos-3 2x downsample (RGBA byte buffer -> RGBA Buffer at w/2 x h/2).
// Matches sharp's lanczos3 decimation without depending on vips raw-output quirks.
function downsample2xLanczos3(src, w, h) {
  const dw = Math.max(1, Math.floor(w / 2));
  const dh = Math.max(1, Math.floor(h / 2));
  const RAD = 6; // 3 taps * scale 2
  // Precompute weights for each destination coordinate (same for x and y).
  const taps = [];
  for (let d = 0; d < Math.max(dw, dh); d++) {
    const c = (d + 0.5) * 2 - 0.5;
    const lo = Math.max(0, Math.ceil(c - RAD));
    const hi = Math.min(w - 1, Math.floor(c + RAD));
    const ws = [];
    let sum = 0;
    for (let j = lo; j <= hi; j++) {
      const wgt = lanczos3((j - c) / 2);
      ws.push([j, wgt]);
      sum += wgt;
    }
    if (sum !== 0) for (const t of ws) t[1] /= sum;
    taps.push(ws);
  }
  // Horizontal pass: w x h -> dw x h (float RGB)
  const tmp = new Float32Array(dw * h * 3);
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0;
      for (const [j, wgt] of taps[x]) {
        const i = row + j * 4;
        r += src[i] * wgt;
        g += src[i + 1] * wgt;
        b += src[i + 2] * wgt;
      }
      const o = (y * dw + x) * 3;
      tmp[o] = r; tmp[o + 1] = g; tmp[o + 2] = b;
    }
  }
  // Vertical pass: dw x h -> dw x dh, pack to RGBA bytes
  const out = Buffer.allocUnsafe(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0;
      for (const [j, wgt] of taps[y]) {
        const i = (j * dw + x) * 3;
        r += tmp[i] * wgt;
        g += tmp[i + 1] * wgt;
        b += tmp[i + 2] * wgt;
      }
      const o = (y * dw + x) * 4;
      out[o] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
      out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
      out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
      out[o + 3] = 255;
    }
  }
  return out;
}

// Box-line pass: the colour render is downsampled 1024→512 with Lanczos
// (no Bayer dither, no RGB Sobel); a parallel building-only mask render supplies
// the ink. Mask values are bg 0 / walls 154 / roofs 255, so the 3x3 local range
// cleanly finds both the building silhouette and the wall-to-roof edge.
export async function applyBoxlinePass(rgba, maskRgba, w, h) {
  const sw = Math.max(1, Math.floor(w / 2));
  const sh = Math.max(1, Math.floor(h / 2));

  const color = downsample2xLanczos3(rgba, w, h);

  const mask = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const y0 = Math.min(h - 1, y * 2);
    const y1 = Math.min(h - 1, y * 2 + 1);
    for (let x = 0; x < sw; x++) {
      const x0 = Math.min(w - 1, x * 2);
      const x1 = Math.min(w - 1, x * 2 + 1);
      let sum = 0;
      for (const yy of [y0, y1]) {
        for (const xx of [x0, x1]) {
          const i = (yy * w + xx) * 4;
          sum += 0.299 * maskRgba[i] + 0.587 * maskRgba[i + 1] + 0.114 * maskRgba[i + 2];
        }
      }
      mask[y * sw + x] = sum / 4;
    }
  }

  const out = Buffer.from(color);
  const EDGE_RANGE = 56;
  const INK = [27, 23, 19];
  const INK_ALPHA = 0.84;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let lo = 255;
      let hi = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(sh - 1, Math.max(0, y + dy));
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(sw - 1, Math.max(0, x + dx));
          const v = mask[yy * sw + xx];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
      }
      const p = (y * sw + x) * 4;
      out[p + 3] = 255;
      if (hi - lo >= EDGE_RANGE) {
        out[p] = Math.round(out[p] * (1 - INK_ALPHA) + INK[0] * INK_ALPHA);
        out[p + 1] = Math.round(out[p + 1] * (1 - INK_ALPHA) + INK[1] * INK_ALPHA);
        out[p + 2] = Math.round(out[p + 2] * (1 - INK_ALPHA) + INK[2] * INK_ALPHA);
      }
    }
  }
  return out;
}
