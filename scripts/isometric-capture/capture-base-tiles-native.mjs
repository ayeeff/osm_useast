// Capture city base tiles using @maplibre/maplibre-gl-native (headless C++/OpenGL).
// Drop-in replacement for capture-base-tiles.mjs on Linux CI runners — ~10x faster
// than Playwright/Chromium with zero browser/vite server overhead.
//
//   xvfb-run -a node scripts/isometric-capture/capture-base-tiles-native.mjs \
//     --plan plan.json --shard 0 --shards 20 --out out
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const mbgl = require("@maplibre/maplibre-gl-native");
const sharp = require("sharp");
import {
  OVERTURE_TILE_TEMPLATE,
  createOvertureBuildingSource,
  isOvertureTileUrl,
} from "./overture-buildings.mjs";
import {
  STYLED_GROUND_TILE_TEMPLATE,
  isStyledGroundTileUrl,
  createStyledGroundSource,
} from "./styled-ground.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const RENDERER_DIR = path.resolve(arg("renderer-dir", path.join(REPO_ROOT, "scripts", "isometric-render")));
const PLAN_PATH = path.resolve(arg("plan", path.join(HERE, "manhattan-base-tiles-plan.json")));
const SHARD = parseInt(arg("shard", process.env.SHARD ?? "0"), 10);
const SHARDS = parseInt(arg("shards", process.env.SHARD_COUNT ?? "1"), 10);
if (!Number.isFinite(SHARD) || !Number.isFinite(SHARDS) || SHARDS < 1) {
  console.error("bad shard configuration: shard=" + SHARD + " shards=" + SHARDS);
  process.exit(5);
}
const OUT = path.resolve(arg("out", path.join(REPO_ROOT, "out")));
const NO_SAT = argv.includes("--no-sat") || String(process.env.NO_SAT ?? "").toLowerCase() === "true";
// Sharp box-line 3D style: flat building faces + a building-mask second render
// whose silhouette/roofline edges become 1px ink outlines on the final tile.
const BOXLINE = argv.includes("--boxline") || ["1", "true"].includes(String(process.env.BOXLINE ?? "").toLowerCase());
const LIMIT = parseInt(arg("limit", "0"), 10);
// Box-line renders take building footprints from Overture (OSM + ML buildings)
// so streets that OSM maps without footprints still get real box buildings.
const OVERTURE_FILL = BOXLINE && !argv.includes("--no-overture") &&
  String(process.env.OVERTURE_FILL ?? "true").toLowerCase() !== "false";
const overtureBuildings = OVERTURE_FILL ? createOvertureBuildingSource() : null;
// Stage 2 (2D-first workflow): optional raster PMTiles of FLUX-styled, gate-passed
// flat 2D tiles (built by build-styled-ground-pmtiles.mjs) used as the iso3d
// ground plane. When set, iso3d captures draw the styled 2D ground under the
// deterministic vector building extrusions instead of ESRI satellite imagery.
const STYLED_PMTILES = (arg("styled-pmtiles", process.env.STYLED_PMTILES || "") || "").trim();
const DEBUG_STYLED = ["1", "true"].includes(String(process.env.STYLED_DEBUG ?? "").toLowerCase());
const styledSource = STYLED_PMTILES ? await createStyledGroundSource({ url: STYLED_PMTILES }) : null;
if (styledSource) {
  console.log(`styled ground: ${STYLED_PMTILES} (z${styledSource.minZoom}-z${styledSource.maxZoom})`);
}

const plan = JSON.parse(fs.readFileSync(PLAN_PATH, "utf8"));
const myTasks = plan.tasks.filter((_, i) => i % SHARDS === SHARD).slice(0, LIMIT > 0 ? LIMIT : undefined);
console.log(`shard ${SHARD}/${SHARDS} (native): ${myTasks.length} tasks of ${plan.tasks.length}`);

// ---------------------------------------------------------------- Canvas2D shim
// facadeTextures.js and surfaceTextures.js only use fillStyle, fillRect, and getImageData.
function parseCssColor(str) {
  const s = String(str || "#000000").trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        255,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255,
      ];
    }
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (m) {
    return [
      Math.round(Number(m[1])),
      Math.round(Number(m[2])),
      Math.round(Number(m[3])),
      m[4] !== undefined ? Math.round(Number(m[4]) * 255) : 255,
    ];
  }
  return [0, 0, 0, 255];
}

function installCanvasShim() {
  if (globalThis.document) return;
  globalThis.document = {
    createElement(tag) {
      if (tag !== "canvas") throw new Error("Unsupported element in shim: " + tag);
      let w = 64;
      let h = 64;
      let buf = new Uint8ClampedArray(w * h * 4);
      const realloc = () => {
        buf = new Uint8ClampedArray(w * h * 4);
      };
      const ctx = {
        _fillStyle: "#000000",
        _rgba: [0, 0, 0, 255],
        get fillStyle() {
          return this._fillStyle;
        },
        set fillStyle(v) {
          this._fillStyle = v;
          this._rgba = parseCssColor(v);
        },
        fillRect(rx, ry, rw, rh) {
          const x0 = Math.max(0, Math.floor(rx));
          const y0 = Math.max(0, Math.floor(ry));
          const x1 = Math.min(w, Math.floor(rx + rw));
          const y1 = Math.min(h, Math.floor(ry + rh));
          const [sr, sg, sb, sa] = this._rgba;
          if (sa === 0) return;
          const a = sa / 255;
          const inv = 1 - a;
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const i = (y * w + x) * 4;
              if (sa === 255) {
                buf[i] = sr;
                buf[i + 1] = sg;
                buf[i + 2] = sb;
                buf[i + 3] = 255;
              } else {
                buf[i] = Math.round(sr * a + buf[i] * inv);
                buf[i + 1] = Math.round(sg * a + buf[i + 1] * inv);
                buf[i + 2] = Math.round(sb * a + buf[i + 2] * inv);
                buf[i + 3] = Math.min(255, Math.round(sa + buf[i + 3] * inv));
              }
            }
          }
        },
        getImageData(sx, sy, sw, sh) {
          if (sx === 0 && sy === 0 && sw === w && sh === h) {
            return { width: w, height: h, data: buf };
          }
          const out = new Uint8ClampedArray(sw * sh * 4);
          for (let y = 0; y < sh; y++) {
            for (let x = 0; x < sw; x++) {
              const si = ((sy + y) * w + (sx + x)) * 4;
              const di = (y * sw + x) * 4;
              out[di] = buf[si];
              out[di + 1] = buf[si + 1];
              out[di + 2] = buf[si + 2];
              out[di + 3] = buf[si + 3];
            }
          }
          return { width: sw, height: sh, data: out };
        },
      };
      return {
        get width() { return w; },
        set width(v) { w = v; realloc(); },
        get height() { return h; },
        set height(v) { h = v; realloc(); },
        getContext(kind) {
          if (kind !== "2d") throw new Error("Unsupported context: " + kind);
          return ctx;
        },
      };
    },
  };
}

installCanvasShim();

const importRenderer = (file) => import(pathToFileURL(path.join(RENDERER_DIR, file)).href);

const { unpremultiplyInPlace, applySimcityPassNode, applyBoxlinePass } = await import(
  pathToFileURL(path.join(HERE, "tile-passes.mjs")).href
);
const [{ registerFacadeTextures }, { registerSurfaceTextures }, { buildOpenMapTilesStyleLayers, buildOpenMapTilesBoxMaskLayers }] =
  await Promise.all([
    importRenderer("facadeTextures.js"),
    importRenderer("surfaceTextures.js"),
    importRenderer("isoStyle.js"),
  ]);

// ---------------------------------------------------------------- map setup
const OPENFREEMAP_TILEJSON = "https://tiles.openfreemap.org/planet";
const ESRI_SATELLITE_TILES =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

const tileCache = new Map();
const inFlight = new Map();
const MAX_CACHE = 512;

async function fetchWithTimeout(url, timeoutMs = 15000) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        if (res.status === 204 || res.status === 404) return null;
        if (res.status >= 500 && attempt < 3) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  throw lastErr;
}

async function fetchCached(url) {
  if (tileCache.has(url)) return tileCache.get(url);
  if (inFlight.has(url)) return inFlight.get(url);
  const p = fetchWithTimeout(url).then((buf) => {
    inFlight.delete(url);
    if (buf) {
      if (tileCache.size >= MAX_CACHE) {
        tileCache.delete(tileCache.keys().next().value);
      }
      tileCache.set(url, buf);
    }
    return buf;
  }, (err) => {
    inFlight.delete(url);
    throw err;
  });
  inFlight.set(url, p);
  return p;
}

const map = new mbgl.Map({
  request(req, callback) {
    const styledHit = Boolean(styledSource) && isStyledGroundTileUrl(req.url);
    const source = styledHit
      ? styledSource.handleUrl(req.url)
      : overtureBuildings && isOvertureTileUrl(req.url)
        ? overtureBuildings.handleUrl(req.url)
        : fetchCached(req.url);
    source
      .then((data) => {
        if (styledHit && DEBUG_STYLED) {
          console.log(`styled req ${req.url} -> ${data ? data.length : 0} bytes`);
        }
        return data && data.length ? callback(null, { data }) : callback(null, {});
      })
      .catch((err) => callback(err));
  },
  ratio: 1,
});

function computeZoom(lat, viewHeightMeters, heightPx) {
  const metersPerPixel = viewHeightMeters / Math.max(1, heightPx);
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const rawZoom = Math.log2((156543.03392 * cosLat) / metersPerPixel) - 0.95;
  return Math.max(10, Math.min(18.5, rawZoom));
}

function buildStyle({ enableSatellite = false, boxline = false, mask = false, styledGround = false } = {}) {
  const useOverture = (boxline || mask) && overtureBuildings;
  const sources = {
    vec: { type: "vector", url: OPENFREEMAP_TILEJSON },
  };
  if (useOverture) {
    sources.ovb = {
      type: "vector",
      tiles: [OVERTURE_TILE_TEMPLATE],
      minzoom: 0,
      maxzoom: 14,
    };
  }
  const buildingSource = useOverture ? "ovb" : "vec";
  if (mask) {
    return {
      version: 8,
      light: { anchor: "viewport", color: "#ffffff", intensity: 0, position: [0, 90, 0] },
      sources,
      layers: buildOpenMapTilesBoxMaskLayers({ buildingSource }),
    };
  }
  const styleOpts = { enableSatellite, enableTerrain: false, boxline, buildingSource, styledGround };
  const { baseLayers, overlayLayers } = buildOpenMapTilesStyleLayers(styleOpts);
  if (enableSatellite) {
    sources.sat = styledGround
      ? {
          type: "raster",
          tiles: [STYLED_GROUND_TILE_TEMPLATE],
          tileSize: 512,
          minzoom: styledSource.minZoom,
          maxzoom: styledSource.maxZoom,
        }
      : { type: "raster", tiles: [ESRI_SATELLITE_TILES], tileSize: 256, maxzoom: 18 };
  }
  return {
    version: 8,
    light: {
      anchor: "viewport",
      color: "#fff6e5",
      intensity: boxline ? 0.86 : 0.72,
      position: [1.8, 125, 38],
    },
    sources,
    layers: [...baseLayers, ...overlayLayers],
  };
}

function registerTexturesOnMap(nativeMap) {
  const adapter = {
    hasImage: () => false,
    addImage(id, imgData, opts = {}) {
      nativeMap.addImage(id, Buffer.from(imgData.data.buffer), {
        width: imgData.width,
        height: imgData.height,
        pixelRatio: opts.pixelRatio ?? 1,
        premultiplied: false,
      });
    },
  };
  registerFacadeTextures(adapter);
  registerSurfaceTextures(adapter);
}

function renderTask(nativeMap, opts, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`nativeMap.render timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    nativeMap.render(opts, (err, buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(buffer);
    });
  });
}

// ---------------------------------------------------------------- capture
let currentStyleKey = null;
function ensureStyle(key, opts) {
  if (currentStyleKey === key) return;
  map.load(buildStyle(opts));
  // Only the simcity patterns need registered images; boxline/mask are flat.
  if (!opts.mask && !opts.boxline) registerTexturesOnMap(map);
  currentStyleKey = key;
}

const shardManifest = {
  shard: SHARD, shards: SHARDS, boxline: BOXLINE, styledPmtiles: STYLED_PMTILES || null,
  tasks: [], consoleErrors: [], startedAt: new Date().toISOString(),
};
let done = 0;

for (const t of myTasks) {
  const useBoxline = BOXLINE && t.kind === "iso3d" && t.style !== "raw";
  // Styled ground applies to the iso3d camera only: the topdown pass is the flat
  // source the style model reads, so re-rendering it from styled tiles would be
  // circular. With styled ground, satellite stays on even under boxline.
  const useStyledGround = Boolean(styledSource) && !NO_SAT && t.kind === "iso3d" && t.style !== "raw";
  const enableSat = NO_SAT ? false : (useStyledGround ? true : (useBoxline ? false : (t.kind === "topdown" ? Boolean(t.sat) : true)));
  const colorKey = useStyledGround
    ? (useBoxline ? "boxline-styled" : "styled-sat")
    : (useBoxline ? "boxline-color" : (enableSat ? "simcity-sat" : "simcity-nosat"));
  const colorOpts = { enableSatellite: enableSat, boxline: useBoxline, mask: false, styledGround: useStyledGround };
  ensureStyle(colorKey, colorOpts);

  const zoom = t.kind === "topdown" ? t.zoom : computeZoom(t.lat, t.viewHeight, t.sizePx);
  const pitch = t.kind === "topdown" ? Math.min(60, t.pitch) : Math.max(45, Math.min(60, Math.abs(t.elevation) + 13));
  const width = t.sizePx || 1024;
  const height = t.sizePx || 1024;
  const camOpts = {
    zoom,
    center: [t.lon, t.lat],
    bearing: t.azimuth,
    pitch,
    width,
    height,
  };

  let ok = false;
  let lastErr = "";
  for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
    try {
      ensureStyle(colorKey, colorOpts);
      const rawBuf = await renderTask(map, camOpts);
      const rgba = Buffer.from(rawBuf);
      unpremultiplyInPlace(rgba);

      let styled;
      let finalW = width;
      let finalH = height;
      if (useBoxline) {
        ensureStyle("boxline-mask", { mask: true });
        const rawMask = Buffer.from(await renderTask(map, camOpts));
        unpremultiplyInPlace(rawMask);
        styled = await applyBoxlinePass(rgba, rawMask, width, height);
        finalW = Math.floor(width / 2);
        finalH = Math.floor(height / 2);
      } else {
        styled = t.style === "raw" ? rgba : applySimcityPassNode(rgba, width, height, false);
      }

      const tileRecs = [];
      const kx = finalW / width;
      const ky = finalH / height;
      for (const o of t.outputs) {
        const sx = Math.round(o.src[0] * kx);
        const sy = Math.round(o.src[1] * ky);
        const sw = Math.max(1, Math.round(o.src[2] * kx));
        const sh = Math.max(1, Math.round(o.src[3] * ky));
        const dest = path.join(OUT, o.file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await sharp(styled, { raw: { width: finalW, height: finalH, channels: 4 } })
          .extract({ left: sx, top: sy, width: sw, height: sh })
          .resize(512, 512, { kernel: sharp.kernel.nearest })
          .png()
          .toFile(dest);
        const cx = Math.min(finalW - 1, sx + Math.floor(sw / 2));
        const cy = Math.min(finalH - 1, sy + Math.floor(sh / 2));
        const cp = (cy * finalW + cx) * 4;
        tileRecs.push({
          z: o.z, x: o.x, y: o.y, file: o.file,
          centrePixel: [styled[cp], styled[cp + 1], styled[cp + 2]],
        });
      }

      shardManifest.tasks.push({
        id: t.id, kind: t.kind, z: t.z, x: t.x, y: t.y,
        lat: t.lat, lon: t.lon,
        style: useBoxline ? "boxline" : (t.style || "simcity"),
        styledGround: useStyledGround,
        bytes: styled.length,
        tiles: tileRecs,
      });
      ok = true;
    } catch (err) {
      lastErr = String(err).slice(0, 300);
      console.error("  attempt " + attempt + " failed for " + t.id + ": " + lastErr);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (!ok) {
    shardManifest.tasks.push({ id: t.id, kind: t.kind, z: t.z, x: t.x, y: t.y, failed: true, error: lastErr });
    console.error("  GIVING UP on " + t.id);
  }
  done++;
  console.log("[" + done + "/" + myTasks.length + "] " + t.id + " " + (ok ? "ok" : "FAILED"));
}

if (styledSource) styledSource.close();
map.release();

shardManifest.finishedAt = new Date().toISOString();
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "shard-" + SHARD + "-manifest.json"), JSON.stringify(shardManifest, null, 1));

// blank-tile audit
const BLANK_STDDEV = 6;
const BLANK_MEAN = 45;
let audited = 0;
let blanks = [];
let flattest = [];
for (const rec of shardManifest.tasks) {
  for (const tl of rec.tiles || []) {
    const p = path.join(OUT, tl.file);
    const st = await sharp(p).stats();
    const avg = st.channels.reduce((a, c) => a + c.stdev, 0) / st.channels.length;
    const mean = st.channels.slice(0, 3).reduce((a, c) => a + c.mean, 0) / 3;
    flattest.push({ file: tl.file, stddev: +avg.toFixed(2), mean: +mean.toFixed(1) });
    if (avg < BLANK_STDDEV && mean < BLANK_MEAN) {
      blanks.push({ file: tl.file, stddev: +avg.toFixed(2), mean: +mean.toFixed(1) });
    }
    audited++;
  }
}
flattest.sort((a, b) => a.stddev - b.stddev);
fs.writeFileSync(path.join(OUT, "shard-" + SHARD + "-audit.json"), JSON.stringify({ audited, blanks, flattest: flattest.slice(0, 20) }, null, 1));
console.log("tiles written: " + audited + "   blank: " + blanks.length);
console.log("flattest tiles: " + JSON.stringify(flattest.slice(0, 5)));
if (blanks.length) {
  console.error("BLANK TILES: " + JSON.stringify(blanks.slice(0, 20)));
  process.exit(2);
}
