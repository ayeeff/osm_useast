#!/usr/bin/env node
// scripts/sinosphere/sinosphere-dragon-svg.mjs
// Renders BIG, full-body sculptural Chinese dragons (金龙 / 屋脊真龙) perched across Sinosphere roofs:
//   - Tapered serpentine S-curved full body (22-56px span) with cast roof shadow
//   - Cobalt-blue / jade-green dorsal scale ridge + golden flame dorsal fin spines
//   - 4 clawed legs gripping the roof tiles + fanned flame tail
//   - Large fierce dragon head with antlers, golden mane, crimson open jaws, whiskers & glowing pearl

const D = {
  ink: "#1c1712",
  goldLight: "#ffe38a",
  gold: "#f0b43c",
  goldDeep: "#c47d1c",
  belly: "#fff2c2",
  crimson: "#d93426",
  crimsonDark: "#961e16",
  cobalt: "#275496",
  jade: "#2f9474",
  cream: "#fff8de",
};

const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// Sample a smooth cubic/sinusoidal serpentine spine from tail (t=0) to neck (t=1)
function spinePt(t, len, amp) {
  // Dramatic S-coil: tail swoops up -> wide low belly -> high arched back -> raised neck
  const x = (t - 0.5) * len;
  const y = -Math.sin(t * Math.PI * 2.15 - 0.35) * amp - t * amp * 0.45;
  return { x, y };
}

// Draw a BIG full-body Chinese dragon centered at (cx, cy), scaled to fit a roof of size (rw, rh).
// flip = 1 (facing right) or -1 (facing left), scaleCol = cobalt or jade dorsal scale accent.
export function drawFullBodyRoofDragon(out, cx, cy, rw, rh, opts = {}) {
  const span = clamp(Math.max(rw, rh) * 0.92, 18, 56);
  const s = span / 32; // normalized scale factor (~0.6 to 1.75)
  const dir = opts.flip ? -1 : 1;
  const scaleCol = opts.scaleCol || D.cobalt;
  const amp = 5.4 * s;
  const liftY = opts.liftY ?? (3.5 * s);

  // Transform local dragon space (lx along body, ly vertical) to SVG coords
  const toWorld = (lx, ly) => ({
    x: cx + lx * dir,
    y: cy + ly - liftY,
  });

  // 1) Sample spine points & compute thick tapered body ribbon (wide torso, slender neck & tail)
  const N = 18;
  const spine = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const p = spinePt(t, span * 0.88, amp);
    const w = toWorld(p.x, p.y);
    // Thickness profile: thin whip tail -> muscular arched body -> slight neck taper
    const rad = (0.65 + 2.15 * Math.sin(Math.pow(t, 0.72) * Math.PI) + (t > 0.7 ? 0.55 : 0)) * s;
    spine.push({ x: w.x, y: w.y, t, rad });
  }

  // Compute left/right offset normals along spine for a true filled full-body polygon
  const topEdge = [], botEdge = [];
  for (let i = 0; i <= N; i++) {
    const prev = spine[Math.max(0, i - 1)];
    const next = spine[Math.min(N, i + 1)];
    const dx = next.x - prev.x, dy = next.y - prev.y;
    const dl = Math.hypot(dx, dy) || 1;
    // Perpendicular upward/downward normal
    let nx = -dy / dl, ny = dx / dl;
    if (ny > 0) { nx = -nx; ny = -ny; }
    topEdge.push({ x: spine[i].x + nx * spine[i].rad, y: spine[i].y + ny * spine[i].rad });
    botEdge.push({ x: spine[i].x - nx * spine[i].rad, y: spine[i].y - ny * spine[i].rad });
  }

  const bodyPolyD =
    "M" + topEdge.map(p => `${f1(p.x)},${f1(p.y)}`).join("L") +
    "L" + botEdge.slice().reverse().map(p => `${f1(p.x)},${f1(p.y)}`).join("L") + "Z";

  // 2) Soft dark cast shadow on the roof tiles directly beneath the dragon
  const shadowPts = spine.map(p => `${f1(p.x + 1.2 * s)},${f1(p.y + 3.2 * s)}`).join("L");
  out.push(`<path d="M${shadowPts}" fill="none" stroke="${D.ink}" stroke-opacity="0.34" stroke-width="${f1(4.2 * s)}" stroke-linecap="round" stroke-linejoin="round"/>`);

  // 3) Swirling crimson flame-cloud scrolls beneath the dragon's coils (like traditional temple roofs!)
  for (const idx of [4, 11]) {
    const p = spine[idx];
    const r = 2.6 * s;
    out.push(`<path d="M${f1(p.x - r * 1.4)},${f1(p.y + 1.8 * s)} Q${f1(p.x)},${f1(p.y - 0.6 * s)} ${f1(p.x + r * 1.4)},${f1(p.y + 1.8 * s)}" fill="none" stroke="${D.crimson}" stroke-width="${f1(1.8 * s)}" stroke-linecap="round"/>`);
  }

  // 4) 4 Clawed Dragon Legs gripping the roof (back legs near t=0.28, front legs near t=0.72)
  for (const idx of [5, 6, 12, 13]) {
    const p = spine[idx];
    const spread = (idx % 2 === 0 ? -1.4 : 1.6) * s * dir;
    const kneeX = p.x + spread, kneeY = p.y + 2.6 * s;
    const footX = kneeX + spread * 0.7, footY = kneeY + 1.9 * s;
    out.push(`<path d="M${f1(p.x)},${f1(p.y + 0.6 * s)} L${f1(kneeX)},${f1(kneeY)} L${f1(footX)},${f1(footY)}" fill="none" stroke="${D.ink}" stroke-width="${f1(2.2 * s)}" stroke-linecap="round" stroke-linejoin="round"/>`);
    out.push(`<path d="M${f1(p.x)},${f1(p.y + 0.6 * s)} L${f1(kneeX)},${f1(kneeY)} L${f1(footX)},${f1(footY)}" fill="none" stroke="${D.gold}" stroke-width="${f1(1.25 * s)}" stroke-linecap="round" stroke-linejoin="round"/>`);
    // Tiny splayed golden claws
    out.push(`<path d="M${f1(footX - 0.9 * s)},${f1(footY + 0.4 * s)} L${f1(footX)},${f1(footY)} L${f1(footX + 0.9 * s)},${f1(footY + 0.5 * s)}" fill="none" stroke="${D.goldLight}" stroke-width="${f1(0.65 * s)}" stroke-linecap="round"/>`);
  }

  // 5) Flaming fanned dragon tail plume (at spine[0])
  const tail = spine[0];
  const tailD =
    `M${f1(tail.x)},${f1(tail.y)} ` +
    `L${f1(tail.x - 4.6 * s * dir)},${f1(tail.y - 3.6 * s)} ` +
    `L${f1(tail.x - 2.4 * s * dir)},${f1(tail.y - 0.8 * s)} ` +
    `L${f1(tail.x - 5.2 * s * dir)},${f1(tail.y - 0.4 * s)} ` +
    `L${f1(tail.x - 2.2 * s * dir)},${f1(tail.y + 1.2 * s)} ` +
    `L${f1(tail.x - 3.8 * s * dir)},${f1(tail.y + 2.6 * s)} Z`;
  out.push(`<path d="${tailD}" fill="${D.crimson}" stroke="${D.ink}" stroke-width="${f1(0.65 * s)}" stroke-linejoin="round"/>`);
  out.push(`<path d="M${f1(tail.x)},${f1(tail.y)} L${f1(tail.x - 4.2 * s * dir)},${f1(tail.y - 2.8 * s)}" stroke="${D.goldLight}" stroke-width="${f1(0.95 * s)}" stroke-linecap="round"/>`);

  // 6) Filled golden full-body dragon torso + dark ink outline
  out.push(`<path d="${bodyPolyD}" fill="${D.gold}" stroke="${D.ink}" stroke-width="${f1(0.95 * s)}" stroke-linejoin="round"/>`);

  // 7) Pale cream belly ridge along bottom edge + cobalt/jade dorsal scale band along top edge
  const dorsalD = "M" + spine.slice(2, N - 1).map(p => `${f1(p.x)},${f1(p.y - p.rad * 0.32)}`).join("L");
  const bellyD  = "M" + spine.slice(3, N - 2).map(p => `${f1(p.x)},${f1(p.y + p.rad * 0.45)}`).join("L");
  out.push(`<path d="${bellyD}" fill="none" stroke="${D.belly}" stroke-width="${f1(1.1 * s)}" stroke-linecap="round"/>`);
  out.push(`<path d="${dorsalD}" fill="none" stroke="${scaleCol}" stroke-width="${f1(1.55 * s)}" stroke-linecap="round" stroke-dasharray="${f1(2.2 * s)},${f1(0.8 * s)}"/>`);

  // 8) Dramatic zigzagging golden flame dorsal spikes running down the entire back!
  let spikesD = "";
  for (let i = 1; i < N; i += 2) {
    const p = topEdge[i];
    const hSp = (i > 13 ? 2.8 : 2.1) * s;
    spikesD += `M${f1(p.x)},${f1(p.y)}L${f1(p.x - 1.1 * s * dir)},${f1(p.y - hSp)}`;
  }
  out.push(`<path d="${spikesD}" fill="none" stroke="${D.crimson}" stroke-width="${f1(1.35 * s)}" stroke-linecap="round"/>`);
  out.push(`<path d="${spikesD}" fill="none" stroke="${D.goldLight}" stroke-width="${f1(0.75 * s)}" stroke-linecap="round"/>`);

  // 9) Big Expressive Dragon Head at spine[N]: fierce jaws, horns/antlers, flaming mane, whiskers & eye!
  const hd = spine[N];
  const snoutX = hd.x + 4.4 * s * dir, snoutY = hd.y - 0.5 * s;
  const jawX   = hd.x + 3.8 * s * dir, jawY   = hd.y + 1.9 * s;
  // Flaming golden mane behind the head
  const maneD =
    `M${f1(hd.x - 0.5 * s * dir)},${f1(hd.y - 1.5 * s)} ` +
    `L${f1(hd.x - 4.4 * s * dir)},${f1(hd.y - 4.8 * s)} ` +
    `L${f1(hd.x - 2.2 * s * dir)},${f1(hd.y - 1.4 * s)} ` +
    `L${f1(hd.x - 4.8 * s * dir)},${f1(hd.y - 2.2 * s)} ` +
    `L${f1(hd.x - 1.6 * s * dir)},${f1(hd.y + 0.5 * s)} Z`;
  out.push(`<path d="${maneD}" fill="${D.crimson}" stroke="${D.ink}" stroke-width="${f1(0.6 * s)}" stroke-linejoin="round"/>`);

  // Open crimson mouth & golden head/snout
  out.push(`<path d="M${f1(hd.x)},${f1(hd.y - 0.2 * s)} L${f1(snoutX)},${f1(snoutY)} L${f1(jawX)},${f1(jawY)} Z" fill="${D.crimson}" stroke="${D.ink}" stroke-width="${f1(0.65 * s)}" stroke-linejoin="round"/>`);
  // Upper snout & skull
  out.push(`<ellipse cx="${f1(hd.x + 1.1 * s * dir)}" cy="${f1(hd.y - 0.7 * s)}" rx="${f1(2.8 * s)}" ry="${f1(1.85 * s)}" fill="${D.goldLight}" stroke="${D.ink}" stroke-width="${f1(0.75 * s)}"/>`);
  // Lower jaw
  out.push(`<path d="M${f1(hd.x + 0.2 * s * dir)},${f1(hd.y + 1.0 * s)} L${f1(jawX)},${f1(jawY)}" stroke="${D.gold}" stroke-width="${f1(1.1 * s)}" stroke-linecap="round"/>`);
  // Sweeping golden antlers/horns
  out.push(`<path d="M${f1(hd.x)},${f1(hd.y - 1.8 * s)} L${f1(hd.x - 2.2 * s * dir)},${f1(hd.y - 5.4 * s)} M${f1(hd.x + 0.8 * s * dir)},${f1(hd.y - 1.9 * s)} L${f1(hd.x - 0.6 * s * dir)},${f1(hd.y - 5.1 * s)}" stroke="${D.ink}" stroke-width="${f1(1.35 * s)}" stroke-linecap="round"/>`);
  out.push(`<path d="M${f1(hd.x)},${f1(hd.y - 1.8 * s)} L${f1(hd.x - 2.2 * s * dir)},${f1(hd.y - 5.4 * s)} M${f1(hd.x + 0.8 * s * dir)},${f1(hd.y - 1.9 * s)} L${f1(hd.x - 0.6 * s * dir)},${f1(hd.y - 5.1 * s)}" stroke="${D.goldLight}" stroke-width="${f1(0.75 * s)}" stroke-linecap="round"/>`);
  // Long curling golden dragon whiskers (龙须)
  out.push(`<path d="M${f1(snoutX)},${f1(snoutY)} Q${f1(snoutX + 2.4 * s * dir)},${f1(snoutY - 2.2 * s)} ${f1(snoutX + 3.6 * s * dir)},${f1(snoutY - 0.4 * s)}" fill="none" stroke="${D.goldLight}" stroke-width="${f1(0.65 * s)}" stroke-linecap="round"/>`);
  // Fierce glowing eye
  out.push(`<circle cx="${f1(hd.x + 1.5 * s * dir)}" cy="${f1(hd.y - 1.0 * s)}" r="${f1(0.7 * s)}" fill="${D.cream}" stroke="${D.ink}" stroke-width="${f1(0.35 * s)}"/>`);
  out.push(`<circle cx="${f1(hd.x + 1.65 * s * dir)}" cy="${f1(hd.y - 1.0 * s)}" r="${f1(0.32 * s)}" fill="${D.ink}"/>`);

  // 10) Floating Glowing Flaming Pearl (火珠) right in front of the dragon's jaws!
  const px = snoutX + 3.4 * s * dir, py = snoutY - 0.9 * s;
  const pr = 1.85 * s;
  out.push(`<circle cx="${f1(px)}" cy="${f1(py)}" r="${f1(pr * 1.55)}" fill="${D.crimson}" fill-opacity="0.72"/>`);
  out.push(`<circle cx="${f1(px)}" cy="${f1(py)}" r="${f1(pr)}" fill="${D.goldLight}" stroke="${D.ink}" stroke-width="${f1(0.55 * s)}"/>`);
  out.push(`<circle cx="${f1(px - pr * 0.25)}" cy="${f1(py - pr * 0.25)}" r="${f1(pr * 0.4)}" fill="${D.cream}"/>`);
}

// Convenience wrapper for roof ridges (used by Paifang gates & ridged pagodas)
export function drawRoofRidgeDragons(out, rA, rB, opts = {}) {
  const mx = (rA.x + rB.x) * 0.5, my = (rA.y + rB.y) * 0.5;
  const ridgeLen = Math.hypot(rB.x - rA.x, rB.y - rA.y);
  if (ridgeLen < 8) return;
  drawFullBodyRoofDragon(out, mx, my, Math.max(ridgeLen * 1.25, 22), Math.max(ridgeLen * 0.8, 16), {
    scaleCol: opts.scaleCol || D.cobalt,
    flip: opts.flip || false,
    liftY: 2.2,
  });
}

// Convenience wrapper for compact/pyramidal pagoda apexes
export function drawApexRoofDragon(out, ax, ay, minDim, scaleCol = D.cobalt, flip = false) {
  if (minDim < 11) return;
  drawFullBodyRoofDragon(out, ax, ay, Math.max(minDim * 1.35, 22), Math.max(minDim * 1.1, 18), {
    scaleCol,
    flip,
    liftY: 1.5,
  });
}
