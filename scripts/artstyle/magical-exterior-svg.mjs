#!/usr/bin/env node
// scripts/artstyle/magical-exterior-svg.mjs
// Magical / Studio Ghibli storybook exterior skin calibrated to D:\github\imageschedule2\studioghibli_ref*.jpg:
// sunlit cream/ochre/blush/sage plaster walls, pitched terracotta-orange & slate-blue tile roofs with
// dormers & brick chimneys, oxidized verdigris-copper domes & clocktower spires, warm golden windows,
// and storybook stone-and-copper floral archways on CBD roads.
import { drawSportingGrandstandSvg, drawRetailSkylightsSvg } from "../lib/building_use.mjs";

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const M = {
  ink: "#2a2621", cream: "#f4e4b8", butter: "#e2cc92", parchment: "#d4d0b2",
  stone: "#bebca1", sage: "#a5ceb2", sageMid: "#909a8c", blush: "#dfa690",
  terra: "#c28d57", terraDeep: "#b1793a", rust: "#9a7345", brown: "#875f36", umber: "#66492c",
  copper: "#6cb39a", copperLit: "#a5ceb2", copperDark: "#4f8a78",
  slate: "#647372", slateDark: "#4f5e5e", slateDeep: "#404c47",
  goldLit: "#f2c864", amber: "#e5aa4b", autumn: "#e19a3e", leaf: "#62743b", olive: "#a2aa56",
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

const WALL_SETS = [M.cream, M.butter, M.parchment, M.blush, M.stone, mix(M.sage, M.cream, 0.45), mix(M.butter, M.terra, 0.25)];
const ROOF_TERRA = [M.terra, M.terraDeep, M.rust, mix(M.terra, M.blush, 0.35)];
const ROOF_SLATE = [M.slate, M.slateDark, M.slateDeep, M.sageMid];
const ROOF_COPPER = [M.copper, M.copperLit, M.copperDark, M.sage];

function simplifyCorners(ring, minEdge = 1.8) {
  if (ring.length <= 4) return ring;
  const out = [];
  for (const p of ring) {
    const prev = out.length ? out[out.length - 1] : null;
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < minEdge) continue;
    out.push(p);
  }
  if (out.length > 2 && Math.hypot(out[0].x - out[out.length - 1].x, out[0].y - out[out.length - 1].y) < minEdge) out.pop();
  return out.length >= 3 ? out : ring;
}

function drawGhibliPitchedRoof(out, ring, rcX, rcY, roofCol, opts) {
  const { apexH = 7.5, hasChimney = false, ridgeAxis = null, rnd } = opts;
  const pts = simplifyCorners(ring, 1.8);
  const n = pts.length;
  if (n < 3) return;
  let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const p of pts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
  const rw = Math.max(1, x1 - x0), rh = Math.max(1, y1 - y0);
  const aspect = ridgeAxis ? ridgeAxis.lenU / Math.max(1, ridgeAxis.lenV) : Math.max(rw, rh) / Math.min(rw, rh);
  const useRidge = aspect >= 1.3 && (ridgeAxis ? ridgeAxis.lenV >= 5 : Math.min(rw, rh) >= 5);

  const corners = pts.map(p => ({ x: rcX + (p.x - rcX) * 1.05, y: rcY + (p.y - rcY) * 1.05 }));
  let rA, rB;
  if (useRidge && ridgeAxis) {
    const hs = Math.max(2, (ridgeAxis.lenU - ridgeAxis.lenV * 0.6) * 0.5);
    rA = { x: rcX - ridgeAxis.ux * hs, y: rcY - ridgeAxis.uy * hs - apexH };
    rB = { x: rcX + ridgeAxis.ux * hs, y: rcY + ridgeAxis.uy * hs - apexH };
  } else if (useRidge) {
    rA = rw >= rh ? { x: rcX - rw * 0.25, y: rcY - apexH } : { x: rcX, y: rcY - rh * 0.25 - apexH };
    rB = rw >= rh ? { x: rcX + rw * 0.25, y: rcY - apexH } : { x: rcX, y: rcY + rh * 0.25 - apexH };
  } else {
    rA = { x: rcX, y: rcY - apexH };
    rB = rA;
  }
  const nearR = (p) => (!useRidge || Math.hypot(p.x - rA.x, p.y - rA.y) <= Math.hypot(p.x - rB.x, p.y - rB.y)) ? rA : rB;
  let a2 = 0;
  for (let i = 0; i < n; i++) { const pa = corners[i], pb = corners[(i + 1) % n]; a2 += pa.x * pb.y - pb.x * pa.y; }
  const ori = a2 > 0 ? 1 : -1;

  const facets = [];
  for (let i = 0; i < n; i++) {
    const a = corners[i], b = corners[(i + 1) % n], ta = nearR(a), tb = nearR(b);
    const ex = b.x - a.x, ey = b.y - a.y, el = Math.hypot(ex, ey) || 1;
    const nx = ori > 0 ? ey / el : -ey / el, ny = ori > 0 ? -ex / el : ex / el;
    const lit = clamp(0.32 + 0.68 * (nx * SUN.x + ny * SUN.y), 0, 1);
    const col = mix(shade(roofCol, 0.78), mix(roofCol, M.cream, 0.30), lit);
    facets.push({ a, b, ta, tb, col, ym: (a.y + b.y + ta.y + tb.y) * 0.25 });
  }
  facets.sort((u, v) => u.ym - v.ym);
  for (const fc of facets) {
    const ptsF = fc.ta === fc.tb ? [fc.a, fc.b, fc.ta] : [fc.a, fc.b, fc.tb, fc.ta];
    out.push('<path d="' + polyD(ptsF) + '" fill="' + fc.col + '" stroke="' + M.ink + '" stroke-opacity="0.26" stroke-width="0.55" stroke-linejoin="round"/>');
  }
  if (useRidge) {
    out.push('<path d="M' + f1(rA.x) + "," + f1(rA.y) + "L" + f1(rB.x) + "," + f1(rB.y) + '" stroke="' + M.cream + '" stroke-width="1.0" stroke-linecap="round"/>');
  }
  if (hasChimney && Math.min(rw, rh) >= 8) {
    const chX = rA.x + (rB.x - rA.x) * (rnd ? 0.3 + rnd() * 0.4 : 0.35);
    const chY = rA.y + (rB.y - rA.y) * 0.35;
    out.push('<rect x="' + f1(chX - 1.3) + '" y="' + f1(chY - 3.2) + '" width="2.6" height="3.2" fill="' + M.blush + '" stroke="' + M.ink + '" stroke-width="0.55"/>');
    out.push('<rect x="' + f1(chX - 1.6) + '" y="' + f1(chY - 3.7) + '" width="3.2" height="0.9" fill="' + M.cream + '" stroke="' + M.ink + '" stroke-width="0.4"/>');
  }
}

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
  const rStyle = theme?.roofStyle || "";
  const base = use === "sporting" ? pick([M.cream, M.parchment, M.stone], rnd)
    : theme?.walls ? pick(theme.walls, rnd) : pick(WALL_SETS, rnd);
  const rRoll = rnd();
  // Restrict verdigris-copper domes to true landmarks / large civic buildings so domes feel regal, not noisy
  const isCopper = use === "commercial" ? (areaPx >= 360 && rRoll < 0.38) : rStyle === "dome" ? (areaPx >= 320 && rRoll < 0.32) : (hpx >= 24 && areaPx >= 360 && rRoll < 0.25);
  const roofCol = theme?.roofs ? pick(theme.roofs, rnd) : (isCopper ? pick(ROOF_COPPER, rnd) : rRoll < 0.65 ? pick(ROOF_TERRA, rnd) : pick(ROOF_SLATE, rnd));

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
      const nx = ori > 0 ? ey / el : -ey / el, ny = ori > 0 ? -ex / el : ex / el;
      if ((nx * vx + ny * vy) / vl <= 0.03) continue;
      const lit = clamp(0.35 + 0.65 * (nx * SUN.x + ny * SUN.y), 0, 1);
      const wallCol = mix(shade(base, 0.82), mix(base, M.cream, 0.28), lit);
      const quad = [pa, pb, { x: pb.x + rdx, y: pb.y + rdy }, { x: pa.x + rdx, y: pa.y + rdy }];
      wallQuads.push(quad);
      addPoly(wallFill, wallCol, quad);

      const ux = ex / el, uy = ey / el;
      const wpt = (sPx, eFrac) => ({ x: pa.x + ux * sPx + rdx * eFrac, y: pa.y + uy * sPx + rdy * eFrac });
      const eQuad = (s0, s1, e0, e1) => [wpt(s0, e0), wpt(s1, e0), wpt(s1, e1), wpt(s0, e1)];

      const nFloors = clamp(Math.round(hpx / 4.4), 1, 15);
      const cbPx = clamp(Math.round(hpx * 0.10), 1, 3);
      const cbFrac = Math.min(0.32, cbPx / hpx);
      const rowSpan = (1 - cbFrac) / nFloors;
      const fpx = hpx * rowSpan;

      addPoly(corniceFill, mix(base, M.cream, 0.40), eQuad(0, el, 1 - cbFrac, 1));
      addPoly(baseFill, shade(base, 0.62), eQuad(0, el, 0, Math.max(1 / hpx, 0.025)));

      if (use === "sporting") {
        const nTiers = clamp(Math.round(hpx / 5.5), 1, 5);
        for (let r = 0; r < nTiers; r++) {
          const e0 = 0.14 + (r / nTiers) * 0.72, e1 = e0 + 0.08;
          addPoly(winFill, M.slateDeep, eQuad(0.8, Math.max(1.2, el - 0.8), e0, e1));
        }
      } else if (el >= 4) {
        const wwPx = clamp(Math.round(fpx * 0.82), 2, 5);
        const gapPx = Math.max(1, Math.round(wwPx * 0.55));
        const step = wwPx + gapPx;
        const nCols = Math.max(1, Math.floor((el - gapPx) / step));
        const ww = Math.min(wwPx, Math.max(1.5, el - 1.5));
        const pad = Math.max(0.5, (el - (nCols * step - gapPx)) / 2);

        for (let r = 0; r < nFloors; r++) {
          const eTop = 1 - cbFrac - r * rowSpan;
          const wh = rowSpan * 0.58, e1 = eTop - rowSpan * 0.20, e0 = e1 - wh;
          if (use === "retail" && r === nFloors - 1) {
            addPoly(corniceFill, pick([M.terra, M.copper, M.autumn], rnd), eQuad(0.5, Math.max(1, el - 0.5), e1, Math.min(1, e1 + rowSpan * 0.24)));
          }
          for (let c = 0; c < nCols; c++) {
            const s = pad + c * step, g = rnd();
            const fill = (use === "retail" && r === nFloors - 1) ? M.goldLit
              : g < 0.24 ? M.goldLit : g < 0.36 ? M.amber : g < 0.56 ? M.copperDark : M.slateDeep;
            addPoly(winFill, fill, eQuad(s, s + ww, e0, e1));
            if (fpx >= 4.2 && rnd() < 0.78) {
              const sh = clamp(1.0 / hpx, 0.008, 0.2);
              addPoly(sillFill, M.cream, eQuad(s - 0.5, s + ww + 0.5, Math.max(0.002, e0 - sh), e0));
            }
          }
        }
      }
      lines.push("M" + f1(pa.x + rdx) + "," + f1(pa.y + rdy) + "L" + f1(pb.x + rdx) + "," + f1(pb.y + rdy));
    }
  }

  // ---- Storybook Ghibli Roof (pitched terracotta/slate OR verdigris copper dome/clocktower spire) ----
  const rcX = cx + rdx, rcY = cy + rdy;
  const minDim = Math.min(rw, rh);
  const apexH = clamp(minDim * (rStyle === "steep" ? 0.42 : 0.30), 3.5, rStyle === "steep" ? 15.0 : 11.5);

  if (use === "sporting") {
    drawSportingGrandstandSvg(roofOut, roofRings, rcX, rcY, rw, rh, hpx, "magical", rnd);
  } else if (use === "retail" && minDim >= 8 && areaPx >= 90) {
    roofOut.push('<path d="' + ringsD(roofRings) + '" fill="' + M.parchment + '" fill-rule="evenodd" stroke="' + M.ink + '" stroke-width="0.9"/>');
    drawRetailSkylightsSvg(roofOut, rcX, rcY, rw, rh, M.cream, M.copperLit, M.ink);
  } else if (isCopper && minDim >= 15 && areaPx >= 340 && rnd() < 0.65) {
    // Oxidized verdigris-copper rotunda dome (like studioghibli_ref_master.jpg!)
    roofOut.push('<path d="' + ringsD(roofRings) + '" fill="' + M.parchment + '" fill-rule="evenodd" stroke="' + M.ink + '" stroke-width="0.9"/>');
    const dr = clamp(minDim * 0.36, 4.5, 12.5);
    roofOut.push('<circle cx="' + f1(rcX) + '" cy="' + f1(rcY - 2) + '" r="' + f1(dr) + '" fill="' + M.copper + '" stroke="' + M.ink + '" stroke-width="0.9"/>');
    roofOut.push('<ellipse cx="' + f1(rcX) + '" cy="' + f1(rcY - 2) + '" rx="' + f1(dr * 0.45) + '" ry="' + f1(dr) + '" fill="none" stroke="' + M.copperDark + '" stroke-width="0.6"/>');
    roofOut.push('<circle cx="' + f1(rcX - dr * 0.25) + '" cy="' + f1(rcY - 2 - dr * 0.25) + '" r="' + f1(dr * 0.32) + '" fill="' + M.copperLit + '" fill-opacity="0.65"/>');
    roofOut.push('<path d="M' + f1(rcX) + "," + f1(rcY - 2 - dr) + "L" + f1(rcX) + "," + f1(rcY - 6 - dr) + '" stroke="' + M.ink + '" stroke-width="1.0"/>');
    roofOut.push('<circle cx="' + f1(rcX) + '" cy="' + f1(rcY - 6 - dr) + '" r="1.2" fill="' + M.goldLit + '" stroke="' + M.ink + '" stroke-width="0.4"/>');
  } else {
    drawGhibliPitchedRoof(roofOut, roofRings[0], rcX, rcY, roofCol, { apexH, hasChimney: rnd() < 0.55, rnd });
  }

  // Tall towers get a charming verdigris-copper clocktower lantern + spire (never on open-air sporting grounds)
  if (use !== "sporting" && hMeters >= 65 && areaPx >= 110) {
    const fac = 0.52;
    const lantern = rings[0].map(p => ({ x: cx + (p.x - cx) * fac + rdx, y: cy + (p.y - cy) * fac + rdy - apexH * 0.6 }));
    drawGhibliPitchedRoof(roofOut, lantern, rcX, rcY - apexH * 0.6, M.copper, { apexH: clamp(apexH * 1.1, 6, 14), hasChimney: false, rnd });
    roofOut.push('<path d="M' + f1(rcX) + "," + f1(rcY - apexH * 1.6) + "L" + f1(rcX) + "," + f1(rcY - apexH * 1.6 - 7) + '" stroke="' + M.ink + '" stroke-width="1.2"/>');
    roofOut.push('<circle cx="' + f1(rcX) + '" cy="' + f1(rcY - apexH * 1.6 - 7) + '" r="1.3" fill="' + M.goldLit + '" stroke="' + M.ink + '" stroke-width="0.45"/>');
  }

  const underCol = shade(mix(roofCol, base, 0.5), 0.78);
  const under = [
    '<path d="' + ringsD(rings) + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.3" stroke-linejoin="round"/>',
    '<path d="' + wallQuads.map(polyD).join("") + '" fill="' + underCol + '" stroke="' + underCol + '" stroke-width="1.3" stroke-linejoin="round"/>',
    '<path d="' + ringsD(roofRings) + '" fill="' + underCol + '" fill-rule="evenodd" stroke="' + underCol + '" stroke-width="1.3" stroke-linejoin="round"/>',
  ];
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
    under.join("") + mapPaths(wallFill) + mapPaths(winFill) + mapPaths(sillFill) +
    mapPaths(corniceFill) + mapPaths(baseFill, ' fill-opacity="0.7"') +
    '<path d="' + lines.join("") + '" fill="none" stroke="' + M.cream + '" stroke-opacity="0.5" stroke-width="0.7"/>' +
    roofOut.join("") + "</svg>"
  );
}

export function makeSlabRoofSvg(seed, slab, crop) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const { w: W, h: H, ox, oy } = crop;
  const ring = slab.ring.map(p => ({ x: p.x - ox, y: p.y - oy }));
  const rcX = slab.cx - ox, rcY = slab.cy - oy;
  const roofCol = pick([...ROOF_TERRA, ...ROOF_COPPER], rnd);
  const out = ['<path d="' + polyD(ring) + '" fill="' + M.ink + '" stroke="' + M.ink + '" stroke-width="1.1"/>'];
  drawGhibliPitchedRoof(out, ring, rcX, rcY, roofCol, {
    apexH: clamp(Math.min(slab.lenU, slab.lenV) * 0.30, 4.5, 11), hasChimney: true, ridgeAxis: slab.major, rnd,
  });
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' + out.join("") + "</svg>";
}

// Storybook Limestone & Verdigris-Copper Archway with warm lanterns & autumn foliage on CBD roads
export function makeCbdGateSvg(gate, crop) {
  const { w: W, h: H, ox, oy } = crop;
  const cx = gate.x - ox, cy = gate.y - oy;
  const { px, py, spanPx, hpx } = gate;
  const lift = (pt, h) => ({ x: pt.x - 0.16 * h, y: pt.y - h });
  const along = (t) => ({ x: cx + px * (t * spanPx * 0.5), y: cy + py * (t * spanPx * 0.5) });
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">'];
  for (const t of [-0.92, 0.92]) {
    const b = along(t), top = lift(b, hpx * 0.88);
    out.push('<path d="M' + f1(b.x) + "," + f1(b.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + M.ink + '" stroke-width="4.0" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(b.x) + "," + f1(b.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + M.cream + '" stroke-width="2.4" stroke-linecap="round"/>');
  }
  const a = lift(along(-0.98), hpx * 0.65), b = lift(along(0.98), hpx * 0.65);
  const c = lift(along(0.98), hpx * 0.92), d = lift(along(-0.98), hpx * 0.92);
  const peak = lift(along(0), hpx * 1.16);
  out.push('<polygon points="' + [a, b, c, peak, d].map(p => f1(p.x) + "," + f1(p.y)).join(" ") + '" fill="' + M.copper + '" stroke="' + M.ink + '" stroke-width="0.8" stroke-linejoin="round"/>');
  // Warm golden lanterns & autumn leaf clusters
  for (const t of [-0.55, 0, 0.55]) {
    const lp = lift(along(t), hpx * 0.60);
    out.push('<circle cx="' + f1(lp.x) + '" cy="' + f1(lp.y) + '" r="1.5" fill="' + M.goldLit + '" stroke="' + M.ink + '" stroke-width="0.45"/>');
  }
  out.push("</svg>");
  return out.join("");
}
