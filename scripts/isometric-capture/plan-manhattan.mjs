// Generate the Manhattan base-tile capture plan.
//
// Scope: z14 tiles that intersect the Manhattan Island polygon, plus their
// native z15 children. Two cameras are captured for every cell:
//
//   topdown  the repo's flagship recipe (scripts/build_top100_isometric_pmtiles.mjs):
//            zoom 15.0, azimuth 0, pitch 34, fov 8, sat=0, terrain=0, 1024px.
//            A 1024px capture at MapLibre zoom 15.0 spans exactly 0.02197265625 deg
//            = one native z14 tile, so the 1/2 slice lands on the real tile grid.
//
//   iso3d    the legacy isometric.nyc camera (generation/shared.py build_tile_render_url):
//            azimuth -15, elevation -45 -> pitch = clamp(|elev|+13,45,60) = 58.
//            view_height is solved so the capture's vertical ground span equals the
//            cell footprint: MapLibre m/px = view_height / (1.0352 * heightPx).
//
// The plan is committed so CI never needs network access to rebuild it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POLYGON = path.join(HERE, "manhattan-island.json");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const OUT = path.resolve(arg("out", path.join(HERE, "manhattan-base-tiles-plan.json")));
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
const poly = JSON.parse(fs.readFileSync(POLYGON, "utf8"));
const rings = poly.rings;

function pip(lat, lon) {
  let inside = false;
  for (const r of rings) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const yi = r[i][0], xi = r[i][1], yj = r[j][0], xj = r[j][1];
      if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}
const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
function tile2lat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}
const cellLat = (z, y) => (tile2lat(y, z) + tile2lat(y + 1, z)) / 2;
const cellLon = (z, x) => (tile2lon(x, z) + tile2lon(x + 1, z)) / 2;

// native cell footprint in metres (longitude span at the cell's latitude)
function footprintM(z, lat) {
  return (360 / 2 ** z) * 111320 * Math.cos((lat * Math.PI) / 180);
}
// legacy camera: view_height -> MapLibre metres-per-pixel = vh / (1.0352 * heightPx)
const VIEW_HEIGHT_FACTOR = 1.0352;

const Z = 14;
const lonMin = Math.min(...rings.flat().map((p) => p[1]));
const lonMax = Math.max(...rings.flat().map((p) => p[1]));
const latMin = Math.min(...rings.flat().map((p) => p[0]));
const latMax = Math.max(...rings.flat().map((p) => p[0]));
const x0 = Math.floor(((lonMin + 180) / 360) * 2 ** Z);
const x1 = Math.floor(((lonMax + 180) / 360) * 2 ** Z);
const y0 = Math.floor(((1 - Math.log(Math.tan((latMax * Math.PI) / 180) + 1 / Math.cos((latMax * Math.PI) / 180)) / Math.PI) / 2) * 2 ** Z);
const y1 = Math.floor(((1 - Math.log(Math.tan((latMin * Math.PI) / 180) + 1 / Math.cos((latMin * Math.PI) / 180)) / Math.PI) / 2) * 2 ** Z);

const z14 = [];
for (let y = y0; y <= y1; y++) {
  for (let x = x0; x <= x1; x++) {
    const b = {
      lonMin: tile2lon(x, Z), lonMax: tile2lon(x + 1, Z),
      latMin: tile2lat(y + 1, Z), latMax: tile2lat(y, Z),
    };
    let hit = pip(cellLat(Z, y), cellLon(Z, x));
    if (!hit) {
      for (const [la, lo] of [[b.latMin, b.lonMin], [b.latMin, b.lonMax], [b.latMax, b.lonMin], [b.latMax, b.lonMax]]) {
        if (pip(la, lo)) { hit = true; break; }
      }
    }
    if (!hit) {
      for (const r of rings) {
        for (const [la, lo] of r) {
          if (la >= b.latMin && la <= b.latMax && lo >= b.lonMin && lo <= b.lonMax) { hit = true; break; }
        }
        if (hit) break;
      }
    }
    if (hit) z14.push({ z: Z, x, y });
  }
}
z14.sort((a, b) => a.y - b.y || a.x - b.x);

const tasks = [];
for (const c of z14) {
  const lat = cellLat(c.z, c.y), lon = cellLon(c.z, c.x);
  tasks.push({
    id: `td-14-${c.x}-${c.y}`,
    kind: "topdown",
    z: c.z, x: c.x, y: c.y, lat: +lat.toFixed(6), lon: +lon.toFixed(6),
    sizePx: 1024, zoom: 15.0, azimuth: 0, pitch: 34, fov: 8, style: "simcity", sat: 0, terrain: 0,
    outputs: [
      { z: 14, x: c.x, y: c.y, file: `z14/${c.x}_${c.y}.png`, src: [0, 0, 1024, 1024] },
      { z: 15, x: c.x * 2, y: c.y * 2, file: `z15/${c.x * 2}_${c.y * 2}.png`, src: [0, 0, 512, 512] },
      { z: 15, x: c.x * 2 + 1, y: c.y * 2, file: `z15/${c.x * 2 + 1}_${c.y * 2}.png`, src: [512, 0, 512, 512] },
      { z: 15, x: c.x * 2, y: c.y * 2 + 1, file: `z15/${c.x * 2}_${c.y * 2 + 1}.png`, src: [0, 512, 512, 512] },
      { z: 15, x: c.x * 2 + 1, y: c.y * 2 + 1, file: `z15/${c.x * 2 + 1}_${c.y * 2 + 1}.png`, src: [512, 512, 512, 512] },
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
    sizePx: 1024, azimuth: -15, elevation: -45, viewHeight: vh, fov: 8, style: "simcity",
    footprintM: +footprintM(c.z, lat).toFixed(1),
    outputs: [{ z: 14, x: c.x, y: c.y, file: `z14-3d/${c.x}_${c.y}.png`, src: [0, 0, 1024, 1024] }],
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
        sizePx: 1024, azimuth: -15, elevation: -45, viewHeight: vh, fov: 8, style: "simcity",
        footprintM: +footprintM(15, lat).toFixed(1),
        outputs: [{ z: 15, x, y, file: `z15-3d/${x}_${y}.png`, src: [0, 0, 1024, 1024] }],
      });
    }
  }
}

const selected = tasks.filter(CAMERA_FILTER[CAMERAS]);

const plan = {
  generatedAt: new Date().toISOString(),
  scope: "Manhattan Island, New York NY (Nominatim polygon 'Manhattan Island')",
  camerasRequested: CAMERAS,
  grid: `web-mercator z14 (${z14.length} cells intersecting the island) + their ${z14.length * 4} native z15 children`,
  selectedCameras: CAMERAS,
  cameras: {
    topdown: {
      note: "repo flagship recipe (scripts/build_top100_isometric_pmtiles.mjs)",
      zoom: 15.0, azimuth: 0, pitch: 34, fov: 8, sizePx: 1024, style: "simcity", sat: 0, terrain: 0,
      spanDeg: 1024 * 360 / (512 * 2 ** 15.0),
    },
    iso3d: {
      note: "legacy isometric.nyc camera (src/isometric_nyc/generation/shared.py build_tile_render_url)",
      azimuth: -15, elevation: -45, fov: 8, sizePx: 1024, style: "simcity",
      effectivePitch: 58,
      viewHeightFactor: VIEW_HEIGHT_FACTOR,
    },
  },
  counts: { z14: z14.length, z15Children: z14.length * 4, tasks: selected.length, tiles: selected.reduce((n, t) => n + t.outputs.length, 0) },
  tasks: selected,
};
fs.writeFileSync(OUT, JSON.stringify(plan, null, 1));
console.log("z14 cells: " + z14.length + "   z15 children: " + z14.length * 4 + "   tasks: " + selected.length + "   tiles: " + plan.counts.tiles);
console.log("topdown span deg: " + plan.cameras.topdown.spanDeg + "  (native z14 = 0.02197265625)");
console.log("sample topdown viewHeight-equivalent footprint: " + plan.tasks.find((t) => t.kind === "iso3d" && t.z === 14).footprintM + " m");
console.log("wrote " + OUT);
