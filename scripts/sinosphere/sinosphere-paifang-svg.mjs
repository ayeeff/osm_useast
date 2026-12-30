#!/usr/bin/env node
// sinosphere-paifang-svg.mjs
// Generates Chinatown Paifang (牌坊) entrance gates spanning major roads ONLY in/around the CBD.
// Modeled after traditional Chinatown gates: 4 vermilion red columns on stone plinths, cobalt-blue
// crossbeams with gold/cream lattice trim, central red-and-gold plaque, hanging red lanterns, and
// 3-tier staggered upturned terracotta-red pagoda roofs with ivory/gold ridge horns & crest.
import { drawRoofRidgeDragons } from "./sinosphere-dragon-svg.mjs";

const P = {
  ink: "#231f19",
  redBright: "#c82d24",
  redMid: "#a35042",
  redDark: "#7a231c",
  blueBeam: "#2a5e78",
  blueDark: "#1e4459",
  blueLight: "#437f9c",
  tileTop: "#c44d39",
  tileLit: "#d96348",
  tileDark: "#8f3224",
  cream: "#f8efca",
  gold: "#f1c87a",
  brass: "#d8ae63",
  plinth: "#d5cfb8",
  lantern: "#e33b2b",
};

const f1 = (n) => String(Math.round(n * 10) / 10);
const poly = (pts, extra) => '<polygon points="' + pts.map(p => f1(p.x) + "," + f1(p.y)).join(" ") + '" ' + extra + "/>";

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

// Select CBD-only road gate placements from Overture transportation `segment` layer + cell buildings.
// Returns array of { x, y, px, py, spanPx, hpx, seed } where (px, py) is unit vector ACROSS the road.
export function selectCbdGateSites(segLayer, feats, opts = {}) {
  const size = opts.size ?? 1024;
  // District-level gating: do not switch gate presence on/off at a cell-wide count
  // threshold. Local density + world-anchored road sampling keeps neighbouring
  // cells consistent across tile seams.
  const minCellTall = opts.minCellTall ?? 0;
  const minLocalTall = opts.minLocalTall ?? 4;    // local 150px radius must have >=4 buildings >= 32m
  const minSpacing = opts.minSpacing ?? 230;      // spacing between gates so only iconic CBD entrances get them
  const maxGates = opts.maxGates ?? 6;
  const margin = opts.margin ?? 48;

  if (!segLayer || !feats || feats.length === 0) return [];
  if (minCellTall > 0 && feats.filter(f => f.hgt >= 40).length < minCellTall) return [];

  const tallLocal = feats.filter(f => f.hgt >= 32);
  const sc = size / segLayer.extent;
  const allowedClasses = new Set(["primary", "secondary", "tertiary"]);
  const candidates = [];

  for (let i = 0; i < segLayer.length; i++) {
    const ft = segLayer.feature(i);
    if (ft.type !== 2) continue;
    const props = ft.properties || {};
    if (props.subtype !== "road" || !allowedClasses.has(props.class)) continue;
    // skip tunnels / bridges if flagged in road_flags
    if (typeof props.road_flags === "string" && (props.road_flags.includes("is_tunnel") || props.road_flags.includes("is_bridge"))) continue;

    const geom = ft.loadGeometry();
    for (const line of geom) {
      for (let k = 0; k < line.length - 1; k++) {
        const ax = line[k].x * sc, ay = line[k].y * sc;
        const bx = line[k + 1].x * sc, by = line[k + 1].y * sc;
        const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
        if (len < 22) continue;
        const mx = (ax + bx) * 0.5, my = (ay + by) * 0.5;
        if (mx < margin || mx > size - margin || my < margin || my > size - margin) continue;

        // CBD density check around this road midpoint
        let nearTall = 0, hSum = 0;
        for (const b of tallLocal) {
          const d = Math.hypot(b.cx - mx, b.cy - my);
          if (d <= 155) { nearTall++; hSum += b.hgt; }
        }
        if (nearTall < minLocalTall) continue;

        // Ensure gate midpoint doesn't sit inside any building footprint
        let hitsBuilding = false;
        for (const b of feats) {
          if (!pointInBox(mx, my, b.box, 4)) continue;
          if (b.rings && b.rings[0] && pointInRing(b.rings[0], mx, my)) { hitsBuilding = true; break; }
        }
        if (hitsBuilding) continue;

        // Perpendicular unit vector across road, normalized so px >= 0 (consistent left-to-right ordering)
        let px = -dy / len, py = dx / len;
        if (px < 0 || (Math.abs(px) < 1e-4 && py < 0)) { px = -px; py = -py; }
        const classBoost = props.class === "primary" ? 1.35 : props.class === "secondary" ? 1.15 : 1.0;
        const spanPx = props.class === "primary" ? 26 : props.class === "secondary" ? 22 : 19;
        candidates.push({
          x: mx, y: my, px, py, spanPx,
          hpx: props.class === "primary" ? 16 : 14,
          score: hSum * classBoost,
          roadClass: props.class,
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const chosen = [];
  for (const c of candidates) {
    if (chosen.length >= maxGates) break;
    if (chosen.some(g => Math.hypot(g.x - c.x, g.y - c.y) < minSpacing)) continue;
    chosen.push(c);
  }
  return chosen;
}

// Render one Chinatown Paifang (牌坊) entrance gate SVG centered at (cx, cy) inside a (W x H) crop.
export function makePaifangGateSvg(gate, crop) {
  const { w: W, h: H, ox, oy } = crop;
  const cx = gate.x - ox, cy = gate.y - oy;
  const { px, py, spanPx, hpx } = gate;
  // Same vertical extrusion direction as whitebox-topdown buildings
  const lift = (pt, h) => ({ x: pt.x - 0.16 * h, y: pt.y - h });
  const along = (t) => ({ x: cx + px * (t * spanPx * 0.5), y: cy + py * (t * spanPx * 0.5) });

  const out = [];
  out.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">');

  // 1) Cast shadow on asphalt road
  const sL = along(-1.12), sR = along(1.12);
  out.push('<path d="M' + f1(sL.x + 2) + "," + f1(sL.y + 2.5) + "L" + f1(sR.x + 2) + "," + f1(sR.y + 2.5) + '" stroke="' + P.ink + '" stroke-opacity="0.32" stroke-width="4.2" stroke-linecap="round"/>');

  // 4 column foot positions: outer-left (-1), inner-left (-0.42), inner-right (+0.42), outer-right (+1)
  const colPos = [-0.95, -0.44, 0.44, 0.95];
  const colH = [hpx * 0.72, hpx * 0.96, hpx * 0.96, hpx * 0.72];

  // 2) Draw pale stone plinth bases + bright vermilion red columns (proportional to hpx)
  const colScale = Math.max(1, hpx / 16);
  for (let i = 0; i < 4; i++) {
    const base = along(colPos[i]);
    const top = lift(base, colH[i]);
    const colW = ((i === 1 || i === 2) ? 2.5 : 2.0) * Math.pow(colScale, 0.65);
    out.push('<circle cx="' + f1(base.x) + '" cy="' + f1(base.y) + '" r="' + f1(colW * 0.95) + '" fill="' + P.plinth + '" stroke="' + P.ink + '" stroke-width="' + f1(0.6 * Math.sqrt(colScale)) + '"/>');
    out.push('<path d="M' + f1(base.x) + "," + f1(base.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + P.ink + '" stroke-width="' + f1(colW + 1.1 * Math.sqrt(colScale)) + '" stroke-linecap="round"/>');
    out.push('<path d="M' + f1(base.x) + "," + f1(base.y) + "L" + f1(top.x) + "," + f1(top.y) + '" stroke="' + P.redBright + '" stroke-width="' + f1(colW) + '" stroke-linecap="round"/>');
  }

  // Helper to draw a ribbon beam between span fraction t0..t1 at height h0..h1
  const sw = 0.6 * Math.sqrt(colScale);
  const beamPoly = (t0, t1, h0, h1, fill, strokeW = sw) => {
    const a = lift(along(t0), h0), b = lift(along(t1), h0);
    const c = lift(along(t1), h1), d = lift(along(t0), h1);
    return poly([a, b, c, d], 'fill="' + fill + '" stroke="' + P.ink + '" stroke-width="' + f1(strokeW) + '" stroke-linejoin="round"');
  };

  // 3) Cobalt-blue main crossbeams & flanking side beams (matching reference photo)
  out.push(beamPoly(-0.98, 0.98, hpx * 0.56, hpx * 0.72, P.blueBeam));
  out.push(beamPoly(-0.46, 0.46, hpx * 0.72, hpx * 0.94, P.blueDark));
  // Carved golden openwork ornament window inside upper center cobalt-blue arch
  out.push(beamPoly(-0.34, 0.34, hpx * 0.76, hpx * 0.89, P.brass, sw * 0.7));
  // Red-and-gold calligraphic frieze panels inside the main blue lintel
  out.push(beamPoly(-0.41, 0.41, hpx * 0.60, hpx * 0.70, P.redBright, sw * 0.7));
  const gA = lift(along(-0.92), hpx * 0.65), gB = lift(along(0.92), hpx * 0.65);
  out.push('<path d="M' + f1(gA.x) + "," + f1(gA.y) + "L" + f1(gB.x) + "," + f1(gB.y) + '" stroke="' + P.gold + '" stroke-width="' + f1(0.75 * Math.sqrt(colScale)) + '" stroke-dasharray="' + f1(2 * Math.sqrt(colScale)) + "," + f1(1.4 * Math.sqrt(colScale)) + '"/>');

  // 4) Suspended central "Chinatown" red-and-gold plaque (匾额) + hanging red lanterns
  out.push(beamPoly(-0.28, 0.28, hpx * 0.42, hpx * 0.58, P.redBright));
  const plA = lift(along(-0.21), hpx * 0.50), plB = lift(along(0.21), hpx * 0.50);
  out.push('<path d="M' + f1(plA.x) + "," + f1(plA.y) + "L" + f1(plB.x) + "," + f1(plB.y) + '" stroke="' + P.cream + '" stroke-width="' + f1(1.15 * Math.sqrt(colScale)) + '" stroke-linecap="round"/>');
  const lanR = 1.3 * Math.pow(colScale, 0.6);
  for (const lt of [-0.72, -0.34, 0.34, 0.72]) {
    const lp = lift(along(lt), hpx * 0.50);
    out.push('<circle cx="' + f1(lp.x) + '" cy="' + f1(lp.y) + '" r="' + f1(lanR) + '" fill="' + P.lantern + '" stroke="' + P.ink + '" stroke-width="' + f1(sw * 0.65) + '"/>');
    out.push('<circle cx="' + f1(lp.x - lanR * 0.22) + '" cy="' + f1(lp.y - lanR * 0.22) + '" r="' + f1(lanR * 0.32) + '" fill="' + P.gold + '"/>');
  }

  // 5) 3-tier staggered upturned terracotta-red pagoda roofs (left bay, right bay, raised center roof)
  const drawGateRoof = (t0, t1, hBase, roofH, isCenter) => {
    const horn = roofH * 0.52;
    const eL = lift(along(t0 - 0.13), hBase + horn); // dramatic upturned left horn
    const eR = lift(along(t1 + 0.13), hBase + horn); // dramatic upturned right horn
    const eMid = lift(along((t0 + t1) * 0.5), hBase - roofH * 0.15); // concave dipping center eave
    const rL = lift(along(t0 + 0.03), hBase + roofH + horn * 0.55);
    const rR = lift(along(t1 - 0.03), hBase + roofH + horn * 0.55);
    const rMid = lift(along((t0 + t1) * 0.5), hBase + roofH - roofH * 0.12);

    const dRoof =
      `M${f1(eL.x)},${f1(eL.y)} Q${f1(eMid.x)},${f1(eMid.y)} ${f1(eR.x)},${f1(eR.y)} ` +
      `L${f1(rR.x)},${f1(rR.y)} Q${f1(rMid.x)},${f1(rMid.y)} ${f1(rL.x)},${f1(rL.y)} Z`;
    out.push('<path d="' + dRoof + '" fill="' + (isCenter ? P.tileLit : P.tileTop) + '" stroke="' + P.ink + '" stroke-width="' + f1(sw * 1.1) + '" stroke-linejoin="round"/>');

    // Ribbed barrel tiles across the roof
    const nRibs = isCenter ? 8 : 5;
    for (let r = 1; r < nRibs; r++) {
      const f = r / nRibs;
      const bx = eL.x + (eR.x - eL.x) * f, by = eL.y + (eR.y - eL.y) * f + roofH * 0.12;
      const tx = rL.x + (rR.x - rL.x) * f, ty = rL.y + (rR.y - rL.y) * f;
      out.push('<path d="M' + f1(bx) + "," + f1(by) + "L" + f1(tx) + "," + f1(ty) + '" stroke="' + P.tileDark + '" stroke-width="' + f1(sw * 0.85) + '"/>');
    }

    // Ivory/cream curved upper ridge beam with upturned horn tips
    const dRidge = `M${f1(rL.x - horn * 0.35)},${f1(rL.y - horn * 0.35)} Q${f1(rMid.x)},${f1(rMid.y)} ${f1(rR.x + horn * 0.35)},${f1(rR.y - horn * 0.35)}`;
    out.push('<path d="' + dRidge + '" fill="none" stroke="' + P.ink + '" stroke-width="' + f1(sw * 3.0) + '" stroke-linecap="round"/>');
    out.push('<path d="' + dRidge + '" fill="none" stroke="' + P.cream + '" stroke-width="' + f1(sw * 1.7) + '" stroke-linecap="round"/>');

    // Central twin golden ridge dragons facing the flaming pearl on the main top Paifang roof
    if (isCenter) {
      drawRoofRidgeDragons(out, rL, rR, { scaleCol: "#2b5592" });
    }
  };

  drawGateRoof(-1.05, -0.42, hpx * 0.72, hpx * 0.22, false);
  drawGateRoof(0.42, 1.05, hpx * 0.72, hpx * 0.22, false);
  drawGateRoof(-0.56, 0.56, hpx * 0.94, hpx * 0.28, true);

  out.push("</svg>");
  return out.join("");
}
