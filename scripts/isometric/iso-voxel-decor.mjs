// scripts/isometric/iso-voxel-decor.mjs
// Boxy / pixelated voxel decorations for the isometric style:
// - Rectangular-prism voxel trees (top face + 2 shaded vertical faces + trunk) for parks & rooftops
// - Tilted gridded rooftop solar panel arrays
// - Boxy rooftop greenhouses / planter beds & HVAC blocks
// - Parkland voxel-tree scatter directly from unpainted green ground pixels

const ri = (n) => String(Math.round(n));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const TREE_PALETTES = [
  // Emerald & mint voxel greens
  { top: "#42e38f", left: "#1eb368", right: "#117a49", trunk: "#6b4226" },
  { top: "#5ce67e", left: "#2cb857", right: "#1a7d3a", trunk: "#6b4226" },
  { top: "#38d9a9", left: "#16a085", right: "#0e6b5b", trunk: "#5e3a22" },
  { top: "#7ae558", left: "#4cb334", right: "#2f7a20", trunk: "#6b4226" },
  { top: "#2ec4b6", left: "#1a8f85", right: "#0f5c57", trunk: "#5c3b24" },
  // Occasional vibrant accent voxel trees (magenta / coral / plum — like the voxel forest ref)
  { top: "#ff5c93", left: "#cc2965", right: "#8a1643", trunk: "#593524" },
  { top: "#f06595", left: "#b83264", right: "#7a1c42", trunk: "#593524" },
];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Draw a single boxy rectangular-prism voxel tree (sharp crispEdges, 3-face shading, thin trunk)
export function drawVoxelTreeSvg(out, x, y, w, h, trunkH, rnd, greenOnly = false) {
  const bx = Math.round(x), by = Math.round(y);
  const bw = Math.max(3, Math.round(w));
  const bh = Math.max(5, Math.round(h));
  const th = Math.max(2, Math.round(trunkH));
  const hw = Math.max(2, Math.round(bw * 0.5));
  const dx = Math.max(1, Math.round(bw * 0.35));
  const dy = Math.max(1, Math.round(bw * 0.28));

  const palIdx = greenOnly
    ? Math.floor(rnd() * 5)
    : (rnd() < 0.82 ? Math.floor(rnd() * 5) : 5 + Math.floor(rnd() * 2));
  const pal = TREE_PALETTES[palIdx];

  // Ground pixel shadow
  out.push(`<rect x="${bx - 1}" y="${by - 1}" width="${bw + 2}" height="2" fill="#0d1712" fill-opacity="0.38"/>`);
  // Trunk
  out.push(`<rect x="${bx - 1}" y="${by - th}" width="2" height="${th}" fill="${pal.trunk}"/>`);

  // Canopy prism bottom center at (bx, by - th)
  const cy = by - th;
  const topY = cy - bh;
  // Left shaded vertical face
  const pLeft = `M${bx - hw},${cy - dy}L${bx},${cy}L${bx},${topY}L${bx - hw},${topY - dy}Z`;
  // Right deeper-shaded vertical face
  const pRight = `M${bx},${cy}L${bx + hw},${cy - dy}L${bx + hw},${topY - dy}L${bx},${topY}Z`;
  // Bright diamond/rectangular top face
  const pTop = `M${bx},${topY}L${bx - hw},${topY - dy}L${bx},${topY - dy * 2}L${bx + hw},${topY - dy}Z`;

  out.push(`<path d="${pLeft}" fill="${pal.left}"/>`);
  out.push(`<path d="${pRight}" fill="${pal.right}"/>`);
  out.push(`<path d="${pTop}" fill="${pal.top}"/>`);
  // Crisp pixel rim highlight on top edge
  out.push(`<path d="M${bx - hw},${topY - dy}L${bx},${topY - dy * 2}L${bx + hw},${topY - dy}" fill="none" stroke="#ffffff" stroke-opacity="0.38" stroke-width="0.6"/>`);
}

// Draw tilted gridded rooftop solar panel arrays (1 to 4 panels, crisp blue/violet grid cells)
export function drawVoxelSolarArraySvg(out, rcX, rcY, rw, rh, rnd, ink = "#161713") {
  const minDim = Math.min(rw, rh);
  if (minDim < 7) return false;
  const horiz = rw >= rh;
  const cols = rw >= 20 ? 2 : 1;
  const rows = rh >= 18 ? 2 : 1;
  const pw = clamp(Math.round((rw * 0.56) / cols), 4, 11);
  const ph = clamp(Math.round((rh * 0.48) / rows), 3, 9);
  const gapX = 2, gapY = 2;
  const totW = cols * pw + (cols - 1) * gapX;
  const totH = rows * ph + (rows - 1) * gapY;
  const x0 = Math.round(rcX - totW / 2);
  const y0 = Math.round(rcY - totH / 2);

  // Choose between cobalt-blue solar and magenta-tinted photovoltaic (inspired by reference image 2)
  const useViolet = rnd() < 0.35;
  const fillCol = useViolet ? "#6c4f99" : "#254d82";
  const gridCol = useViolet ? "#d4b8ff" : "#8ec5f0";
  const frameCol = "#e8e4dc";

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = x0 + c * (pw + gapX);
      const y = y0 + r * (ph + gapY);
      // Support stand shadow
      out.push(`<rect x="${x + 1}" y="${y + 1}" width="${pw}" height="${ph}" fill="${ink}" fill-opacity="0.42"/>`);
      // Tilted panel body (slight isometric skew upward-left)
      const p = `M${x},${y + ph}L${x + pw},${y + ph}L${x + pw - 1},${y}L${x - 1},${y}Z`;
      out.push(`<path d="${p}" fill="${fillCol}" stroke="${frameCol}" stroke-width="0.7"/>`);
      // Crisp solar cell grid lines
      const midX = Math.round(x + pw * 0.5);
      const midY = Math.round(y + ph * 0.5);
      out.push(`<path d="M${midX},${y}L${midX},${y + ph}M${x},${midY}L${x + pw},${midY}" stroke="${gridCol}" stroke-opacity="0.75" stroke-width="0.5"/>`);
      if (pw >= 8) {
        const q1 = Math.round(x + pw * 0.25), q3 = Math.round(x + pw * 0.75);
        out.push(`<path d="M${q1},${y}L${q1},${y + ph}M${q3},${y}L${q3},${y + ph}" stroke="${gridCol}" stroke-opacity="0.45" stroke-width="0.4"/>`);
      }
    }
  }
  return true;
}

// Draw a boxy rooftop greenhouse / planter garden with tiny rectangular voxel trees inside
export function drawVoxelRooftopGardenSvg(out, rcX, rcY, rw, rh, rnd, ink = "#161713") {
  const minDim = Math.min(rw, rh);
  if (minDim < 8) return false;
  const gw = clamp(Math.round(rw * 0.56), 5, 18);
  const gh = clamp(Math.round(rh * 0.52), 5, 15);
  const gx = Math.round(rcX - gw / 2), gy = Math.round(rcY - gh / 2);

  // Planter box bed
  out.push(`<rect x="${gx}" y="${gy}" width="${gw}" height="${gh}" fill="#3ca65c" stroke="${ink}" stroke-width="0.7"/>`);
  out.push(`<rect x="${gx + 1}" y="${gy + 1}" width="${Math.max(1, gw - 2)}" height="${Math.max(1, gh - 2)}" fill="#52c46e"/>`);

  // 1-3 tiny boxy rectangular voxel trees on the rooftop garden
  const nTrees = clamp(Math.floor((gw * gh) / 48) + 1, 1, 3);
  for (let i = 0; i < nTrees; i++) {
    const tx = gx + 2 + Math.round(rnd() * Math.max(1, gw - 4));
    const ty = gy + 2 + Math.round(rnd() * Math.max(1, gh - 3));
    drawVoxelTreeSvg(out, tx, ty, 3, 5 + Math.round(rnd() * 3), 2, rnd, true);
  }
  return true;
}

// Scatter boxy rectangular voxel trees across unpainted green parkland pixels in a 1024x1024 cell
export function makeParklandVoxelTreesSvg(base, paintedMask, W = 1024, H = 1024, seed = 11) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const step = 15;
  const trees = [];

  const isGreenPark = (x, y) => {
    if (x < 4 || x >= W - 4 || y < 4 || y >= H - 4) return false;
    const idx = y * W + x;
    if (paintedMask[idx]) return false;
    const r = base[idx * 3], g = base[idx * 3 + 1], b = base[idx * 3 + 2];
    // Parkland green in whitebox-topdown: G clearly exceeds R and B, not dark road, not bright white
    return g >= 82 && g <= 195 && g > r + 8 && g > b + 14 && r < 165 && b < 135;
  };

  for (let gy = 10; gy < H - 8; gy += step) {
    for (let gx = 10; gx < W - 8; gx += step) {
      const tx = gx + Math.round((rnd() - 0.5) * 9);
      const ty = gy + Math.round((rnd() - 0.5) * 9);
      // Require center + 4 surrounding sample points to be unpainted green parkland (avoids paths/roads/edges)
      if (!isGreenPark(tx, ty)) continue;
      if (!isGreenPark(tx - 3, ty) || !isGreenPark(tx + 3, ty) || !isGreenPark(tx, ty - 3) || !isGreenPark(tx, ty + 3)) continue;
      // Skip enclosed stadium playing fields (e.g. MCG cricket oval) by checking if buildings enclose all 4 cardinal directions within 52px
      let hitN = false, hitS = false, hitE = false, hitW = false;
      for (let d = 8; d <= 52; d += 6) {
        if (!hitN && ty - d >= 0 && paintedMask[(ty - d) * W + tx]) hitN = true;
        if (!hitS && ty + d < H && paintedMask[(ty + d) * W + tx]) hitS = true;
        if (!hitW && tx - d >= 0 && paintedMask[ty * W + (tx - d)]) hitW = true;
        if (!hitE && tx + d < W && paintedMask[ty * W + (tx + d)]) hitE = true;
      }
      if (hitN && hitS && hitE && hitW) continue;
      // Sparse natural clumps (~38% density so open lawns stay readable!)
      if (rnd() > 0.38) continue;
      const w = 4 + Math.round(rnd() * 3);
      const h = 7 + Math.round(rnd() * 8);
      const th = 2 + Math.round(rnd() * 3);
      trees.push({ x: tx, y: ty, w, h, th, s: rnd() });
    }
  }

  if (!trees.length) return "";
  // Painter's algorithm: sort back-to-front by Y
  trees.sort((a, b) => a.y - b.y);
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges">`];
  for (const t of trees) {
    drawVoxelTreeSvg(out, t.x, t.y, t.w, t.h, t.th, rnd, false);
  }
  out.push("</svg>");
  return out.join("");
}
