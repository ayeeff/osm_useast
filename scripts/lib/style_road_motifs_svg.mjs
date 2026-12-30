// scripts/lib/style_road_motifs_svg.mjs
// Style-specific road & streetscape motifs rendered across ALL Overture road classes in a 1024x1024 cell:
//   - cyberpunk  : glowing cyan/magenta/amber lane trails, neon junction nodes, elevated yellow sky-rail on arterials
//   - magical    : storybook stone plaza fountains at intersections, warm golden street lamps, painterly oak/autumn street trees
//   - rainforest : dense boulevard tropical tree canopies with drop shadows + planted green medians on arterials
//   - isometric  : crisp sidewalk street trees lining avenues and residential blocks

const f1 = (n) => String(Math.round(n * 10) / 10);

function pointInBox(x, y, box, pad = 2) {
  return x >= box[0] - pad && x <= box[2] + pad && y >= box[1] - pad && y <= box[3] + pad;
}
function pointInRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
function hitsBuilding(x, y, feats) {
  for (let i = 0; i < feats.length; i++) {
    const b = feats[i];
    if (b.box && !pointInBox(x, y, b.box, 2.5)) continue;
    if (b.rings && b.rings[0] && pointInRing(b.rings[0], x, y)) return true;
  }
  return false;
}

const ROAD_CLASSES = new Set(["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "living_street", "unclassified"]);
const MAJOR_CLASSES = new Set(["motorway", "trunk", "primary", "secondary", "tertiary"]);
const ROAD_SPAN = { motorway: 22, trunk: 20, primary: 18, secondary: 15, tertiary: 13, residential: 10, living_street: 9, unclassified: 10 };

export function buildStyleRoadMotifsSvg(style, segLayer, feats, opts = {}) {
  if (!segLayer || !style) return null;
  const sc = 1024 / segLayer.extent;
  const margin = opts.margin ?? 14;
  const nodeDeg = new Map();
  const segments = [];

  for (let i = 0; i < segLayer.length; i++) {
    const ft = segLayer.feature(i);
    if (ft.type !== 2) continue;
    const p = ft.properties || {};
    if (p.subtype !== "road" || !ROAD_CLASSES.has(p.class)) continue;
    if (typeof p.road_flags === "string" && p.road_flags.includes("is_tunnel")) continue;
    const cls = p.class;
    const span = ROAD_SPAN[cls] || 11;
    const geom = ft.loadGeometry();
    for (const line of geom) {
      for (let k = 0; k < line.length; k++) {
        const px = line[k].x * sc, py = line[k].y * sc;
        if (px >= margin && px <= 1024 - margin && py >= margin && py <= 1024 - margin) {
          const nk = `${Math.round(px / 5)},${Math.round(py / 5)}`;
          const rec = nodeDeg.get(nk) || { x: px, y: py, deg: 0, major: false };
          rec.deg++;
          if (MAJOR_CLASSES.has(cls)) rec.major = true;
          nodeDeg.set(nk, rec);
        }
      }
      for (let k = 0; k < line.length - 1; k++) {
        const ax = line[k].x * sc, ay = line[k].y * sc;
        const bx = line[k + 1].x * sc, by = line[k + 1].y * sc;
        const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        if (len < 12) continue;
        segments.push({ ax, ay, bx, by, dx, dy, len, cls, span, major: MAJOR_CLASSES.has(cls) });
      }
    }
  }
  if (!segments.length) return null;

  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">'];

  if (style === "cyberpunk") {
    // 1) Glowing neon lane light-trails along roads
    const cyanLines = [], magLines = [], railLines = [];
    for (const s of segments) {
      const segD = "M" + f1(s.ax) + "," + f1(s.ay) + "L" + f1(s.bx) + "," + f1(s.by);
      if (s.cls === "primary" || s.cls === "trunk") {
        // Signature elevated amber/yellow transit guideway (from out_4x4_cyberpunk_post.png) + cyan flanking lanes
        railLines.push(segD);
        const nx = (-s.dy / s.len) * 3.8, ny = (s.dx / s.len) * 3.8;
        cyanLines.push("M" + f1(s.ax + nx) + "," + f1(s.ay + ny) + "L" + f1(s.bx + nx) + "," + f1(s.by + ny));
        magLines.push("M" + f1(s.ax - nx) + "," + f1(s.ay - ny) + "L" + f1(s.bx - nx) + "," + f1(s.by - ny));
      } else if (s.major) {
        cyanLines.push(segD);
      } else if (s.len >= 22) {
        (Math.round(s.ax + s.ay) % 3 === 0 ? magLines : cyanLines).push(segD);
      }
    }
    if (cyanLines.length) {
      out.push('<path d="' + cyanLines.join("") + '" fill="none" stroke="#4de0e8" stroke-opacity="0.28" stroke-width="2.6" stroke-linecap="round"/>');
      out.push('<path d="' + cyanLines.join("") + '" fill="none" stroke="#4de0e8" stroke-opacity="0.72" stroke-width="0.9" stroke-linecap="round"/>');
    }
    if (magLines.length) {
      out.push('<path d="' + magLines.join("") + '" fill="none" stroke="#e84cc2" stroke-opacity="0.26" stroke-width="2.2" stroke-linecap="round"/>');
      out.push('<path d="' + magLines.join("") + '" fill="none" stroke="#ff70d8" stroke-opacity="0.68" stroke-width="0.85" stroke-linecap="round"/>');
    }
    if (railLines.length) {
      out.push('<path d="' + railLines.join("") + '" fill="none" stroke="#0c1222" stroke-width="3.2" stroke-linecap="round"/>');
      out.push('<path d="' + railLines.join("") + '" fill="none" stroke="#f5c242" stroke-opacity="0.9" stroke-width="1.4" stroke-linecap="round"/>');
    }
    // 2) Glowing holo-junction rings at intersections
    const nodes = [];
    for (const rec of nodeDeg.values()) {
      if (rec.deg < 3 || nodes.length >= 36) continue;
      if (nodes.some(n => Math.hypot(n.x - rec.x, n.y - rec.y) < 58)) continue;
      if (hitsBuilding(rec.x, rec.y, feats)) continue;
      nodes.push(rec);
      const r = rec.major ? 5.2 : 3.4;
      const col = rec.major ? "#4de0e8" : "#e84cc2";
      out.push('<circle cx="' + f1(rec.x) + '" cy="' + f1(rec.y) + '" r="' + f1(r) + '" fill="#0c1222" fill-opacity="0.7" stroke="' + col + '" stroke-opacity="0.85" stroke-width="0.95"/>');
      out.push('<circle cx="' + f1(rec.x) + '" cy="' + f1(rec.y) + '" r="' + f1(r * 0.4) + '" fill="#f5c242"/>');
    }
    out.push("</svg>");
    return out.join("");
  }

  // Tree-lined streetscape pass for magical, rainforest, and isometric
  const treePal = style === "magical"
    ? { dark: "#4e6e35", mid: "#739444", lit: "#a8ba56", accent: "#d99b38", shadow: "#2a2621" }
    : style === "rainforest"
    ? { dark: "#2e5427", mid: "#4f7d38", lit: "#8cb048", accent: "#6da142", shadow: "#1e2615" }
    : { dark: "#345428", mid: "#4e733b", lit: "#749656", accent: "#5c8045", shadow: "#161713" };

  // Magical: sunlit plaza fountains at major intersections (matching out_4x4_studioghibli_post.png)
  if (style === "magical") {
    const plazas = [];
    for (const rec of nodeDeg.values()) {
      if (rec.deg < 3 || !rec.major || plazas.length >= 16) continue;
      if (plazas.some(p => Math.hypot(p.x - rec.x, p.y - rec.y) < 110)) continue;
      if (hitsBuilding(rec.x, rec.y, feats)) continue;
      plazas.push(rec);
      const { x, y } = rec;
      out.push('<circle cx="' + f1(x + 0.8) + '" cy="' + f1(y + 1.0) + '" r="6.4" fill="#2a2621" fill-opacity="0.24"/>');
      out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="6.2" fill="#e8dfc6" stroke="#2a2621" stroke-width="0.65"/>');
      out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="4.3" fill="#6cb8b0" stroke="#4f8a78" stroke-width="0.5"/>');
      out.push('<circle cx="' + f1(x - 0.5) + '" cy="' + f1(y - 0.5) + '" r="1.4" fill="#f8f5e8"/>');
    }
  }

  // Rainforest: planted emerald median strips along primary/secondary arterials
  if (style === "rainforest") {
    const medLines = [];
    for (const s of segments) {
      if (s.cls === "primary" || s.cls === "secondary") {
        medLines.push("M" + f1(s.ax) + "," + f1(s.ay) + "L" + f1(s.bx) + "," + f1(s.by));
      }
    }
    if (medLines.length) {
      out.push('<path d="' + medLines.join("") + '" fill="none" stroke="#4f7d38" stroke-opacity="0.72" stroke-width="3.2" stroke-linecap="round" stroke-dasharray="9,4"/>');
    }
  }

  // Sidewalk street trees lining roads (higher density in rainforest, painterly oak/autumn in magical, crisp urban in isometric)
  const trees = [];
  const maxTrees = style === "rainforest" ? 360 : style === "magical" ? 260 : 220;
  const minSpace = style === "rainforest" ? 18 : style === "magical" ? 24 : 26;
  const stepMajor = style === "rainforest" ? 24 : 34;
  const stepMinor = style === "rainforest" ? 36 : 48;

  for (const s of segments) {
    if (trees.length >= maxTrees) break;
    const ux = s.dx / s.len, uy = s.dy / s.len;
    const px = -uy, py = ux;
    const step = s.major ? stepMajor : stepMinor;
    const nSteps = Math.max(1, Math.floor(s.len / step));
    const curb = s.span * 0.54;
    for (let j = 0; j < nSteps && trees.length < maxTrees; j++) {
      const t = (j + 0.5) / nSteps;
      const mx = s.ax + s.dx * t, my = s.ay + s.dy * t;
      for (const side of (s.major ? [-1, 1] : [(j % 2 === 0 ? -1 : 1)])) {
        const tx = mx + px * side * curb, ty = my + py * side * curb;
        if (tx < 8 || tx > 1016 || ty < 8 || ty > 1016) continue;
        if (trees.some(q => Math.hypot(q.x - tx, q.y - ty) < minSpace)) continue;
        if (hitsBuilding(tx, ty, feats)) continue;
        const h = Math.abs(Math.imul(Math.round(tx * 13), 73856093) ^ Math.imul(Math.round(ty * 17), 19349663)) % 100;
        const r = (style === "rainforest" ? 3.8 : style === "magical" ? 3.4 : 2.8) + (h % 14) * 0.14;
        trees.push({ x: tx, y: ty, r, h });
      }
    }
  }

  for (const tr of trees) {
    const { x, y, r, h } = tr;
    const mainCol = (style === "magical" && h < 22) ? treePal.accent : (h % 2 === 0 ? treePal.mid : treePal.dark);
    const hiCol = (style === "magical" && h < 22) ? "#f2c864" : treePal.lit;
    out.push('<circle cx="' + f1(x + 1.2) + '" cy="' + f1(y + 1.5) + '" r="' + f1(r) + '" fill="' + treePal.shadow + '" fill-opacity="0.30"/>');
    out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="' + f1(r) + '" fill="' + mainCol + '" stroke="' + treePal.shadow + '" stroke-opacity="0.55" stroke-width="0.45"/>');
    out.push('<circle cx="' + f1(x - r * 0.28) + '" cy="' + f1(y - r * 0.28) + '" r="' + f1(r * 0.48) + '" fill="' + hiCol + '" fill-opacity="0.85"/>');
    if (style === "rainforest" && r >= 4.2) {
      out.push('<circle cx="' + f1(x + r * 0.32) + '" cy="' + f1(y + r * 0.22) + '" r="' + f1(r * 0.42) + '" fill="' + treePal.accent + '" fill-opacity="0.8"/>');
    }
  }

  out.push("</svg>");
  return out.join("");
}
