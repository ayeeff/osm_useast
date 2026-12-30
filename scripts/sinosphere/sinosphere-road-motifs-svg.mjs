#!/usr/bin/env node
// scripts/sinosphere/sinosphere-road-motifs-svg.mjs
// Renders Chinese architectural road motifs from a world-anchored multi-cell
// road graph. Every motif is positioned by world coordinates so clipped tile
// edges receive matching halves in both neighbouring cells.
//   1. Vermilion & gold intersection medallions (回纹 / 祥云 road emblems) on junctions
//   2. Street-crossing red lantern garlands (红灯笼串) strung over avenues & neighborhood streets
//   3. Boulevard vermilion lantern lamp posts flanking primary/secondary/tertiary roads
//   4. Neighborhood-scaled Paifang entrance archways (牌坊) on collector/arterial roads (even outside CBD)
import {
  combineLineLayers, sampleSegmentsWorld, collectNodesFromSegments, hashU32, hash01,
} from "../lib/world_layout.mjs";
import { buildStreetLifeSvg } from "../lib/street_life_svg.mjs";
import { makePaifangGateSvg } from "./sinosphere-paifang-svg.mjs";

const M = {
  ink: "#231f19", red: "#d43326", redBright: "#e84130", lacquer: "#a35042",
  gold: "#f1c87a", brass: "#d8ae63", cream: "#f8efca", jade: "#45a787",
};

const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const stripSvg = (s) => { const i0 = s.indexOf(">") + 1, i1 = s.lastIndexOf("</svg>"); return i0 > 0 && i1 > i0 ? s.slice(i0, i1) : ""; };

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
function hitsAnyBuilding(x, y, feats) {
  for (let i = 0; i < feats.length; i++) {
    const b = feats[i];
    if (b.box && !pointInBox(x, y, b.box, 3)) continue;
    if (b.rings && b.rings[0] && pointInRing(b.rings[0], x, y)) return true;
  }
  return false;
}
function bboxNearViewport(s, cellPx, margin) {
  return Math.max(s.ax, s.bx) >= -margin && Math.min(s.ax, s.bx) <= cellPx + margin &&
    Math.max(s.ay, s.by) >= -margin && Math.min(s.ay, s.by) <= cellPx + margin;
}

const ROAD_CLASSES = new Set(["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "living_street", "unclassified"]);
const MAJOR_CLASSES = new Set(["primary", "secondary", "tertiary"]);
const ROAD_SPAN = { motorway: 24, trunk: 22, primary: 20, secondary: 17, tertiary: 14, residential: 10, living_street: 9, unclassified: 11 };

function pickSpaced(items, minDist, keyFn) {
  const sorted = [...items].sort((a, b) => (a.score ?? 0) - (b.score ?? 0));
  const chosen = [];
  for (const c of sorted) {
    if (chosen.some((g) => Math.hypot(g.x - c.x, g.y - c.y) < minDist)) continue;
    chosen.push(c);
  }
  return chosen;
}

export function buildSinosphereRoadMotifsSvg(segLayer, feats, opts = {}) {
  if (!segLayer && !opts.layers) return null;
  const cellPx = opts.cellPx || 1024;
  const originX = opts.originX || 0;
  const originY = opts.originY || 0;
  if (opts.layers) segLayer = combineLineLayers(opts.layers, cellPx);
  if (!segLayer) return null;
  const sc = cellPx / (segLayer.extent || cellPx);
  const salt = hashU32(0x5701, cellPx, 0x9e);
  const existingGates = opts.existingGates || [];

  const segments = [];
  for (let i = 0; i < segLayer.length; i++) {
    const ft = segLayer.feature(i);
    if (!ft || ft.type !== 2) continue;
    const p = ft.properties || {};
    if (p.subtype !== "road" || !ROAD_CLASSES.has(p.class)) continue;
    if (typeof p.road_flags === "string" && p.road_flags.includes("is_tunnel")) continue;
    const cls = p.class;
    const span = ROAD_SPAN[cls] || 12;
    const major = MAJOR_CLASSES.has(cls);
    const geom = ft.loadGeometry();
    for (const line of geom) {
      for (let k = 0; k < line.length - 1; k++) {
        const ax = line[k].x * sc, ay = line[k].y * sc;
        const bx = line[k + 1].x * sc, by = line[k + 1].y * sc;
        const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        if (len < 8) continue;
        segments.push({ ax, ay, bx, by, dx, dy, len, cls, span, major });
      }
    }
  }
  if (!segments.length) return null;
  const near = segments.filter((s) => bboxNearViewport(s, cellPx, 250));
  if (!near.length) return null;
  const nodes = collectNodesFromSegments(segments, cellPx, originX, originY, 5);

  // 1) Intersection Chinese lattice medallions
  const medallions = [];
  const candNodes = nodes.filter((n) => n.deg >= 3 && n.x >= -8 && n.x <= cellPx + 8 && n.y >= -8 && n.y <= cellPx + 8)
    .map((n) => ({
      x: n.x, y: n.y, r: n.major ? 7.5 : 5.2, major: n.major,
      score: hashU32(Math.round(n.x + originX), Math.round(n.y + originY), salt ^ 0x1),
    }));
  for (const rec of pickSpaced(candNodes, 72)) {
    if (hitsAnyBuilding(rec.x, rec.y, feats)) continue;
    medallions.push(rec);
  }

  // 2) Paifang gates, red lantern garlands and boulevard lamp posts.
  const allGateCenters = existingGates.map((g) => ({ x: g.x, y: g.y }));
  const neighGates = [];
  const gateCandidates = sampleSegmentsWorld(near.filter((s) => s.major && s.len >= 20), 216, cellPx, originX, originY, 16)
    .filter((p) => p.x > 40 && p.x < cellPx - 40 && p.y > 40 && p.y < cellPx - 40)
    .map((p) => ({
      x: p.x, y: p.y,
      px: (() => { let px = -p.uy, py = p.ux; if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; } return px; })(),
      py: (() => { let px = -p.uy, py = p.ux; if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; } return py; })(),
      spanPx: p.seg.cls === "primary" ? 23 : p.seg.cls === "secondary" ? 19 : 16,
      hpx: p.seg.cls === "primary" ? 14 : 12,
      score: hashU32(Math.round(p.wx), Math.round(p.wy), salt ^ 0x2),
    }))
    .filter((g) => !hitsAnyBuilding(g.x, g.y, feats));
  for (const g of pickSpaced(gateCandidates, 210)) {
    if (allGateCenters.some((c) => Math.hypot(c.x - g.x, c.y - g.y) < 190)) continue;
    if (neighGates.some((c) => Math.hypot(c.x - g.x, c.y - g.y) < 205)) continue;
    neighGates.push(g);
    allGateCenters.push({ x: g.x, y: g.y });
  }

  // Garlands every ~58/78px, lamp posts every ~48px on major curbs.
  const garlandCandidates = [
    ...sampleSegmentsWorld(near.filter((s) => s.major), 58, cellPx, originX, originY, 14),
    ...sampleSegmentsWorld(near.filter((s) => !s.major), 78, cellPx, originX, originY, 14),
  ].map((p) => {
    let px = -p.uy, py = p.ux;
    if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
    return {
      x: p.x, y: p.y, px, py, span: p.seg.span, major: p.seg.major,
      score: hashU32(Math.round(p.wx), Math.round(p.wy), salt ^ 0x3),
      wx: Math.round(p.wx), wy: Math.round(p.wy),
    };
  }).filter((g) => g.x >= -8 && g.x <= cellPx + 8 && g.y >= -8 && g.y <= cellPx + 8 && !hitsAnyBuilding(g.x, g.y, feats));
  // deterministic spacing selection anchored by world hash score
  const garlands = pickSpaced(garlandCandidates, 48);
  const lampCandidates = sampleSegmentsWorld(near.filter((s) => s.major), 48, cellPx, originX, originY, 12)
    .map((p) => {
      let px = -p.uy, py = p.ux;
      if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
      return {
        x: p.x, y: p.y, px, py, span: p.seg.span,
        score: hashU32(Math.round(p.wx), Math.round(p.wy), salt ^ 0x4),
      };
    })
    .filter((l) => l.x >= 4 && l.x <= cellPx - 4 && l.y >= 4 && l.y <= cellPx - 4 &&
      !hitsAnyBuilding(l.x, l.y, feats) &&
      !garlands.some((g) => Math.hypot(g.x - l.x, g.y - l.y) < 24));
  const lampPairs = pickSpaced(lampCandidates, 42);

  if (!medallions.length && !garlands.length && !lampPairs.length && !neighGates.length) return null;
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + cellPx + '" height="' + cellPx + '" viewBox="0 0 ' + cellPx + ' ' + cellPx + '">'];

  // Layer 1: road surface medallions
  for (const md of medallions) {
    const { x, y, r } = md;
    out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="' + f1(r) + '" fill="' + M.lacquer + '" fill-opacity="0.62" stroke="' + M.gold + '" stroke-opacity="0.82" stroke-width="1.0"/>');
    out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="' + f1(r * 0.56) + '" fill="none" stroke="' + M.cream + '" stroke-opacity="0.75" stroke-width="0.65" stroke-dasharray="2,1.2"/>');
    const d = r * 0.38;
    out.push('<path d="M' + f1(x - d) + "," + f1(y) + "L" + f1(x) + "," + f1(y - d) + "L" + f1(x + d) + "," + f1(y) + "L" + f1(x) + "," + f1(y + d) + 'Z" fill="' + M.gold + '" fill-opacity="0.85"/>');
  }

  // Layer 2: lamp posts
  for (const lp of lampPairs) {
    const half = lp.span * 0.52;
    for (const side of [-1, 1]) {
      const bx = lp.x + lp.px * side * half, by = lp.y + lp.py * side * half;
      const tx = bx - 0.9, ty = by - 6.2;
      out.push('<path d="M' + f1(bx) + "," + f1(by) + "L" + f1(tx) + "," + f1(ty) + '" stroke="' + M.ink + '" stroke-width="1.4" stroke-linecap="round"/>');
      out.push('<path d="M' + f1(bx) + "," + f1(by) + "L" + f1(tx) + "," + f1(ty) + '" stroke="' + M.lacquer + '" stroke-width="0.75" stroke-linecap="round"/>');
      out.push('<circle cx="' + f1(tx) + '" cy="' + f1(ty) + '" r="1.5" fill="' + M.redBright + '" stroke="' + M.ink + '" stroke-width="0.4"/>');
      out.push('<circle cx="' + f1(tx - 0.3) + '" cy="' + f1(ty - 0.3) + '" r="0.55" fill="' + M.gold + '"/>');
    }
  }

  // Layer 2b: world-anchored boulevard trees
  const treePts = sampleSegmentsWorld(near.filter((s) => s.major), 116, cellPx, originX, originY, 10);
  for (const p of treePts) {
    let px = -p.uy, py = p.ux;
    if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
    const side = hash01(Math.round(p.wx), Math.round(p.wy), salt ^ 0x5) < 0.5 ? -1 : 1;
    const tx = p.x + px * side * (p.seg.span * 0.62), ty = p.y + py * side * (p.seg.span * 0.62);
    if (tx < -8 || tx > cellPx + 8 || ty < -8 || ty > cellPx + 8 || hitsAnyBuilding(tx, ty, feats)) continue;
    out.push('<circle cx="' + f1(tx + 1.0) + '" cy="' + f1(ty + 1.3) + '" r="3.6" fill="' + M.ink + '" fill-opacity="0.28"/>');
    out.push('<circle cx="' + f1(tx) + '" cy="' + f1(ty) + '" r="3.6" fill="#6b9648" stroke="' + M.ink + '" stroke-opacity="0.45" stroke-width="0.45"/>');
    out.push('<circle cx="' + f1(tx - 1.0) + '" cy="' + f1(ty - 1.0) + '" r="1.7" fill="#a8c962" fill-opacity="0.88"/>');
  }

  // Layer 3: garlands
  for (const g of garlands) {
    const half = g.span * 0.56;
    const liftH = g.major ? 7.5 : 5.8;
    const xL = g.x - g.px * half, yL = g.y - g.py * half;
    const xR = g.x + g.px * half, yR = g.y + g.py * half;
    const tLx = xL - 0.16 * liftH, tLy = yL - liftH;
    const tRx = xR - 0.16 * liftH, tRy = yR - liftH;
    const midX = (tLx + tRx) * 0.5, midY = (tLy + tRy) * 0.5 + 1.6;
    out.push('<path d="M' + f1(xL) + "," + f1(yL) + "L" + f1(tLx) + "," + f1(tLy) + "M" + f1(xR) + "," + f1(yR) + "L" + f1(tRx) + "," + f1(tRy) + '" stroke="' + M.ink + '" stroke-width="1.3" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(xL) + "," + f1(yL) + "L" + f1(tLx) + "," + f1(tLy) + "M" + f1(xR) + "," + f1(yR) + "L" + f1(tRx) + "," + f1(tRy) + '" stroke="' + M.red + '" stroke-width="0.65" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(tLx) + "," + f1(tLy) + "Q" + f1(midX) + "," + f1(midY) + " " + f1(tRx) + "," + f1(tRy) + '" fill="none" stroke="' + M.ink + '" stroke-opacity="0.75" stroke-width="0.65"/>');
    const nLan = g.major ? 5 : 3;
    const lanR = g.major ? 1.55 : 1.25;
    for (let k = 1; k <= nLan; k++) {
      const f = k / (nLan + 1);
      const qx = (1 - f) * (1 - f) * tLx + 2 * (1 - f) * f * midX + f * f * tRx;
      const qy = (1 - f) * (1 - f) * tLy + 2 * (1 - f) * f * midY + f * f * tRy;
      out.push('<circle cx="' + f1(qx) + '" cy="' + f1(qy + 0.8) + '" r="' + f1(lanR) + '" fill="' + M.redBright + '" stroke="' + M.ink + '" stroke-width="0.4"/>');
      out.push('<circle cx="' + f1(qx - lanR * 0.25) + '" cy="' + f1(qy + 0.5) + '" r="' + f1(lanR * 0.35) + '" fill="' + M.gold + '"/>');
    }
  }

  // Layer 4: neighborhood Paifang archways
  for (const gate of neighGates) out.push(stripSvg(makePaifangGateSvg(gate, { w: cellPx, h: cellPx, ox: 0, oy: 0 })));

  const life = buildStreetLifeSvg("sinosphere", near, nodes, feats, { cellPx, originX, originY });
  if (life.svg) out.push(life.svg);
  out.push("</svg>");
  return {
    svg: out.join(""),
    counts: { medallions: medallions.length, garlands: garlands.length, lamps: lampPairs.length, neighGates: neighGates.length },
  };
}
