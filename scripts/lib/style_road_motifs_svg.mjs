// scripts/lib/style_road_motifs_svg.mjs
// Style-specific road & streetscape motifs rendered from a world-anchored,
// multi-cell Overture transportation graph. Positions for trees, street props,
// medallions and junctions are anchored to world coordinates so neighbouring
// 1024px cells draw the same feature on both sides of every tile boundary.
import {
  combineLineLayers, sampleSegmentsWorld, collectNodesFromSegments, hashU32, hash01,
} from "./world_layout.mjs";
import { buildStreetLifeSvg } from "./street_life_svg.mjs";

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

function bboxNearViewport(s, cellPx, margin) {
  const minX = Math.min(s.ax, s.bx), maxX = Math.max(s.ax, s.bx);
  const minY = Math.min(s.ay, s.by), maxY = Math.max(s.ay, s.by);
  return maxX >= -margin && minX <= cellPx + margin && maxY >= -margin && minY <= cellPx + margin;
}

function pickSpacedNodes(nodes, minSpacing, originX, originY, salt, opts = {}) {
  const minDeg = opts.minDeg ?? 3;
  const requireMajor = opts.requireMajor ?? false;
  const margin = opts.margin ?? 10;
  const list = nodes.filter((n) => n.deg >= minDeg && (!requireMajor || n.major) &&
    n.x >= -margin && n.x <= opts.cellPx + margin && n.y >= -margin && n.y <= opts.cellPx + margin);
  list.sort((a, b) => {
    const ha = hashU32(Math.round(a.x + originX), Math.round(a.y + originY), salt ^ 0x6e);
    const hb = hashU32(Math.round(b.x + originX), Math.round(b.y + originY), salt ^ 0x6e);
    return (b.deg - a.deg) || ((b.major ? 1 : 0) - (a.major ? 1 : 0)) || (ha - hb);
  });
  const chosen = [];
  for (const n of list) {
    if (chosen.some((c) => Math.hypot(c.x - n.x, c.y - n.y) < minSpacing)) continue;
    chosen.push(n);
  }
  return chosen;
}

export function buildStyleRoadMotifsSvg(style, segLayer, feats, opts = {}) {
  if (!segLayer && !opts.layers) return null;
  const cellPx = opts.cellPx || 1024;
  const originX = opts.originX || 0;
  const originY = opts.originY || 0;
  if (opts.layers) segLayer = combineLineLayers(opts.layers, cellPx);
  if (!segLayer) return null;
  const sc = cellPx / (segLayer.extent || cellPx);
  const salt = hashU32(style.length * 131, cellPx, 0x0a11);

  const segments = [];
  for (let i = 0; i < segLayer.length; i++) {
    const ft = segLayer.feature(i);
    if (!ft || ft.type !== 2) continue;
    const p = ft.properties || {};
    if (p.subtype !== "road" || !ROAD_CLASSES.has(p.class)) continue;
    if (typeof p.road_flags === "string" && p.road_flags.includes("is_tunnel")) continue;
    const cls = p.class;
    const span = ROAD_SPAN[cls] || 11;
    const major = MAJOR_CLASSES.has(cls);
    const geom = ft.loadGeometry();
    for (const line of geom) {
      for (let k = 0; k < line.length - 1; k++) {
        const ax = line[k].x * sc, ay = line[k].y * sc;
        const bx = line[k + 1].x * sc, by = line[k + 1].y * sc;
        const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        if (len < 6) continue;
        segments.push({ ax, ay, bx, by, dx, dy, len, cls, span, major });
      }
    }
  }
  if (!segments.length) return null;

  const near = segments.filter((s) => bboxNearViewport(s, cellPx, 260));
  if (!near.length) return null;
  const nodes = collectNodesFromSegments(segments, cellPx, originX, originY, 5);
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + cellPx + '" height="' + cellPx + '" viewBox="0 0 ' + cellPx + ' ' + cellPx + '">'];
  let streetLifeAdded = false;
  const appendStreetLife = () => {
    if (streetLifeAdded) return;
    streetLifeAdded = true;
    const life = buildStreetLifeSvg(style, near, nodes, feats, { cellPx, originX, originY });
    if (life.svg) out.push(life.svg);
  };

  if (style === "cyberpunk") {
    // 1) Glowing neon lane light-trails along the connected road graph
    const cyanLines = [], magLines = [], railLines = [];
    for (const s of near) {
      const segD = "M" + f1(s.ax) + "," + f1(s.ay) + "L" + f1(s.bx) + "," + f1(s.by);
      if (s.cls === "primary" || s.cls === "trunk") {
        railLines.push(segD);
        const nx = (-s.dy / s.len) * 3.8, ny = (s.dx / s.len) * 3.8;
        cyanLines.push("M" + f1(s.ax + nx) + "," + f1(s.ay + ny) + "L" + f1(s.bx + nx) + "," + f1(s.by + ny));
        magLines.push("M" + f1(s.ax - nx) + "," + f1(s.ay - ny) + "L" + f1(s.bx - nx) + "," + f1(s.by - ny));
      } else if (s.major) {
        cyanLines.push(segD);
      } else if (s.len >= 22) {
        if ((hashU32(Math.round(s.ax + originX), Math.round(s.ay + originY), salt ^ 0x31) & 1) === 0) magLines.push(segD);
        else cyanLines.push(segD);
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
    const ringNodes = pickSpacedNodes(nodes, 58, originX, originY, salt ^ 0x42, { minDeg: 3, margin: 8, cellPx });
    for (const rec of ringNodes) {
      if (hitsBuilding(rec.x, rec.y, feats)) continue;
      const r = rec.major ? 5.2 : 3.4;
      const col = rec.major ? "#4de0e8" : "#e84cc2";
      out.push('<circle cx="' + f1(rec.x) + '" cy="' + f1(rec.y) + '" r="' + f1(r) + '" fill="#0c1222" fill-opacity="0.7" stroke="' + col + '" stroke-opacity="0.85" stroke-width="0.95"/>');
      out.push('<circle cx="' + f1(rec.x) + '" cy="' + f1(rec.y) + '" r="' + f1(r * 0.4) + '" fill="#f5c242"/>');
    }
    appendStreetLife();
    out.push("</svg>");
    return out.join("");
  }

  // Tree-lined streetscape pass for magical, rainforest, and isometric
  const treePal = style === "magical"
    ? { dark: "#4e6e35", mid: "#739444", lit: "#a8ba56", accent: "#d99b38", shadow: "#2a2621" }
    : style === "rainforest"
    ? { dark: "#2e5427", mid: "#4f7d38", lit: "#8cb048", accent: "#6da142", shadow: "#1e2615" }
    : { dark: "#345428", mid: "#4e733b", lit: "#749656", accent: "#5c8045", shadow: "#161713" };

  if (style === "magical") {
    const plazas = pickSpacedNodes(nodes, 110, originX, originY, salt ^ 0x53, { minDeg: 3, requireMajor: true, margin: 8, cellPx });
    for (const rec of plazas) {
      if (hitsBuilding(rec.x, rec.y, feats)) continue;
      const { x, y } = rec;
      out.push('<circle cx="' + f1(x + 0.8) + '" cy="' + f1(y + 1.0) + '" r="6.4" fill="#2a2621" fill-opacity="0.24"/>');
      out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="6.2" fill="#e8dfc6" stroke="#2a2621" stroke-width="0.65"/>');
      out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="4.3" fill="#6cb8b0" stroke="#4f8a78" stroke-width="0.5"/>');
      out.push('<circle cx="' + f1(x - 0.5) + '" cy="' + f1(y - 0.5) + '" r="1.4" fill="#f8f5e8"/>');
    }
  }

  if (style === "rainforest") {
    // World-anchored planted median dashes along primary/secondary arterials.
    const arterials = near.filter((s) => (s.cls === "primary" || s.cls === "secondary") && s.len >= 12);
    const medPts = sampleSegmentsWorld(arterials, 13, cellPx, originX, originY, 8);
    for (const p of medPts) {
      if (p.x < -2 || p.x > cellPx + 2 || p.y < -2 || p.y > cellPx + 2) continue;
      const ang = Math.atan2(p.uy, p.ux) * 180 / Math.PI;
      out.push('<rect x="-4.2" y="-1.55" width="8.4" height="3.1" rx="1.4" fill="#4f7d38" fill-opacity="0.72" transform="translate(' + f1(p.x) + "," + f1(p.y) + ') rotate(' + f1(ang) + ')"/>');
    }
  }

  // World-anchored sidewalk trees (both sides of majors, alternating side on minors).
  const stepMajor = style === "rainforest" ? 24 : 34;
  const stepMinor = style === "rainforest" ? 36 : 48;
  const majorSegs = near.filter((s) => s.major && s.len >= 8);
  const minorSegs = near.filter((s) => !s.major && s.len >= 8);
  const treePts = [
    ...sampleSegmentsWorld(majorSegs, stepMajor, cellPx, originX, originY, 16),
    ...sampleSegmentsWorld(minorSegs, stepMinor, cellPx, originX, originY, 16),
  ];
  const trees = new Map();
  for (const p of treePts) {
    let px = -p.uy, py = p.ux;
    if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
    const sides = p.seg.major ? [-1, 1] : [(hash01(Math.round(p.wx), Math.round(p.wy), salt ^ 0x61) < 0.5 ? -1 : 1)];
    const curb = (p.seg.span || 12) * 0.54;
    for (const side of sides) {
      const tx = p.x + px * side * curb, ty = p.y + py * side * curb;
      if (tx < -12 || tx > cellPx + 12 || ty < -12 || ty > cellPx + 12) continue;
      if (hitsBuilding(tx, ty, feats)) continue;
      const wx = Math.round(p.wx + px * side * curb), wy = Math.round(p.wy + py * side * curb);
      const key = wx + "," + wy;
      if (trees.has(key)) continue;
      const h = hashU32(wx, wy, salt ^ 0x62);
      const r = (style === "rainforest" ? 3.8 : style === "magical" ? 3.4 : 2.8) + (h % 14) * 0.14;
      trees.set(key, { x: tx, y: ty, r, h });
    }
  }
  for (const tr of trees.values()) {
    const { x, y, r, h } = tr;
    const mainCol = (style === "magical" && h % 100 < 22) ? treePal.accent : (h & 1 ? treePal.mid : treePal.dark);
    const hiCol = (style === "magical" && h % 100 < 22) ? "#f2c864" : treePal.lit;
    out.push('<circle cx="' + f1(x + 1.2) + '" cy="' + f1(y + 1.5) + '" r="' + f1(r) + '" fill="' + treePal.shadow + '" fill-opacity="0.30"/>');
    out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="' + f1(r) + '" fill="' + mainCol + '" stroke="' + treePal.shadow + '" stroke-opacity="0.55" stroke-width="0.45"/>');
    out.push('<circle cx="' + f1(x - r * 0.28) + '" cy="' + f1(y - r * 0.28) + '" r="' + f1(r * 0.48) + '" fill="' + hiCol + '" fill-opacity="0.85"/>');
    if (style === "rainforest" && r >= 4.2) {
      out.push('<circle cx="' + f1(x + r * 0.32) + '" cy="' + f1(y + r * 0.22) + '" r="' + f1(r * 0.42) + '" fill="' + treePal.accent + '" fill-opacity="0.8"/>');
    }
  }
  appendStreetLife();
  out.push("</svg>");
  return out.join("");
}
