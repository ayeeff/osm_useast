// scripts/isometric/iso-voxel-decor.mjs
// Smooth-edged boxy geometric decorations for the isometric style:
// - Sparse rectangular-prism trees (soft anti-aliased edges, 3-face shading, soft cast shadow)
// - Tilted gridded rooftop solar panel arrays
// - Boxy rooftop planter gardens with mini rectangular trees
// - Sparse parkland tree scatter directly from unpainted green ground pixels

const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Harmonious, blended isometric tree palette (sage/emerald/teal + occasional warm amber-gold)
const TREE_PALETTES = [
  { top: "#73b87a", left: "#4d9157", right: "#346b3e", trunk: "#6e513b" },
  { top: "#82c470", left: "#589c4a", right: "#3c7333", trunk: "#6e513b" },
  { top: "#66b29a", left: "#428a75", right: "#2c6354", trunk: "#614835" },
  { top: "#92c468", left: "#699c46", right: "#48732e", trunk: "#6e513b" },
  { top: "#e3a94b", left: "#c4842f", right: "#945f1e", trunk: "#614835" },
];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Draw a smooth anti-aliased boxy rectangular-prism tree (keeps rectangular prism shape, blends edges softly)
export function drawVoxelTreeSvg(out, x, y, w, h, trunkH, rnd, greenOnly = false) {
  const bx = x, by = y;
  const bw = Math.max(3.2, w);
  const bh = Math.max(5.5, h);
  const th = Math.max(2.2, trunkH);
  const hw = bw * 0.5;
  const dy = bw * 0.28;

  const palIdx = greenOnly
    ? Math.floor(rnd() * 4)
    : (rnd() < 0.86 ? Math.floor(rnd() * 4) : 4);
  const pal = TREE_PALETTES[palIdx];

  // Soft blended oval ground shadow (tilted along sun direction)
  out.push(`<ellipse cx="${f1(bx + 1.8)}" cy="${f1(by + 0.6)}" rx="${f1(bw * 0.62)}" ry="${f1(bw * 0.30)}" fill="#1b261c" fill-opacity="0.24"/>`);
  // Slim trunk
  out.push(`<path d="M${f1(bx)},${f1(by)}L${f1(bx)},${f1(by - th)}" stroke="${pal.trunk}" stroke-width="1.3" stroke-linecap="round"/>`);

  // Rectangular prism canopy bottom center at (bx, by - th)
  const cy = by - th;
  const topY = cy - bh;
  const pLeft = `M${f1(bx - hw)},${f1(cy - dy)}L${f1(bx)},${f1(cy)}L${f1(bx)},${f1(topY)}L${f1(bx - hw)},${f1(topY - dy)}Z`;
  const pRight = `M${f1(bx)},${f1(cy)}L${f1(bx + hw)},${f1(cy - dy)}L${f1(bx + hw)},${f1(topY - dy)}L${f1(bx)},${f1(topY)}Z`;
  const pTop = `M${f1(bx)},${f1(topY)}L${f1(bx - hw)},${f1(topY - dy)}L${f1(bx)},${f1(topY - dy * 2)}L${f1(bx + hw)},${f1(topY - dy)}Z`;

  // Subtle blended outer silhouette & smooth 3-face shading (no harsh jagged edges)
  out.push(`<path d="${pLeft}" fill="${pal.left}" stroke="${pal.right}" stroke-opacity="0.28" stroke-width="0.45" stroke-linejoin="round"/>`);
  out.push(`<path d="${pRight}" fill="${pal.right}" stroke="${pal.right}" stroke-opacity="0.28" stroke-width="0.45" stroke-linejoin="round"/>`);
  out.push(`<path d="${pTop}" fill="${pal.top}" stroke="#ffffff" stroke-opacity="0.25" stroke-width="0.45" stroke-linejoin="round"/>`);
}

// Draw tilted gridded rooftop solar panel arrays (smooth anti-aliased edges, crisp rectangular shape)
export function drawVoxelSolarArraySvg(out, rcX, rcY, rw, rh, rnd, ink = "#161713") {
  const minDim = Math.min(rw, rh);
  if (minDim < 7) return false;
  const cols = rw >= 20 ? 2 : 1;
  const rows = rh >= 18 ? 2 : 1;
  const pw = clamp((rw * 0.54) / cols, 4, 11);
  const ph = clamp((rh * 0.46) / rows, 3, 9);
  const gapX = 2.0, gapY = 2.0;
  const totW = cols * pw + (cols - 1) * gapX;
  const totH = rows * ph + (rows - 1) * gapY;
  const x0 = rcX - totW / 2;
  const y0 = rcY - totH / 2;

  const useViolet = rnd() < 0.30;
  const fillCol = useViolet ? "#65528c" : "#2d527d";
  const gridCol = useViolet ? "#cbb8eb" : "#99c4e8";
  const frameCol = "#dfd9cf";

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = x0 + c * (pw + gapX);
      const y = y0 + r * (ph + gapY);
      out.push(`<rect x="${f1(x + 0.8)}" y="${f1(y + 0.9)}" width="${f1(pw)}" height="${f1(ph)}" rx="0.4" fill="${ink}" fill-opacity="0.24"/>`);
      const p = `M${f1(x)},${f1(y + ph)}L${f1(x + pw)},${f1(y + ph)}L${f1(x + pw - 0.9)},${f1(y)}L${f1(x - 0.9)},${f1(y)}Z`;
      out.push(`<path d="${p}" fill="${fillCol}" stroke="${frameCol}" stroke-opacity="0.85" stroke-width="0.6" stroke-linejoin="round"/>`);
      const midX = x + pw * 0.5 - 0.45, midY = y + ph * 0.5;
      out.push(`<path d="M${f1(midX)},${f1(y)}L${f1(midX)},${f1(y + ph)}M${f1(x - 0.45)},${f1(midY)}L${f1(x + pw - 0.45)},${f1(midY)}" stroke="${gridCol}" stroke-opacity="0.60" stroke-width="0.45"/>`);
      if (pw >= 8) {
        const q1 = x + pw * 0.25 - 0.45, q3 = x + pw * 0.75 - 0.45;
        out.push(`<path d="M${f1(q1)},${f1(y)}L${f1(q1)},${f1(y + ph)}M${f1(q3)},${f1(y)}L${f1(q3)},${f1(y + ph)}" stroke="${gridCol}" stroke-opacity="0.35" stroke-width="0.35"/>`);
      }
    }
  }
  return true;
}

// Draw a boxy rooftop planter garden with 1-2 smooth rectangular trees inside
export function drawVoxelRooftopGardenSvg(out, rcX, rcY, rw, rh, rnd, ink = "#161713") {
  const minDim = Math.min(rw, rh);
  if (minDim < 8) return false;
  const gw = clamp(rw * 0.54, 5, 18);
  const gh = clamp(rh * 0.50, 5, 15);
  const gx = rcX - gw / 2, gy = rcY - gh / 2;

  out.push(`<rect x="${f1(gx)}" y="${f1(gy)}" width="${f1(gw)}" height="${f1(gh)}" rx="0.6" fill="#4f8c56" stroke="${ink}" stroke-opacity="0.42" stroke-width="0.55"/>`);
  out.push(`<rect x="${f1(gx + 0.9)}" y="${f1(gy + 0.9)}" width="${f1(Math.max(1, gw - 1.8))}" height="${f1(Math.max(1, gh - 1.8))}" rx="0.4" fill="#63a866"/>`);

  const nTrees = clamp(Math.floor((gw * gh) / 90) + 1, 1, 2);
  for (let i = 0; i < nTrees; i++) {
    const tx = gx + 2 + rnd() * Math.max(1, gw - 4);
    const ty = gy + 2 + rnd() * Math.max(1, gh - 3);
    drawVoxelTreeSvg(out, tx, ty, 3.2, 5.2 + rnd() * 2.5, 2.0, rnd, true);
  }
  return true;
}

// Scatter SPARSE smooth rectangular-prism trees across unpainted green parkland pixels
export function makeParklandVoxelTreesSvg(base, paintedMask, W = 1024, H = 1024, seed = 11) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const step = 28;
  const trees = [];

  const isGreenPark = (x, y) => {
    const xi = Math.round(x), yi = Math.round(y);
    if (xi < 6 || xi >= W - 6 || yi < 6 || yi >= H - 6) return false;
    const idx = yi * W + xi;
    if (paintedMask[idx]) return false;
    const r = base[idx * 3], g = base[idx * 3 + 1], b = base[idx * 3 + 2];
    return g >= 82 && g <= 195 && g > r + 8 && g > b + 14 && r < 165 && b < 135;
  };

  for (let gy = 14; gy < H - 12; gy += step) {
    for (let gx = 14; gx < W - 12; gx += step) {
      const tx = gx + (rnd() - 0.5) * 16;
      const ty = gy + (rnd() - 0.5) * 16;
      if (!isGreenPark(tx, ty)) continue;
      if (!isGreenPark(tx - 4, ty) || !isGreenPark(tx + 4, ty) || !isGreenPark(tx, ty - 4) || !isGreenPark(tx, ty + 4)) continue;
      // Skip enclosed stadium playing fields (e.g. MCG cricket oval)
      const xi = Math.round(tx), yi = Math.round(ty);
      let hitN = false, hitS = false, hitE = false, hitW = false;
      for (let d = 8; d <= 54; d += 6) {
        if (!hitN && yi - d >= 0 && paintedMask[(yi - d) * W + xi]) hitN = true;
        if (!hitS && yi + d < H && paintedMask[(yi + d) * W + xi]) hitS = true;
        if (!hitW && xi - d >= 0 && paintedMask[yi * W + (xi - d)]) hitW = true;
        if (!hitE && xi + d < W && paintedMask[yi * W + (xi + d)]) hitE = true;
      }
      if (hitN && hitS && hitE && hitW) continue;
      // Tasteful sparse parkland density (~28% on a 28px grid -> ~4-5x fewer trees than before)
      if (rnd() > 0.28) continue;
      const w = 4.2 + rnd() * 2.6;
      const h = 7.0 + rnd() * 6.5;
      const th = 2.4 + rnd() * 2.6;
      trees.push({ x: tx, y: ty, w, h, th });
    }
  }

  if (!trees.length) return "";
  trees.sort((a, b) => a.y - b.y);
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`];
  for (const t of trees) {
    drawVoxelTreeSvg(out, t.x, t.y, t.w, t.h, t.th, rnd, false);
  }
  out.push("</svg>");
  return out.join("");
}
