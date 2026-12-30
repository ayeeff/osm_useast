#!/usr/bin/env node
// iso-exterior-svg.mjs
// Per-building exterior SVG skin in the original isometric.nyc look (modal/generations_v04 palette):
// walls get brick/stone/grey/glass facades with floor-aligned window grids, sills, cornices and
// storefronts; roofs get parapet-inset muted roof fields, gravel speckle, flat vents and the same
// penthouse setback / spire GEOMETRY the whitebox-topdown build draws for tall towers. The footprint,
// extrusion height, roof shift and visible-edge rule are NOT changed: only the surfaces are re-skinned.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drawSportingGrandstandSvg, drawRetailSkylightsSvg } from "../lib/building_use.mjs";

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// palette tones from inpainting_style/palette.json (generations_v04, k-means K=20)
const B = {
  water: "#4a6372", waterBlue: "#4980b4",
  asphalt: "#4f4f52",
  light: "#dcd6d1", tan: "#c2b8ad", sand: "#ac9f93", wood: "#9e816c",
  slate: "#353e43", dark: "#282729", black: "#161713",
  brick: "#905c4f", brickDark: "#654f44", umber: "#4c413d", umber2: "#3c3330",
  grey1: "#8f8a85", grey2: "#7a7777", grey3: "#645c5d", taupe: "#776b63",
  green1: "#5c8045", green2: "#39692a", ink: "#161713",
  // added from the Manhattan aerial reference photo (inpainting_style/ref_manhattan_aerial.jpg, k-means K=28)
  navy: "#081647", navy2: "#080626", cobalt: "#142f61", steel: "#314e76", steel2: "#3d6791",
  indigo: "#262545", indigo2: "#393d5c", slateBlue: "#545771", slateBlue2: "#686f89",
  blueGrey: "#84889d", blueGrey2: "#a0a4b6", blueGrey3: "#bfc0c9",
  mauve: "#736064", mauve2: "#83777e", plum: "#5c4953", plum2: "#48333e", plumDark: "#351724",
  limestone: "#bfada6", limestone2: "#e1d7d5", cream: "#ddc1af", cream2: "#f3f0ef",
  buff: "#c59c84", rose: "#a1867d", rose2: "#a69796", rose3: "#917066",
  brown: "#664a2b", rust: "#8e5246", terracotta: "#c07656",
};
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function rgbToHex(r, g, b) { return "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join(""); }
function shade(hex, f) { const [r, g, b] = hexToRgb(hex); return rgbToHex(r * f, g * f, b * f); }
function mix(a, b, t) { const A = hexToRgb(a), C = hexToRgb(b); return rgbToHex(A[0] + (C[0] - A[0]) * t, A[1] + (C[1] - A[1]) * t, A[2] + (C[2] - A[2]) * t); }
const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pick = (arr, rnd) => arr[Math.floor(rnd() * arr.length)];

const WALL_SETS = {
  brick: [B.brick, mix(B.brick, B.brickDark, 0.45), mix(B.brick, B.sand, 0.30), mix(B.brick, B.umber, 0.45), B.brickDark, mix(B.brick, B.brickDark, 0.75),
    B.terracotta, B.rust, B.buff, B.rose3, mix(B.rust, B.brown, 0.35), mix(B.terracotta, B.rust, 0.45)],
  stone: [B.sand, B.tan, B.wood, mix(B.sand, B.wood, 0.5), mix(B.tan, B.sand, 0.55), mix(B.light, B.tan, 0.5),
    B.limestone, B.limestone2, B.cream, B.cream2, B.buff, B.rose, B.rose2],
  grey: [B.grey1, B.grey2, B.grey3, B.taupe, mix(B.grey1, B.tan, 0.45), mix(B.grey2, B.grey1, 0.5),
    B.mauve, B.mauve2, B.blueGrey2, B.blueGrey3, B.rose2, B.limestone],
  dark: [B.slate, B.water, B.asphalt, mix(B.slate, B.water, 0.55), mix(B.slate, B.black, 0.35),
    B.navy, B.navy2, B.cobalt, B.steel, B.steel2, B.indigo, B.indigo2, B.slateBlue],
};
const ROOF_SETS = {
  brick: [B.grey1, mix(B.grey1, B.tan, 0.45), mix(B.grey1, B.light, 0.35), B.grey2, B.tan, B.sand, B.taupe, B.slate, B.grey3,
    B.mauve, B.cream, B.limestone, B.rust, B.brown, B.plum],
  stone: [B.grey1, mix(B.grey1, B.light, 0.4), B.tan, B.grey2, B.sand, B.slate, B.taupe,
    B.limestone, B.cream, B.rose2, B.mauve, B.blueGrey2, B.buff, B.limestone2],
  grey: [B.grey2, B.grey1, mix(B.grey1, B.light, 0.3), B.grey3, B.asphalt, B.slate, B.taupe,
    B.mauve, B.mauve2, B.blueGrey, B.blueGrey2, B.limestone2, B.plum, B.cream],
  dark: [B.slate, B.dark, B.asphalt, mix(B.slate, B.water, 0.4), B.grey3, B.indigo2, B.slateBlue, B.steel, B.plum2, B.navy, B.cobalt],
};
const GLASS_DARK = [B.black, B.dark, B.slate, mix(B.dark, B.slate, 0.5), B.navy, B.navy2, B.indigo, B.indigo2, B.cobalt, B.plumDark];
const GLASS_LIGHT = [mix(B.water, B.waterBlue, 0.35), B.water, mix(B.slate, B.water, 0.4), mix(B.water, B.light, 0.18),
  B.steel, B.steel2, B.slateBlue, B.slateBlue2, B.blueGrey, B.blueGrey2, B.blueGrey3];
const AWNING = [B.brick, B.water, B.umber, B.wood, B.green2, mix(B.brick, B.brickDark, 0.5), B.terracotta, B.cobalt, B.rust];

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

const polyD = (pts) => "M" + pts.map(p => f1(p.x) + "," + f1(p.y)).join("L") + "Z";
const ringsD = (rings) => rings.map(r => polyD(r)).join("");
const addPoly = (map, col, pts) => { map.set(col, (map.get(col) || "") + polyD(pts)); };
const mapPaths = (map, extra = "") => { let s = ""; for (const [col, d] of map) s += '<path d="' + d + '" fill="' + col + '"' + extra + "/>"; return s; };

// Whitebox-topdown v2 structure constants (must match osm_eu/scripts/build_whitebox_pmtiles.mjs)
const SUN = { x: 0.548, y: 0.836 };

// Isometric pitched roof palette for non-skyscraper buildings (slate-blue, terracotta-red, brown, moss-green, charcoal)
const PITCHED_ROOFS = [
  "#2f4c63", "#3b5c75", "#263e52", "#35556e",
  "#a1443a", "#b55346", "#85352d",
  "#7d563c", "#664530",
  "#4e6e3a", "#3d454c",
];

function simplifyRoofRing(ring, minEdge = 1.6) {
  if (ring.length <= 4) return ring;
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const prev = out.length ? out[out.length - 1] : null;
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < minEdge) continue;
    out.push(p);
  }
  if (out.length > 2 && Math.hypot(out[0].x - out[out.length - 1].x, out[0].y - out[out.length - 1].y) < minEdge) out.pop();
  return out.length >= 3 ? out : ring;
}

// Isometric hipped / gabled pitched roof for non-skyscraper buildings (hMeters < 28m):
// PCA-aligned ridge along the building's major axis, crisp shaded slopes, shingle seam lines,
// pale ridge cap, and optional brick chimney & sunlit dormer window.
function drawIsoPitchedRoof(out, ring, rcX, rcY, roofCol, rnd) {
  const pts = simplifyRoofRing(ring, 1.6);
  const n = pts.length;
  if (n < 3) return;

  // PCA principal axis for rotated street-grid alignment
  let cxx = 0, cxy = 0, cyy = 0;
  for (const p of pts) { const dx = p.x - rcX, dy = p.y - rcY; cxx += dx * dx; cxy += dx * dy; cyy += dy * dy; }
  const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const ux = Math.cos(ang), uy = Math.sin(ang);
  const vx = -uy, vy = ux;
  let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
  for (const p of pts) {
    const dx = p.x - rcX, dy = p.y - rcY;
    const u = dx * ux + dy * uy, v = dx * vx + dy * vy;
    if (u < u0) u0 = u; if (u > u1) u1 = u;
    if (v < v0) v0 = v; if (v > v1) v1 = v;
  }
  const lenU = Math.max(1, u1 - u0), lenV = Math.max(1, v1 - v0);
  const majorU = lenU >= lenV;
  const majLen = majorU ? lenU : lenV, minLen = majorU ? lenV : lenU;
  const axX = majorU ? ux : vx, axY = majorU ? uy : vy;
  const apexH = clamp(minLen * 0.30, 2.6, 9.5);
  const useRidge = majLen / minLen >= 1.25 && minLen >= 5;

  // Slight eave overhang (1.04x) + subtle under-eave drop shadow
  const eaves = pts.map(p => ({ x: rcX + (p.x - rcX) * 1.04, y: rcY + (p.y - rcY) * 1.04 }));
  const drop = eaves.map(p => ({ x: p.x + 0.6, y: p.y + 1.4 }));
  out.push('<path d="' + polyD(drop) + '" fill="' + B.ink + '" fill-opacity="0.28"/>');

  // Ridge endpoints (aligned along principal axis) or central pyramid apex
  let rA, rB;
  if (useRidge) {
    const halfSpan = Math.max(1.8, (majLen - minLen * 0.55) * 0.5);
    rA = { x: rcX - axX * halfSpan, y: rcY - axY * halfSpan - apexH };
    rB = { x: rcX + axX * halfSpan, y: rcY + axY * halfSpan - apexH };
  } else {
    rA = { x: rcX, y: rcY - apexH };
    rB = rA;
  }
  const nearestRidge = (p) => {
    if (!useRidge) return rA;
    return Math.hypot(p.x - rA.x, p.y - rA.y) <= Math.hypot(p.x - rB.x, p.y - rB.y) ? rA : rB;
  };

  let a2 = 0;
  for (let i = 0; i < n; i++) { const pa = eaves[i], pb = eaves[(i + 1) % n]; a2 += pa.x * pb.y - pb.x * pa.y; }
  const ori = a2 > 0 ? 1 : -1;

  const facets = [];
  for (let i = 0; i < n; i++) {
    const a = eaves[i], b = eaves[(i + 1) % n];
    const ta = nearestRidge(a), tb = nearestRidge(b);
    const ex = b.x - a.x, ey = b.y - a.y, el = Math.hypot(ex, ey) || 1;
    const nx = ori > 0 ? ey / el : -ey / el;
    const ny = ori > 0 ? -ex / el : ex / el;
    const lit = clamp(0.28 + 0.72 * (nx * SUN.x + ny * SUN.y), 0, 1);
    const col = mix(shade(roofCol, 0.66), mix(roofCol, B.light, 0.24), lit);
    const ym = (a.y + b.y + ta.y + tb.y) * 0.25;
    facets.push({ a, b, ta, tb, col, ym, el, lit });
  }
  facets.sort((u, v) => u.ym - v.ym);

  const seamPaths = [];
  let bestFrontFacet = null;
  for (const fc of facets) {
    const { a, b, ta, tb, col, el, lit } = fc;
    const ptsF = ta === tb ? [a, b, ta] : [a, b, tb, ta];
    out.push('<path d="' + polyD(ptsF) + '" fill="' + col + '" stroke="' + B.ink + '" stroke-opacity="0.45" stroke-width="0.55" stroke-linejoin="round"/>');
    if (ta !== tb && (!bestFrontFacet || fc.ym > bestFrontFacet.ym)) bestFrontFacet = fc;
    // Standing-seam / shingle lines running from eave to ridge
    const nSeams = clamp(Math.floor(el / 3.8), 0, 6);
    for (let s = 1; s <= nSeams; s++) {
      const t = s / (nSeams + 1);
      const sx0 = a.x + (b.x - a.x) * t, sy0 = a.y + (b.y - a.y) * t;
      const sx1 = ta.x + (tb.x - ta.x) * t, sy1 = ta.y + (tb.y - ta.y) * t;
      seamPaths.push("M" + f1(sx0) + "," + f1(sy0) + "L" + f1(sx1) + "," + f1(sy1));
    }
  }
  if (seamPaths.length) {
    out.push('<path d="' + seamPaths.join("") + '" fill="none" stroke="' + B.ink + '" stroke-opacity="0.20" stroke-width="0.45"/>');
  }

  // Pale ridge cap
  if (useRidge) {
    out.push('<path d="M' + f1(rA.x) + "," + f1(rA.y) + "L" + f1(rB.x) + "," + f1(rB.y) + '" stroke="' + B.ink + '" stroke-width="1.5" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(rA.x) + "," + f1(rA.y) + "L" + f1(rB.x) + "," + f1(rB.y) + '" stroke="' + mix(roofCol, B.light, 0.50) + '" stroke-width="0.8" stroke-linecap="round"/>');
  } else {
    out.push('<circle cx="' + f1(rA.x) + '" cy="' + f1(rA.y) + '" r="0.9" fill="' + mix(roofCol, B.light, 0.55) + '" stroke="' + B.ink + '" stroke-width="0.4"/>');
  }

  // Optional small dormer window on the front-most slope (like the reference houses)
  if (bestFrontFacet && minLen >= 10 && rnd() < 0.38) {
    const { a, b, ta, tb } = bestFrontFacet;
    const dx = ((a.x + b.x) * 0.5 + (ta.x + tb.x) * 0.5) * 0.5;
    const dy = ((a.y + b.y) * 0.5 + (ta.y + tb.y) * 0.5) * 0.5;
    const dw = clamp(minLen * 0.22, 2.2, 4.4), dh = clamp(dw * 0.75, 1.8, 3.4);
    out.push('<rect x="' + f1(dx - dw / 2) + '" y="' + f1(dy - dh / 2) + '" width="' + f1(dw) + '" height="' + f1(dh) + '" fill="' + B.cream2 + '" stroke="' + B.ink + '" stroke-width="0.45"/>');
    out.push('<rect x="' + f1(dx - dw * 0.3) + '" y="' + f1(dy - dh * 0.25) + '" width="' + f1(dw * 0.6) + '" height="' + f1(dh * 0.55) + '" fill="' + B.slate + '"/>');
    out.push('<path d="M' + f1(dx - dw * 0.65) + "," + f1(dy - dh * 0.45) + "L" + f1(dx) + "," + f1(dy - dh * 0.95) + "L" + f1(dx + dw * 0.65) + "," + f1(dy - dh * 0.45) + 'Z" fill="' + shade(roofCol, 0.85) + '" stroke="' + B.ink + '" stroke-width="0.4"/>');
  }

  // Optional small brick/stone chimney near the ridge
  if (minLen >= 7 && rnd() < 0.52) {
    const t = 0.28 + rnd() * 0.44;
    const chX = rA.x + (rB.x - rA.x) * t;
    const chY = rA.y + (rB.y - rA.y) * t;
    const cw = clamp(minLen * 0.14, 1.8, 3.2), ch = cw * 1.15;
    const chCol = rnd() < 0.6 ? B.brick : B.grey2;
    out.push('<rect x="' + f1(chX - cw / 2) + '" y="' + f1(chY - ch) + '" width="' + f1(cw) + '" height="' + f1(ch) + '" fill="' + chCol + '" stroke="' + B.ink + '" stroke-width="0.45"/>');
    out.push('<rect x="' + f1(chX - cw * 0.6) + '" y="' + f1(chY - ch - 0.7) + '" width="' + f1(cw * 1.2) + '" height="0.9" fill="' + B.dark + '"/>');
  }
}

export function makeExteriorSvg(seed, spec) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const W = spec.w, H = spec.h, ox = spec.ox, oy = spec.oy;
  const rings = spec.rings.map(r => r.map(p => ({ x: p.x - ox, y: p.y - oy })));
  const rdx = spec.rdx, rdy = spec.rdy, hpx = spec.hpx, hMeters = spec.hMeters;
  const vx = -rdx, vy = -rdy, vl = Math.hypot(vx, vy) || 1;

  // centroid (outer ring) + bboxes in local crop coords
  const outer = rings[0];
  let cx = 0, cy = 0;
  for (const p of outer) { cx += p.x; cy += p.y; }
  cx /= outer.length; cy /= outer.length;
  let rx0 = 1e9, rx1 = -1e9, ry0 = 1e9, ry1 = -1e9;
  const roofRings = rings.map(r => r.map(p => ({ x: p.x + rdx, y: p.y + rdy })));
  for (const r of roofRings) for (const p of r) { if (p.x < rx0) rx0 = p.x; if (p.x > rx1) rx1 = p.x; if (p.y < ry0) ry0 = p.y; if (p.y > ry1) ry1 = p.y; }
  const rw = Math.max(0, rx1 - rx0), rh = Math.max(0, ry1 - ry0), areaPx = rw * rh;

  // material class + building use archetype ("sporting" | "retail" | "commercial" | "residential")
  const use = spec.use || "residential";
  const r0 = rnd();
  let cls;
  if (use === "sporting") cls = "stone";
  else if (use === "commercial") cls = (hpx >= 16 && r0 < 0.52) ? "dark" : r0 < 0.78 ? "grey" : "stone";
  else if (use === "retail") cls = r0 < 0.45 ? "brick" : "stone";
  else if (hpx >= 22 && r0 < 0.32) cls = "dark";
  else if (r0 < 0.60) cls = "brick";
  else if (r0 < 0.82) cls = "stone";
  else cls = "grey";
  const theme = spec.theme || null;
  const masonry = cls !== "dark";
  const base = use === "sporting" ? pick([B.limestone2, B.light, B.cream2], rnd)
    : (theme?.walls && rnd() < 0.85) ? pick(theme.walls, rnd) : pick(WALL_SETS[cls], rnd);
  const roofCol = (theme?.roofs && rnd() < 0.85) ? pick(theme.roofs, rnd) : pick(ROOF_SETS[cls], rnd);

  const wallFill = new Map(), corniceFill = new Map(), winFill = new Map(), sillFill = new Map(), baseFill = new Map();
  const wallQuads = [], lines = [];
  const roofOut = [];

  for (const ring of rings) {
    let a2 = 0;
    for (let i = 0; i < ring.length; i++) { const pa = ring[i], pb = ring[(i + 1) % ring.length]; a2 += pa.x * pb.y - pb.x * pa.y; }
    const ori = a2 > 0 ? 1 : -1;
    for (let i = 0; i < ring.length; i++) {
      const pa = ring[i], pb = ring[(i + 1) % ring.length];
      const ex = pb.x - pa.x, ey = pb.y - pa.y, el = Math.hypot(ex, ey);
      if (el < 0.6) continue;
      const nx = ori > 0 ? ey / el : -ey / el;
      const ny = ori > 0 ? -ex / el : ex / el;
      if ((nx * vx + ny * vy) / vl <= 0.03) continue;
      const lit = clamp(0.30 + 0.70 * (nx * SUN.x + ny * SUN.y), 0, 1);
      const wallCol = masonry
        ? mix(shade(base, 0.72), mix(base, B.light, 0.16), lit)
        : mix(shade(base, 0.86), mix(base, B.light, 0.12), lit);
      const quad = [pa, pb, { x: pb.x + rdx, y: pb.y + rdy }, { x: pa.x + rdx, y: pa.y + rdy }];
      wallQuads.push(quad);
      addPoly(wallFill, wallCol, quad);

      const ux = ex / el, uy = ey / el;
      const wpt = (sPx, eFrac) => ({ x: pa.x + ux * sPx + rdx * eFrac, y: pa.y + uy * sPx + rdy * eFrac });
      const eQuad = (s0, s1, e0, e1) => [wpt(s0, e0), wpt(s1, e0), wpt(s1, e1), wpt(s0, e1)];

      // ---- facade layout ----
      const nFloors = clamp(Math.round(hpx / (masonry ? 4.4 : 4.8)), 1, 16);
      const rf = 1 / nFloors;
      const cbPx = masonry ? clamp(Math.round(hpx * 0.10), 1, 4) : Math.max(1, Math.round(hpx * 0.05));
      const cbFrac = Math.min(0.34, cbPx / hpx);
      const rowSpan = (1 - cbFrac) / nFloors;
      const fpx = hpx * rowSpan; // floor height in vertical px
      // cornice band across the top of the wall
      addPoly(corniceFill, masonry ? mix(base, B.light, 0.30) : shade(base, 0.72), eQuad(0, el, 1 - cbFrac, 1));
      // base contact strip
      addPoly(baseFill, shade(base, 0.52), eQuad(0, el, 0, Math.max(1 / hpx, 0.02)));

      if (use === "sporting") {
        // Stadium exterior concourse bands + vertical structural piers (no apartment windows)
        const nTiers = clamp(Math.round(hpx / 5.5), 1, 5);
        for (let r = 0; r < nTiers; r++) {
          const e0 = 0.14 + (r / nTiers) * 0.72, e1 = e0 + 0.08;
          addPoly(winFill, B.slate, eQuad(0.8, Math.max(1.2, el - 0.8), e0, e1));
        }
      } else if (el >= 4) {
        const wwPx = clamp(Math.round(fpx * (masonry ? 0.85 : 1.15)), 2, 6);
        const gapPx = masonry ? Math.max(1, Math.round(wwPx * 0.5)) : Math.max(1, Math.round(wwPx * 0.22));
        const step = wwPx + gapPx;
        let nCols = Math.floor((el - gapPx) / step);
        let ww = wwPx;
        if (nCols < 1) { nCols = 1; ww = clamp(Math.floor(el - 1.5), 2, wwPx); }
        const pad = Math.max(0.5, (el - (nCols * step - gapPx)) / 2);
        for (let r = 0; r < nFloors; r++) {
          const eTop = 1 - cbFrac - r * rowSpan;
          const isGroundRow = r === nFloors - 1;
          const hasShop = isGroundRow && (use === "retail" || (use !== "residential" && masonry && nFloors >= 2 && fpx >= 4.5));
          if (hasShop && fpx >= 3.2) {
            // storefront strip on the lowest floor (prominent awnings & fascia for retail)
            const pw = Math.max(ww, Math.round(fpx * 1.4));
            const pstep = pw + 1, pcols0 = Math.floor((el - 1) / pstep);
            const pcols = Math.max(1, pcols0);
            const ppad = Math.max(0.5, (el - (pcols * pstep - 1)) / 2);
            const pe0 = eTop - rowSpan * 0.86, pe1 = eTop - rowSpan * 0.14;
            for (let c = 0; c < pcols; c++) {
              const s = ppad + c * pstep;
              const g = rnd();
              const fill = g < 0.25 ? mix(B.black, B.slate, 0.4) : GLASS_DARK[Math.floor(rnd() * GLASS_DARK.length)];
              addPoly(winFill, fill, eQuad(s, s + pw, pe0, pe1));
              if (rnd() < (use === "retail" ? 0.90 : 0.35)) {
                const ah = clamp(1.4 / hpx, 0.03, 0.16) * rowSpan * 1.5;
                addPoly(corniceFill, pick(AWNING, rnd), eQuad(s, s + pw, pe1, pe1 + ah));
              }
            }
            continue;
          }
          const wh = rowSpan * (masonry ? 0.58 : 0.74);
          const e1 = eTop - rowSpan * 0.20;
          const e0 = e1 - wh;
          for (let c = 0; c < nCols; c++) {
            const s = pad + c * step;
            const g = rnd();
            let fill;
            if (masonry) {
              if (g < 0.05) fill = mix(B.light, B.tan, 0.35);
              else if (g < 0.10) fill = mix(B.waterBlue, B.light, 0.28);
              else fill = GLASS_DARK[Math.floor(rnd() * GLASS_DARK.length)];
            } else {
              if (g < 0.055) fill = mix(B.light, B.tan, 0.42);
              else fill = GLASS_LIGHT[Math.floor(rnd() * GLASS_LIGHT.length)];
            }
            addPoly(winFill, fill, eQuad(s, s + ww, e0, e1));
            if (masonry && fpx >= 4.2 && rnd() < 0.82) {
              const sh = clamp(1.0 / hpx, 0.006, 0.2);
              addPoly(sillFill, mix(base, B.light, 0.45), eQuad(s - 0.6, s + ww + 0.6, Math.max(0.002, e0 - sh), e0));
            }
          }
        }
      }
      // sunlit rim along the roof seam
      lines.push("M" + f1(pa.x + rdx) + "," + f1(pa.y + rdy) + "L" + f1(pb.x + rdx) + "," + f1(pb.y + rdy));
    }
  }

  // ---- roof plane ----
  const rcX = cx + rdx, rcY = cy + rdy;
  const insetRings = roofRings.map(r => r.map(p => ({ x: rcX + (p.x - rcX) * 0.87, y: rcY + (p.y - rcY) * 0.87 })));
  const minDim = Math.min(rw, rh);
  const rStyle = theme?.roofStyle || "";
  const isRes = use === "residential";
  const useMansard = isRes && rStyle === "mansard" && hMeters < 55 && minDim >= 7 && areaPx >= 48;
  const usePitched = isRes && !useMansard && rStyle !== "flat" && hMeters < (rStyle === "gable" ? 45 : 35) && minDim >= 5 && areaPx >= 28 && areaPx <= 2600;
  const green = use !== "sporting" && !usePitched && !useMansard && masonry && rw >= 10 && rh >= 10 && rnd() < 0.10;
  const roofD = ringsD(roofRings), innerD = ringsD(insetRings);

  if (use === "sporting") {
    // Open-air stadium grandstand / sporting ground bowl — NO solid house roof!
    drawSportingGrandstandSvg(roofOut, roofRings, rcX, rcY, rw, rh, hpx, "isometric", rnd);
  } else if (useMansard) {
    const manCol = theme?.roofs ? pick(theme.roofs, rnd) : roofCol;
    const capRings = roofRings.map(r => r.map(p => ({ x: rcX + (p.x - rcX) * 0.68, y: rcY + (p.y - rcY) * 0.68 - 2.0 })));
    roofOut.push('<path d="' + roofD + '" fill="' + shade(manCol, 0.78) + '" fill-rule="evenodd" stroke="' + B.ink + '" stroke-opacity="0.55" stroke-width="0.9" stroke-linejoin="round"/>');
    roofOut.push('<path d="' + ringsD(capRings) + '" fill="' + mix(manCol, B.light, 0.22) + '" fill-rule="evenodd" stroke="' + shade(manCol, 0.55) + '" stroke-width="0.8" stroke-linejoin="round"/>');
  } else if (usePitched) {
    const pitchedCol = (theme?.roofs && rnd() < 0.85) ? pick(theme.roofs, rnd) : pick(PITCHED_ROOFS, rnd);
    roofOut.push('<path d="' + roofD + '" fill="' + shade(pitchedCol, 0.75) + '" fill-rule="evenodd"/>');
    drawIsoPitchedRoof(roofOut, roofRings[0], rcX, rcY, pitchedCol, rnd);
  } else {
  roofOut.push('<path d="' + roofD + '" fill="' + roofCol + '" fill-rule="evenodd"/>');
  let innerCol;
  if (green) {
    innerCol = B.green1;
    roofOut.push('<path d="' + innerD + '" fill="' + innerCol + '" fill-rule="evenodd" stroke="' + B.green2 + '" stroke-width="0.9"/>');
    const tufts = 2 + Math.floor(rnd() * 4);
    for (let k = 0; k < tufts; k++) {
      for (let t = 0; t < 5; t++) {
        const x = rx0 + 0.16 * rw + rnd() * rw * 0.68, y = ry0 + 0.16 * rh + rnd() * rh * 0.68;
        if (!pointInRings(roofRings, x, y)) continue;
        roofOut.push('<rect x="' + f1(Math.round(x)) + '" y="' + f1(Math.round(y)) + '" width="' + f1(Math.max(1.5, rw * 0.12)) + '" height="' + f1(Math.max(1, rh * 0.08)) + '" fill="' + B.green2 + '"/>');
        break;
      }
    }
  } else {
    innerCol = mix(roofCol, B.light, 0.14);
    roofOut.push('<path d="' + innerD + '" fill="' + innerCol + '" fill-rule="evenodd" stroke="' + shade(roofCol, 0.62) + '" stroke-width="0.9" stroke-opacity="0.85"/>');
    // gravel speckle inside the roof field
    const specks = 2 + Math.floor(rnd() * 5);
    for (let k = 0; k < specks; k++) {
      for (let t = 0; t < 5; t++) {
        const x = rx0 + 0.14 * rw + rnd() * rw * 0.7, y = ry0 + 0.14 * rh + rnd() * rh * 0.7;
        if (!pointInRings(roofRings, x, y)) continue;
        const sz = clamp(Math.round(Math.min(rw, rh) * 0.09), 1, 3);
        roofOut.push('<rect x="' + f1(Math.round(x)) + '" y="' + f1(Math.round(y)) + '" width="' + f1(sz) + '" height="' + f1(Math.max(1, Math.round(sz * 0.7))) + '" fill="' + shade(roofCol, rnd() < 0.5 ? 0.74 : 1.16) + '"/>');
        break;
      }
    }
  }
  // flat roof furniture: retail gets parallel skylight bays; commercial gets HVAC/mechanical units
  if (use === "retail") {
    drawRetailSkylightsSvg(roofOut, rcX, rcY, rw, rh, B.light, mix(B.waterBlue, B.light, 0.35), B.ink);
  } else if (minDim >= 9 && rw * rh >= 120) {
    const nUnits = areaPx > 700 ? 3 : areaPx > 280 ? 2 : 1;
    for (let u = 0; u < nUnits; u++) {
      for (let t = 0; t < 6; t++) {
        const ux = rx0 + rw * 0.22 + rnd() * rw * 0.56;
        const uy = ry0 + rh * 0.22 + rnd() * rh * 0.56;
        if (!pointInRings(insetRings, ux, uy)) continue;
        const uw = clamp(minDim * (0.14 + rnd() * 0.14), 2, 9);
        const uh = clamp(uw * (0.55 + rnd() * 0.3), 1.5, 8);
        roofOut.push('<rect x="' + f1(Math.round((ux - uw / 2 + 0.9) * 10) / 10) + '" y="' + f1(Math.round((uy - uh / 2 + 0.9) * 10) / 10) + '" width="' + f1(uw) + '" height="' + f1(uh) + '" fill="' + B.ink + '" fill-opacity="0.22"/>');
        roofOut.push('<rect x="' + f1(Math.round((ux - uw / 2) * 10) / 10) + '" y="' + f1(Math.round((uy - uh / 2) * 10) / 10) + '" width="' + f1(uw) + '" height="' + f1(uh) + '" fill="' + (rnd() < 0.45 ? mix(roofCol, B.light, 0.32) : shade(roofCol, 0.80)) + '" stroke="' + B.ink + '" stroke-opacity="0.35" stroke-width="0.5"/>');
        break;
      }
    }
  }
  roofOut.push('<path d="' + roofD + '" fill="none" fill-rule="evenodd" stroke="' + shade(roofCol, 0.55) + '" stroke-width="1.1" stroke-linejoin="round"/>');
  roofOut.push('<path d="' + roofD + '" fill="none" fill-rule="evenodd" stroke="' + B.ink + '" stroke-opacity="0.42" stroke-width="0.6" stroke-linejoin="round"/>');
  }

  // ---- preserved structure: penthouse setback + spire (same geometry conditions as whitebox v2) ----
  const structureOut = [];
  if (hMeters >= 70 && areaPx >= 120) {
    const fac = hMeters >= 150 ? 0.50 : 0.60;
    const pentRings = rings.map(r => r.map(p => ({ x: cx + (p.x - cx) * fac + rdx, y: cy + (p.y - cy) * fac + rdy })));
    const pentDrop = pentRings.map(r => r.map(p => ({ x: p.x + 1.4, y: p.y + 3.0 })));
    structureOut.push('<path d="' + ringsD(pentDrop) + '" fill="' + shade(base, 0.64) + '" fill-rule="evenodd"/>');
    structureOut.push('<path d="' + ringsD(pentRings) + '" fill="' + (green ? B.green1 : mix(roofCol, B.light, 0.10)) + '" fill-rule="evenodd" stroke="' + shade(roofCol, 0.52) + '" stroke-width="1.0" stroke-linejoin="round"/>');
    if (hMeters >= 150) {
      structureOut.push('<path d="M' + f1(rcX + 1.0) + " " + f1(rcY) + " L" + f1(rcX - 1.4) + " " + f1(rcY - 12.8) + '" stroke="' + shade(roofCol, 0.45) + '" stroke-width="2.6" stroke-linecap="round" fill="none"/>');
      structureOut.push('<path d="M' + f1(rcX) + " " + f1(rcY) + " L" + f1(rcX - 2.2) + " " + f1(rcY - 14.2) + '" stroke="' + shade(roofCol, 0.45) + '" stroke-width="2.8" stroke-linecap="round" fill="none"/>');
      structureOut.push('<path d="M' + f1(rcX + 0.8) + " " + f1(rcY - 1) + " L" + f1(rcX - 1.5) + " " + f1(rcY - 12.2) + '" stroke="' + mix(B.grey1, B.light, 0.3) + '" stroke-width="0.9" stroke-linecap="round" fill="none"/>');
      structureOut.push('<path d="M' + f1(rcX - 0.2) + " " + f1(rcY - 1) + " L" + f1(rcX - 2.2) + " " + f1(rcY - 13.6) + '" stroke="' + mix(B.grey1, B.light, 0.55) + '" stroke-width="0.9" stroke-linecap="round" fill="none"/>');
    }
  }

  // ---- ink underlay: covers whitebox AA seams around the old shell (footprint + walls + roof) ----
  const underCol = shade(mix(B.ink, roofCol, 0.2), 0.85);
  const under = [];
  under.push('<path d="' + ringsD(rings) + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.4" stroke-linejoin="round"/>');
  under.push('<path d="' + wallQuads.map(polyD).join("") + '" fill="' + underCol + '" stroke="' + underCol + '" stroke-width="1.4" stroke-linejoin="round"/>');
  under.push('<path d="' + roofD + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.4" stroke-linejoin="round"/>');

  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
    under.join("") +
    mapPaths(wallFill) +
    mapPaths(winFill) +
    mapPaths(sillFill) +
    mapPaths(corniceFill) +
    mapPaths(baseFill, ' fill-opacity="0.75"') +
    '<path d="' + lines.join("") + '" fill="none" stroke="' + mix(base, B.light, 0.5) + '" stroke-opacity="0.5" stroke-width="0.8" stroke-linejoin="round"/>' +
    roofOut.join("") +
    structureOut.join("") +
    "</svg>";
  return svg;
}

export { B as EXTERIOR_PALETTE };
