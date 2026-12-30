// scripts/lib/neighborhood_themes.mjs
// Loads data/<slug>-2d/neighborhoods.json from R2 `globe`, indexes polygons smallest-area-first
// (so specific neighborhoods win over enclosing boroughs/counties), and maps each neighborhood
// deterministically to a cohesive per-district color swatch + roof style for all 5 art styles.
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { hashU32 } from "./world_layout.mjs";

function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 3266489917) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) || 1;
}

export function pixelToLonLat(x14, y14, px, py) {
  const n = 1 << 14;
  const gx = x14 + px / 1024;
  const gy = y14 + py / 1024;
  const lon = (gx / n) * 360 - 180;
  const lat = (180 / Math.PI) * Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / n)));
  return [lon, lat];
}

function pointInRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

function pointInPoly(poly, x, y) {
  if (!poly.length || !pointInRing(poly[0], x, y)) return false;
  for (let h = 1; h < poly.length; h++) if (pointInRing(poly[h], x, y)) return false;
  return true;
}

export function buildNeighborhoodIndex(geojson) {
  const items = [];
  for (const f of (geojson?.features || [])) {
    const g = f?.geometry;
    if (!g || (g.type !== "Polygon" && g.type !== "MultiPolygon")) continue;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    for (const poly of polys) {
      if (!poly || !poly[0]) continue;
      for (const pt of poly[0]) {
        if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1]; if (pt[1] > maxY) maxY = pt[1];
      }
    }
    const name = String(f.properties?.name || f.properties?.id || "").trim();
    if (!name) continue;
    const areaKm2 = Number(f.properties?.areaKm2) || ((maxX - minX) * (maxY - minY) * 10000);
    items.push({ name, hash: hashStr(name.toLowerCase()), areaKm2, bbox: [minX, minY, maxX, maxY], polys });
  }
  // Smallest area first so specific neighborhoods win over enclosing boroughs/counties.
  items.sort((a, b) => a.areaKm2 - b.areaKm2);
  return {
    count: items.length,
    lookup(lon, lat) {
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const b = it.bbox;
        if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
        for (let p = 0; p < it.polys.length; p++) {
          if (pointInPoly(it.polys[p], lon, lat)) return it;
        }
      }
      return null;
    },
  };
}

export async function loadNeighborhoodIndex(s3, bucket, slug) {
  const key = `data/${slug}-2d/neighborhoods.json`;
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    const txt = Buffer.from(await r.Body.transformToByteArray()).toString("utf8");
    const idx = buildNeighborhoodIndex(JSON.parse(txt));
    console.log(`[neighborhoods] loaded ${key}: ${idx.count} polygons`);
    return idx;
  } catch (e) {
    console.log(`[neighborhoods] none for ${slug} (${e?.name || e?.message || "missing"}), using default swatches`);
    return null;
  }
}

// Curated per-district architectural swatches & roof styles for all 5 art styles.
export const STYLE_DISTRICT_THEMES = {
  isometric: [
    {
      id: "terracotta_historic", roofStyle: "gable",
      walls: ["#c8724e", "#d88c66", "#b66144", "#dec3a0", "#cfa382"],
      roofs: ["#b95439", "#c96643", "#a24732", "#d47c4e"],
    },
    {
      id: "victorian_slate", roofStyle: "hip",
      walls: ["#e3d8c3", "#d4c8b0", "#c7baa2", "#ebe3d3", "#bfb5a2"],
      roofs: ["#3c4b5c", "#4d5d70", "#2f3d4d", "#5c6c7d"],
    },
    {
      id: "georgian_ochre", roofStyle: "gable",
      walls: ["#dab780", "#e5cb9b", "#c9a26a", "#d6c096", "#c4965a"],
      roofs: ["#7c5438", "#946542", "#68442c", "#a8764c"],
    },
    {
      id: "copper_garden", roofStyle: "mansard",
      walls: ["#cad4c2", "#dadec9", "#e4e0cd", "#b4c2aa", "#cfd6c4"],
      roofs: ["#4f8875", "#629c87", "#3f7061", "#78ad98"],
    },
    {
      id: "modern_zinc", roofStyle: "flat",
      walls: ["#a4aeb8", "#bac3cc", "#8e99a6", "#cfd6dc", "#97a2ad"],
      roofs: ["#46505c", "#596470", "#3a434d", "#6d7885"],
    },
    {
      id: "blush_courtyard", roofStyle: "hip",
      walls: ["#dba996", "#e6c1ab", "#cb927f", "#e2ceb9", "#d19e8b"],
      roofs: ["#8f3e3b", "#a64c45", "#763131", "#b55d4e"],
    },
  ],
  sinosphere: [
    {
      id: "imperial_crimson", roofStyle: "imperial",
      walls: ["#c84333", "#b43a2e", "#e8d5b0", "#d4a45c", "#a33329"],
      roofs: ["#d99b38", "#e5b24c", "#c4842a", "#b87424"],
    },
    {
      id: "jiangnan_ink", roofStyle: "matouqiang",
      walls: ["#eeeae0", "#e2ddd1", "#d6d1c4", "#f4f1e8", "#ccc6b8"],
      roofs: ["#343c47", "#46505c", "#2a313b", "#56616e"],
    },
    {
      id: "jade_palace", roofStyle: "solar_pagoda",
      walls: ["#e4dec8", "#d3d7c3", "#ebe6d4", "#c5ccb4", "#dcd6be"],
      roofs: ["#337a65", "#43947b", "#276150", "#58a88e"],
    },
    {
      id: "qing_indigo", roofStyle: "courtyard",
      walls: ["#d2d6dc", "#c3c9d1", "#e0e3e8", "#b4bcc7", "#cfd4db"],
      roofs: ["#2b456e", "#38588a", "#213657", "#486b9e"],
    },
    {
      id: "cinnabar_market", roofStyle: "pagoda",
      walls: ["#b85d43", "#c97455", "#9e4d38", "#d8b48c", "#a8563f"],
      roofs: ["#8c2e28", "#a63a32", "#702420", "#b84b3c"],
    },
    {
      id: "bamboo_courtyard", roofStyle: "eco_terrace",
      walls: ["#d9c59e", "#e6d6b5", "#c8b288", "#d1c2a0", "#bfa678"],
      roofs: ["#4e5e41", "#607350", "#3d4a33", "#71855e"],
    },
  ],
  rainforest: [
    {
      id: "cedar_canopy", roofStyle: "canopy",
      walls: ["#f0b97e", "#df9e62", "#c88652", "#eab078"],
      roofs: ["#68943c", "#84ad48", "#507830", "#9bbd56"],
    },
    {
      id: "solar_glass", roofStyle: "solar",
      walls: ["#c8d8e0", "#8fb8cc", "#d8c4a4", "#6ea2ba"],
      roofs: ["#274f78", "#356899", "#1e3e60", "#457cb0"],
    },
    {
      id: "teak_terrace", roofStyle: "terrace",
      walls: ["#9c6340", "#825134", "#b5774f", "#70452c"],
      roofs: ["#3e6b34", "#518242", "#2e5427", "#649650"],
    },
    {
      id: "bamboo_pavilion", roofStyle: "pitched",
      walls: ["#e8d5a8", "#f2e4be", "#d8c18e", "#e0ca98"],
      roofs: ["#7c9646", "#96ad54", "#647d38", "#a8bd62"],
    },
    {
      id: "moss_stone", roofStyle: "canopy",
      walls: ["#b8a992", "#cbbca4", "#a3947e", "#c2b49c"],
      roofs: ["#365c3e", "#467550", "#294730", "#598c62"],
    },
  ],
  magical: [
    {
      id: "terracotta_hill", roofStyle: "gable",
      walls: ["#f5e6bc", "#e6d098", "#efe0b4", "#dcc48c"],
      roofs: ["#c96e43", "#b85c36", "#d88152", "#a64f2d"],
    },
    {
      id: "verdigris_clockwork", roofStyle: "dome",
      walls: ["#d6d2b6", "#e4e0c8", "#c4c2a6", "#d2d9c8"],
      roofs: ["#59a38c", "#6eb8a0", "#468773", "#84c7b0"],
    },
    {
      id: "harbor_slate", roofStyle: "hip",
      walls: ["#e4d8cc", "#d4c8be", "#eee4da", "#c8beb4"],
      roofs: ["#526878", "#657d8f", "#415463", "#7790a3"],
    },
    {
      id: "autumn_amber", roofStyle: "gable",
      walls: ["#ebd29c", "#dfc080", "#f2deb0", "#d4b06c"],
      roofs: ["#b57232", "#c9853e", "#9a5d26", "#d9984c"],
    },
    {
      id: "rose_storybook", roofStyle: "steep",
      walls: ["#e6b8a8", "#f0cabd", "#d8a494", "#ebd4c8"],
      roofs: ["#7d4352", "#945262", "#663442", "#a86272"],
    },
  ],
  cyberpunk: [
    {
      id: "neon_magenta", roofStyle: "spire",
      walls: ["#241b38", "#32224c", "#1c162e", "#3d275c"],
      roofs: ["#1e1730", "#2b1f42", "#161124"],
      neon: ["#e84cc2", "#ff70d8", "#b84ce8", "#4de0e8"],
    },
    {
      id: "ice_cyan", roofStyle: "dome",
      walls: ["#162638", "#1e354d", "#111e2e", "#274461"],
      roofs: ["#152436", "#1d324a", "#0f1a29"],
      neon: ["#42e8f5", "#70f2ff", "#38b8e8", "#e84cc2"],
    },
    {
      id: "amber_industrial", roofStyle: "industrial",
      walls: ["#2a2b30", "#383940", "#202126", "#45464f"],
      roofs: ["#24252a", "#32333a", "#1a1b20"],
      neon: ["#f5b642", "#ffcf66", "#e88a38", "#42e8f5"],
    },
    {
      id: "biotech_emerald", roofStyle: "grid",
      walls: ["#132b2c", "#1b3d3e", "#0e2122", "#234e4f"],
      roofs: ["#122628", "#193638", "#0d1c1e"],
      neon: ["#38eb9e", "#66f5b8", "#2ec7b0", "#42e8f5"],
    },
    {
      id: "crimson_noir", roofStyle: "brutalist",
      walls: ["#261922", "#36202e", "#1c1219", "#452739"],
      roofs: ["#21161e", "#2e1d28", "#170f15"],
      neon: ["#ff4769", "#ff708c", "#f58a42", "#e84cc2"],
    },
  ],
};

export function getNeighborhoodTheme(style, neigh) {
  if (!neigh) return null;
  const list = STYLE_DISTRICT_THEMES[style];
  if (!list || !list.length) return null;
  return list[neigh.hash % list.length];
}

// Spatial fallback for cities whose neighborhoods.json is empty or missing
// (e.g. Atlanta currently ships a 42-byte empty FeatureCollection). Uses a
// coarse ~1.5 km world grid so blocks in the same district share one palette
// instead of each building sampling the entire style palette.
export function getDistrictFallbackTheme(style, lon, lat) {
  const list = STYLE_DISTRICT_THEMES[style];
  if (!list || !list.length) return null;
  const latRad = (lat * Math.PI) / 180;
  const gx = Math.floor((lon * 111320 * Math.cos(latRad)) / 1500);
  const gy = Math.floor((lat * 111320) / 1500);
  const h = hashU32(gx, gy, hashStr(style + "|district-fallback"));
  return list[h % list.length];
}

export function getDistrictTheme(style, neigh, lon, lat) {
  return getNeighborhoodTheme(style, neigh) || getDistrictFallbackTheme(style, lon, lat);
}
