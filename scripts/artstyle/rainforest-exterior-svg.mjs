#!/usr/bin/env node
// scripts/artstyle/rainforest-exterior-svg.mjs
// Rainforest / Timber Solarpunk exterior skin calibrated to D:\github\imageschedule2\rainforest_ref*.jpg:
// honey-cedar & teak mass-timber gridded facades, sky-blue glass, hanging emerald vines, lush living
// green rooftop gardens with tropical trees, deep-blue photovoltaic solar panel arrays, and elevated
// honey-timber truss skybridges spanning CBD streets.
import { drawSportingGrandstandSvg, drawRetailSkylightsSvg } from "../lib/building_use.mjs";

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const R = {
  ink: "#262015",
  honey: "#fac38b", cedar: "#ecaf74", oak: "#c88a5c", teak: "#b87954",
  walnut: "#9a623e", bark: "#785138", timberDark: "#5a3b28", sand: "#c09671",
  glassSky: "#6ea8c2", glassMid: "#4d85a3", glassDeep: "#2c5875", glassPale: "#effbfe",
  solarBlue: "#2b5278", solarLit: "#3d72a0",
  leafLime: "#9fb34e", leafBright: "#7c9744", leafMid: "#759646",
  leafGreen: "#537639", leafDark: "#4d6736", leafDeep: "#37552a",
};

function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function rgbToHex(r, g, b) { return "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join(""); }
function shade(hex, f) { const [r, g, b] = hexToRgb(hex); return rgbToHex(r * f, g * f, b * f); }
function mix(a, b, t) { const A = hexToRgb(a), B = hexToRgb(b); return rgbToHex(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t); }
const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pick = (arr, rnd) => arr[Math.floor(rnd() * arr.length)];
const polyD = (pts) => "M" + pts.map(p => f1(p.x) + "," + f1(p.y)).join("L") + "Z";
const ringsD = (rings) => rings.map(r => polyD(r)).join("");
const addPoly = (map, col, pts) => { map.set(col, (map.get(col) || "") + polyD(pts)); };
const mapPaths = (map, extra = "") => { let s = ""; for (const [col, d] of map) s += '<path d="' + d + '" fill="' + col + '"' + extra + "/>"; return s; };
const SUN = { x: 0.548, y: 0.836 };

function pointInRings(rings, x, y) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
      if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
    }
  }
  return inside;
}

const TIMBER_WALLS = [R.honey, R.cedar, R.oak, R.teak, R.sand, mix(R.honey, R.cedar, 0.5)];
const GLASS_SKY = [R.glassSky, R.glassMid, R.glassDeep, mix(R.glassSky, R.glassPale, 0.35)];
const LEAF_SET = [R.leafLime, R.leafBright, R.leafMid, R.leafGreen, R.leafDark];

export function makeExteriorSvg(seed, spec) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const { w: W, h: H, ox, oy, rdx, rdy, hpx, hMeters } = spec;
  const rings = spec.rings.map(r => r.map(p => ({ x: p.x - ox, y: p.y - oy })));
  const vx = -rdx, vy = -rdy, vl = Math.hypot(vx, vy) || 1;

  const outer = rings[0];
  let cx = 0, cy = 0;
  for (const p of outer) { cx += p.x; cy += p.y; }
  cx /= outer.length; cy /= outer.length;
  let rx0 = 1e9, rx1 = -1e9, ry0 = 1e9, ry1 = -1e9;
  const roofRings = rings.map(r => r.map(p => ({ x: p.x + rdx, y: p.y + rdy })));
  for (const r of roofRings) for (const p of r) { if (p.x < rx0) rx0 = p.x; if (p.x > rx1) rx1 = p.x; if (p.y < ry0) ry0 = p.y; if (p.y > ry1) ry1 = p.y; }
  const rw = Math.max(0, rx1 - rx0), rh = Math.max(0, ry1 - ry0), areaPx = rw * rh;

  const use = spec.use || "residential";
  const theme = spec.theme || null;
  const base = use === "sporting" ? pick([R.sand, R.honey, R.cedar], rnd)
    : theme?.walls ? pick(theme.walls, rnd) : pick(TIMBER_WALLS, rnd);
  const roofPalette = theme?.roofs || LEAF_SET;
  const rStyle = theme?.roofStyle || "";
  const wallFill = new Map(), corniceFill = new Map(), winFill = new Map(), vineFill = new Map(), baseFill = new Map();
  const wallQuads = [], lines = [], roofOut = [];

  for (const ring of rings) {
    let a2 = 0;
    for (let i = 0; i < ring.length; i++) { const pa = ring[i], pb = ring[(i + 1) % ring.length]; a2 += pa.x * pb.y - pb.x * pa.y; }
    const ori = a2 > 0 ? 1 : -1;
    for (let i = 0; i < ring.length; i++) {
      const pa = ring[i], pb = ring[(i + 1) % ring.length];
      const ex = pb.x - pa.x, ey = pb.y - pa.y, el = Math.hypot(ex, ey);
      if (el < 0.6) continue;
      const nx = ori > 0 ? ey / el : -ey / el, ny = ori > 0 ? -ex / el : ex / el;
      if ((nx * vx + ny * vy) / vl <= 0.03) continue;
      const lit = clamp(0.34 + 0.66 * (nx * SUN.x + ny * SUN.y), 0, 1);
      const wallCol = mix(shade(base, 0.78), mix(base, R.honey, 0.30), lit);
      const quad = [pa, pb, { x: pb.x + rdx, y: pb.y + rdy }, { x: pa.x + rdx, y: pa.y + rdy }];
      wallQuads.push(quad);
      addPoly(wallFill, wallCol, quad);

      const ux = ex / el, uy = ey / el;
      const wpt = (sPx, eFrac) => ({ x: pa.x + ux * sPx + rdx * eFrac, y: pa.y + uy * sPx + rdy * eFrac });
      const eQuad = (s0, s1, e0, e1) => [wpt(s0, e0), wpt(s1, e0), wpt(s1, e1), wpt(s0, e1)];

      const nFloors = clamp(Math.round(hpx / 4.4), 1, 16);
      const cbPx = clamp(Math.round(hpx * 0.09), 1, 3);
      const cbFrac = Math.min(0.30, cbPx / hpx);
      const rowSpan = (1 - cbFrac) / nFloors;
      const fpx = hpx * rowSpan;

      addPoly(corniceFill, mix(base, R.honey, 0.35), eQuad(0, el, 1 - cbFrac, 1));
      addPoly(baseFill, R.timberDark, eQuad(0, el, 0, Math.max(1 / hpx, 0.025)));

      if (use === "sporting") {
        const nTiers = clamp(Math.round(hpx / 5.5), 1, 5);
        for (let r = 0; r < nTiers; r++) {
          const e0 = 0.14 + (r / nTiers) * 0.72, e1 = e0 + 0.08;
          addPoly(winFill, R.timberDark, eQuad(0.8, Math.max(1.2, el - 0.8), e0, e1));
        }
      } else if (el >= 4) {
        const wwPx = clamp(Math.round(fpx * (use === "commercial" ? 1.2 : 1.05)), 2, 5);
        const gapPx = Math.max(1, Math.round(wwPx * (use === "commercial" ? 0.25 : 0.35)));
        const step = wwPx + gapPx;
        const nCols = Math.max(1, Math.floor((el - gapPx) / step));
        const ww = Math.min(wwPx, Math.max(1.5, el - 1.5));
        const pad = Math.max(0.5, (el - (nCols * step - gapPx)) / 2);

        for (let r = 0; r < nFloors; r++) {
          const eTop = 1 - cbFrac - r * rowSpan;
          const wh = rowSpan * 0.64, e1 = eTop - rowSpan * 0.18, e0 = e1 - wh;
          if (use === "retail" && r === nFloors - 1) {
            addPoly(corniceFill, pick([R.leafGreen, R.oak, R.leafMid], rnd), eQuad(0.5, Math.max(1, el - 0.5), e1, Math.min(1, e1 + rowSpan * 0.24)));
          }
          for (let c = 0; c < nCols; c++) {
            const s = pad + c * step;
            addPoly(winFill, pick(GLASS_SKY, rnd), eQuad(s, s + ww, e0, e1));
            // Planted green balcony box / hanging vine accent
            if (rnd() < (use === "residential" ? 0.52 : 0.32)) {
              const vh = rowSpan * (rnd() < 0.3 ? 0.45 : 0.22);
              addPoly(vineFill, pick(LEAF_SET, rnd), eQuad(s - 0.3, s + ww + 0.3, Math.max(0.01, e0 - vh * 0.5), e0 + vh * 0.5));
            }
          }
        }
      }
      lines.push("M" + f1(pa.x + rdx) + "," + f1(pa.y + rdy) + "L" + f1(pb.x + rdx) + "," + f1(pb.y + rdy));
    }
  }

  // ---- Roof by building use: sporting = open-air stadium, retail = conservatory skylights, commercial = solar deck, residential = green garden ----
  const rcX = cx + rdx, rcY = cy + rdy;
  const insetRings = roofRings.map(r => r.map(p => ({ x: rcX + (p.x - rcX) * 0.82, y: rcY + (p.y - rcY) * 0.82 })));
  const roofD = ringsD(roofRings), innerD = ringsD(insetRings);
  const minDim = Math.min(rw, rh);
  if (use === "sporting") {
    drawSportingGrandstandSvg(roofOut, roofRings, rcX, rcY, rw, rh, hpx, "rainforest", rnd);
  } else {
  // Warm honey-timber parapet outer frame
  roofOut.push('<path d="' + roofD + '" fill="' + mix(base, R.honey, 0.3) + '" fill-rule="evenodd" stroke="' + R.ink + '" stroke-width="0.95"/>');
  // Lush living green garden bed inside
  const bedCol = pick(roofPalette, rnd);
  roofOut.push('<path d="' + innerD + '" fill="' + bedCol + '" fill-rule="evenodd" stroke="' + R.leafDeep + '" stroke-width="0.8"/>');
  if (use === "retail") {
    drawRetailSkylightsSvg(roofOut, rcX, rcY, rw, rh, R.glassPale, R.glassSky, R.ink);
  } else if (rStyle === "terrace" && minDim >= 8) {
    const midR = roofRings.map(r => r.map(p => ({ x: rcX + (p.x - rcX) * 0.56, y: rcY + (p.y - rcY) * 0.56 - 1.5 })));
    roofOut.push('<path d="' + ringsD(midR) + '" fill="' + mix(bedCol, R.leafLime, 0.28) + '" fill-rule="evenodd" stroke="' + R.honey + '" stroke-width="0.7"/>');
  } else if ((use === "residential" || rStyle === "pitched") && minDim >= 6) {
    const horiz = rw >= rh;
    const hl = (horiz ? rw : rh) * 0.34;
    roofOut.push('<path d="M' + f1(rcX - (horiz ? hl : 0)) + "," + f1(rcY - (horiz ? 0 : hl)) + "L" + f1(rcX + (horiz ? hl : 0)) + "," + f1(rcY + (horiz ? 0 : hl)) + '" stroke="' + R.honey + '" stroke-width="1.3" stroke-linecap="round"/>');
  }

  // Reserve solar arrays mainly for commercial & solar districts; residential gets lush overhanging jungle canopies
  const solarProb = use === "commercial" ? 0.80 : use === "retail" ? 0.0 : rStyle === "solar" ? 0.72 : 0.14;
  const hasSolar = minDim >= 9 && areaPx >= 130 && rnd() < solarProb;
  if (hasSolar) {
    // Deep-blue solar panel array with crisp pale grid lines (like rainforest_ref.jpg!)
    const sw2 = clamp(rw * 0.44, 4, 16), sh2 = clamp(rh * 0.40, 3.5, 13);
    const sx = rcX - sw2 / 2, sy = rcY - sh2 / 2;
    roofOut.push('<rect x="' + f1(sx) + '" y="' + f1(sy) + '" width="' + f1(sw2) + '" height="' + f1(sh2) + '" fill="' + R.solarBlue + '" stroke="' + R.glassPale + '" stroke-width="0.65"/>');
    roofOut.push('<path d="M' + f1(sx + sw2 / 2) + "," + f1(sy) + "L" + f1(sx + sw2 / 2) + "," + f1(sy + sh2) + "M" + f1(sx) + "," + f1(sy + sh2 / 2) + "L" + f1(sx + sw2) + "," + f1(sy + sh2 / 2) + '" stroke="' + R.glassPale + '" stroke-opacity="0.7" stroke-width="0.45"/>');
  }

  // Clustered rounded tropical rooftop trees & overflowing foliage canopies
  const nTrees = use === "retail" ? 1 : clamp(Math.floor(areaPx / 85) + 2, 2, 9);
  for (let k = 0; k < nTrees; k++) {
    for (let t = 0; t < 5; t++) {
      const tx = rx0 + rw * 0.12 + rnd() * rw * 0.76;
      const ty = ry0 + rh * 0.12 + rnd() * rh * 0.76;
      if (!pointInRings(insetRings, tx, ty)) continue;
      if (hasSolar && Math.abs(tx - rcX) < rw * 0.22 && Math.abs(ty - rcY) < rh * 0.22) continue;
      const tr = clamp(minDim * (0.14 + rnd() * 0.10), 1.9, 5.2);
      roofOut.push('<circle cx="' + f1(tx) + '" cy="' + f1(ty) + '" r="' + f1(tr) + '" fill="' + pick(LEAF_SET, rnd) + '" stroke="' + R.ink + '" stroke-opacity="0.45" stroke-width="0.45"/>');
      roofOut.push('<circle cx="' + f1(tx - tr * 0.25) + '" cy="' + f1(ty - tr * 0.25) + '" r="' + f1(tr * 0.44) + '" fill="' + R.leafLime + '"/>');
      break;
    }
  }

  // Tall timber towers get an elevated terraced sky-garden pergola
  if (hMeters >= 65 && areaPx >= 110) {
    const fac = 0.56;
    const pent = rings.map(r => r.map(p => ({ x: cx + (p.x - cx) * fac + rdx, y: cy + (p.y - cy) * fac + rdy - 3.5 })));
    roofOut.push('<path d="' + ringsD(pent) + '" fill="' + R.honey + '" fill-rule="evenodd" stroke="' + R.ink + '" stroke-width="0.8"/>');
    roofOut.push('<circle cx="' + f1(rcX) + '" cy="' + f1(rcY - 4) + '" r="' + f1(clamp(minDim * 0.18, 2.5, 6.5)) + '" fill="' + R.leafGreen + '" stroke="' + R.ink + '" stroke-width="0.6"/>');
  }
  }

  const underCol = shade(mix(R.leafDeep, base, 0.45), 0.75);
  const under = [
    '<path d="' + ringsD(rings) + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.3" stroke-linejoin="round"/>',
    '<path d="' + wallQuads.map(polyD).join("") + '" fill="' + underCol + '" stroke="' + underCol + '" stroke-width="1.3" stroke-linejoin="round"/>',
    '<path d="' + roofD + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.3" stroke-linejoin="round"/>',
  ];
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
    under.join("") + mapPaths(wallFill) + mapPaths(winFill) + mapPaths(vineFill) +
    mapPaths(corniceFill) + mapPaths(baseFill, ' fill-opacity="0.72"') +
    '<path d="' + lines.join("") + '" fill="none" stroke="' + R.honey + '" stroke-opacity="0.55" stroke-width="0.7"/>' +
    roofOut.join("") + "</svg>"
  );
}

export function makeSlabRoofSvg(seed, slab, crop) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const { w: W, h: H, ox, oy } = crop;
  const ring = slab.ring.map(p => ({ x: p.x - ox, y: p.y - oy }));
  const rcX = slab.cx - ox, rcY = slab.cy - oy;
  const inset = ring.map(p => ({ x: rcX + (p.x - rcX) * 0.82, y: rcY + (p.y - rcY) * 0.82 }));
  const rTree = clamp(Math.min(slab.lenU, slab.lenV) * 0.22, 2.5, 6);
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
    '<path d="' + polyD(ring) + '" fill="' + R.cedar + '" stroke="' + R.ink + '" stroke-width="1.1"/>' +
    '<path d="' + polyD(inset) + '" fill="' + R.leafBright + '" stroke="' + R.leafDeep + '" stroke-width="0.8"/>' +
    '<circle cx="' + f1(rcX) + '" cy="' + f1(rcY) + '" r="' + f1(rTree) + '" fill="' + pick(LEAF_SET, rnd) + '" stroke="' + R.ink + '" stroke-width="0.55"/>' +
    "</svg>"
  );
}

// Elevated Honey-Timber Truss Skybridge spanning CBD roads (signature rainforest_ref_master.jpg motif)
export function makeCbdGateSvg(gate, crop) {
  const { w: W, h: H, ox, oy } = crop;
  const cx = gate.x - ox, cy = gate.y - oy;
  const { px, py, spanPx, hpx } = gate;
  const lift = (pt, h) => ({ x: pt.x - 0.16 * h, y: pt.y - h });
  const along = (t) => ({ x: cx + px * (t * spanPx * 0.5), y: cy + py * (t * spanPx * 0.5) });
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">'];
  for (const t of [-0.95, 0.95]) {
    const b = along(t), top = lift(b, hpx * 0.88);
    out.push('<path d="M' + f1(b.x) + "," + f1(b.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + R.ink + '" stroke-width="3.6" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(b.x) + "," + f1(b.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + R.oak + '" stroke-width="2.1" stroke-linecap="round"/>');
  }
  const a = lift(along(-1.02), hpx * 0.64), b = lift(along(1.02), hpx * 0.64);
  const c = lift(along(1.02), hpx * 0.92), d = lift(along(-1.02), hpx * 0.92);
  out.push('<polygon points="' + [a, b, c, d].map(p => f1(p.x) + "," + f1(p.y)).join(" ") + '" fill="' + R.honey + '" stroke="' + R.ink + '" stroke-width="0.85"/>');
  // Green planted skybridge edge & hanging vines
  for (const t of [-0.65, -0.22, 0.22, 0.65]) {
    const vp = lift(along(t), hpx * 0.66);
    out.push('<circle cx="' + f1(vp.x) + '" cy="' + f1(vp.y) + '" r="2.0" fill="' + R.leafGreen + '" stroke="' + R.ink + '" stroke-width="0.45"/>');
  }
  out.push("</svg>");
  return out.join("");
}
