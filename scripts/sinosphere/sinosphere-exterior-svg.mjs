#!/usr/bin/env node
// sinosphere-exterior-svg.mjs
// Per-building exterior SVG skin in the Sinosphere style with Chinese pagoda roofs:
// - Swept concave eaves with upturned corner horns (飞檐翘角), red lacquer underside trim,
//   sun-shaded ribbed tile slopes, pale ceramic hip ridges, and golden lotus finials (宝顶).
// - Compact/tower roofs get pyramidal pagoda roofs (攒尖顶) + multi-tier pagoda crowns on tall towers;
//   elongated halls get hip-and-gable pagoda roofs (歇山顶) with elevated ridge beams.
// - Walls use the 58-color Sinosphere palette from D:\github\imageschedule2\sinosphere_ref*.jpg.
import { drawSportingGrandstandSvg, drawRetailSkylightsSvg } from "../lib/building_use.mjs";
import { drawRoofRidgeDragons, drawApexRoofDragon } from "./sinosphere-dragon-svg.mjs";

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const S = {
  ink: "#231f19", inkDeep: "#100d0b",
  cream: "#f8efca", ivory: "#f7f0d1", parchment: "#e6d0a5", sandLight: "#d5cfb8",
  goldLight: "#f1c87a", gold: "#ebcb93", ochre: "#d9b377", brass: "#d8ae63",
  amber: "#d0b080", bronze: "#b49962", brassDark: "#b18f54",
  stoneLight: "#b7b6a6", stoneMid: "#a39d90", stoneWarm: "#918777",
  lacquer: "#a35042", lacquerBright: "#b84336", terra: "#966b51", clay: "#927059",
  timber: "#634737", rosewood: "#4e3222", umber: "#433024",
  jadeWater: "#78b9a8", jadeLight: "#7cbba9", jadePale: "#aeccbd",
  celadon: "#7caf9a", jadeMid: "#2f927b", tealBright: "#45a787",
  tealGlass: "#5a7972", slateTeal: "#7a8b89", deepTeal: "#4b6165",
  tealDark: "#305158", tealDeep: "#2f5b61", abyssTeal: "#214248",
  roadLight: "#777269", roadDark: "#615e58",
  roofSlate: "#464b4f", roofIndigo: "#303c45", roofDark: "#27302e",
  leafBright: "#86bc52", leafOlive: "#8ea44f", leafMid: "#819351",
  leafEmerald: "#4c9a43", leafDeep: "#357940", leafMoss: "#50613d",
};

function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function rgbToHex(r, g, b) { return "#" + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join(""); }
function shade(hex, f) { const [r, g, b] = hexToRgb(hex); return rgbToHex(r * f, g * f, b * f); }
function mix(a, b, t) { const A = hexToRgb(a), C = hexToRgb(b); return rgbToHex(A[0] + (C[0] - A[0]) * t, A[1] + (C[1] - A[1]) * t, A[2] + (C[2] - A[2]) * t); }
const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pick = (arr, rnd) => arr[Math.floor(rnd() * arr.length)];

const WALL_SETS = {
  gold: [S.gold, S.ochre, S.brass, S.goldLight, mix(S.gold, S.cream, 0.35), S.amber],
  pavilion: [S.lacquer, S.lacquerBright, mix(S.lacquer, S.rosewood, 0.3), S.cream, S.parchment],
  terra: [S.terra, S.clay, S.bronze, S.brassDark, mix(S.terra, S.ochre, 0.4), S.stoneWarm],
  ivory: [S.cream, S.ivory, S.sandLight, S.stoneLight, S.parchment],
};
// Classic Chinese glazed & charcoal tile roof colors (dark charcoal-slate, blue-grey, celadon-teal, imperial gold, crimson)
const PAGODA_ROOFS = {
  gold: [S.roofIndigo, S.deepTeal, S.tealDark, S.brass, S.roofSlate, S.tealDeep],
  pavilion: [S.roofDark, S.roofIndigo, S.roofSlate, S.lacquer, S.tealDark, S.deepTeal],
  terra: [S.roofSlate, S.roofIndigo, S.roofDark, S.deepTeal, S.lacquer, S.timber],
  ivory: [S.deepTeal, S.tealDark, S.roofIndigo, S.roofSlate, S.tealGlass, S.roofDark],
};
const GLASS_JADE = [S.tealGlass, S.deepTeal, S.tealDark, S.tealDeep, S.celadon, S.slateTeal];
const GLASS_DARK = [S.abyssTeal, S.roofDark, S.roofIndigo, S.tealDark, S.umber, S.rosewood];
const AWNING = [S.lacquer, S.lacquerBright, S.jadeMid, S.brass, S.tealDeep];

const polyD = (pts) => "M" + pts.map(p => f1(p.x) + "," + f1(p.y)).join("L") + "Z";
const ringsD = (rings) => rings.map(r => polyD(r)).join("");
const addPoly = (map, col, pts) => { map.set(col, (map.get(col) || "") + polyD(pts)); };
const mapPaths = (map, extra = "") => { let s = ""; for (const [col, d] of map) s += '<path d="' + d + '" fill="' + col + '"' + extra + "/>"; return s; };

const SUN = { x: 0.548, y: 0.836 };

// Simplify noisy Overture footprint rings to clean architectural corners for crisp pagoda eaves
function simplifyCorners(ring, minEdge = 2.0) {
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

// Draw a Chinese pagoda roof tier over an arbitrary polygon ring (eave overhang, upturned flying corners,
// concave swept tile slopes, ribbed tile lines, pale hip ridges, vermilion underside, optional golden finial).
function drawPagodaTier(out, ring, rcX, rcY, roofCol, opts) {
  const { eaveScale = 1.12, hornLift = 2.6, apexH = 8.0, hasFinial = true, spireH = 0, isTieredBase = false, ridgeAxis = null } = opts;
  const pts = simplifyCorners(ring, 1.8);
  const n = pts.length;
  if (n < 3) return;

  // Compute bbox & aspect to decide pyramidal (攒尖顶) vs hipped ridge (歇山顶)
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const p of pts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
  const rw = Math.max(1, x1 - x0), rh = Math.max(1, y1 - y0);
  const aspect = ridgeAxis ? ridgeAxis.lenU / Math.max(1, ridgeAxis.lenV) : Math.max(rw, rh) / Math.min(rw, rh);
  const useRidge = aspect >= 1.45 && (ridgeAxis ? ridgeAxis.lenV >= 6 : Math.min(rw, rh) >= 6);

  // Swept upturned corner points (飞檐翘角)
  const corners = pts.map(p => {
    const dx = p.x - rcX, dy = p.y - rcY;
    const dist = Math.hypot(dx, dy) || 1;
    // Slight extra outward flare + upward curl at each corner
    const sx = rcX + dx * eaveScale;
    const sy = rcY + dy * eaveScale - hornLift * clamp(dist / 12, 0.45, 1.25);
    return { x: sx, y: sy, ox: p.x, oy: p.y };
  });

  // 1) Under-eave cast shadow + vermilion lacquer bracket collar (斗拱 rim)
  const dropPts = corners.map(c => ({ x: c.x + 0.7, y: c.y + 1.8 }));
  const eavePathOf = (arr, sag) => {
    let d = "M" + f1(arr[0].x) + "," + f1(arr[0].y);
    for (let i = 0; i < arr.length; i++) {
      const a = arr[i], b = arr[(i + 1) % arr.length];
      // Midpoint sags inward toward centroid & slightly down -> concave flying eave curve
      const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
      const cx = mx + (rcX - mx) * sag, cy = my + (rcY - my) * sag + hornLift * 0.55;
      d += "Q" + f1(cx) + "," + f1(cy) + " " + f1(b.x) + "," + f1(b.y);
    }
    return d + "Z";
  };
  out.push('<path d="' + eavePathOf(dropPts, 0.10) + '" fill="' + S.ink + '" fill-opacity="0.34"/>');
  const redRimPts = corners.map(c => ({ x: c.x, y: c.y + 1.1 }));
  out.push('<path d="' + eavePathOf(redRimPts, 0.11) + '" fill="' + S.lacquer + '" stroke="' + S.ink + '" stroke-width="0.5"/>');

  // 2) Ridge endpoints or central apex (aligned to principal axis when rotated)
  let rA, rB;
  if (useRidge && ridgeAxis) {
    const halfSpan = Math.max(2, (ridgeAxis.lenU - ridgeAxis.lenV * 0.65) * 0.5);
    rA = { x: rcX - ridgeAxis.ux * halfSpan, y: rcY - ridgeAxis.uy * halfSpan - apexH };
    rB = { x: rcX + ridgeAxis.ux * halfSpan, y: rcY + ridgeAxis.uy * halfSpan - apexH };
  } else if (useRidge) {
    rA = rw >= rh ? { x: rcX - rw * 0.24, y: rcY - apexH } : { x: rcX, y: rcY - rh * 0.24 - apexH };
    rB = rw >= rh ? { x: rcX + rw * 0.24, y: rcY - apexH } : { x: rcX, y: rcY + rh * 0.24 - apexH };
  } else {
    rA = { x: rcX, y: rcY - apexH };
    rB = rA;
  }

  const nearestRidge = (p) => {
    if (!useRidge) return rA;
    const dA = Math.hypot(p.x - rA.x, p.y - rA.y);
    const dB = Math.hypot(p.x - rB.x, p.y - rB.y);
    return dA <= dB ? rA : rB;
  };

  // Orientation check for outward facet normals
  let a2 = 0;
  for (let i = 0; i < n; i++) { const pa = corners[i], pb = corners[(i + 1) % n]; a2 += pa.x * pb.y - pb.x * pa.y; }
  const ori = a2 > 0 ? 1 : -1;

  // 3) Draw each concave tile slope facet (back-to-front by facet y-centroid)
  const facets = [];
  for (let i = 0; i < n; i++) {
    const a = corners[i], b = corners[(i + 1) % n];
    const ta = nearestRidge(a), tb = nearestRidge(b);
    const ex = b.x - a.x, ey = b.y - a.y, el = Math.hypot(ex, ey) || 1;
    const nx = ori > 0 ? ey / el : -ey / el;
    const ny = ori > 0 ? -ex / el : ex / el;
    const lit = clamp(0.28 + 0.72 * (nx * SUN.x + ny * SUN.y), 0, 1);
    const col = mix(shade(roofCol, 0.62), mix(roofCol, S.sandLight, 0.28), lit);
    const ym = (a.y + b.y + ta.y + tb.y) * 0.25;
    facets.push({ a, b, ta, tb, col, ym, el });
  }
  facets.sort((u, v) => u.ym - v.ym);

  const ribPaths = [];
  const hipPaths = [];
  for (const fc of facets) {
    const { a, b, ta, tb, col, el } = fc;
    // Concave eave curve between a and b
    const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
    const qx = mx + (rcX - mx) * 0.11, qy = my + (rcY - my) * 0.11 + hornLift * 0.52;
    // Concave hip curves from corners up to ridge
    const hAx = (a.x + ta.x) * 0.5, hAy = (a.y + ta.y) * 0.5 + apexH * 0.22;
    const hBx = (b.x + tb.x) * 0.5, hBy = (b.y + tb.y) * 0.5 + apexH * 0.22;

    let d;
    if (ta === tb) {
      d = "M" + f1(a.x) + "," + f1(a.y) +
          "Q" + f1(qx) + "," + f1(qy) + " " + f1(b.x) + "," + f1(b.y) +
          "Q" + f1(hBx) + "," + f1(hBy) + " " + f1(ta.x) + "," + f1(ta.y) +
          "Q" + f1(hAx) + "," + f1(hAy) + " " + f1(a.x) + "," + f1(a.y) + "Z";
    } else {
      d = "M" + f1(a.x) + "," + f1(a.y) +
          "Q" + f1(qx) + "," + f1(qy) + " " + f1(b.x) + "," + f1(b.y) +
          "Q" + f1(hBx) + "," + f1(hBy) + " " + f1(tb.x) + "," + f1(tb.y) +
          "L" + f1(ta.x) + "," + f1(ta.y) +
          "Q" + f1(hAx) + "," + f1(hAy) + " " + f1(a.x) + "," + f1(a.y) + "Z";
    }
    out.push('<path d="' + d + '" fill="' + col + '" stroke="' + S.ink + '" stroke-opacity="0.55" stroke-width="0.55" stroke-linejoin="round"/>');

    // Subtle tile rib lines radiating from ridge down to eave (characteristic Chinese barrel tiles)
    const nRibs = clamp(Math.floor(el / 3.4), 0, 7);
    for (let r = 1; r <= nRibs; r++) {
      const t = r / (nRibs + 1);
      // point on quadratic eave curve
      const ex2 = (1 - t) * (1 - t) * a.x + 2 * (1 - t) * t * qx + t * t * b.x;
      const ey2 = (1 - t) * (1 - t) * a.y + 2 * (1 - t) * t * qy + t * t * b.y;
      const rx2 = ta.x + (tb.x - ta.x) * t;
      const ry2 = ta.y + (tb.y - ta.y) * t;
      const rmx = (ex2 + rx2) * 0.5, rmy = (ey2 + ry2) * 0.5 + apexH * 0.16;
      ribPaths.push("M" + f1(ex2) + "," + f1(ey2) + "Q" + f1(rmx) + "," + f1(rmy) + " " + f1(rx2) + "," + f1(ry2));
    }
    hipPaths.push("M" + f1(a.x) + "," + f1(a.y) + "Q" + f1(hAx) + "," + f1(hAy) + " " + f1(ta.x) + "," + f1(ta.y));
  }

  if (ribPaths.length) {
    out.push('<path d="' + ribPaths.join("") + '" fill="none" stroke="' + S.ink + '" stroke-opacity="0.24" stroke-width="0.45"/>');
  }
  // Pale ceramic hip ridges (垂脊) + upturned corner tips
  out.push('<path d="' + hipPaths.join("") + '" fill="none" stroke="' + mix(roofCol, S.cream, 0.48) + '" stroke-opacity="0.72" stroke-width="0.75" stroke-linecap="round"/>');

  // 4) Main ridge beam (正脊) with Chinese roof dragons (屋脊龙 / 双龙戏珠) or Golden Lotus Finial (宝顶)
  if (!isTieredBase) {
    if (useRidge) {
      out.push('<path d="M' + f1(rA.x) + "," + f1(rA.y) + "L" + f1(rB.x) + "," + f1(rB.y) + '" stroke="' + S.ink + '" stroke-width="1.9" stroke-linecap="round"/>');
      out.push('<path d="M' + f1(rA.x) + "," + f1(rA.y) + "L" + f1(rB.x) + "," + f1(rB.y) + '" stroke="' + S.cream + '" stroke-width="1.0" stroke-linecap="round"/>');
      const ridgeLen = Math.hypot(rB.x - rA.x, rB.y - rA.y);
      if (opts.hasDragon && ridgeLen >= 5.5) {
        drawRoofRidgeDragons(out, rA, rB, { scaleCol: opts.dragonScaleCol || "#2b5592" });
      } else {
        // Small golden ridge-end ornaments (鸱吻)
        out.push('<circle cx="' + f1(rA.x) + '" cy="' + f1(rA.y - 0.6) + '" r="1.0" fill="' + S.goldLight + '" stroke="' + S.ink + '" stroke-width="0.45"/>');
        out.push('<circle cx="' + f1(rB.x) + '" cy="' + f1(rB.y - 0.6) + '" r="1.0" fill="' + S.goldLight + '" stroke="' + S.ink + '" stroke-width="0.45"/>');
      }
    } else if (hasFinial) {
      const fx = rA.x, fy = rA.y;
      const needle = spireH > 0 ? spireH : clamp(apexH * 0.45, 2.2, 6.5);
      out.push('<path d="M' + f1(fx) + "," + f1(fy - 1.2) + "L" + f1(fx) + "," + f1(fy - 1.2 - needle) + '" stroke="' + S.ink + '" stroke-width="1.2" stroke-linecap="round"/>');
      out.push('<path d="M' + f1(fx) + "," + f1(fy - 1.2) + "L" + f1(fx) + "," + f1(fy - 1.2 - needle) + '" stroke="' + S.goldLight + '" stroke-width="0.65" stroke-linecap="round"/>');
      out.push('<circle cx="' + f1(fx) + '" cy="' + f1(fy - 0.8) + '" r="' + f1(clamp(apexH * 0.16, 1.1, 2.4)) + '" fill="' + S.brass + '" stroke="' + S.ink + '" stroke-width="0.55"/>');
      out.push('<circle cx="' + f1(fx - 0.3) + '" cy="' + f1(fy - 1.1) + '" r="' + f1(clamp(apexH * 0.07, 0.5, 1.0)) + '" fill="' + S.cream + '"/>');
      if (opts.hasDragon && Math.min(rw, rh) >= 11) {
        drawApexRoofDragon(out, fx, fy - 0.4, Math.min(rw, rh), opts.dragonScaleCol || "#2b5592");
      }
    }
  }
}

// Draw sleek photovoltaic solar panel array integrated into Sinosphere roofs (deep sapphire cells, gold/ivory grid)
function drawSinosphereSolarPanels(out, rcX, rcY, rw, rh, roofRings, rnd) {
  const minDim = Math.min(rw, rh);
  if (minDim < 7) return;
  const sw = clamp(rw * 0.44, 4.2, 16.5);
  const sh = clamp(rh * 0.38, 3.4, 13.0);
  const sx = rcX - sw * 0.5, sy = rcY - sh * 0.5;
  out.push('<rect x="' + f1(sx) + '" y="' + f1(sy) + '" width="' + f1(sw) + '" height="' + f1(sh) + '" fill="#21466e" stroke="' + S.ink + '" stroke-width="0.65"/>');
  out.push('<rect x="' + f1(sx + 0.4) + '" y="' + f1(sy + 0.4) + '" width="' + f1(Math.max(1, sw - 0.8)) + '" height="' + f1(Math.max(1, sh - 0.8)) + '" fill="none" stroke="' + S.gold + '" stroke-opacity="0.72" stroke-width="0.45"/>');
  const cols = sw >= 10 ? 3 : 2, rows = sh >= 8 ? 3 : 2;
  let gd = "";
  for (let c = 1; c < cols; c++) { const x = sx + (sw * c) / cols; gd += "M" + f1(x) + "," + f1(sy) + "L" + f1(x) + "," + f1(sy + sh); }
  for (let r = 1; r < rows; r++) { const y = sy + (sh * r) / rows; gd += "M" + f1(sx) + "," + f1(y) + "L" + f1(sx + sw) + "," + f1(y); }
  out.push('<path d="' + gd + '" stroke="' + S.cream + '" stroke-opacity="0.62" stroke-width="0.4"/>');
}

// Huizhou / Jiangnan horse-head stepped gable wall roof (粉墙黛瓦 马头墙)
function drawMatouqiangRoof(out, ring, rcX, rcY, rw, rh, roofCol, hasSolar, rnd) {
  const horiz = rw >= rh;
  const inset = ring.map(p => ({ x: rcX + (p.x - rcX) * 0.86, y: rcY + (p.y - rcY) * 0.86 }));
  out.push('<path d="' + polyD(ring) + '" fill="' + S.cream + '" stroke="' + S.ink + '" stroke-width="0.85" stroke-linejoin="round"/>');
  out.push('<path d="' + polyD(inset) + '" fill="' + roofCol + '" stroke="' + S.ink + '" stroke-width="0.65" stroke-linejoin="round"/>');
  // Crisp white stepped gable end-caps (马头墙) + charcoal ridge line
  const half = (horiz ? rw : rh) * 0.36;
  const ax = horiz ? rcX - half : rcX, ay = horiz ? rcY : rcY - half;
  const bx = horiz ? rcX + half : rcX, by = horiz ? rcY : rcY + half;
  out.push('<path d="M' + f1(ax) + "," + f1(ay) + "L" + f1(bx) + "," + f1(by) + '" stroke="' + S.cream + '" stroke-width="1.2" stroke-linecap="round"/>');
  // Stepped white parapet caps at both ends
  const capW = clamp(Math.min(rw, rh) * 0.36, 2.4, 7.0);
  if (horiz) {
    out.push('<path d="M' + f1(ax) + "," + f1(ay - capW) + "L" + f1(ax) + "," + f1(ay + capW) + "M" + f1(bx) + "," + f1(by - capW) + "L" + f1(bx) + "," + f1(by + capW) + '" stroke="' + S.ink + '" stroke-width="2.1" stroke-linecap="square"/>');
    out.push('<path d="M' + f1(ax) + "," + f1(ay - capW) + "L" + f1(ax) + "," + f1(ay + capW) + "M" + f1(bx) + "," + f1(by - capW) + "L" + f1(bx) + "," + f1(by + capW) + '" stroke="' + S.ivory + '" stroke-width="1.2" stroke-linecap="square"/>');
  } else {
    out.push('<path d="M' + f1(ax - capW) + "," + f1(ay) + "L" + f1(ax + capW) + "," + f1(ay) + "M" + f1(bx - capW) + "," + f1(by) + "L" + f1(bx + capW) + "," + f1(by) + '" stroke="' + S.ink + '" stroke-width="2.1" stroke-linecap="square"/>');
    out.push('<path d="M' + f1(ax - capW) + "," + f1(ay) + "L" + f1(ax + capW) + "," + f1(ay) + "M" + f1(bx - capW) + "," + f1(by) + "L" + f1(bx + capW) + "," + f1(by) + '" stroke="' + S.ivory + '" stroke-width="1.2" stroke-linecap="square"/>');
  }
  if (hasSolar) drawSinosphereSolarPanels(out, rcX, rcY, rw * 0.85, rh * 0.85, [ring], rnd);
}

// Beijing Siheyuan courtyard roof (四合院): tiled outer eaves framing a sunken stone & bonsai inner courtyard
function drawCourtyardRoof(out, roofRings, rcX, rcY, rw, rh, roofCol, hasSolar, rnd) {
  const outer = roofRings[0];
  const inner = outer.map(p => ({ x: rcX + (p.x - rcX) * 0.56, y: rcY + (p.y - rcY) * 0.56 }));
  out.push('<path d="' + ringsD(roofRings) + '" fill="' + roofCol + '" fill-rule="evenodd" stroke="' + S.ink + '" stroke-width="0.9" stroke-linejoin="round"/>');
  out.push('<path d="' + polyD(inner) + '" fill="' + S.parchment + '" stroke="' + S.lacquer + '" stroke-width="0.9" stroke-linejoin="round"/>');
  if (hasSolar) {
    drawSinosphereSolarPanels(out, rcX, rcY, rw * 0.72, rh * 0.72, roofRings, rnd);
  } else if (Math.min(rw, rh) >= 8) {
    // Mini courtyard jade cypress tree or koi basin
    const tr = clamp(Math.min(rw, rh) * 0.13, 1.5, 4.0);
    out.push('<circle cx="' + f1(rcX) + '" cy="' + f1(rcY) + '" r="' + f1(tr) + '" fill="' + S.leafEmerald + '" stroke="' + S.ink + '" stroke-width="0.45"/>');
    out.push('<circle cx="' + f1(rcX - tr * 0.25) + '" cy="' + f1(rcY - tr * 0.25) + '" r="' + f1(tr * 0.42) + '" fill="' + S.leafBright + '"/>');
  }
}

// Neo-Chinese Solar Pagoda / Eco-Terrace roof: glazed cornice rim + PV solar panel array + jade planters
function drawSolarTerraceRoof(out, roofRings, rcX, rcY, rw, rh, roofCol, isEco, hasSolar, rnd) {
  const outer = roofRings[0];
  const inset = outer.map(p => ({ x: rcX + (p.x - rcX) * 0.80, y: rcY + (p.y - rcY) * 0.80 }));
  out.push('<path d="' + ringsD(roofRings) + '" fill="' + roofCol + '" fill-rule="evenodd" stroke="' + S.ink + '" stroke-width="0.9" stroke-linejoin="round"/>');
  out.push('<path d="' + polyD(inset) + '" fill="' + (isEco ? S.leafOlive : S.sandLight) + '" stroke="' + (isEco ? S.leafDeep : S.brass) + '" stroke-width="0.75" stroke-linejoin="round"/>');
  if (hasSolar) drawSinosphereSolarPanels(out, rcX, rcY, rw * 0.92, rh * 0.92, roofRings, rnd);
  else if (isEco && Math.min(rw, rh) >= 7) {
    const tr = clamp(Math.min(rw, rh) * 0.18, 1.6, 4.8);
    out.push('<circle cx="' + f1(rcX) + '" cy="' + f1(rcY) + '" r="' + f1(tr) + '" fill="' + S.leafEmerald + '" stroke="' + S.ink + '" stroke-width="0.5"/>');
  }
  // Subtle upturned corner accent dots (flying eave tips)
  if (outer.length <= 8 && Math.min(rw, rh) >= 7) {
    for (let i = 0; i < outer.length; i++) {
      out.push('<circle cx="' + f1(outer[i].x) + '" cy="' + f1(outer[i].y) + '" r="0.85" fill="' + S.goldLight + '" stroke="' + S.ink + '" stroke-width="0.35"/>');
    }
  }
}

export function makeSinosphereExteriorSvg(seed, spec) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const W = spec.w, H = spec.h, ox = spec.ox, oy = spec.oy;
  const rings = spec.rings.map(r => r.map(p => ({ x: p.x - ox, y: p.y - oy })));
  const rdx = spec.rdx, rdy = spec.rdy, hpx = spec.hpx, hMeters = spec.hMeters;
  const vx = -rdx, vy = -rdy, vl = Math.hypot(vx, vy) || 1;

  const outer = rings[0];
  let cx = 0, cy = 0;
  for (const p of outer) { cx += p.x; cy += p.y; }
  cx /= outer.length; cy /= outer.length;

  let rx0 = 1e9, rx1 = -1e9, ry0 = 1e9, ry1 = -1e9;
  const roofRings = rings.map(r => r.map(p => ({ x: p.x + rdx, y: p.y + rdy })));
  for (const r of roofRings) for (const p of r) { if (p.x < rx0) rx0 = p.x; if (p.x > rx1) rx1 = p.x; if (p.y < ry0) ry0 = p.y; if (p.y > ry1) ry1 = p.y; }
  const rw = Math.max(0, rx1 - rx0), rh = Math.max(0, ry1 - ry0), areaPx = rw * rh;

  // Material class + building use archetype
  const use = spec.use || "residential";
  const r0 = rnd();
  let cls;
  if (use === "sporting") cls = "ivory";
  else if (use === "commercial") cls = r0 < 0.58 ? "gold" : "ivory";
  else if (use === "retail") cls = r0 < 0.65 ? "pavilion" : "terra";
  else if (hpx >= 22) cls = r0 < 0.45 ? "gold" : r0 < 0.72 ? "ivory" : r0 < 0.88 ? "pavilion" : "terra";
  else cls = r0 < 0.34 ? "pavilion" : r0 < 0.62 ? "terra" : r0 < 0.84 ? "ivory" : "gold";

  const theme = spec.theme || null;
  const isCurtain = (use === "commercial" && hpx >= 14) || (cls === "gold" && hpx >= 20);
  const isPavilion = cls === "pavilion" || theme?.roofStyle === "imperial";
  const base = use === "sporting" ? pick([S.cream, S.ivory, S.sandLight], rnd)
    : (theme?.walls && rnd() < 0.85) ? pick(theme.walls, rnd) : pick(WALL_SETS[cls], rnd);
  const roofCol = (theme?.roofs && rnd() < 0.85) ? pick(theme.roofs, rnd) : pick(PAGODA_ROOFS[cls], rnd);

  const wallFill = new Map(), corniceFill = new Map(), winFill = new Map(), sillFill = new Map(), baseFill = new Map();
  const wallQuads = [], lines = [], roofOut = [];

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
      const lit = clamp(0.32 + 0.68 * (nx * SUN.x + ny * SUN.y), 0, 1);
      const wallCol = mix(shade(base, 0.74), mix(base, S.cream, 0.18), lit);
      const quad = [pa, pb, { x: pb.x + rdx, y: pb.y + rdy }, { x: pa.x + rdx, y: pa.y + rdy }];
      wallQuads.push(quad);
      addPoly(wallFill, wallCol, quad);

      const ux = ex / el, uy = ey / el;
      const wpt = (sPx, eFrac) => ({ x: pa.x + ux * sPx + rdx * eFrac, y: pa.y + uy * sPx + rdy * eFrac });
      const eQuad = (s0, s1, e0, e1) => [wpt(s0, e0), wpt(s1, e0), wpt(s1, e1), wpt(s0, e1)];

      const nFloors = clamp(Math.round(hpx / (isCurtain ? 4.6 : 4.3)), 1, 16);
      const cbPx = isCurtain ? Math.max(1, Math.round(hpx * 0.06)) : clamp(Math.round(hpx * 0.11), 1, 4);
      const cbFrac = Math.min(0.34, cbPx / hpx);
      const rowSpan = (1 - cbFrac) / nFloors;
      const fpx = hpx * rowSpan;

      // Red lacquer or gold cornice frieze under the pagoda eaves
      const corCol = isPavilion ? S.lacquerBright : isCurtain ? mix(base, S.goldLight, 0.35) : S.lacquer;
      addPoly(corniceFill, corCol, eQuad(0, el, 1 - cbFrac, 1));
      addPoly(baseFill, shade(base, 0.54), eQuad(0, el, 0, Math.max(1 / hpx, 0.02)));

      if (use === "sporting") {
        const nTiers = clamp(Math.round(hpx / 5.5), 1, 5);
        for (let r = 0; r < nTiers; r++) {
          const e0 = 0.14 + (r / nTiers) * 0.72, e1 = e0 + 0.08;
          addPoly(winFill, S.deepTeal, eQuad(0.8, Math.max(1.2, el - 0.8), e0, e1));
        }
      } else if (el >= 4) {
        const wwPx = clamp(Math.round(fpx * (isCurtain ? 1.15 : 0.85)), 2, 6);
        const gapPx = isCurtain ? Math.max(1, Math.round(wwPx * 0.22)) : Math.max(1, Math.round(wwPx * 0.48));
        const step = wwPx + gapPx;
        let nCols = Math.floor((el - gapPx) / step);
        let ww = wwPx;
        if (nCols < 1) { nCols = 1; ww = clamp(Math.floor(el - 1.5), 2, wwPx); }
        const pad = Math.max(0.5, (el - (nCols * step - gapPx)) / 2);

        for (let r = 0; r < nFloors; r++) {
          const eTop = 1 - cbFrac - r * rowSpan;
          const isGroundRow = r === nFloors - 1;
          if (isGroundRow && (use === "retail" || (!isCurtain && nFloors >= 2 && fpx >= 4.4))) {
            const pw = Math.max(ww, Math.round(fpx * 1.4));
            const pstep = pw + 1, pcols = Math.max(1, Math.floor((el - 1) / pstep));
            const ppad = Math.max(0.5, (el - (pcols * pstep - 1)) / 2);
            const pe0 = eTop - rowSpan * 0.86, pe1 = eTop - rowSpan * 0.14;
            for (let c = 0; c < pcols; c++) {
              const s = ppad + c * pstep;
              addPoly(winFill, rnd() < 0.35 ? S.umber : pick(GLASS_DARK, rnd), eQuad(s, s + pw, pe0, pe1));
              if (rnd() < (use === "retail" ? 0.92 : 0.44)) {
                const ah = clamp(1.3 / hpx, 0.03, 0.15) * rowSpan * 1.4;
                addPoly(corniceFill, pick(AWNING, rnd), eQuad(s, s + pw, pe1, pe1 + ah));
              }
            }
            continue;
          }
          const wh = rowSpan * (isCurtain ? 0.74 : 0.58);
          const e1 = eTop - rowSpan * 0.20;
          const e0 = e1 - wh;
          for (let c = 0; c < nCols; c++) {
            const s = pad + c * step;
            const g = rnd();
            let fill;
            if (isCurtain || cls === "ivory") fill = g < 0.07 ? S.cream : pick(GLASS_JADE, rnd);
            else fill = g < 0.06 ? S.goldLight : g < 0.34 ? pick(GLASS_JADE, rnd) : pick(GLASS_DARK, rnd);
            addPoly(winFill, fill, eQuad(s, s + ww, e0, e1));
            if (!isCurtain && fpx >= 4.2 && rnd() < 0.80) {
              const sh = clamp(1.0 / hpx, 0.006, 0.2);
              addPoly(sillFill, mix(base, S.cream, 0.45), eQuad(s - 0.6, s + ww + 0.6, Math.max(0.002, e0 - sh), e0));
            }
          }
        }
      }
      lines.push("M" + f1(pa.x + rdx) + "," + f1(pa.y + rdy) + "L" + f1(pb.x + rdx) + "," + f1(pb.y + rdy));
    }
  }

  // ---- Neighborhood-Differentiated Sinosphere Roof System + Integrated Solar Panels ----
  const rcX = cx + rdx, rcY = cy + rdy;
  const minDim = Math.min(rw, rh);
  const baseApex = clamp(minDim * 0.28, 3.0, 11.5);
  const hornLift = clamp(minDim * 0.14, 1.2, 4.2);
  const rStyle = theme?.roofStyle || "pagoda";

  const solarChance = rStyle === "solar_pagoda" ? 0.88
    : rStyle === "eco_terrace" ? 0.72
    : rStyle === "matouqiang" ? 0.45
    : rStyle === "courtyard" ? 0.42
    : use === "commercial" ? 0.65 : 0.22;
  const wantSolar = minDim >= 7 && areaPx >= 75 && rnd() < solarChance;
  const dragonScaleCol = (rStyle === "solar_pagoda" || rStyle === "eco_terrace") ? "#369478" : "#2b5592";
  const wantDragon = (minDim >= 9 && areaPx >= 110 && rnd() < (rStyle === "imperial" || rStyle === "pagoda" ? 0.65 : 0.42))
    || (use === "commercial" && minDim >= 11 && rnd() < 0.72);

  // Tall buildings / commercial halls get a 2-tier or 3-tier stacked Chinese pagoda roof crown;
  // sporting grandstands render as open-air stadium bowls (NO pagoda roof!); retail gets market skylight roofs.
  const multiTier = use !== "sporting" && use !== "retail" && ((hMeters >= (use === "commercial" ? 24 : 35) && minDim >= 9) || (areaPx >= 420 && minDim >= 14));
  if (use === "sporting") {
    drawSportingGrandstandSvg(roofOut, roofRings, rcX, rcY, rw, rh, hpx, "sinosphere", rnd);
  } else if (use === "retail" && minDim >= 8 && areaPx >= 100) {
    roofOut.push('<path d="' + ringsD(roofRings) + '" fill="' + roofCol + '" fill-rule="evenodd" stroke="' + S.lacquer + '" stroke-width="1.1"/>');
    drawRetailSkylightsSvg(roofOut, rcX, rcY, rw, rh, S.cream, S.jadeWater, S.ink);
  } else if (!multiTier && rStyle === "solar_pagoda" && minDim >= 6) {
    drawSolarTerraceRoof(roofOut, roofRings, rcX, rcY, rw, rh, roofCol, false, wantSolar || minDim >= 8, rnd);
    if (wantDragon && rw >= 12) drawRoofRidgeDragons(roofOut, { x: rcX - rw * 0.32, y: ry0 + 1.5 }, { x: rcX + rw * 0.32, y: ry0 + 1.5 }, { scaleCol: dragonScaleCol });
  } else if (!multiTier && rStyle === "eco_terrace" && minDim >= 6) {
    drawSolarTerraceRoof(roofOut, roofRings, rcX, rcY, rw, rh, roofCol, true, wantSolar, rnd);
    if (wantDragon && rw >= 12) drawRoofRidgeDragons(roofOut, { x: rcX - rw * 0.32, y: ry0 + 1.5 }, { x: rcX + rw * 0.32, y: ry0 + 1.5 }, { scaleCol: dragonScaleCol });
  } else if (!multiTier && rStyle === "courtyard" && minDim >= 7) {
    drawCourtyardRoof(roofOut, roofRings, rcX, rcY, rw, rh, roofCol, wantSolar, rnd);
    if (wantDragon && rw >= 11) drawRoofRidgeDragons(roofOut, { x: rcX - rw * 0.34, y: ry0 + 1.8 }, { x: rcX + rw * 0.34, y: ry0 + 1.8 }, { scaleCol: dragonScaleCol });
  } else if (!multiTier && rStyle === "matouqiang" && minDim >= 6) {
    drawMatouqiangRoof(roofOut, roofRings[0], rcX, rcY, rw, rh, roofCol, wantSolar, rnd);
    if (wantDragon && Math.max(rw, rh) >= 11) {
      const horiz = rw >= rh, hl = (horiz ? rw : rh) * 0.34;
      drawRoofRidgeDragons(roofOut, { x: rcX - (horiz ? hl : 0), y: rcY - (horiz ? 0 : hl) }, { x: rcX + (horiz ? hl : 0), y: rcY + (horiz ? 0 : hl) }, { scaleCol: dragonScaleCol });
    }
  } else if (multiTier) {
    // Tier 1: main sweeping pagoda eave skirt
    drawPagodaTier(roofOut, roofRings[0], rcX, rcY, roofCol, {
      eaveScale: 1.12, hornLift, apexH: baseApex * 0.85, hasFinial: false, isTieredBase: true,
    });
    // Tier 2: red-lacquer / gold pagoda lantern drum + second sweeping roof
    const fac2 = 0.62;
    const drumH = clamp(minDim * 0.20, 3.2, 7.0);
    const tier2Base = roofRings[0].map(p => ({ x: rcX + (p.x - rcX) * fac2, y: rcY + (p.y - rcY) * fac2 - baseApex * 0.42 }));
    const tier2Top = tier2Base.map(p => ({ x: p.x, y: p.y - drumH }));
    // Draw vermilion lacquer drum walls (front-facing edges)
    const drumCol = isPavilion || rnd() < 0.65 ? S.lacquer : mix(base, S.gold, 0.4);
    roofOut.push('<path d="' + polyD(tier2Base) + '" fill="' + shade(drumCol, 0.72) + '" stroke="' + S.ink + '" stroke-width="0.6"/>');
    for (let i = 0; i < tier2Base.length; i++) {
      const a = tier2Base[i], b = tier2Base[(i + 1) % tier2Base.length];
      const a2 = tier2Top[i], b2 = tier2Top[(i + 1) % tier2Top.length];
      if ((a.y + b.y) * 0.5 >= rcY - baseApex * 0.45) {
        roofOut.push('<path d="' + polyD([a, b, b2, a2]) + '" fill="' + drumCol + '" stroke="' + S.ink + '" stroke-width="0.5"/>');
      }
    }
    const is3Tier = hMeters >= 110 && minDim >= 13;
    drawPagodaTier(roofOut, tier2Top, rcX, rcY - baseApex * 0.42 - drumH, roofCol, {
      eaveScale: 1.16, hornLift: hornLift * 0.85, apexH: baseApex * 0.82,
      hasFinial: !is3Tier, spireH: !is3Tier && hMeters >= 75 ? 7.5 : 0, isTieredBase: is3Tier,
      hasDragon: !is3Tier, dragonScaleCol,
    });
    // Tier 3 crown on supertalls (110m+): 3-tier pagoda spire!
    if (is3Tier) {
      const fac3 = 0.36;
      const drumH3 = clamp(minDim * 0.14, 2.5, 5.2);
      const yBase3 = rcY - baseApex * 0.95 - drumH;
      const tier3Base = roofRings[0].map(p => ({ x: rcX + (p.x - rcX) * fac3, y: yBase3 + (p.y - rcY) * fac3 }));
      const tier3Top = tier3Base.map(p => ({ x: p.x, y: p.y - drumH3 }));
      roofOut.push('<path d="' + polyD(tier3Base) + '" fill="' + S.lacquerBright + '" stroke="' + S.ink + '" stroke-width="0.55"/>');
      for (let i = 0; i < tier3Base.length; i++) {
        const a = tier3Base[i], b = tier3Base[(i + 1) % tier3Base.length];
        const a2 = tier3Top[i], b2 = tier3Top[(i + 1) % tier3Top.length];
        if ((a.y + b.y) * 0.5 >= yBase3) {
          roofOut.push('<path d="' + polyD([a, b, b2, a2]) + '" fill="' + S.lacquerBright + '" stroke="' + S.ink + '" stroke-width="0.45"/>');
        }
      }
      drawPagodaTier(roofOut, tier3Top, rcX, yBase3 - drumH3, roofCol, {
        eaveScale: 1.20, hornLift: hornLift * 0.72, apexH: baseApex * 0.75,
        hasFinial: true, spireH: hMeters >= 150 ? 11.0 : 6.5, isTieredBase: false,
        hasDragon: true, dragonScaleCol,
      });
    }
  } else {
    // Single-tier Chinese pagoda roof for imperial & cinnabar market neighborhoods
    drawPagodaTier(roofOut, roofRings[0], rcX, rcY, roofCol, {
      eaveScale: 1.11, hornLift, apexH: baseApex, hasFinial: true, spireH: 0, isTieredBase: false,
      hasDragon: wantDragon, dragonScaleCol,
    });
    if (wantSolar && minDim >= 10) {
      drawSinosphereSolarPanels(roofOut, rcX, rcY + 1.2, rw * 0.65, rh * 0.55, roofRings, rnd);
    }
  }

  // ---- ink underlay: seals whitebox AA seams around the old shell ----
  const underCol = shade(mix(S.ink, roofCol, 0.18), 0.88);
  const under = [
    '<path d="' + ringsD(rings) + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.4" stroke-linejoin="round"/>',
    '<path d="' + wallQuads.map(polyD).join("") + '" fill="' + underCol + '" stroke="' + underCol + '" stroke-width="1.4" stroke-linejoin="round"/>',
    '<path d="' + ringsD(roofRings) + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.4" stroke-linejoin="round"/>',
  ];

  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
    under.join("") +
    mapPaths(wallFill) +
    mapPaths(winFill) +
    mapPaths(sillFill) +
    mapPaths(corniceFill) +
    mapPaths(baseFill, ' fill-opacity="0.75"') +
    '<path d="' + lines.join("") + '" fill="none" stroke="' + mix(base, S.cream, 0.55) + '" stroke-opacity="0.5" stroke-width="0.7" stroke-linejoin="round"/>' +
    roofOut.join("") +
    "</svg>"
  );
}

export { makeSinosphereExteriorSvg as makeExteriorSvg, S as SINOSPHERE_PALETTE };

// Detect un-painted neutral-grey whitebox roof/overpass slabs directly from the 1024x1024 raster,
// returning each slab's oriented bounding rectangle ring so it can be covered with a Chinese pagoda roof.
export function detectExposedSlabs(base, paintedMask, W = 1024, H = 1024) {
  const N = W * H;
  const cand = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    if (paintedMask[i]) continue;
    const r = base[i * 3], g = base[i * 3 + 1], b = base[i * 3 + 2];
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (mx - mn > 12) continue;
    const avg = (r + g + b) / 3;
    if (avg >= 76 && avg <= 118) cand[i] = 1;
  }

  const vis = new Uint8Array(N);
  const queue = new Int32Array(N);
  const slabs = [];

  for (let i = 0; i < N; i++) {
    if (!cand[i] || vis[i]) continue;
    let qh = 0, qt = 0;
    queue[qt++] = i;
    vis[i] = 1;
    let sx = 0, sy = 0;
    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % W, y = (idx - x) / W;
      sx += x; sy += y;
      if (x > 0 && cand[idx - 1] && !vis[idx - 1]) { vis[idx - 1] = 1; queue[qt++] = idx - 1; }
      if (x + 1 < W && cand[idx + 1] && !vis[idx + 1]) { vis[idx + 1] = 1; queue[qt++] = idx + 1; }
      if (y > 0 && cand[idx - W] && !vis[idx - W]) { vis[idx - W] = 1; queue[qt++] = idx - W; }
      if (y + 1 < H && cand[idx + W] && !vis[idx + W]) { vis[idx + W] = 1; queue[qt++] = idx + W; }
    }
    const area = qt;
    if (area < 180 || area > 18000) continue;

    // Principal axis (PCA) for exact oriented bounding box
    const mx = sx / area, my = sy / area;
    let cxx = 0, cxy = 0, cyy = 0;
    for (let k = 0; k < area; k++) {
      const idx = queue[k], x = idx % W, y = (idx - x) / W;
      const dx = x - mx, dy = y - my;
      cxx += dx * dx; cxy += dx * dy; cyy += dy * dy;
    }
    const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const vx = -uy, vy = ux;
    let u0 = 1e9, u1 = -1e9, v0 = 1e9, v1 = -1e9;
    for (let k = 0; k < area; k++) {
      const idx = queue[k], x = idx % W, y = (idx - x) / W;
      const dx = x - mx, dy = y - my;
      const u = dx * ux + dy * uy, v = dx * vx + dy * vy;
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const lenU = u1 - u0, lenV = v1 - v0;
    if (Math.min(lenU, lenV) < 8) continue;
    if (area / (lenU * lenV) < 0.56) continue;

    const pt = (u, v) => ({ x: mx + u * ux + v * vx, y: my + u * uy + v * vy });
    const ring = [pt(u0, v0), pt(u1, v0), pt(u1, v1), pt(u0, v1)];
    let bx0 = 1e9, bx1 = -1e9, by0 = 1e9, by1 = -1e9;
    for (const p of ring) {
      if (p.x < bx0) bx0 = p.x; if (p.x > bx1) bx1 = p.x;
      if (p.y < by0) by0 = p.y; if (p.y > by1) by1 = p.y;
    }
    const seed = (Math.imul(Math.round(mx), 73856093) ^ Math.imul(Math.round(my), 19349663)) >>> 0;
    const major = lenU >= lenV
      ? { ux, uy, lenU, lenV }
      : { ux: vx, uy: vy, lenU: lenV, lenV: lenU };
    slabs.push({ ring, cx: mx, cy: my, lenU, lenV, major, box: [bx0, by0, bx1, by1], seed });
  }
  return slabs;
}

// Render a standalone Chinese pagoda roof (swept concave eaves, upturned corner horns, vermilion
// lacquer underside trim, ribbed tile slopes & ceramic hip ridges) covering an exposed slab ring.
export function makePagodaRoofOnlySvg(seed, slab, crop) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const { w: W, h: H, ox, oy } = crop;
  const ring = slab.ring.map(p => ({ x: p.x - ox, y: p.y - oy }));
  const rcX = slab.cx - ox, rcY = slab.cy - oy;
  const minDim = Math.min(slab.lenU, slab.lenV);
  const roofPalette = [S.roofDark, S.roofIndigo, S.deepTeal, S.tealDark, S.brass, S.lacquer];
  const roofCol = pick(roofPalette, rnd);
  const apexH = clamp(minDim * 0.32, 4.5, 13.0);
  const hornLift = clamp(minDim * 0.16, 1.8, 4.8);
  const roofOut = [];
  // Dark underlay covering original flat grey pad cleanly
  roofOut.push('<path d="' + polyD(ring) + '" fill="' + S.ink + '" stroke="' + S.ink + '" stroke-width="1.2"/>');
  drawPagodaTier(roofOut, ring, rcX, rcY, roofCol, {
    eaveScale: 1.12, hornLift, apexH, hasFinial: true, spireH: 0, isTieredBase: false, ridgeAxis: slab.major,
  });
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' + roofOut.join("") + "</svg>";
}
