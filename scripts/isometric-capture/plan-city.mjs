// Build a base-tile capture plan for a city CBD.
//
//   node scripts/isometric-capture/plan-city.mjs --city tokyo --lat 35.68 --lon 139.69 --cells 2
//
// Produces the same plan shape as plan-manhattan.mjs so capture-base-tiles.mjs
// and merge-base-tiles.mjs work unchanged.
//
// The plan covers a cells x cells block of native z14 tiles centred on the
// given point, plus every native z15 child of those cells.
//
// Cells:
//   topdown  zoom 15.0, pitch 34, vector only. A 1024px capture at
//            MapLibre zoom 15.0 spans exactly 0.02197265625 deg = one native
//            z14 tile, so the 1/2 slice lands on the real tile grid.
//   iso3d    the legacy isometric.nyc camera: azimuth -15, elevation -45
//            (pitch 58), view_height solved so the capture's vertical ground
//            span equals the cell footprint.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const CITY = arg("city", "unknown");
const LAT = parseFloat(arg("lat", "0"));
const LON = parseFloat(arg("lon", "0"));
const CELLS = Math.max(1, parseInt(arg("cells", "2"), 10));
// which camera passes to plan: both | topdown (2D) | iso3d (3D)
const CAMERAS = (arg("cameras", "both") || "both").toLowerCase();
const CAMERA_FILTER = {
  both: () => true,
  topdown: (t) => t.kind === "topdown",
  iso3d: (t) => t.kind === "iso3d",
};
if (!CAMERA_FILTER[CAMERAS]) {
  console.error("--cameras must be one of: both | topdown | iso3d");
  process.exit(1);
}
const OUT = path.resolve(arg("out", path.join(HERE, "city-plan.json")));
const SIZE = parseInt(arg("size", "1024"), 10);
const VIEW_HEIGHT_FACTOR = 1.0352;

if (!Number.isFinite(LAT) || !Number.isFinite(LON)) {
  console.error("--lat and --lon must be numbers");
  process.exit(1);
}

const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
function tile2lat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}
function lonToTileX(lon, z) {
  return Math.floor(((lon + 180) / 360) * 2 ** z);
}
function latToTileY(lat, z) {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
}
const cellLat = (z, y) => (tile2lat(y, z) + tile2lat(y + 1, z)) / 2;
const cellLon = (z, x) => (tile2lon(x, z) + tile2lon(x + 1, z)) / 2;
function footprintM(z, lat) {
  return (360 / 2 ** z) * 111320 * Math.cos((lat * Math.PI) / 180);
}

const Z = 14;
// Scope is either a cells x cells square around lat/lon, or an explicit bbox
// (--bbox minLon,minLat,maxLon,maxLat) snapped outward to whole z14 cells.
const BBOX = (arg("bbox", "") || "").trim();
let x0, y0, cols, rows;
let scopeText;
if (BBOX) {
  const parts = BBOX.split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n));
  if (parts.length !== 4) {
    console.error("--bbox must be minLon,minLat,maxLon,maxLat (four numbers)");
    process.exit(1);
  }
  const [minLon, minLat, maxLon, maxLat] = parts;
  x0 = lonToTileX(minLon, Z);
  const x1 = lonToTileX(maxLon, Z);
  y0 = latToTileY(maxLat, Z);
  const y1 = latToTileY(minLat, Z);
  cols = x1 - x0 + 1;
  rows = y1 - y0 + 1;
  scopeText = `${CITY} bbox ${minLon},${minLat},${maxLon},${maxLat}`;
} else {
  // a non-square block is allowed: --cols x --rows native z14 cells
  const blockCols = Math.max(1, parseInt(arg("cols", String(CELLS)), 10));
  const blockRows = Math.max(1, parseInt(arg("rows", String(CELLS)), 10));
  const cx = lonToTileX(LON, Z);
  const cy = latToTileY(LAT, Z);
  x0 = cx - Math.floor(blockCols / 2);
  y0 = cy - Math.floor(blockRows / 2);
  cols = blockCols;
  rows = blockRows;
  scopeText = `${CITY} CBD - ${blockCols}x${blockRows} native z14 block centred on ${LAT}, ${LON}`;
}

const z14 = [];
for (let y = y0; y < y0 + rows; y++) {
  for (let x = x0; x < x0 + cols; x++) z14.push({ z: Z, x, y });
}
z14.sort((a, b) => a.y - b.y || a.x - b.x);

const tasks = [];
for (const c of z14) {
  const lat = cellLat(c.z, c.y), lon = cellLon(c.z, c.x);
  tasks.push({
    id: `td-14-${c.x}-${c.y}`,
    kind: "topdown",
    z: c.z, x: c.x, y: c.y, lat: +lat.toFixed(6), lon: +lon.toFixed(6),
    sizePx: SIZE, zoom: 15.0, azimuth: 0, pitch: 34, fov: 8, style: "simcity", sat: 0, terrain: 0,
    outputs: [
      { z: 14, x: c.x, y: c.y, file: `z14/${c.x}_${c.y}.png`, src: [0, 0, SIZE, SIZE] },
      { z: 15, x: c.x * 2, y: c.y * 2, file: `z15/${c.x * 2}_${c.y * 2}.png`, src: [0, 0, SIZE / 2, SIZE / 2] },
      { z: 15, x: c.x * 2 + 1, y: c.y * 2, file: `z15/${c.x * 2 + 1}_${c.y * 2}.png`, src: [SIZE / 2, 0, SIZE / 2, SIZE / 2] },
      { z: 15, x: c.x * 2, y: c.y * 2 + 1, file: `z15/${c.x * 2}_${c.y * 2 + 1}.png`, src: [0, SIZE / 2, SIZE / 2, SIZE / 2] },
      { z: 15, x: c.x * 2 + 1, y: c.y * 2 + 1, file: `z15/${c.x * 2 + 1}_${c.y * 2 + 1}.png`, src: [SIZE / 2, SIZE / 2, SIZE / 2, SIZE / 2] },
    ],
  });
}
for (const c of z14) {
  const lat = cellLat(c.z, c.y), lon = cellLon(c.z, c.x);
  const vh = +(footprintM(c.z, lat) * VIEW_HEIGHT_FACTOR).toFixed(1);
  tasks.push({
    id: `3d-14-${c.x}-${c.y}`,
    kind: "iso3d",
    z: c.z, x: c.x, y: c.y, lat: +lat.toFixed(6), lon: +lon.toFixed(6),
    sizePx: SIZE, azimuth: -15, elevation: -45, viewHeight: vh, fov: 8, style: "simcity",
    footprintM: +footprintM(c.z, lat).toFixed(1),
    outputs: [{ z: 14, x: c.x, y: c.y, file: `z14-3d/${c.x}_${c.y}.png`, src: [0, 0, SIZE, SIZE] }],
  });
}
for (const c of z14) {
  for (let dy = 0; dy < 2; dy++) {
    for (let dx = 0; dx < 2; dx++) {
      const x = c.x * 2 + dx, y = c.y * 2 + dy;
      const lat = cellLat(15, y), lon = cellLon(15, x);
      const vh = +(footprintM(15, lat) * VIEW_HEIGHT_FACTOR).toFixed(1);
      tasks.push({
        id: `3d-15-${x}-${y}`,
        kind: "iso3d",
        z: 15, x, y, lat: +lat.toFixed(6), lon: +lon.toFixed(6),
        sizePx: SIZE, azimuth: -15, elevation: -45, viewHeight: vh, fov: 8, style: "simcity",
        footprintM: +footprintM(15, lat).toFixed(1),
        outputs: [{ z: 15, x, y, file: `z15-3d/${x}_${y}.png`, src: [0, 0, SIZE, SIZE] }],
      });
    }
  }
}

const selected = tasks.filter(CAMERA_FILTER[CAMERAS]);

const plan = {
  generatedAt: new Date().toISOString(),
  city: CITY,
  camerasRequested: CAMERAS,
  scope: scopeText + ` [${CAMERAS}]`,
  grid: `web-mercator z14 (${z14.length} cells) + their ${z14.length * 4} native z15 children`,
  selectedCameras: CAMERAS,
  cameras: {
    topdown: {
      note: "repo flagship recipe (scripts/build_top100_isometric_pmtiles.mjs)",
      zoom: 15.0, azimuth: 0, pitch: 34, fov: 8, sizePx: SIZE, style: "simcity", sat: 0, terrain: 0,
      spanDeg: SIZE * 360 / (512 * 2 ** 15.0),
    },
    iso3d: {
      note: "legacy isometric.nyc camera (src/isometric_nyc/generation/shared.py build_tile_render_url)",
      azimuth: -15, elevation: -45, fov: 8, sizePx: SIZE, style: "simcity",
      effectivePitch: 58,
      viewHeightFactor: VIEW_HEIGHT_FACTOR,
    },
  },
  counts: { z14: z14.length, z15Children: z14.length * 4, tasks: selected.length, tiles: selected.reduce((n, t) => n + t.outputs.length, 0) },
  tasks: selected,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(plan, null, 1));
console.log(CITY + " [" + CAMERAS + "]: z14 cells " + z14.length + "  z15 children " + z14.length * 4 + "  tasks " + selected.length + "  tiles " + plan.counts.tiles + " -> " + OUT);
