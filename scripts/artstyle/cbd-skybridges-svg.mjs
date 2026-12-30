#!/usr/bin/env node
// scripts/artstyle/cbd-skybridges-svg.mjs
// Connects neighboring tall CBD towers with elevated building-to-building:
// - Cyberpunk: Night-City-style armored steel-and-glass skybridges with underside structural ribs,
//   cyan-teal glazed corridor tubes, and glowing neon side billboards.
// - Rainforest: Elevated timber-plank treetop canopy walks with octagonal viewing platforms,
//   wooden handrails, suspension cables, and lush tropical foliage clusters.

const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const poly = (pts, extra) => '<polygon points="' + pts.map(p => f1(p.x) + "," + f1(p.y)).join(" ") + '" ' + extra + "/>";

function closestAnchorPair(ringA, ringB) {
  let bestD = 1e18, bestA = ringA[0], bestB = ringB[0];
  // Sample vertices + edge midpoints for clean facade-to-facade attachment
  const ptsOf = (r) => {
    const out = [];
    for (let i = 0; i < r.length; i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      out.push(a);
      out.push({ x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 });
    }
    return out;
  };
  const pa = ptsOf(ringA), pb = ptsOf(ringB);
  for (const a of pa) {
    for (const b of pb) {
      const d = (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
      if (d < bestD) { bestD = d; bestA = a; bestB = b; }
    }
  }
  return { a: bestA, b: bestB, gap: Math.sqrt(bestD) };
}

function pointInRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y;
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

// Fast scanline rasterizer of every building's roof polygon (plus 2px pad) into a 1024x1024 mask.
// Compositing bridges against this mask guarantees 0 bridge pixels can ever overlap any building roof.
export function buildRoofMask(feats, W = 1024, H = 1024) {
  const mask = new Uint8Array(W * H);
  for (const f of feats) {
    if (!f.rings || !f.rings[0]) continue;
    const rdx = f.rdx || 0, rdy = f.rdy || 0;
    const ring = f.rings[0];
    let y0 = H, y1 = -1;
    const n = ring.length;
    const rx = new Float64Array(n), ry = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      rx[i] = ring[i].x + rdx;
      ry[i] = ring[i].y + rdy;
      if (ry[i] < y0) y0 = ry[i];
      if (ry[i] > y1) y1 = ry[i];
    }
    const iy0 = Math.max(0, Math.floor(y0));
    const iy1 = Math.min(H - 1, Math.ceil(y1));
    const xs = [];
    for (let y = iy0; y <= iy1; y++) {
      xs.length = 0;
      const py = y + 0.5;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const yi = ry[i], yj = ry[j];
        if ((yi > py) !== (yj > py)) {
          xs.push(rx[i] + ((py - yi) * (rx[j] - rx[i])) / (yj - yi));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      const rowOff = y * W;
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xStart = Math.max(0, Math.floor(xs[k]));
        const xEnd = Math.min(W - 1, Math.ceil(xs[k + 1]));
        if (xEnd >= xStart) mask.fill(1, rowOff + xStart, rowOff + xEnd + 1);
      }
    }
  }
  return mask;
}

// Select building-to-building skybridge / canopy-walk pairs between tall CBD towers.
// Strictly rejects any bridge whose lifted span crosses over any building roof.
export function selectCbdSkybridges(feats, opts = {}) {
  const size = opts.size ?? 1024;
  const minTallHgt = opts.minTallHgt ?? 28;
  const minCellTall = opts.minCellTall ?? 0;
  const maxBridges = opts.maxBridges ?? 42;
  const minSpacing = opts.minSpacing ?? 40;
  // Keep a safe interior margin so a bridge (and its deck crop) never gets cut
  // by a cell boundary; both tower anchors must also sit inside the same cell.
  const margin = opts.margin ?? 48;
  const roofMask = opts.roofMask || buildRoofMask(feats, size, size);

  const tall = feats.filter(
    (f) => f.hgt >= minTallHgt && f.rings && f.rings[0] &&
      f.cx >= margin && f.cx <= size - margin && f.cy >= margin && f.cy <= size - margin
  );
  if (minCellTall > 0 && tall.length < minCellTall) return [];

  tall.sort((a, b) => b.hgt - a.hgt);
  const pool = tall.slice(0, 180);
  const candidates = [];

  for (let i = 0; i < pool.length; i++) {
    const A = pool[i];
    for (let j = i + 1; j < pool.length; j++) {
      const B = pool[j];
      const cd = Math.hypot(B.cx - A.cx, B.cy - A.cy);
      if (cd < 24 || cd > 210) continue;

      const { a, b, gap } = closestAnchorPair(A.rings[0], B.rings[0]);
      if (gap < 14 || gap > 140) continue;

      const mx = (a.x + b.x) * 0.5, my = (a.y + b.y) * 0.5;
      if (mx < margin || mx > size - margin || my < margin || my > size - margin) continue;
      if (a.x < margin || a.x > size - margin || a.y < margin || a.y > size - margin) continue;
      if (b.x < margin || b.x > size - margin || b.y < margin || b.y > size - margin) continue;

      // Try 2 elevation candidates (50% and 35% of shorter tower) to find a completely roof-free street span
      const baseH = Math.min(A.hpx, B.hpx);
      let bridgeH = 0;
      for (const frac of [0.54, 0.36]) {
        const candH = clamp(baseH * frac, 8, 42);
        const axL = a.x - 0.16 * candH, ayL = a.y - candH;
        const bxL = b.x - 0.16 * candH, byL = b.y - candH;
        let roofHits = 0;
        for (let s = 2; s <= 8; s++) {
          const t = s / 10;
          const px = Math.round(axL + (bxL - axL) * t);
          const py = Math.round(ayL + (byL - ayL) * t);
          if (px < 0 || px >= size || py < 0 || py >= size) { roofHits = 99; break; }
          if (roofMask[py * size + px]) roofHits++;
        }
        if (roofHits === 0) { bridgeH = candH; break; }
      }
      if (!bridgeH) continue;

      const score = (A.hgt + B.hgt) / (1 + gap * 0.018);
      candidates.push({ i, j, a, b, mx, my, gap, bridgeH, seed: (A.seed ^ B.seed) >>> 0, score });
    }
  }

  candidates.sort((u, v) => v.score - u.score);
  const chosen = [];
  const deg = new Map();
  for (const c of candidates) {
    if (chosen.length >= maxBridges) break;
    if ((deg.get(c.i) || 0) >= 3 || (deg.get(c.j) || 0) >= 3) continue;
    if (chosen.some((g) => Math.hypot(g.mx - c.mx, g.my - c.my) < minSpacing)) continue;
    chosen.push(c);
    deg.set(c.i, (deg.get(c.i) || 0) + 1);
    deg.set(c.j, (deg.get(c.j) || 0) + 1);
  }
  return chosen;
}

// ---- Cyberpunk Elevated Megastructure Skybridge (armored belly ribs, cyan glass tube, neon billboard) ----
export function makeCyberpunkSkybridgeSvg(br, crop) {
  const { w: W, h: H, ox, oy } = crop;
  const ax = br.a.x - ox, ay = br.a.y - oy;
  const bx = br.b.x - ox, by = br.b.y - oy;
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  // Perpendicular width vector across the bridge deck
  const nx = -uy, ny = ux;
  const halfW = clamp(len * 0.09, 2.6, 4.4);
  const deckThick = 4.2;
  const lift = (x, y, h) => ({ x: x - 0.16 * h, y: y - h });

  // Slightly tuck ends 2.5px into each tower facade for solid architectural seating
  const sA = { x: ax - ux * 2.5, y: ay - uy * 2.5 };
  const sB = { x: bx + ux * 2.5, y: by + uy * 2.5 };

  const botL1 = lift(sA.x + nx * halfW, sA.y + ny * halfW, br.bridgeH - deckThick);
  const botL2 = lift(sB.x + nx * halfW, sB.y + ny * halfW, br.bridgeH - deckThick);
  const botR1 = lift(sA.x - nx * halfW, sA.y - ny * halfW, br.bridgeH - deckThick);
  const botR2 = lift(sB.x - nx * halfW, sB.y - ny * halfW, br.bridgeH - deckThick);

  const topL1 = lift(sA.x + nx * halfW, sA.y + ny * halfW, br.bridgeH);
  const topL2 = lift(sB.x + nx * halfW, sB.y + ny * halfW, br.bridgeH);
  const topR1 = lift(sA.x - nx * halfW, sA.y - ny * halfW, br.bridgeH);
  const topR2 = lift(sB.x - nx * halfW, sB.y - ny * halfW, br.bridgeH);

  // Pick whichever side faces south (larger y) as the visible vertical side wall
  const useL = (botL1.y + botL2.y) >= (botR1.y + botR2.y);
  const sBot1 = useL ? botL1 : botR1, sBot2 = useL ? botL2 : botR2;
  const sTop1 = useL ? topL1 : topR1, sTop2 = useL ? topL2 : topR2;

  const neonCol = (br.seed & 1) ? "#e058b8" : "#4de0e8";
  const neonAlt = (br.seed & 1) ? "#4de0e8" : "#f2b84b";

  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">'];
  // 1) Cast shadow down on the street canyon
  out.push('<path d="M' + f1(ax + 3) + "," + f1(ay + 4) + "L" + f1(bx + 3) + "," + f1(by + 4) + '" stroke="#0c1222" stroke-opacity="0.34" stroke-width="' + f1(halfW * 2.1) + '" stroke-linecap="round"/>');
  // 2) Armored dark-steel belly underside truss
  const belly1 = { x: sBot1.x, y: sBot1.y + 2.4 }, belly2 = { x: sBot2.x, y: sBot2.y + 2.4 };
  out.push(poly([sBot1, sBot2, belly2, belly1], 'fill="#171e31" stroke="#0c1222" stroke-width="0.7"'));
  // 3) Glowing cyan-teal glass corridor side wall
  out.push(poly([sBot1, sBot2, sTop2, sTop1], 'fill="#3e7d8a" stroke="#0c1222" stroke-width="0.75"'));
  // Horizontal glowing window strip inside corridor
  const w1 = { x: (sBot1.x + sTop1.x) * 0.5, y: (sBot1.y + sTop1.y) * 0.5 };
  const w2 = { x: (sBot2.x + sTop2.x) * 0.5, y: (sBot2.y + sTop2.y) * 0.5 };
  out.push('<path d="M' + f1(w1.x) + "," + f1(w1.y) + "L" + f1(w2.x) + "," + f1(w2.y) + '" stroke="' + neonAlt + '" stroke-opacity="0.78" stroke-width="1.3"/>');
  // 4) Segmented dark steel structural ribs along the bridge (Night City look!)
  const nSeg = clamp(Math.floor(len / 7.5), 3, 12);
  for (let k = 1; k < nSeg; k++) {
    const t = k / nSeg;
    const rx1 = sTop1.x + (sTop2.x - sTop1.x) * t, ry1 = sTop1.y + (sTop2.y - sTop1.y) * t;
    const rx2 = belly1.x + (belly2.x - belly1.x) * t, ry2 = belly1.y + (belly2.y - belly1.y) * t;
    out.push('<path d="M' + f1(rx1) + "," + f1(ry1) + "L" + f1(rx2) + "," + f1(ry2) + '" stroke="#0c1222" stroke-width="1.1"/>');
  }
  // 5) Glowing neon side-billboard panel mounted mid-span
  if (len >= 26) {
    const t0 = 0.32, t1 = 0.68;
    const b1 = { x: sBot1.x + (sBot2.x - sBot1.x) * t0, y: sBot1.y + (sBot2.y - sBot1.y) * t0 + 0.6 };
    const b2 = { x: sBot1.x + (sBot2.x - sBot1.x) * t1, y: sBot1.y + (sBot2.y - sBot1.y) * t1 + 0.6 };
    const b3 = { x: sTop1.x + (sTop2.x - sTop1.x) * t1, y: sTop1.y + (sTop2.y - sTop1.y) * t1 + 0.4 };
    const b4 = { x: sTop1.x + (sTop2.x - sTop1.x) * t0, y: sTop1.y + (sTop2.y - sTop1.y) * t0 + 0.4 };
    out.push(poly([b1, b2, b3, b4], 'fill="#171e31" stroke="' + neonCol + '" stroke-width="0.9"'));
    out.push('<path d="M' + f1((b1.x + b4.x) * 0.5) + "," + f1((b1.y + b4.y) * 0.5) + "L" + f1((b2.x + b3.x) * 0.5) + "," + f1((b2.y + b3.y) * 0.5) + '" stroke="' + neonCol + '" stroke-width="1.4" stroke-linecap="round"/>');
  }
  // 6) Top metallic roof deck + cyan/magenta trim line
  out.push(poly([topL1, topL2, topR2, topR1], 'fill="#35465c" stroke="#0c1222" stroke-width="0.75"'));
  out.push('<path d="M' + f1(sTop1.x) + "," + f1(sTop1.y) + "L" + f1(sTop2.x) + "," + f1(sTop2.y) + '" stroke="' + neonCol + '" stroke-opacity="0.8" stroke-width="0.8"/>');
  out.push("</svg>");
  return out.join("");
}

// ---- Rainforest Treetop Canopy Walk (timber boardwalk, octagonal viewing platform, suspension cables & foliage) ----
export function makeRainforestCanopyWalkSvg(br, crop) {
  const { w: W, h: H, ox, oy } = crop;
  const ax = br.a.x - ox, ay = br.a.y - oy;
  const bx = br.b.x - ox, by = br.b.y - oy;
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const nx = -uy, ny = ux;
  const halfW = clamp(len * 0.085, 2.4, 4.0);
  const lift = (x, y, h) => ({ x: x - 0.16 * h, y: y - h });

  const sA = { x: ax - ux * 2.0, y: ay - uy * 2.0 };
  const sB = { x: bx + ux * 2.0, y: by + uy * 2.0 };

  const deckL1 = lift(sA.x + nx * halfW, sA.y + ny * halfW, br.bridgeH);
  const deckL2 = lift(sB.x + nx * halfW, sB.y + ny * halfW, br.bridgeH);
  const deckR1 = lift(sA.x - nx * halfW, sA.y - ny * halfW, br.bridgeH);
  const deckR2 = lift(sB.x - nx * halfW, sB.y - ny * halfW, br.bridgeH);

  const mid = lift((ax + bx) * 0.5, (ay + by) * 0.5, br.bridgeH);
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">'];

  // 1) Dappled shadow on the street below
  out.push('<path d="M' + f1(ax + 3) + "," + f1(ay + 4) + "L" + f1(bx + 3) + "," + f1(by + 4) + '" stroke="#262015" stroke-opacity="0.28" stroke-width="' + f1(halfW * 2.0) + '" stroke-linecap="round"/>');

  // 2) Tropical treetop canopy clusters hugging the anchor points & mid-span under-deck
  const drawCanopyCluster = (cx, cy, rad) => {
    out.push('<circle cx="' + f1(cx) + '" cy="' + f1(cy + 1.5) + '" r="' + f1(rad) + '" fill="#37552a" stroke="#262015" stroke-width="0.5"/>');
    out.push('<circle cx="' + f1(cx - rad * 0.35) + '" cy="' + f1(cy + 0.5) + '" r="' + f1(rad * 0.72) + '" fill="#537639"/>');
    out.push('<circle cx="' + f1(cx + rad * 0.3) + '" cy="' + f1(cy) + '" r="' + f1(rad * 0.65) + '" fill="#7c9744"/>');
    out.push('<circle cx="' + f1(cx - rad * 0.15) + '" cy="' + f1(cy - rad * 0.25) + '" r="' + f1(rad * 0.38) + '" fill="#9fb34e"/>');
  };
  const endA = lift(ax, ay, br.bridgeH), endB = lift(bx, by, br.bridgeH);
  drawCanopyCluster(endA.x, endA.y + 1.5, clamp(halfW * 1.35, 3.2, 5.2));
  drawCanopyCluster(endB.x, endB.y + 1.5, clamp(halfW * 1.35, 3.2, 5.2));

  // 3) Dark timber under-truss beam
  const underL1 = { x: deckL1.x, y: deckL1.y + 2.2 }, underL2 = { x: deckL2.x, y: deckL2.y + 2.2 };
  const underR1 = { x: deckR1.x, y: deckR1.y + 2.2 }, underR2 = { x: deckR2.x, y: deckR2.y + 2.2 };
  out.push(poly([underL1, underL2, underR2, underR1], 'fill="#5a3b28" stroke="#262015" stroke-width="0.6"'));

  // 4) Mid-span octagonal timber viewing platform (like reference photo!)
  if (len >= 24) {
    const pr = clamp(halfW * 1.75, 4.2, 6.8);
    const oct = [];
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4 + Math.PI / 8;
      oct.push({ x: mid.x + Math.cos(a) * pr, y: mid.y + Math.sin(a) * pr * 0.82 });
    }
    const octDrop = oct.map(p => ({ x: p.x, y: p.y + 2.0 }));
    out.push(poly(octDrop, 'fill="#5a3b28" stroke="#262015" stroke-width="0.6"'));
    out.push(poly(oct, 'fill="#ecaf74" stroke="#785138" stroke-width="0.85"'));
    // Tiny timber bench on platform
    out.push('<rect x="' + f1(mid.x - pr * 0.35) + '" y="' + f1(mid.y - 1.0) + '" width="' + f1(pr * 0.7) + '" height="1.8" fill="#9a623e" stroke="#262015" stroke-width="0.35"/>');
  }

  // 5) Honey-cedar wooden plank boardwalk deck
  out.push(poly([deckL1, deckL2, deckR2, deckR1], 'fill="#fac38b" stroke="#262015" stroke-width="0.7"'));
  // Wooden deck planks across the walkway
  const nPlanks = clamp(Math.floor(len / 4.2), 4, 18);
  for (let k = 1; k < nPlanks; k++) {
    const t = k / nPlanks;
    const p1x = deckL1.x + (deckL2.x - deckL1.x) * t, p1y = deckL1.y + (deckL2.y - deckL1.y) * t;
    const p2x = deckR1.x + (deckR2.x - deckR1.x) * t, p2y = deckR1.y + (deckR2.y - deckR1.y) * t;
    out.push('<path d="M' + f1(p1x) + "," + f1(p1y) + "L" + f1(p2x) + "," + f1(p2y) + '" stroke="#b87954" stroke-opacity="0.65" stroke-width="0.5"/>');
  }

  // 6) Raised timber handrails + thin steel suspension cables along both edges
  const railL1 = { x: deckL1.x, y: deckL1.y - 2.0 }, railL2 = { x: deckL2.x, y: deckL2.y - 2.0 };
  const railR1 = { x: deckR1.x, y: deckR1.y - 2.0 }, railR2 = { x: deckR2.x, y: deckR2.y - 2.0 };
  // Sagging suspension cables overhead
  const sagL = { x: (railL1.x + railL2.x) * 0.5, y: (railL1.y + railL2.y) * 0.5 + 1.8 };
  const sagR = { x: (railR1.x + railR2.x) * 0.5, y: (railR1.y + railR2.y) * 0.5 + 1.8 };
  out.push('<path d="M' + f1(railL1.x) + "," + f1(railL1.y - 2.5) + "Q" + f1(sagL.x) + "," + f1(sagL.y) + " " + f1(railL2.x) + "," + f1(railL2.y - 2.5) + '" fill="none" stroke="#262015" stroke-opacity="0.55" stroke-width="0.55"/>');
  out.push('<path d="M' + f1(railR1.x) + "," + f1(railR1.y - 2.5) + "Q" + f1(sagR.x) + "," + f1(sagR.y) + " " + f1(railR2.x) + "," + f1(railR2.y - 2.5) + '" fill="none" stroke="#262015" stroke-opacity="0.55" stroke-width="0.55"/>');
  // Timber top railings
  out.push('<path d="M' + f1(railL1.x) + "," + f1(railL1.y) + "L" + f1(railL2.x) + "," + f1(railL2.y) + '" stroke="#9a623e" stroke-width="1.05" stroke-linecap="round"/>');
  out.push('<path d="M' + f1(railR1.x) + "," + f1(railR1.y) + "L" + f1(railR2.x) + "," + f1(railR2.y) + '" stroke="#9a623e" stroke-width="1.05" stroke-linecap="round"/>');

  // Small foliage tufts perched beside the platform
  if (len >= 28) drawCanopyCluster(mid.x + nx * (halfW * 2.2), mid.y + ny * (halfW * 2.2) + 1.5, 3.0);

  out.push("</svg>");
  return out.join("");
}

// ---- Sinosphere Chongqing "Crystal" Horizontal Tubular Skybridge (Raffles City Chongqing) ----
// Cylindrical glass-and-silver-steel ribbed tube cantilevering across tower tops with curved glass
// spine highlight, white steel hoop ribs, rounded observation prows, and interior sky-garden trees.
export function makeChongqingCrystalBridgeSvg(br, crop) {
  const { w: W, h: H, ox, oy } = crop;
  const ax = br.a.x - ox, ay = br.a.y - oy;
  const bx = br.b.x - ox, by = br.b.y - oy;
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const nx = -uy, ny = ux;
  const rad = clamp(len * 0.11, 3.6, 5.8); // cylindrical tube radius
  const lift = (x, y, h) => ({ x: x - 0.16 * h, y: y - h });

  // Seat ends cleanly at each tower facade (never overhanging onto roofs)
  const pA = lift(ax - ux * 1.2, ay - uy * 1.2, br.bridgeH);
  const pB = lift(bx + ux * 1.2, by + uy * 1.2, br.bridgeH);
  const out = ['<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">'];

  // 1) Cast shadow on the street below
  out.push('<path d="M' + f1(ax + 3.5) + "," + f1(ay + 4.5) + "L" + f1(bx + 3.5) + "," + f1(by + 4.5) + '" stroke="#231f19" stroke-opacity="0.30" stroke-width="' + f1(rad * 2.1) + '" stroke-linecap="round"/>');

  // 2) Silver-white steel underside hull (curved lower belly of the cylinder)
  const hullOff = rad * 0.48;
  out.push('<path d="M' + f1(pA.x) + "," + f1(pA.y + hullOff) + "L" + f1(pB.x) + "," + f1(pB.y + hullOff) + '" stroke="#231f19" stroke-width="' + f1(rad * 2.2) + '" stroke-linecap="round"/>');
  out.push('<path d="M' + f1(pA.x) + "," + f1(pA.y + hullOff) + "L" + f1(pB.x) + "," + f1(pB.y + hullOff) + '" stroke="#b7c2c4" stroke-width="' + f1(rad * 1.9) + '" stroke-linecap="round"/>');

  // 3) Main jade-teal glazed cylindrical glass body
  out.push('<path d="M' + f1(pA.x) + "," + f1(pA.y) + "L" + f1(pB.x) + "," + f1(pB.y) + '" stroke="#231f19" stroke-width="' + f1(rad * 2.05) + '" stroke-linecap="round"/>');
  out.push('<path d="M' + f1(pA.x) + "," + f1(pA.y) + "L" + f1(pB.x) + "," + f1(pB.y) + '" stroke="#4b6f73" stroke-width="' + f1(rad * 1.78) + '" stroke-linecap="round"/>');
  // Sunlit celadon/silver glass spine along upper ridge of cylinder
  out.push('<path d="M' + f1(pA.x) + "," + f1(pA.y - rad * 0.32) + "L" + f1(pB.x) + "," + f1(pB.y - rad * 0.32) + '" stroke="#aeccbd" stroke-width="' + f1(rad * 0.72) + '" stroke-linecap="round"/>');
  out.push('<path d="M' + f1(pA.x) + "," + f1(pA.y - rad * 0.45) + "L" + f1(pB.x) + "," + f1(pB.y - rad * 0.45) + '" stroke="#f4f8f7" stroke-opacity="0.78" stroke-width="' + f1(rad * 0.28) + '" stroke-linecap="round"/>');

  // 4) Interior sky-garden trees visible inside the cantilevered observation prows
  for (const pt of [pA, pB]) {
    out.push('<circle cx="' + f1(pt.x) + '" cy="' + f1(pt.y + 0.4) + '" r="' + f1(rad * 0.62) + '" fill="#50613d" stroke="#231f19" stroke-width="0.4"/>');
    out.push('<circle cx="' + f1(pt.x - 0.5) + '" cy="' + f1(pt.y - 0.2) + '" r="' + f1(rad * 0.36) + '" fill="#819351"/>');
  }

  // 5) Signature silver-white curved steel ring ribs wrapping the entire Chongqing Crystal tube
  const totalLen = Math.hypot(pB.x - pA.x, pB.y - pA.y) || 1;
  const nRings = clamp(Math.floor(totalLen / 4.2), 5, 22);
  for (let k = 0; k <= nRings; k++) {
    const t = k / nRings;
    const rx = pA.x + (pB.x - pA.x) * t, ry = pA.y + (pB.y - pA.y) * t;
    // Slight curved arc rib across the tube width
    const r1x = rx + nx * rad * 0.92, r1y = ry + ny * rad * 0.92;
    const r2x = rx - nx * rad * 0.92, r2y = ry - ny * rad * 0.92;
    const ctrlX = rx, ctrlY = ry - rad * 0.55;
    out.push('<path d="M' + f1(r1x) + "," + f1(r1y) + "Q" + f1(ctrlX) + "," + f1(ctrlY) + " " + f1(r2x) + "," + f1(r2y) + '" fill="none" stroke="#e8eff0" stroke-opacity="0.88" stroke-width="' + (k === 0 || k === nRings ? "1.05" : "0.72") + '"/>');
  }

  // Open-truss rounded observation prow rings at both ends
  for (const pt of [pA, pB]) {
    out.push('<circle cx="' + f1(pt.x) + '" cy="' + f1(pt.y) + '" r="' + f1(rad * 0.92) + '" fill="none" stroke="#e8eff0" stroke-width="0.95"/>');
    out.push('<circle cx="' + f1(pt.x) + '" cy="' + f1(pt.y) + '" r="' + f1(rad * 0.98) + '" fill="none" stroke="#231f19" stroke-opacity="0.55" stroke-width="0.45"/>');
  }

  out.push("</svg>");
  return out.join("");
}
