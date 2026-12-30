// scripts/lib/street_life_svg.mjs
// Deterministic human-scale props derived from the same world-anchored road graph
// as the style motifs. Every candidate position is anchored to world coordinates so
// adjacent 1024px cells render matching halves of crosswalks, cars and pedestrians.
import { sampleSegmentsWorld, hashU32, hash01 } from "./world_layout.mjs";

const AUTO = {
  isometric: ["#e4ded1", "#52657a", "#b5523d", "#2f3b4a", "#c9c0ae", "#7d5b45"],
  cyberpunk: ["#4de0e8", "#e84cc2", "#f2b84b", "#9aa7b8", "#1b2438", "#5a6f96"],
  magical: ["#f1e4c4", "#c96e43", "#6f9ea1", "#d8a33e", "#7a6a58", "#8e4d3d"],
  rainforest: ["#e7d4a9", "#3e7a55", "#b86b3b", "#f0c477", "#265d7e", "#6a8d4d"],
  sinosphere: ["#f5ebd2", "#b63a2e", "#365d7c", "#c99b4d", "#3e6b5a", "#8f2f27"],
};
const CLOTH = {
  isometric: ["#2f3b4a", "#d9d2c2", "#9b4a3a", "#4b5d6b", "#c7a96c"],
  cyberpunk: ["#4de0e8", "#f2b84b", "#e84cc2", "#d7dce0", "#6d7fa3"],
  magical: ["#7a4d37", "#f0e2bf", "#3f6780", "#c7833f", "#e6d3a5"],
  rainforest: ["#e8d5a8", "#35664a", "#d59b56", "#2d5d77", "#fff2cf"],
  sinosphere: ["#f7efd9", "#b83b2f", "#314f6b", "#c99b4d", "#4e8171"],
};
const PED_STYLES = new Set(["magical", "isometric", "rainforest", "sinosphere", "cyberpunk"]);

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
function hitsBuilding(feats, x, y) {
  for (let i = 0; i < feats.length; i++) {
    const b = feats[i];
    if (b.box && !pointInBox(x, y, b.box, 1.5)) continue;
    if (b.rings && b.rings[0] && pointInRing(b.rings[0], x, y)) return true;
  }
  return false;
}

function f1(n) { return String(Math.round(n * 10) / 10); }

export function buildStreetLifeSvg(style, segments, nodes, feats, opts = {}) {
  const cellPx = opts.cellPx || 1024;
  const originX = opts.originX || 0, originY = opts.originY || 0;
  const salt = hashU32(style.length * 97, cellPx, 0x51a7);
  const cars = AUTO[style] || AUTO.isometric;
  const cloth = CLOTH[style] || CLOTH.isometric;
  const out = [];
  let nParts = 0;

  // Crosswalks at major junctions: anchored to shared node centers so both
  // neighbouring cells draw the same striped crossing (clipped naturally).
  const crossNodes = [];
  for (const n of nodes) {
    if (n.deg < 3 || !n.major) continue;
    if (n.x < -20 || n.x > cellPx + 20 || n.y < -20 || n.y > cellPx + 20) continue;
    if (hitsBuilding(feats, n.x, n.y)) continue;
    crossNodes.push(n);
  }
  crossNodes.sort((a, b) => {
    const ha = hashU32(Math.round(a.x + originX), Math.round(a.y + originY), salt ^ 0x19);
    const hb = hashU32(Math.round(b.x + originX), Math.round(b.y + originY), salt ^ 0x19);
    return ha - hb;
  });
  for (const n of crossNodes.slice(0, 24)) {
    // Find a major incident segment to orient the crossing.
    let best = null, bestLen = 0;
    for (const s of segments) {
      if (!s.major) continue;
      const d = Math.hypot((s.ax + s.bx) * 0.5 - n.x, (s.ay + s.by) * 0.5 - n.y);
      if (d < 90 && s.len > bestLen) { best = s; bestLen = s.len; }
    }
    if (!best) continue;
    const deg = Math.atan2(best.dy, best.dx) * 180 / Math.PI;
    const span = Math.min(16, Math.max(10, (best.span || 14) * 0.92));
    const stripeCol = style === "cyberpunk" ? "#9fe9f0" : style === "sinosphere" ? "#f7eed9" : "#f0eadc";
    for (let k = -2; k <= 2; k++) {
      const off = k * 2.7;
      out.push('<rect x="' + f1(-span) + '" y="' + f1(off - 0.75) + '" width="' + f1(span * 2) + '" height="1.5" rx="0.3" fill="' + stripeCol + '" fill-opacity="' + (style === "cyberpunk" ? 0.55 : 0.62) + '" transform="translate(' + f1(n.x) + "," + f1(n.y) + ') rotate(' + f1(deg + 90) + ')"/>');
      nParts++;
    }
  }

  // Vehicles / service pods on lanes (skip motorways for a pedestrian-friendly look).
  const carSegs = segments.filter((s) => s.cls !== "motorway" && s.len >= 18);
  const majorCars = sampleSegmentsWorld(carSegs.filter((s) => s.major), 112, cellPx, originX, originY, 12);
  const minorCars = sampleSegmentsWorld(carSegs.filter((s) => !s.major), 168, cellPx, originX, originY, 12);
  for (const c of [...majorCars, ...minorCars]) {
    const wx = Math.round(c.wx), wy = Math.round(c.wy);
    if (hash01(wx, wy, salt ^ 0x2c) > (c.seg.major ? 0.34 : 0.2)) continue;
    let px = -c.uy, py = c.ux;
    if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
    const side = hash01(wx, wy, salt ^ 0x2d) < 0.5 ? -1 : 1;
    const lane = (c.seg.span || 12) * 0.20 + 1.0;
    const x = c.x + px * side * lane, y = c.y + py * side * lane;
    if (x < -8 || x > cellPx + 8 || y < -8 || y > cellPx + 8) continue;
    if (hitsBuilding(feats, x, y)) continue;
    const col = cars[hashU32(wx, wy, salt ^ 0x2e) % cars.length];
    const angle = Math.atan2(c.uy, c.ux) * 180 / Math.PI + (side < 0 ? 180 : 0);
    const kind = style === "cyberpunk" && hash01(wx, wy, salt ^ 0x2f) < 0.28 ? "pod" : "car";
    if (kind === "pod") {
      out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="2.1" fill="' + col + '" stroke="#0c1222" stroke-width="0.55"/>');
      out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="0.7" fill="#f5f7fa" fill-opacity="0.75"/>');
      nParts += 2;
    } else {
      out.push('<rect x="-2.8" y="-0.9" width="5.6" height="1.8" rx="0.65" fill="rgba(0,0,0,0.24)" transform="translate(' + f1(x + 0.8) + "," + f1(y + 0.9) + ') rotate(' + f1(angle) + ')"/>');
      out.push('<rect x="-2.7" y="-0.95" width="5.4" height="1.9" rx="0.65" fill="' + col + '" stroke="rgba(20,22,26,0.55)" stroke-width="0.38" transform="translate(' + f1(x) + "," + f1(y) + ') rotate(' + f1(angle) + ')"/>');
      out.push('<rect x="0.35" y="-0.62" width="1.15" height="1.24" rx="0.25" fill="rgba(28,34,44,0.62)" transform="translate(' + f1(x) + "," + f1(y) + ') rotate(' + f1(angle) + ')"/>');
      nParts += 3;
    }
  }

  // Pedestrians along curbs / near junctions.
  if (PED_STYLES.has(style)) {
    const pedSegs = segments.filter((s) => s.cls !== "motorway" && s.len >= 16);
    const peds = sampleSegmentsWorld(pedSegs, style === "magical" ? 82 : 92, cellPx, originX, originY, 10);
    for (const p of peds) {
      const wx = Math.round(p.wx), wy = Math.round(p.wy);
      if (hash01(wx, wy, salt ^ 0x3a) > (p.seg.major ? 0.24 : 0.17)) continue;
      let px = -p.uy, py = p.ux;
      if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
      const side = hash01(wx, wy, salt ^ 0x3b) < 0.5 ? -1 : 1;
      const curb = (p.seg.span || 12) * 0.62 + 1.2;
      const x = p.x + px * side * curb, y = p.y + py * side * curb;
      if (x < -3 || x > cellPx + 3 || y < -3 || y > cellPx + 3) continue;
      if (hitsBuilding(feats, x, y)) continue;
      const col = cloth[hashU32(wx, wy, salt ^ 0x3c) % cloth.length];
      out.push('<circle cx="' + f1(x + 0.5) + '" cy="' + f1(y + 0.7) + '" r="1.1" fill="rgba(12,14,18,0.25)"/>');
      out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="0.92" fill="' + col + '" stroke="rgba(16,18,22,0.5)" stroke-width="0.22"/>');
      nParts += 2;
      if (style === "magical" && hash01(wx, wy, salt ^ 0x3d) < 0.16) {
        out.push('<circle cx="' + f1(x - 0.8) + '" cy="' + f1(y - 1.0) + '" r="0.55" fill="#f8edc9" fill-opacity="0.9"/>');
        nParts++;
      }
    }
  }

  return { svg: out.join(""), parts: nParts };
}
