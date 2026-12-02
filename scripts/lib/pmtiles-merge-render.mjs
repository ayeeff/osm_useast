/**
 * scripts/lib/pmtiles-merge-render.mjs
 *
 * Local HTTP + parallel Playwright MapLibre GL JS renderer that renders Protomaps MVT
 * vector tiles (<slug>.pmtiles) into 512x512 WebP raster tiles styled with the
 * Isometric Metro Skirt palette and optional hillshade.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const MAPLIBRE_DIST = path.join(REPO_ROOT, "node_modules", "maplibre-gl", "dist");
const PMTILES_DIST = path.join(REPO_ROOT, "node_modules", "pmtiles", "dist");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".pmtiles": "application/octet-stream",
};

function serveRangeFile(filePath, req, res) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
      res.writeHead(206, {
        "Content-Type": "application/octet-stream",
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": end - start + 1,
        "Accept-Ranges": "bytes",
        "Access-Control-Allow-Origin": "*",
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": total,
    "Accept-Ranges": "bytes",
    "Access-Control-Allow-Origin": "*",
  });
  fs.createReadStream(filePath).pipe(res);
}

function buildRenderHtml(hasTerrain, styleKey) {
  return `<!doctype html><html><head><meta charset="utf-8"/>
<link rel="stylesheet" href="/js/maplibre-gl.css"/>
<style>html,body,#map{margin:0;padding:0;width:2048px;height:2048px;overflow:hidden;background:#368aa5;}</style>
<script src="/js/pmtiles.js"></script>
</head><body><div id="map"></div>
<script type="module">
import * as maplibregl from "/js/maplibre-gl.mjs";
window.maplibregl = maplibregl;
maplibregl.addProtocol("pmtiles", new pmtiles.Protocol().tile);

const PAL = {
  isometric: {
    waterMid: [54, 138, 165], waterRipple: [126, 202, 218],
    waterHex: "#368aa5", waterOutline: "#1f5a72",
    earth: "#ddd5c2", urban: "#d8d0be", industrial: "#cfc6b4", fallbackLand: "#c9c2ae",
    forest: "#4d8a44", park: "#6ea855", sand: "#e8ddb8", farm: "#a8be7a",
    hillShadow: "#526152", hillHi: "#f7f0dc", hillAcc: "#6e7d69",
    roadCase: "#2b3440", hwy: "#e6b85c", major: "#f0e8d5", med: "#e2dac8", minor: "#cbc4b4", rail: "#475569",
  },
  studioghibli: {
    waterMid: [54, 198, 200], waterRipple: [128, 234, 232],
    waterHex: "#36c6c8", waterOutline: "#163b66",
    earth: "#4f6d9e", urban: "#3d5e94", industrial: "#4b658c", fallbackLand: "#4b6999",
    forest: "#2a7b6d", park: "#3ea688", sand: "#8fa9c4", farm: "#458886",
    hillShadow: "#172d54", hillHi: "#dce6f5", hillAcc: "#3a5e91",
    roadCase: "#13294d", hwy: "#f0dfe6", major: "#e6ebf5", med: "#cbd6e8", minor: "#a9bad4", rail: "#1d3a6b",
  },
  cyberpunk: {
    waterMid: [30, 62, 82], waterRipple: [68, 162, 192],
    waterHex: "#1e3e52", waterOutline: "#00c8e0",
    earth: "#242e3b", urban: "#2a3544", industrial: "#202936", fallbackLand: "#26303d",
    forest: "#1c4a46", park: "#225c54", sand: "#3a4554", farm: "#263d3f",
    hillShadow: "#101722", hillHi: "#465d78", hillAcc: "#2b4259",
    roadCase: "#0f151f", hwy: "#ff3385", major: "#00d4f0", med: "#ffaa2b", minor: "#3f4e60", rail: "#7c3aed",
  },
  sinosphere: {
    waterMid: [50, 126, 124], waterRipple: [114, 188, 176],
    waterHex: "#327e7c", waterOutline: "#1e5252",
    earth: "#d8ccb4", urban: "#d0c2a8", industrial: "#bfb29a", fallbackLand: "#c8ba9f",
    forest: "#356648", park: "#5c9460", sand: "#e6d8b8", farm: "#9ab072",
    hillShadow: "#3a4a44", hillHi: "#f5e8cc", hillAcc: "#5e6e62",
    roadCase: "#2c2420", hwy: "#d97736", major: "#e8c882", med: "#d8cbb0", minor: "#bfb39b", rail: "#57483e",
  },
  rainforest: {
    waterMid: [59, 156, 143], waterRipple: [124, 208, 192],
    waterHex: "#3b9c8f", waterOutline: "#1f6158",
    earth: "#628e54", urban: "#769c64", industrial: "#6e875c", fallbackLand: "#5b854e",
    forest: "#2d6e36", park: "#4fa347", sand: "#d9c89e", farm: "#7eb056",
    hillShadow: "#1d3d24", hillHi: "#a8d482", hillAcc: "#3c6e40",
    roadCase: "#1d2b22", hwy: "#c9643b", major: "#d9c29c", med: "#c2b08e", minor: "#a89c7e", rail: "#4a382b",
  },
}[${JSON.stringify(styleKey)}] || null;

const pal = PAL;
const origin = location.origin;
const sources = {
  pm: { type: "vector", url: "pmtiles://" + origin + "/pm/base.pmtiles" }
};
if (${hasTerrain ? "true" : "false"}) {
  sources.dem = { type: "raster-dem", url: "pmtiles://" + origin + "/pm/terrain.pmtiles", encoding: "terrarium", tileSize: 512, maxzoom: 12 };
}
const landColor = [
  "match", ["get", "kind"],
  ["forest", "wood", "national_park", "nature_reserve"], pal.forest,
  ["park", "grass", "meadow", "recreation_ground", "garden", "golf_course", "scrub", "wetland"], pal.park,
  ["sand", "beach"], pal.sand,
  ["farmland", "orchard", "vineyard"], pal.farm,
  ["industrial", "commercial", "retail"], pal.industrial,
  ["residential", "urban_area"], pal.urban,
  pal.fallbackLand,
];
const roadColor = [
  "match", ["get", "kind"],
  ["highway", "motorway"], pal.hwy,
  ["major_road", "trunk", "primary"], pal.major,
  ["medium_road", "secondary", "tertiary"], pal.med,
  pal.minor,
];
const isGhibli = ${JSON.stringify(styleKey)} === "studioghibli";
const landOpacity = isGhibli ? [
  "match", ["get", "kind"],
  ["forest", "wood", "national_park", "nature_reserve", "park", "grass", "meadow", "recreation_ground", "garden", "golf_course", "scrub", "wetland", "sand", "beach", "farmland", "orchard", "vineyard"], 0.84,
  0.16,
] : 0.92;
const layers = [
  { id: "bg", type: "background", paint: { "background-color": pal.waterHex } },
  { id: "pm-earth", type: "fill", source: "pm", "source-layer": "earth", paint: { "fill-color": pal.earth } },
  { id: "pm-landcover", type: "fill", source: "pm", "source-layer": "landcover", paint: { "fill-color": landColor, "fill-opacity": landOpacity } },
  { id: "pm-landuse", type: "fill", source: "pm", "source-layer": "landuse", paint: { "fill-color": landColor, "fill-opacity": landOpacity } },
  { id: "pm-water", type: "fill", source: "pm", "source-layer": "water", filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], paint: { "fill-color": pal.waterHex, "fill-outline-color": pal.waterOutline, "fill-opacity": 1.0 } },
  { id: "pm-water-lines", type: "line", source: "pm", "source-layer": "water", filter: ["in", ["geometry-type"], ["literal", ["LineString", "MultiLineString"]]], paint: { "line-color": pal.waterHex, "line-width": ["interpolate", ["linear"], ["zoom"], 8, 1.0, 12, 2.2, 14, 4.0] } },
  ${hasTerrain ? `{ id: "hillshade", type: "hillshade", source: "dem", paint: { "hillshade-shadow-color": pal.hillShadow, "hillshade-highlight-color": pal.hillHi, "hillshade-accent-color": pal.hillAcc, "hillshade-exaggeration": 0.36 } },` : ""}
  { id: "pm-road-casing", type: "line", source: "pm", "source-layer": "roads", filter: ["!=", ["get", "kind"], "rail"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": pal.roadCase, "line-width": ["interpolate", ["linear"], ["zoom"], 8, ["match", ["get", "kind"], ["highway", "motorway"], 2.2, ["major_road", "trunk", "primary"], 1.4, 0.5], 12, ["match", ["get", "kind"], ["highway", "motorway"], 5.2, ["major_road", "trunk", "primary"], 3.4, ["medium_road", "secondary", "tertiary"], 2.2, 1.0], 14, ["match", ["get", "kind"], ["highway", "motorway"], 8.5, ["major_road", "trunk", "primary"], 5.8, ["medium_road", "secondary", "tertiary"], 4.0, 2.2]] } },
  { id: "pm-roads", type: "line", source: "pm", "source-layer": "roads", filter: ["!=", ["get", "kind"], "rail"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": roadColor, "line-width": ["interpolate", ["linear"], ["zoom"], 8, ["match", ["get", "kind"], ["highway", "motorway"], 1.3, ["major_road", "trunk", "primary"], 0.8, 0.25], 12, ["match", ["get", "kind"], ["highway", "motorway"], 3.4, ["major_road", "trunk", "primary"], 2.1, ["medium_road", "secondary", "tertiary"], 1.3, 0.55], 14, ["match", ["get", "kind"], ["highway", "motorway"], 6.0, ["major_road", "trunk", "primary"], 3.8, ["medium_road", "secondary", "tertiary"], 2.6, 1.3]] } },
  { id: "pm-rail", type: "line", source: "pm", "source-layer": "roads", filter: ["==", ["get", "kind"], "rail"], paint: { "line-color": pal.rail, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 0.6, 14, 1.6], "line-dasharray": [3, 2] } }
];

const map = new maplibregl.Map({
  container: "map",
  style: { version: 8, sources, layers },
  center: [144.96, -37.81],
  zoom: 12,
  fadeDuration: 0,
  attributionControl: false,
  interactive: false,
  canvasContextAttributes: { preserveDrawingBuffer: true },
  preserveDrawingBuffer: true,
});

function buildWaterPattern() {
  const size = 128, c = document.createElement("canvas");
  c.width = size; c.height = size;
  const ctx = c.getContext("2d"), img = ctx.createImageData(size, size), d = img.data;
  const mid = pal.waterMid, ripple = pal.waterRipple, twoPi = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = (x / size) * twoPi, ny = (y / size) * twoPi;
      const wave = (Math.sin(nx * 2 + ny * 6 + Math.sin(ny * 2) * 1.1) + Math.sin(nx * 1 - ny * 4 + 1.7)) * 0.5;
      let r = mid[0], g = mid[1], b = mid[2];
      if (wave > 0.68) { const t = (wave - 0.68) / 0.32; r = r * (1 - t * 0.42) + ripple[0] * (t * 0.42); g = g * (1 - t * 0.42) + ripple[1] * (t * 0.42); b = b * (1 - t * 0.42) + ripple[2] * (t * 0.42); }
      else if (wave < -0.58) { const dt = (-0.58 - wave) / 0.42; r *= 1 - dt * 0.08; g *= 1 - dt * 0.08; b *= 1 - dt * 0.08; }
      const idx = (y * size + x) * 4;
      d[idx] = Math.round(r); d[idx + 1] = Math.round(g); d[idx + 2] = Math.round(b); d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  map.addImage("water-pat", { width: size, height: size, data: new Uint8Array(img.data.buffer) }, { pixelRatio: 1 });
  map.setPaintProperty("pm-water", "fill-pattern", "water-pat");
}

function buildGhibliUrbanPattern() {
  const size = 128, c = document.createElement("canvas");
  c.width = size; c.height = size;
  const ctx = c.getContext("2d");
  // Pale cool blush-white courtyard base (matches Option-2 Ghibli CBD gaps)
  ctx.fillStyle = "#e6e2ec";
  ctx.fillRect(0, 0, size, size);
  let seed = 0x51a7c3d1;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const blues = ["#1d3c78", "#274c8f", "#345ea3", "#446eb3", "#234582"];
  const accents = ["#c9737a", "#d68b92", "#e8dde4"];
  for (let gy = 0; gy < size; gy += 8) {
    for (let gx = 0; gx < size; gx += 8) {
      const r = rnd();
      const ox = gx + (rnd() > 0.5 ? 1 : 0);
      const oy = gy + (rnd() > 0.5 ? 1 : 0);
      const bw = r < 0.35 ? 6 : (r < 0.75 ? 5 : 4);
      const bh = rnd() < 0.45 ? 6 : 5;
      // Deep navy-cobalt ink outline / cast shadow
      ctx.fillStyle = "#10244a";
      ctx.fillRect(ox, oy, bw + 1, bh + 1);
      // Roof fill: ~80% cobalt blues, ~11% soft coral/rose roof accents, ~9% pale blush highlight
      const t = rnd();
      ctx.fillStyle = t < 0.80 ? blues[Math.floor(rnd() * blues.length)] : accents[Math.floor(rnd() * accents.length)];
      ctx.fillRect(ox, oy, bw, bh);
      // Crisp top-left pixel highlight on roofs
      if (t < 0.80 && rnd() < 0.55) {
        ctx.fillStyle = "#9ab6dc";
        ctx.fillRect(ox, oy, Math.max(2, bw - 2), 1);
      }
    }
  }
  const img = ctx.getImageData(0, 0, size, size);
  map.addImage("ghibli-urban-pat", { width: size, height: size, data: new Uint8Array(img.data.buffer) }, { pixelRatio: 1 });
  map.setPaintProperty("pm-earth", "fill-pattern", "ghibli-urban-pat");
}

const sliceCanvas = document.createElement("canvas");
sliceCanvas.width = 512; sliceCanvas.height = 512;
const sliceCtx = sliceCanvas.getContext("2d");

map.once("load", () => {
  buildWaterPattern();
  if (isGhibli) buildGhibliUrbanPattern();
  window.__ready = true;
});

function captureNonBlankTiles(cells) {
  const glCanvas = map.getCanvas();
  const out = [];
  for (const c of cells) {
    sliceCtx.clearRect(0, 0, 512, 512);
    sliceCtx.drawImage(glCanvas, c.gx * 512, c.gy * 512, 512, 512, 0, 0, 512, 512);
    const px = sliceCtx.getImageData(256, 256, 1, 1).data;
    const px2 = sliceCtx.getImageData(64, 64, 1, 1).data;
    if (px[3] < 250 || px2[3] < 250 || (px[0] + px[1] + px[2] < 15 && px2[0] + px2[1] + px2[2] < 15)) {
      return null;
    }
    out.push({ x: c.x, y: c.y, b64: sliceCanvas.toDataURL("image/webp", 0.75).split(",")[1] });
  }
  return out;
}

window.renderGridTiles = async function (z, centerLng, centerLat, cells) {
  await new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      map.off("idle", onIdle);
      resolve();
    };
    const onIdle = () => {
      if (map.areTilesLoaded()) finish();
    };
    const timer = setTimeout(finish, 12000);
    map.on("idle", onIdle);
    map.jumpTo({ center: [centerLng, centerLat], zoom: z, pitch: 0, bearing: 0 });
  });

  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(captureNonBlankTiles(cells)), 1500);
      map.once("render", () => {
        clearTimeout(t);
        resolve(captureNonBlankTiles(cells));
      });
      map.triggerRepaint();
    });
    if (res) return res;
    await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
  }
  return captureNonBlankTiles(cells) || cells.map((c) => {
    sliceCtx.fillStyle = pal.earth;
    sliceCtx.fillRect(0, 0, 512, 512);
    return { x: c.x, y: c.y, b64: sliceCanvas.toDataURL("image/webp", 0.75).split(",")[1] };
  });
};
</script></body></html>`;
}

function tileCornerLngLat(z, x, y) {
  const n = 2 ** z;
  const lng = (x / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
  return { lng, lat };
}

export async function startTileServer(basePath, terrainPath, styleKey) {
  const hasTerrain = Boolean(terrainPath && fs.existsSync(terrainPath));
  const html = buildRenderHtml(hasTerrain, styleKey);
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/render.html") {
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      res.end(html);
      return;
    }
    if (urlPath === "/pm/base.pmtiles") return serveRangeFile(basePath, req, res);
    if (urlPath === "/pm/terrain.pmtiles" && hasTerrain) return serveRangeFile(terrainPath, req, res);
    if (urlPath.startsWith("/js/")) {
      const name = path.basename(urlPath);
      const candidates = [path.join(MAPLIBRE_DIST, name), path.join(PMTILES_DIST, name)];
      const fp = candidates.find((p) => fs.existsSync(p));
      if (fp) {
        res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream" });
        fs.createReadStream(fp).pipe(res);
        return;
      }
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}/render.html` };
}

export async function renderStyledBasemapTiles({ basePath, terrainPath, styleKey, neededByZoom, outTileMap }) {
  const { server, url } = await startTileServer(basePath, terrainPath, styleKey);
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--no-sandbox",
      "--force-color-profile=sRGB",
    ],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 2048, height: 2048 }, deviceScaleFactor: 1 });
    const zooms = [...neededByZoom.keys()].sort((a, b) => a - b);
    const jobs = [];
    for (const z of zooms) {
      const tiles = neededByZoom.get(z);
      if (!tiles || tiles.length === 0) continue;
      const batches = new Map();
      for (const { x, y } of tiles) {
        const bx = Math.floor(x / 4) * 4;
        const by = Math.floor(y / 4) * 4;
        const bk = `${z}/${bx}/${by}`;
        if (!batches.has(bk)) batches.set(bk, { z, bx, by, list: [] });
        batches.get(bk).list.push({ x, y, gx: x - bx, gy: y - by });
      }
      for (const b of batches.values()) jobs.push(b);
    }

    console.log(`Rendering ${jobs.length} batches across 2 parallel browser workers...`);
    let done = 0;
    const workers = Array.from({ length: 2 }, async () => {
      const page = await context.newPage();
      page.on("pageerror", (e) => console.error("[render pageerror]", e.message));
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForFunction("window.__ready === true", null, { timeout: 60000 });
      while (jobs.length > 0) {
        const b = jobs.shift();
        if (!b) break;
        const c = tileCornerLngLat(b.z, b.bx + 2, b.by + 2);
        const resTiles = await page.evaluate(
          ({ z, lng, lat, cells }) => window.renderGridTiles(z, lng, lat, cells),
          { z: b.z, lng: c.lng, lat: c.lat, cells: b.list },
        );
        for (const t of resTiles) {
          outTileMap.set(`${b.z}/${t.x}/${t.y}`, { z: b.z, x: t.x, y: t.y, data: Buffer.from(t.b64, "base64") });
        }
        done++;
        if (done % 25 === 0 || jobs.length === 0) {
          console.log(`  Progress: ${done} batches rendered (remaining=${jobs.length})`);
        }
      }
      await page.close();
    });
    await Promise.all(workers);
    await context.close();
  } finally {
    await browser.close();
    server.close();
  }
}
