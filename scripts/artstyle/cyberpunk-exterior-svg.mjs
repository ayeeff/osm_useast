#!/usr/bin/env node
// scripts/artstyle/cyberpunk-exterior-svg.mjs
// Cyberpunk nocturnal exterior skin calibrated to D:\github\imageschedule2\cyberpunk_ref*.jpg:
// dark slate/indigo/gunmetal towers, glowing cyan/magenta/amber neon storefronts & window grids,
// ribbed glass domes, tech roof decks, neon-tipped spires, and CBD neon cyber-gantry arches.
import { drawSportingGrandstandSvg, drawRetailSkylightsSvg } from "../lib/building_use.mjs";

export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const C = {
  ink: "#0c1222", dark1: "#171e31", dark2: "#21283d", dark3: "#283247",
  slate1: "#2d3f56", slate2: "#465d75", slate3: "#485465", grey1: "#404757",
  grey2: "#646a73", grey3: "#717b80", grey4: "#7f898e", silver: "#a4abb0", pale: "#d7dce0",
  violet1: "#3a2748", violet2: "#622f5b",
  neonPink: "#e058b8", neonMag: "#c268a0", neonCyan: "#4de0e8", tealGlow: "#4f9da5",
  neonAmber: "#f2b84b", deepTeal: "#143445", steelBlue: "#3e617c",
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

const WALL_SETS = {
  tower: [C.dark2, C.dark3, C.slate1, C.deepTeal, C.violet1, mix(C.slate1, C.dark2, 0.5)],
  mid: [C.grey1, C.slate3, C.dark3, C.slate1, C.violet1, mix(C.grey1, C.violet2, 0.25)],
  metal: [C.slate2, C.grey2, C.slate3, C.steelBlue, C.grey3],
};
const ROOF_SETS = [C.dark2, C.dark3, C.grey1, C.slate3, C.slate1, mix(C.grey1, C.violet1, 0.35)];
const NEON = [C.neonPink, C.neonCyan, C.neonMag, C.tealGlow, C.neonAmber];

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
  const cls = use === "commercial" ? "tower" : use === "sporting" ? "metal" : hpx >= 20 ? "tower" : rnd() < 0.65 ? "mid" : "metal";
  const base = (theme?.walls && rnd() < 0.85) ? pick(theme.walls, rnd) : pick(WALL_SETS[cls], rnd);
  const roofCol = (theme?.roofs && rnd() < 0.85) ? pick(theme.roofs, rnd) : pick(ROOF_SETS, rnd);
  const accent = (theme?.neon && rnd() < 0.85) ? theme.neon[0] : pick(NEON, rnd);
  const accent2 = theme?.neon ? pick(theme.neon, rnd) : pick(NEON, rnd);

  const wallFill = new Map(), corniceFill = new Map(), winFill = new Map(), neonFill = new Map(), baseFill = new Map();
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
      const lit = clamp(0.22 + 0.78 * (nx * SUN.x + ny * SUN.y), 0, 1);
      // Strong sunlit-vs-shadow metallic facade contrast so 3D tower volumes pop against dark streets
      const wallCol = mix(shade(base, 0.70), mix(base, C.pale, 0.44), lit);
      const quad = [pa, pb, { x: pb.x + rdx, y: pb.y + rdy }, { x: pa.x + rdx, y: pa.y + rdy }];
      wallQuads.push(quad);
      addPoly(wallFill, wallCol, quad);

      const ux = ex / el, uy = ey / el;
      const wpt = (sPx, eFrac) => ({ x: pa.x + ux * sPx + rdx * eFrac, y: pa.y + uy * sPx + rdy * eFrac });
      const eQuad = (s0, s1, e0, e1) => [wpt(s0, e0), wpt(s1, e0), wpt(s1, e1), wpt(s0, e1)];

      const nFloors = clamp(Math.round(hpx / 4.4), 1, 16);
      const cbPx = clamp(Math.round(hpx * 0.08), 1, 3);
      const cbFrac = Math.min(0.30, cbPx / hpx);
      const rowSpan = (1 - cbFrac) / nFloors;
      const fpx = hpx * rowSpan;

      addPoly(corniceFill, mix(base, C.pale, 0.42), eQuad(0, el, 1 - cbFrac, 1));
      addPoly(baseFill, C.ink, eQuad(0, el, 0, Math.max(1 / hpx, 0.025)));

      // Vertical neon edge pipe on tall towers
      if (cls === "tower" && el >= 6 && rnd() < 0.45) {
        addPoly(neonFill, accent, eQuad(0, Math.min(1.4, el * 0.12), 0.06, 0.94));
      }

      if (use === "sporting") {
        const nTiers = clamp(Math.round(hpx / 5.5), 1, 5);
        for (let r = 0; r < nTiers; r++) {
          const e0 = 0.14 + (r / nTiers) * 0.72, e1 = e0 + 0.08;
          addPoly(neonFill, r === nTiers - 1 ? accent : C.deepTeal, eQuad(0.8, Math.max(1.2, el - 0.8), e0, e1));
        }
      } else if (el >= 4) {
        const wwPx = clamp(Math.round(fpx * 1.05), 2, 5);
        const gapPx = Math.max(1, Math.round(wwPx * 0.3));
        const step = wwPx + gapPx;
        const nCols = Math.max(1, Math.floor((el - gapPx) / step));
        const ww = Math.min(wwPx, Math.max(1.5, el - 1.5));
        const pad = Math.max(0.5, (el - (nCols * step - gapPx)) / 2);

        for (let r = 0; r < nFloors; r++) {
          const eTop = 1 - cbFrac - r * rowSpan;
          const isGround = r === nFloors - 1;
          if (isGround && el >= 5 && rnd() < (use === "retail" ? 0.96 : use === "residential" ? 0.25 : 0.65)) {
            // Glowing neon storefront banner (signature cyberpunk_ref_master motif)
            const pe0 = eTop - rowSpan * 0.78, pe1 = eTop - rowSpan * 0.16;
            addPoly(winFill, C.dark1, eQuad(1, el - 1, pe0, pe1));
            addPoly(neonFill, rnd() < 0.6 ? accent : accent2, eQuad(1.4, el - 1.4, pe1 - rowSpan * 0.22, pe1 + rowSpan * 0.08));
            continue;
          }
          const wh = rowSpan * 0.65, e1 = eTop - rowSpan * 0.18, e0 = e1 - wh;
          for (let c = 0; c < nCols; c++) {
            const s = pad + c * step, g = rnd();
            let fill;
            if (g < 0.10) fill = C.neonCyan;
            else if (g < 0.16) fill = C.neonPink;
            else if (g < 0.22) fill = C.neonAmber;
            else if (g < 0.42) fill = C.tealGlow;
            else fill = g < 0.7 ? C.dark1 : C.deepTeal;
            addPoly(winFill, fill, eQuad(s, s + ww, e0, e1));
          }
        }
      }
      lines.push("M" + f1(pa.x + rdx) + "," + f1(pa.y + rdy) + "L" + f1(pb.x + rdx) + "," + f1(pb.y + rdy));
    }
  }

  // ---- Cyberpunk roof by building use: sporting = neon arena bowl, retail = neon skylight bays, commercial = cyber-dome/spire ----
  const rcX = cx + rdx, rcY = cy + rdy;
  const insetRings = roofRings.map(r => r.map(p => ({ x: rcX + (p.x - rcX) * 0.85, y: rcY + (p.y - rcY) * 0.85 })));
  const roofD = ringsD(roofRings), innerD = ringsD(insetRings);
  const minDim = Math.min(rw, rh);
  if (use === "sporting") {
    drawSportingGrandstandSvg(roofOut, roofRings, rcX, rcY, rw, rh, hpx, "cyberpunk", rnd);
  } else {
  const roofLit = mix(roofCol, C.slate2, 0.30);
  roofOut.push('<path d="' + roofD + '" fill="' + roofLit + '" fill-rule="evenodd"/>');
  roofOut.push('<path d="' + innerD + '" fill="' + shade(roofLit, 0.78) + '" fill-rule="evenodd" stroke="' + mix(roofLit, C.pale, 0.45) + '" stroke-width="0.8"/>');

  if (use === "retail") {
    drawRetailSkylightsSvg(roofOut, rcX, rcY, rw, rh, accent, C.deepTeal, C.ink);
  } else if (minDim >= 13 && areaPx >= 240 && rnd() < (use === "commercial" || rStyle === "dome" ? 0.58 : 0.18)) {
    const dr = clamp(minDim * 0.30, 4.5, 11);
    roofOut.push('<circle cx="' + f1(rcX) + '" cy="' + f1(rcY) + '" r="' + f1(dr) + '" fill="' + C.steelBlue + '" stroke="' + C.ink + '" stroke-width="0.9"/>');
    roofOut.push('<ellipse cx="' + f1(rcX) + '" cy="' + f1(rcY) + '" rx="' + f1(dr * 0.55) + '" ry="' + f1(dr) + '" fill="none" stroke="' + C.pale + '" stroke-opacity="0.45" stroke-width="0.6"/>');
    roofOut.push('<circle cx="' + f1(rcX - dr * 0.22) + '" cy="' + f1(rcY - dr * 0.22) + '" r="' + f1(dr * 0.28) + '" fill="' + C.neonCyan + '" fill-opacity="0.45"/>');
  } else if (minDim >= 8 && areaPx >= 100) {
    // Glowing tech skylight / neon strip + dark HVAC box
    const uw = clamp(minDim * 0.28, 2.5, 8), uh = clamp(uw * 0.55, 1.8, 5);
    roofOut.push('<rect x="' + f1(rcX - uw / 2) + '" y="' + f1(rcY - uh / 2) + '" width="' + f1(uw) + '" height="' + f1(uh) + '" fill="' + C.dark1 + '" stroke="' + accent + '" stroke-width="0.7"/>');
  }

  roofOut.push('<path d="' + roofD + '" fill="none" fill-rule="evenodd" stroke="' + C.ink + '" stroke-width="1.0" stroke-linejoin="round"/>');
  if (rnd() < (rStyle === "grid" || rStyle === "brutalist" ? 0.85 : 0.55)) {
    roofOut.push('<path d="' + innerD + '" fill="none" fill-rule="evenodd" stroke="' + accent + '" stroke-opacity="0.55" stroke-width="0.55"/>');
  }

  // Tall tower setback + neon-lit antenna spire
  if (hMeters >= (rStyle === "spire" ? 45 : 65) && areaPx >= 110) {
    const fac = hMeters >= 140 ? 0.50 : 0.62;
    const pent = rings.map(r => r.map(p => ({ x: cx + (p.x - cx) * fac + rdx, y: cy + (p.y - cy) * fac + rdy - 3.5 })));
    roofOut.push('<path d="' + ringsD(pent) + '" fill="' + C.dark2 + '" fill-rule="evenodd" stroke="' + accent + '" stroke-width="0.85"/>');
    if (hMeters >= (rStyle === "spire" ? 75 : 120)) {
      roofOut.push('<path d="M' + f1(rcX) + "," + f1(rcY - 3) + "L" + f1(rcX - 2.0) + "," + f1(rcY - 17) + '" stroke="' + C.silver + '" stroke-width="1.3" stroke-linecap="round"/>');
      roofOut.push('<circle cx="' + f1(rcX - 2.0) + '" cy="' + f1(rcY - 17) + '" r="1.4" fill="' + accent + '"/>');
    }
  }
  }

  const under = [
    '<path d="' + ringsD(rings) + '" fill="' + C.ink + '" fill-rule="evenodd" stroke="' + C.ink + '" stroke-width="1.4" stroke-linejoin="round"/>',
    '<path d="' + wallQuads.map(polyD).join("") + '" fill="' + C.ink + '" stroke="' + C.ink + '" stroke-width="1.4" stroke-linejoin="round"/>',
    '<path d="' + roofD + '" fill="' + C.ink + '" fill-rule="evenodd" stroke="' + C.ink + '" stroke-width="1.4" stroke-linejoin="round"/>',
  ];

  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
    under.join("") + mapPaths(wallFill) + mapPaths(winFill) + mapPaths(neonFill) +
    mapPaths(corniceFill) + mapPaths(baseFill, ' fill-opacity="0.75"') +
    '<path d="' + lines.join("") + '" fill="none" stroke="' + mix(base, C.neonCyan, 0.55) + '" stroke-opacity="0.72" stroke-width="0.9"/>' +
    roofOut.join("") + "</svg>"
  );
}

export function makeSlabRoofSvg(seed, slab, crop) {
  const rnd = mulberry32((Math.imul(((seed >>> 0) || 1), 2654435761)) >>> 0);
  const { w: W, h: H, ox, oy } = crop;
  const ring = slab.ring.map(p => ({ x: p.x - ox, y: p.y - oy }));
  const rcX = slab.cx - ox, rcY = slab.cy - oy;
  const inset = ring.map(p => ({ x: rcX + (p.x - rcX) * 0.82, y: rcY + (p.y - rcY) * 0.82 }));
  const accent = pick(NEON, rnd);
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">' +
    '<path d="' + polyD(ring) + '" fill="' + C.dark2 + '" stroke="' + C.ink + '" stroke-width="1.2"/>' +
    '<path d="' + polyD(inset) + '" fill="' + C.slate1 + '" stroke="' + accent + '" stroke-width="0.8"/>' +
    '<circle cx="' + f1(rcX) + '" cy="' + f1(rcY) + '" r="' + f1(clamp(Math.min(slab.lenU, slab.lenV) * 0.22, 2.5, 7)) + '" fill="' + C.dark1 + '" stroke="' + C.neonCyan + '" stroke-width="0.7"/>' +
    "</svg>"
  );
}

// Cyberpunk Neon Holo-Gantry Arch spanning CBD roads
export function makeCbdGateSvg(gate, crop) {
  const { w: W, h: H, ox, oy } = crop;
  const cx = gate.x - ox, cy = gate.y - oy;
  const { px, py, spanPx, hpx } = gate;
  const lift = (pt, h) => ({ x: pt.x - 0.16 * h, y: pt.y - h });
  const along = (t) => ({ x: cx + px * (t * spanPx * 0.5), y: cy + py * (t * spanPx * 0.5) });
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">'];
  // Dark steel truss pillars
  for (const t of [-0.95, 0.95]) {
    const b = along(t), top = lift(b, hpx * 0.92);
    out.push('<path d="M' + f1(b.x) + "," + f1(b.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + C.ink + '" stroke-width="3.6" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(b.x) + "," + f1(b.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + C.slate2 + '" stroke-width="2.0" stroke-linecap="round"/>');
  }
  const a = lift(along(-1.02), hpx * 0.68), b = lift(along(1.02), hpx * 0.68);
  const c = lift(along(1.02), hpx * 0.96), d = lift(along(-1.02), hpx * 0.96);
  out.push('<polygon points="' + [a, b, c, d].map(p => f1(p.x) + "," + f1(p.y)).join(" ") + '" fill="' + C.dark1 + '" stroke="' + C.neonCyan + '" stroke-width="0.9"/>');
  const sA = lift(along(-0.78), hpx * 0.82), sB = lift(along(0.78), hpx * 0.82);
  out.push('<path d="M' + f1(sA.x) + "," + f1(sA.y) + "L" + f1(sB.x) + "," + f1(sB.y) + '" stroke="' + C.neonPink + '" stroke-width="2.2" stroke-linecap="round"/>');
  out.push('<path d="M' + f1(sA.x) + "," + f1(sA.y) + "L" + f1(sB.x) + "," + f1(sB.y) + '" stroke="' + C.pale + '" stroke-width="0.7" stroke-linecap="round"/>');
  out.push("</svg>");
  return out.join("");
}
