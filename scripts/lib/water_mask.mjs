/**
 * scripts/lib/water_mask.mjs
 *
 * Ground-truth OSM/Protomaps open-water mask + seamless theme-matched
 * isometric pixel-art water renderer for FLUX.2 AI city tiles.
 *
 * Masks ONLY large, unimpeded open water passages (seas, oceans, wide bays,
 * and massive open lakes) while preserving urban rivers, canals, ponds, and
 * all AI-rendered bridges (`is_bridge`) intact.
 *
 * Zero external dependencies beyond Node built-ins + sharp (already in package.json).
 */

import sharp from "sharp";
import { decodeWaterAndBridgesFromMvt, filterWideOpenWaterMask } from "./water_mvt_filter.mjs";

// Theme-matched water palettes (deep, mid, shallow shoreline, wave highlight)
export const WATER_PALETTES = {
  isometric: {
    deep: [42, 118, 146],
    mid: [58, 144, 170],
    shallow: [88, 174, 194],
    ripple: [126, 202, 218],
    foam: [188, 228, 236],
  },
  studioghibli: {
    deep: [58, 148, 136],
    mid: [77, 179, 162],
    shallow: [110, 200, 184],
    ripple: [148, 220, 206],
    foam: [204, 240, 230],
  },
  cyberpunk: {
    deep: [22, 46, 62],
    mid: [33, 68, 88],
    shallow: [48, 96, 118],
    ripple: [64, 142, 168],
    foam: [78, 188, 210],
  },
  sinosphere: {
    deep: [38, 102, 104],
    mid: [52, 130, 128],
    shallow: [78, 162, 154],
    ripple: [114, 188, 176],
    foam: [170, 216, 204],
  },
  rainforest: {
    deep: [40, 118, 108],
    mid: [59, 156, 143],
    shallow: [88, 184, 168],
    ripple: [124, 208, 192],
    foam: [182, 232, 220],
  },
};

/**
 * Backwards-compatible helper returning open-water SVG polygon paths from an MVT tile.
 */
export function decodeWaterPathsFromMvt(rawBuf) {
  const { extent, oceanPaths, largeWaterPaths, bridges } = decodeWaterAndBridgesFromMvt(rawBuf);
  return {
    extent,
    paths: [...oceanPaths, ...largeWaterPaths],
    oceanPaths,
    largeWaterPaths,
    bridges,
  };
}

async function rasterizePolygons(paths, vbX, vbY, vbSize, size) {
  if (!paths || paths.length === 0) return null;
  const pathEls = paths.map((d) => `<path fill="#ffffff" fill-rule="evenodd" d="${d}"/>`).join("");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${vbX} ${vbY} ${vbSize} ${vbSize}">` +
    `<rect x="${vbX}" y="${vbY}" width="${vbSize}" height="${vbSize}" fill="#000000"/>` +
    pathEls +
    `</svg>`;

  const { data } = await sharp(Buffer.from(svg))
    .resize(size, size, { fit: "fill" })
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

async function rasterizeBridges(bridges, extent, crop, size) {
  if (!bridges || bridges.length === 0) return null;
  const vbSize = crop ? extent / crop.div : extent;
  const vbX = crop ? crop.qx * vbSize : 0;
  const vbY = crop ? crop.qy * vbSize : 0;
  const pxToMvt = vbSize / size;

  const els = bridges
    .map((b) => {
      const sw = (b.width * pxToMvt).toFixed(2);
      return `<path fill="none" stroke="#ffffff" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" d="${b.d}"/>`;
    })
    .join("");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${vbX} ${vbY} ${vbSize} ${vbSize}">` +
    `<rect x="${vbX}" y="${vbY}" width="${vbSize}" height="${vbSize}" fill="#000000"/>` +
    els +
    `</svg>`;

  const { data } = await sharp(Buffer.from(svg))
    .resize(size, size, { fit: "fill" })
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

/**
 * Fetch and rasterize a 1024x1024 open-water mask for z14 tile (x14, y14) from vector PMTiles.
 * Masks ONLY large unimpeded passages of water (seas, oceans, wide open bays/lakes),
 * never urban rivers/canals, and subtracts OSM road/rail bridge corridors (`is_bridge`).
 * Returns { mask: Uint8Array (size*size, 0=land..255=water), waterFraction: number, hasBridgesOverWater: boolean } or null.
 * oceanOnly restricts vector water to OSM kind=ocean. satelliteMask, when supplied,
 * must contain verified satellite water pixels; the returned mask is the intersection.
 */
export async function buildZ14WaterMask(vecPm, x14, y14, size = 1024, oceanOnly = false, satelliteMask = null) {
  if (!vecPm) return null;
  let mvtBuf = null;
  let crop = null;

  const r14 = await vecPm.getZxy(14, x14, y14);
  if (r14 && r14.data) {
    mvtBuf = Buffer.from(r14.data);
  } else {
    // Fall back to parent z13 or z12 tile if z14 is absent
    const r13 = await vecPm.getZxy(13, Math.floor(x14 / 2), Math.floor(y14 / 2));
    if (r13 && r13.data) {
      mvtBuf = Buffer.from(r13.data);
      crop = { qx: x14 % 2, qy: y14 % 2, div: 2 };
    } else {
      const r12 = await vecPm.getZxy(12, Math.floor(x14 / 4), Math.floor(y14 / 4));
      if (r12 && r12.data) {
        mvtBuf = Buffer.from(r12.data);
        crop = { qx: x14 % 4, qy: y14 % 4, div: 4 };
      }
    }
  }

  if (!mvtBuf) return { mask: new Uint8Array(size * size), waterFraction: 0, hasBridgesOverWater: false };
  const { extent, oceanPaths, largeWaterPaths, bridges } = decodeWaterAndBridgesFromMvt(mvtBuf);
  if (oceanPaths.length === 0 && (oceanOnly || largeWaterPaths.length === 0)) {
    return { mask: new Uint8Array(size * size), waterFraction: 0, hasBridgesOverWater: false };
  }

  const vbSize = crop ? extent / crop.div : extent;
  const vbX = crop ? crop.qx * vbSize : 0;
  const vbY = crop ? crop.qy * vbSize : 0;

  const [oceanRaw, largeRaw, bridgeRaw] = await Promise.all([
    rasterizePolygons(oceanPaths, vbX, vbY, vbSize, size),
    oceanOnly ? null : rasterizePolygons(largeWaterPaths, vbX, vbY, vbSize, size),
    rasterizeBridges(bridges, extent, crop, size),
  ]);

  const [oceanFiltered, largeFiltered] = await Promise.all([
    oceanRaw ? filterWideOpenWaterMask(oceanRaw, bridgeRaw, size, "ocean") : null,
    largeRaw ? filterWideOpenWaterMask(largeRaw, bridgeRaw, size, "largeWater") : null,
  ]);

  const combined = new Uint8Array(size * size);
  for (let i = 0; i < combined.length; i++) {
    const a = oceanFiltered ? oceanFiltered[i] : 0;
    const b = largeFiltered ? largeFiltered[i] : 0;
    combined[i] = a > b ? a : b;
  }
  if (satelliteMask) {
    if (satelliteMask.length !== combined.length) throw new Error("satelliteMask length does not match rendered mask");
    for (let i = 0; i < combined.length; i++) combined[i] = combined[i] >= 128 && satelliteMask[i] ? 255 : 0;
  }

  // Subtract bridge corridors cleanly so AI-rendered bridges over seas/bays are never overwritten
  let hasBridgesOverWater = false;
  if (bridgeRaw) {
    const { data: softBridge } = await sharp(Buffer.from(bridgeRaw), {
      raw: { width: size, height: size, channels: 1 },
    })
      .blur(2.5)
      .extractChannel(0)
      .raw()
      .toBuffer({ resolveWithObject: true });

    for (let i = 0; i < combined.length; i++) {
      if (combined[i] >= 64 && softBridge[i] >= 64) {
        hasBridgesOverWater = true;
      }
      if (softBridge[i] > 0 && combined[i] > 0) {
        combined[i] = Math.round(combined[i] * (1 - softBridge[i] / 255));
      }
    }
  }

  let waterCount = 0;
  for (let i = 0; i < combined.length; i++) {
    if (combined[i] >= 128) waterCount++;
  }
  return { mask: combined, waterFraction: waterCount / combined.length, hasBridgesOverWater };
}

/**
 * Generate seamless theme-matched isometric pixel-art water in global tile coordinates,
 * and composite it cleanly over water pixels of an RGBA buffer (or generate a full water tile).
 */
export async function applyWaterMaskToTile(aiBuf, mask, x14, y14, themeKey, size = 1024) {
  const pal = WATER_PALETTES[themeKey] || WATER_PALETTES.isometric;

  // Compute blurred mask for smooth shoreline depth gradient (shallow water near coast)
  // NOTE: sharp .blur() promotes 1-ch raw to 3-ch sRGB unless .extractChannel(0) is chained!
  const { data: shoreDist } = await sharp(Buffer.from(mask), { raw: { width: size, height: size, channels: 1 } })
    .blur(6)
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Soft 1.2px feathered edge mask so coastline transitions cleanly without jagged aliasing
  const { data: softMask } = await sharp(Buffer.from(mask), { raw: { width: size, height: size, channels: 1 } })
    .blur(1.2)
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });

  let rgba;
  if (aiBuf) {
    const out = await sharp(aiBuf)
      .resize(size, size, { fit: "fill" })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    rgba = out.data;
  } else {
    rgba = Buffer.alloc(size * size * 4, 255);
  }

  const gx0 = x14 * size;
  const gy0 = y14 * size;

  for (let py = 0; py < size; py++) {
    const gy = gy0 + py;
    for (let px = 0; px < size; px++) {
      const mIdx = py * size + px;
      const alpha = aiBuf ? softMask[mIdx] / 255 : 1.0;
      if (alpha <= 0.01) continue;

      const gx = gx0 + px;

      // Depth factor: 0 = near shore (shallow), 1 = open deep water
      const depth = Math.min(1, Math.max(0, (shoreDist[mIdx] - 115) / 140));

      // Base color interpolated from shallow -> mid -> deep
      let r, g, b;
      if (depth < 0.5) {
        const t = depth * 2;
        r = pal.shallow[0] * (1 - t) + pal.mid[0] * t;
        g = pal.shallow[1] * (1 - t) + pal.mid[1] * t;
        b = pal.shallow[2] * (1 - t) + pal.mid[2] * t;
      } else {
        const t = (depth - 0.5) * 2;
        r = pal.mid[0] * (1 - t) + pal.deep[0] * t;
        g = pal.mid[1] * (1 - t) + pal.deep[1] * t;
        b = pal.mid[2] * (1 - t) + pal.deep[2] * t;
      }

      // Seamless global-coordinate isometric wave ripples (elongated horizontal/isometric glints)
      const w1 = Math.sin(gx * 0.032 + gy * 0.14 + Math.sin(gy * 0.028) * 1.6);
      const w2 = Math.sin(gx * 0.019 - gy * 0.095 + 1.7);
      const wave = (w1 + w2) * 0.5;
      if (wave > 0.72) {
        const wt = (wave - 0.72) / 0.28;
        r = r * (1 - wt * 0.42) + pal.ripple[0] * (wt * 0.42);
        g = g * (1 - wt * 0.42) + pal.ripple[1] * (wt * 0.42);
        b = b * (1 - wt * 0.42) + pal.ripple[2] * (wt * 0.42);
      } else if (wave < -0.62) {
        const dt = (-0.62 - wave) / 0.38;
        r *= 1 - dt * 0.09;
        g *= 1 - dt * 0.09;
        b *= 1 - dt * 0.09;
      }

      // Subtle crisp shoreline foam highlight right at the water-land boundary
      if (shoreDist[mIdx] < 155 && mask[mIdx] >= 128) {
        const ft = Math.max(0, 1 - (shoreDist[mIdx] - 95) / 60);
        r = r * (1 - ft * 0.35) + pal.foam[0] * (ft * 0.35);
        g = g * (1 - ft * 0.35) + pal.foam[1] * (ft * 0.35);
        b = b * (1 - ft * 0.35) + pal.foam[2] * (ft * 0.35);
      }

      const pIdx = mIdx * 4;
      if (aiBuf && alpha < 0.99) {
        rgba[pIdx] = Math.round(rgba[pIdx] * (1 - alpha) + r * alpha);
        rgba[pIdx + 1] = Math.round(rgba[pIdx + 1] * (1 - alpha) + g * alpha);
        rgba[pIdx + 2] = Math.round(rgba[pIdx + 2] * (1 - alpha) + b * alpha);
        rgba[pIdx + 3] = 255;
      } else {
        rgba[pIdx] = Math.round(Math.min(255, Math.max(0, r)));
        rgba[pIdx + 1] = Math.round(Math.min(255, Math.max(0, g)));
        rgba[pIdx + 2] = Math.round(Math.min(255, Math.max(0, b)));
        rgba[pIdx + 3] = 255;
      }
    }
  }

  return await sharp(rgba, { raw: { width: size, height: size, channels: 4 } })
    .jpeg({ quality: 92 })
    .toBuffer();
}
