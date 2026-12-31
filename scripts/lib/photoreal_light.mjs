// scripts/lib/photoreal_light.mjs
// Lighting/shadows + filmic grade pass for the deterministic style renderers.
//
// 1) makeShadowLayerSvg(feats): projected cast shadows + contact AO from the same
//    building features (rings, hpx) the exterior SVG renderers already use.
//    Shadows are swept toward the visible side (+x,+y) so they read on the ground
//    in front of each building; the raster is blurred 1-2 px before compositing.
//    A single <path> element keeps librsvg element counts tiny.
// 2) compositeShadowBase(sharp, base, feats, opts): rasterize + blur the shadow layer and
//    alpha-composite it onto a raw RGB base buffer (used by the sinosphere/artstyle builders
//    that composite onto a raw buffer instead of sharp layers). Optional clipMask skips pixels.
// 3) applyPhotoGrade(buf,w,h,style): per-pixel colour transform ONLY (no spatial ops),
//    so tiles and z14 cells stay seamless. Applied after the building composite so
//    ground and buildings share one filmic look.

export const SHADOW_DIR = Object.freeze({ x: 0.548, y: 0.836 }); // shadow sweep (SE, visible side)

export const PHOTO_PRESETS = Object.freeze({
  isometric: { contrast: 1.14, sat: 1.20, pivot: 0.46, lift: 0.018, shadowCool: 0.040, hiWarm: 0.030, grain: 0.007 },
  sinosphere: { contrast: 1.13, sat: 1.17, pivot: 0.46, lift: 0.018, shadowCool: 0.032, hiWarm: 0.030, grain: 0.007 },
  rainforest: { contrast: 1.12, sat: 1.22, pivot: 0.45, lift: 0.017, shadowCool: 0.030, hiWarm: 0.020, grain: 0.007 },
  magical: { contrast: 1.12, sat: 1.23, pivot: 0.45, lift: 0.020, shadowCool: 0.048, hiWarm: 0.034, grain: 0.007 },
  cyberpunk: { contrast: 1.17, sat: 1.24, pivot: 0.43, lift: 0.012, shadowCool: 0.060, hiWarm: 0.030, grain: 0.007 },
});

function ringD(ring, dx, dy) {
  if (!ring || ring.length < 3) return "";
  let s = "M" + (ring[0].x + dx).toFixed(1) + "," + (ring[0].y + dy).toFixed(1);
  for (let i = 1; i < ring.length; i++) s += "L" + (ring[i].x + dx).toFixed(1) + "," + (ring[i].y + dy).toFixed(1);
  return s + "Z";
}

// lenK 1.5 is calibrated to the taller extrusion (hpx = clamp(hgt*0.55, 8, 84)) in all builders.
export function makeShadowLayerSvg(feats, opts = {}) {
  const W = opts.width || 1024, H = opts.height || 1024;
  const lenK = opts.lenK ?? 1.5, steps = opts.steps ?? 7, opacity = opts.opacity ?? 0.46;
  if (!feats || !feats.length) return null;
  let d = "";
  for (const f of feats) {
    if (!f.rings || !f.rings.length) continue;
    const L = Math.max(5, Math.min(110, f.hpx || 6)) * lenK;
    for (let s = 0; s <= steps; s++) {
      const fr = s / steps, dx = SHADOW_DIR.x * L * fr, dy = SHADOW_DIR.y * L * fr;
      for (const ring of f.rings) d += ringD(ring, dx, dy);
    }
  }
  if (!d) return null;
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '"><path fill="#141821" fill-opacity="' + opacity + '" d="' + d + '"/></svg>';
}

export async function compositeShadowBase(sharp, base, feats, opts = {}) {
  const W = opts.width || 1024, H = opts.height || 1024;
  const svg = makeShadowLayerSvg(feats, { width: W, height: H, lenK: opts.lenK, steps: opts.steps, opacity: opts.opacity });
  if (!svg) return false;
  const raw = await sharp(Buffer.from(svg)).png().toBuffer();
  const png = await sharp(raw).blur(opts.blur ?? 1.5).png().toBuffer();
  const { data: sd } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const clip = opts.clipMask || null;
  const n = W * H;
  let any = false;
  for (let i = 0; i < n; i++) {
    const a = sd[i * 4 + 3];
    if (a === 0) continue;
    if (clip && clip[i]) continue;
    const al = a / 255, ia = 1 - al, bi = i * 3, si = i * 4;
    base[bi] = Math.round(base[bi] * ia + sd[si] * al);
    base[bi + 1] = Math.round(base[bi + 1] * ia + sd[si + 1] * al);
    base[bi + 2] = Math.round(base[bi + 2] * ia + sd[si + 2] * al);
    any = true;
  }
  return any;
}

function smooth(a, b, v) { if (v <= a) return 0; if (v >= b) return 1; const t = (v - a) / (b - a); return t * t * (3 - 2 * t); }

export function applyPhotoGrade(buf, w, h, style, originX = 0, originY = 0) {
  const p = PHOTO_PRESETS[style] || PHOTO_PRESETS.isometric;
  const n = w * h;
  const con = p.contrast, sat = p.sat, piv = p.pivot, lift = p.lift, sc = p.shadowCool, hw = p.hiWarm, gr = p.grain;
  for (let i = 0; i < n; i++) {
    const o = i * 3;
    let r = buf[o] / 255, g = buf[o + 1] / 255, b = buf[o + 2] / 255;
    const Y0 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    // vibrance: boost muted colours more, leave already-vivid pixels (e.g. FLUX water) mostly alone
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b), mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const vs = sat * (1 - 0.45 * smooth(0.28, 0.80, mx - mn));
    r = Y0 + (r - Y0) * vs; g = Y0 + (g - Y0) * vs; b = Y0 + (b - Y0) * vs;
    // contrast around pivot
    r = (r - piv) * con + piv; g = (g - piv) * con + piv; b = (b - piv) * con + piv;
    // split tone: cool shadows, warm highlights
    const sw = 1 - smooth(0.04, 0.42, Y0);
    const hwgt = smooth(0.58, 0.96, Y0);
    r += hw * hwgt - sc * 0.65 * sw;
    g += hw * 0.45 * hwgt + sc * 0.15 * sw;
    b += sc * sw - hw * 0.80 * hwgt;
    // film toe: lift shadows toward ambient
    r = r * (1 - lift) + lift; g = g * (1 - lift) + lift; b = b * (1 - lift) + lift;
    if (gr > 0) {
      // seamless global-pixel hash grain (identical across cell/tile borders)
      const gx = originX + (i % w), gy = originY + Math.floor(i / w);
      let hsh = (Math.imul(gx, 374761393) + Math.imul(gy, 668265263)) >>> 0;
      hsh = Math.imul(hsh ^ (hsh >>> 13), 1274126177) >>> 0;
      const nz = (((hsh ^ (hsh >>> 16)) >>> 0) / 4294967295 - 0.5) * gr;
      r += nz; g += nz; b += nz;
    }
    r = r < 0 ? 0 : r > 1 ? 1 : r; g = g < 0 ? 0 : g > 1 ? 1 : g; b = b < 0 ? 0 : b > 1 ? 1 : b;
    buf[o] = (r * 255 + 0.5) | 0; buf[o + 1] = (g * 255 + 0.5) | 0; buf[o + 2] = (b * 255 + 0.5) | 0;
  }
  return buf;
}
