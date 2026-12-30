#!/usr/bin/env node
// scripts/sinosphere/sinosphere-road-motifs-svg.mjs
// Renders Chinese architectural road motifs across ALL road classes in a 1024x1024 cell:
//   1. Vermilion & gold intersection medallions (回纹 / 祥云 road emblems) on junctions
//   2. Street-crossing red lantern garlands (红灯笼串) strung over avenues & neighborhood streets
//   3. Boulevard vermilion lantern lamp posts flanking primary/secondary/tertiary roads
//   4. Neighborhood-scaled Paifang entrance archways (牌坊) on collector/arterial roads (even outside CBD)

import { makePaifangGateSvg } from "./sinosphere-paifang-svg.mjs";

const M = {
  ink: "#231f19",
  red: "#d43326",
  redBright: "#e84130",
  lacquer: "#a35042",
  gold: "#f1c87a",
  brass: "#d8ae63",
  cream: "#f8efca",
  jade: "#45a787",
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

const ROAD_CLASSES = new Set(["motorway", "trunk", "primary", "secondary", "tertiary", "residential", "living_street", "unclassified"]);
const MAJOR_CLASSES = new Set(["primary", "secondary", "tertiary"]);
const ROAD_SPAN = {
  motorway: 24, trunk: 22, primary: 20, secondary: 17, tertiary: 14,
  residential: 10, living_street: 9, unclassified: 11,
};

// Build a single 1024x1024 SVG containing Chinese road motifs across all roads in the cell.
export function buildSinosphereRoadMotifsSvg(segLayer, feats, opts = {}) {
  if (!segLayer) return null;
  const sc = 1024 / segLayer.extent;
  const margin = opts.margin ?? 18;
  const existingGates = opts.existingGates || [];

  const medallions = [];
  const garlands = [];
  const lampPairs = [];
  const neighGates = [];

  // Track road node degrees to identify true intersections for Chinese medallions
  const nodeDeg = new Map();
  const segments = [];

  for (let i = 0; i < segLayer.length; i++) {
    const ft = segLayer.feature(i);
    if (ft.type !== 2) continue;
    const p = ft.properties || {};
    if (p.subtype !== "road" || !ROAD_CLASSES.has(p.class)) continue;
    if (typeof p.road_flags === "string" && p.road_flags.includes("is_tunnel")) continue;
    const cls = p.class;
    const span = ROAD_SPAN[cls] || 12;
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
        if (len < 16) continue;
        segments.push({ ax, ay, bx, by, dx, dy, len, cls, span });
      }
    }
  }

  // 1) Intersection Chinese lattice medallions (回纹 / vermilion-gold diamond-circle inlays)
  for (const rec of nodeDeg.values()) {
    if (rec.deg < 3) continue;
    if (medallions.length >= 28) break;
    if (medallions.some(m => Math.hypot(m.x - rec.x, m.y - rec.y) < 72)) continue;
    if (hitsAnyBuilding(rec.x, rec.y, feats)) continue;
    medallions.push({ x: rec.x, y: rec.y, r: rec.major ? 7.5 : 5.2, major: rec.major });
  }

  // 2) Walk road segments for:
  //    - Neighborhood Paifang gates on major streets (spaced >= 210px)
  //    - Red lantern garlands strung across ALL streets (spaced >= 68px)
  //    - Boulevard lantern posts along major streets (spaced >= 48px)
  const allGateCenters = existingGates.map(g => ({ x: g.x, y: g.y }));

  // Prioritize major roads first so they get Paifang gates and boulevard lamps cleanly
  segments.sort((a, b) => (MAJOR_CLASSES.has(b.cls) ? 1 : 0) - (MAJOR_CLASSES.has(a.cls) ? 1 : 0) || b.len - a.len);

  for (const s of segments) {
    const ux = s.dx / s.len, uy = s.dy / s.len;
    let px = -uy, py = ux;
    if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
    const isMajor = MAJOR_CLASSES.has(s.cls);
    const step = isMajor ? 58 : 78;
    const nSteps = Math.max(1, Math.floor(s.len / step));

    for (let j = 0; j < nSteps; j++) {
      const t = (j + 0.5) / nSteps;
      const mx = s.ax + s.dx * t, my = s.ay + s.dy * t;
      if (mx < margin || mx > 1024 - margin || my < margin || my > 1024 - margin) continue;
      if (hitsAnyBuilding(mx, my, feats)) continue;

      // Neighborhood Paifang gate on major roads (even outside skyscraper CBD!)
      if (isMajor && neighGates.length < 4 && mx > 40 && mx < 984 && my > 40 && my < 984) {
        if (!allGateCenters.some(g => Math.hypot(g.x - mx, g.y - my) < 210)) {
          const gate = {
            x: mx, y: my, px, py,
            spanPx: s.cls === "primary" ? 23 : s.cls === "secondary" ? 19 : 16,
            hpx: s.cls === "primary" ? 14 : 12,
          };
          neighGates.push(gate);
          allGateCenters.push({ x: mx, y: my });
          continue;
        }
      }

      // Red lantern garland crossing the road
      const minGarlandDist = isMajor ? 56 : 74;
      if (garlands.length < 85 && !garlands.some(g => Math.hypot(g.x - mx, g.y - my) < minGarlandDist) &&
          !allGateCenters.some(g => Math.hypot(g.x - mx, g.y - my) < 36)) {
        garlands.push({ x: mx, y: my, px, py, span: s.span, major: isMajor });
      } else if (isMajor && lampPairs.length < 65 && !lampPairs.some(l => Math.hypot(l.x - mx, l.y - my) < 42)) {
        lampPairs.push({ x: mx, y: my, px, py, span: s.span });
      }
    }
  }

  if (!medallions.length && !garlands.length && !lampPairs.length && !neighGates.length) return null;

  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">'];

  // Layer 1: Flat road surface Chinese medallions (drawn under aerial garlands/gates)
  for (const md of medallions) {
    const { x, y, r } = md;
    out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="' + f1(r) + '" fill="' + M.lacquer + '" fill-opacity="0.62" stroke="' + M.gold + '" stroke-opacity="0.82" stroke-width="1.0"/>');
    out.push('<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="' + f1(r * 0.56) + '" fill="none" stroke="' + M.cream + '" stroke-opacity="0.75" stroke-width="0.65" stroke-dasharray="2,1.2"/>');
    const d = r * 0.38;
    out.push('<path d="M' + f1(x - d) + "," + f1(y) + "L" + f1(x) + "," + f1(y - d) + "L" + f1(x + d) + "," + f1(y) + "L" + f1(x) + "," + f1(y + d) + 'Z" fill="' + M.gold + '" fill-opacity="0.85"/>');
  }

  // Layer 2: Boulevard vermilion lantern lamp posts on both curbs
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

  // Layer 2b: Weeping willow / jade cypress trees along major boulevards (matching out_4x4_sinosphere_post.png)
  for (let i = 0; i < lampPairs.length; i += 2) {
    const lp = lampPairs[i];
    const half = lp.span * 0.62;
    const tx = lp.x + lp.px * (i % 4 === 0 ? 1 : -1) * half;
    const ty = lp.y + lp.py * (i % 4 === 0 ? 1 : -1) * half;
    if (tx < 8 || tx > 1016 || ty < 8 || ty > 1016 || hitsAnyBuilding(tx, ty, feats)) continue;
    out.push('<circle cx="' + f1(tx + 1.0) + '" cy="' + f1(ty + 1.3) + '" r="3.6" fill="' + M.ink + '" fill-opacity="0.28"/>');
    out.push('<circle cx="' + f1(tx) + '" cy="' + f1(ty) + '" r="3.6" fill="#6b9648" stroke="' + M.ink + '" stroke-opacity="0.45" stroke-width="0.45"/>');
    out.push('<circle cx="' + f1(tx - 1.0) + '" cy="' + f1(ty - 1.0) + '" r="1.7" fill="#a8c962" fill-opacity="0.88"/>');
  }

  // Layer 3: Street-crossing Red Lantern Garlands (红灯笼串)
  for (const g of garlands) {
    const half = g.span * 0.56;
    const liftH = g.major ? 7.5 : 5.8;
    const xL = g.x - g.px * half, yL = g.y - g.py * half;
    const xR = g.x + g.px * half, yR = g.y + g.py * half;
    const tLx = xL - 0.16 * liftH, tLy = yL - liftH;
    const tRx = xR - 0.16 * liftH, tRy = yR - liftH;
    const midX = (tLx + tRx) * 0.5, midY = (tLy + tRy) * 0.5 + 1.6;
    // Slender vermilion poles on each side + catenary string
    out.push('<path d="M' + f1(xL) + "," + f1(yL) + "L" + f1(tLx) + "," + f1(tLy) + "M" + f1(xR) + "," + f1(yR) + "L" + f1(tRx) + "," + f1(tRy) + '" stroke="' + M.ink + '" stroke-width="1.3" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(xL) + "," + f1(yL) + "L" + f1(tLx) + "," + f1(tLy) + "M" + f1(xR) + "," + f1(yR) + "L" + f1(tRx) + "," + f1(tRy) + '" stroke="' + M.red + '" stroke-width="0.65" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(tLx) + "," + f1(tLy) + "Q" + f1(midX) + "," + f1(midY) + " " + f1(tRx) + "," + f1(tRy) + '" fill="none" stroke="' + M.ink + '" stroke-opacity="0.75" stroke-width="0.65"/>');
    // Glowing red lanterns along the garland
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

  // Layer 4: Neighborhood Paifang entrance archways (牌坊)
  for (const gate of neighGates) {
    out.push(stripSvg(makePaifangGateSvg(gate, { w: 1024, h: 1024, ox: 0, oy: 0 })));
  }

  out.push("</svg>");
  return {
    svg: out.join(""),
    counts: { medallions: medallions.length, garlands: garlands.length, lamps: lampPairs.length, neighGates: neighGates.length },
  };
}
