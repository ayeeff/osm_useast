#!/usr/bin/env node
// scripts/sinosphere/sinosphere-dragon-svg.mjs
// Renders traditional Chinese temple/palace roof ridge dragons (屋脊龙 / 双龙戏珠 / 龙吻):
//   - Sweeping golden serpentine bodies with cobalt/jade dorsal scales and flaming mane spines
//   - Upturned dragon heads with crimson mouths & whiskers curling off ridge ends (龙吻)
//   - Twin dragons facing a central flaming pearl (双龙戏珠) along grand pagoda ridges

const D = {
  ink: "#231f19",
  goldBright: "#f7d478",
  gold: "#e8ad3c",
  goldDark: "#b5741c",
  crimson: "#d43326",
  crimsonDark: "#9c231b",
  cobalt: "#2b5592",
  jade: "#369478",
  cream: "#fff6d6",
};

const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Draw a single ornate Chinese roof dragon along a local segment from tail (t0) to head (t1)
// in ridge-aligned coordinates: origin (ox, oy), unit tangent (tx, ty), upward normal (0, -1).
function drawSingleDragon(out, ox, oy, tx, ty, len, dir, scaleCol, scale) {
  // Helper: map local (u along ridge from tail->head, v upward) to SVG coords
  const pt = (u, v) => ({
    x: ox + tx * (u * dir) - ty * (v * 0.15),
    y: oy + ty * (u * dir) - v,
  });

  const s = clamp(scale, 0.55, 2.2);
  // Sweeping S-curve serpentine body: tail curls up -> dip -> arched back -> raised fierce head
  const pTailTip = pt(-0.08 * len, 3.8 * s);
  const pTail    = pt(0.06 * len, 1.3 * s);
  const pDip     = pt(0.32 * len, 0.5 * s);
  const pArch    = pt(0.62 * len, 2.4 * s);
  const pNeck    = pt(0.84 * len, 1.5 * s);
  const pHead    = pt(0.98 * len, 3.1 * s);
  const pSnout   = pt(1.09 * len, 2.6 * s);

  const bodyD =
    `M${f1(pTailTip.x)},${f1(pTailTip.y)} ` +
    `Q${f1(pTail.x)},${f1(pTail.y)} ${f1(pDip.x)},${f1(pDip.y)} ` +
    `Q${f1(pArch.x)},${f1(pArch.y + 1.4 * s)} ${f1(pNeck.x)},${f1(pNeck.y)} ` +
    `Q${f1(pHead.x - tx * dir * 1.2 * s)},${f1(pHead.y - 0.6 * s)} ${f1(pHead.x)},${f1(pHead.y)}`;

  // 1) Crimson flame cloud / under-ridge scroll supporting the dragon
  const cA = pt(0.18 * len, 0.2 * s), cB = pt(0.74 * len, 0.2 * s), cM = pt(0.46 * len, 1.3 * s);
  out.push(`<path d="M${f1(cA.x)},${f1(cA.y)} Q${f1(cM.x)},${f1(cM.y)} ${f1(cB.x)},${f1(cB.y)}" fill="none" stroke="${D.crimson}" stroke-width="${f1(1.3 * s)}" stroke-linecap="round"/>`);

  // 2) Dark ink outline + rich golden serpentine body
  out.push(`<path d="${bodyD}" fill="none" stroke="${D.ink}" stroke-width="${f1(2.8 * s)}" stroke-linecap="round" stroke-linejoin="round"/>`);
  out.push(`<path d="${bodyD}" fill="none" stroke="${D.gold}" stroke-width="${f1(1.85 * s)}" stroke-linecap="round" stroke-linejoin="round"/>`);

  // 3) Cobalt-blue or jade-green dorsal scale stripe along the arched back (like the reference photo!)
  const scA = pt(0.28 * len, 0.8 * s), scM = pt(0.56 * len, 2.3 * s), scB = pt(0.78 * len, 1.8 * s);
  out.push(`<path d="M${f1(scA.x)},${f1(scA.y)} Q${f1(scM.x)},${f1(scM.y)} ${f1(scB.x)},${f1(scB.y)}" fill="none" stroke="${scaleCol}" stroke-width="${f1(0.95 * s)}" stroke-linecap="round"/>`);

  // 4) Flaming golden dorsal spikes / mane crest along back & tail
  const spikeUs = [0.02, 0.22, 0.45, 0.65, 0.88];
  let spD = "";
  for (let i = 0; i < spikeUs.length; i++) {
    const u = spikeUs[i];
    const baseV = (i === 0 ? 2.6 : i === 2 ? 2.0 : i === 4 ? 2.6 : 1.4) * s;
    const b = pt(u * len, baseV);
    const tip = pt((u - 0.05) * len, baseV + (i === 0 || i === 4 ? 1.9 : 1.3) * s);
    spD += `M${f1(b.x)},${f1(b.y)}L${f1(tip.x)},${f1(tip.y)}`;
  }
  out.push(`<path d="${spD}" fill="none" stroke="${D.goldBright}" stroke-width="${f1(0.75 * s)}" stroke-linecap="round"/>`);

  // 5) Fierce upturned dragon head, golden horns, crimson open mouth & bright eye
  out.push(`<circle cx="${f1(pHead.x)}" cy="${f1(pHead.y)}" r="${f1(1.35 * s)}" fill="${D.goldBright}" stroke="${D.ink}" stroke-width="${f1(0.45 * s)}"/>`);
  out.push(`<path d="M${f1(pHead.x)},${f1(pHead.y + 0.2 * s)} L${f1(pSnout.x)},${f1(pSnout.y)}" stroke="${D.crimson}" stroke-width="${f1(0.9 * s)}" stroke-linecap="round"/>`);
  const hornTip = pt(0.92 * len, 4.7 * s);
  out.push(`<path d="M${f1(pHead.x)},${f1(pHead.y - 0.6 * s)} L${f1(hornTip.x)},${f1(hornTip.y)}" stroke="${D.goldBright}" stroke-width="${f1(0.65 * s)}" stroke-linecap="round"/>`);
  out.push(`<circle cx="${f1(pHead.x + tx * dir * 0.35 * s)}" cy="${f1(pHead.y - 0.25 * s)}" r="${f1(0.35 * s)}" fill="${D.ink}"/>`);
}

// Draw upturned golden dragon-head ridge finials (龙吻 / 鸱吻) curling up at both ends of a ridge
export function drawRidgeEndDragons(out, rA, rB, scale = 1.0) {
  const dx = rB.x - rA.x, dy = rB.y - rA.y;
  const len = Math.hypot(dx, dy) || 1;
  const tx = dx / len, ty = dy / len;
  const s = clamp(scale, 0.55, 1.8);

  for (const [end, dir] of [[rA, -1], [rB, 1]]) {
    // Sweeping golden dragon neck curving outward & upward from the ridge end
    const midX = end.x + tx * dir * (1.8 * s), midY = end.y + ty * dir * (1.8 * s) - 1.6 * s;
    const tipX = end.x + tx * dir * (1.0 * s), tipY = end.y + ty * dir * (1.0 * s) - 4.2 * s;
    const jawX = tipX - tx * dir * (1.3 * s), jawY = tipY + 0.9 * s;
    const d = `M${f1(end.x)},${f1(end.y)} Q${f1(midX)},${f1(midY)} ${f1(tipX)},${f1(tipY)}`;
    out.push(`<path d="${d}" fill="none" stroke="${D.ink}" stroke-width="${f1(2.6 * s)}" stroke-linecap="round"/>`);
    out.push(`<path d="${d}" fill="none" stroke="${D.gold}" stroke-width="${f1(1.65 * s)}" stroke-linecap="round"/>`);
    // Flaming golden crest spines curling off the outer back of the dragon
    out.push(`<path d="M${f1(midX)},${f1(midY)} L${f1(midX + tx * dir * 1.4 * s)},${f1(midY - 1.1 * s)} M${f1(tipX)},${f1(tipY)} L${f1(tipX + tx * dir * 0.9 * s)},${f1(tipY - 1.5 * s)}" stroke="${D.goldBright}" stroke-width="${f1(0.7 * s)}" stroke-linecap="round"/>`);
    // Dragon head + crimson mouth facing inward toward the ridge
    out.push(`<circle cx="${f1(tipX)}" cy="${f1(tipY)}" r="${f1(1.15 * s)}" fill="${D.goldBright}" stroke="${D.ink}" stroke-width="${f1(0.45 * s)}"/>`);
    out.push(`<path d="M${f1(tipX)},${f1(tipY + 0.2 * s)} L${f1(jawX)},${f1(jawY)}" stroke="${D.crimson}" stroke-width="${f1(0.8 * s)}" stroke-linecap="round"/>`);
  }
}

// Draw Twin Dragons Playing with a Flaming Pearl (双龙戏珠) along a roof ridge from rA to rB.
export function drawRoofRidgeDragons(out, rA, rB, opts = {}) {
  const dx = rB.x - rA.x, dy = rB.y - rA.y;
  const ridgeLen = Math.hypot(dx, dy);
  if (ridgeLen < 5.5) return;

  const tx = dx / ridgeLen, ty = dy / ridgeLen;
  const mx = (rA.x + rB.x) * 0.5, my = (rA.y + rB.y) * 0.5;
  const scaleCol = opts.scaleCol || D.cobalt;
  const s = clamp(ridgeLen / 18, 0.62, 1.55);

  // Crimson-and-gold curved ornamental ridge rail under the dragons (matching reference photo!)
  out.push(`<path d="M${f1(rA.x)},${f1(rA.y)} L${f1(rB.x)},${f1(rB.y)}" stroke="${D.crimson}" stroke-width="${f1(2.2 * s)}" stroke-linecap="round"/>`);
  out.push(`<path d="M${f1(rA.x)},${f1(rA.y + 0.6 * s)} L${f1(rB.x)},${f1(rB.y + 0.6 * s)}" stroke="${D.goldBright}" stroke-width="${f1(0.85 * s)}" stroke-linecap="round"/>`);

  // Upturned dragon-head finials at both ridge ends (龙吻)
  drawRidgeEndDragons(out, rA, rB, s * 0.92);

  // Twin serpentine dragons on medium/long ridges facing the central flaming pearl (双龙戏珠)
  if (ridgeLen >= 10.5) {
    const dragonLen = clamp(ridgeLen * 0.34, 4.0, 14.0);
    const startOff = ridgeLen * 0.44;
    const leftTailX = mx - tx * startOff, leftTailY = my - ty * startOff;
    const rightTailX = mx + tx * startOff, rightTailY = my + ty * startOff;
    drawSingleDragon(out, leftTailX, leftTailY, tx, ty, dragonLen, 1, scaleCol, s);
    drawSingleDragon(out, rightTailX, rightTailY, tx, ty, dragonLen, -1, scaleCol, s);

    // Central glowing flaming pearl (火珠) suspended between the two dragons' jaws
    const pr = clamp(1.35 * s, 0.9, 2.4);
    const py = my - 2.9 * s;
    out.push(`<circle cx="${f1(mx)}" cy="${f1(py)}" r="${f1(pr * 1.45)}" fill="${D.crimson}" fill-opacity="0.72"/>`);
    out.push(`<circle cx="${f1(mx)}" cy="${f1(py)}" r="${f1(pr)}" fill="${D.goldBright}" stroke="${D.ink}" stroke-width="${f1(0.4 * s)}"/>`);
    out.push(`<circle cx="${f1(mx - pr * 0.25)}" cy="${f1(py - pr * 0.25)}" r="${f1(pr * 0.38)}" fill="${D.cream}"/>`);
  }
}

// Draw a coiled / sweeping golden dragon sculpture crowning a compact/pyramidal pagoda apex
export function drawApexRoofDragon(out, ax, ay, minDim, scaleCol = D.cobalt) {
  if (minDim < 10) return;
  const s = clamp(minDim / 18, 0.65, 1.45);
  const rA = { x: ax - 5.2 * s, y: ay + 0.6 * s };
  const rB = { x: ax + 5.2 * s, y: ay + 0.6 * s };
  drawSingleDragon(out, rA.x, rA.y, 1, 0, 10.4 * s, 1, scaleCol, s);
}
