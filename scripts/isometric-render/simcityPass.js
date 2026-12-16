/**
 * High-detail pixel-art post-render pass for the MapLibre 3D canvas:
 *  1. 2x nearest-neighbor pixel grid sampling
 *  2. RGB color-aware Sobel dark-sepia ink outlines on building edges & streets
 *  3. 4x4 Bayer ordered dithering + subtle palette step quantization
 *  4. Optional ?mode=night cool twilight shift with warm lit pixel preservation
 */

const BAYER_4X4 = [
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
];

const RGB_SCALES = [1.14, 1.07, 1.0];
const SUNLIT_LUTS = RGB_SCALES.map((scale) => {
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = Math.min(250, Math.round(Math.pow(v / 255, 0.72) * 255 * scale));
  }
  return lut;
});

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

export function applySimcityPass(glCanvas, container, options = {}) {
  if (!glCanvas || !container) return;

  const w = glCanvas.width;
  const h = glCanvas.height;
  if (!w || !h) return;

  const pxScale = 2;
  const sw = Math.max(1, Math.floor(w / pxScale));
  const sh = Math.max(1, Math.floor(h / pxScale));

  const work = document.createElement("canvas");
  work.width = sw;
  work.height = sh;
  const wctx = work.getContext("2d", { willReadFrequently: true });
  wctx.imageSmoothingEnabled = false;
  wctx.drawImage(glCanvas, 0, 0, sw, sh);

  const img = wctx.getImageData(0, 0, sw, sh);
  const src = new Uint8ClampedArray(img.data);
  const dst = img.data;
  const nightMode = options.mode === "night";

  const step = 20;
  const stride = sw * 4;
  const lutR = SUNLIT_LUTS[0], lutG = SUNLIT_LUTS[1], lutB = SUNLIT_LUTS[2];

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
        // Unified warm sunlit isometric tone-map matching CBD brightness + gentle saturation boost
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
    }
  }
  wctx.putImageData(img, 0, 0);

  let overlay = container.querySelector(".simcity-overlay");
  if (!overlay) {
    overlay = document.createElement("canvas");
    overlay.className = "simcity-overlay";
    overlay.style.position = "absolute";
    overlay.style.inset = "0";
    overlay.style.width = "100%";
    overlay.style.height = "100%";
    overlay.style.pointerEvents = "none";
    overlay.style.imageRendering = "pixelated";
    overlay.style.zIndex = "5";
    container.appendChild(overlay);
  }
  overlay.width = w;
  overlay.height = h;
  const octx = overlay.getContext("2d");
  octx.imageSmoothingEnabled = false;
  octx.drawImage(work, 0, 0, w, h);
}
