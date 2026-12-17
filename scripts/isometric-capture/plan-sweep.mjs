// Build the city matrix for the 3D base-tile sweep.
//
// The scope of a city is its own satellite archive's z14 tile set -- that is the
// area the city has imagery for, and therefore the area an AI render needs
// conditioning for. scripts/satellite-city-scopes.json carries that footprint,
// derived offline by enumerating each archive's directory.
//
// Usage:
//   node scripts/isometric-capture/plan-sweep.mjs --out sweep.json
//   node scripts/isometric-capture/plan-sweep.mjs --cities tokyo,london --scope block --cols 26 --rows 28 --out sweep.json
//
// Options:
//   --cities   comma list of city slugs; empty = every city with a z14 footprint
//   --scope    archive (the archive's own footprint) | block (cols x rows around the centre)
//   --cols/--rows   block size in native z14 cells (default 26 x 28 = the isometric.nyc footprint)
//   --limit    cap the number of cities in this dispatch
//   --out      output JSON (default sweep.json)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const SCOPES = path.join(HERE, "..", "satellite-city-scopes.json");
const OUT = path.resolve(arg("out", path.join(process.cwd(), "sweep.json")));
const SCOPE = (arg("scope", "archive") || "archive").toLowerCase();
const COLS = Math.max(1, parseInt(arg("cols", "26"), 10));
const ROWS = Math.max(1, parseInt(arg("rows", "28"), 10));
const LIMIT = Math.max(0, parseInt(arg("limit", "0"), 10));
const ONLY = (arg("cities", "") || "").split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
function tile2lat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}
const lonToX = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
function latToY(lat, z) {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
}

const all = JSON.parse(fs.readFileSync(SCOPES, "utf8"));
const withTiles = all.filter((c) => c.z14 > 0 && c.lat != null);
const picked = ONLY.length ? withTiles.filter((c) => ONLY.includes(c.slug)) : withTiles;
const skippedNoTiles = all.filter((c) => !c.z14).map((c) => c.slug);

const cities = picked.map((c) => {
  let bbox, cells;
  if (SCOPE === "block") {
    const cx = lonToX(c.lng, 14), cy = latToY(c.lat, 14);
    const x0 = cx - Math.floor(COLS / 2), y0 = cy - Math.floor(ROWS / 2);
    const x1 = x0 + COLS - 1, y1 = y0 + ROWS - 1;
    bbox = `${tile2lon(x0, 14).toFixed(6)},${tile2lat(y1 + 1, 14).toFixed(6)},${tile2lon(x1 + 1, 14).toFixed(6)},${tile2lat(y0, 14).toFixed(6)}`;
    cells = COLS * ROWS;
  } else {
    bbox = `${c.minLon},${c.minLat},${c.maxLon},${c.maxLat}`;
    cells = c.z14;
  }
  return {
    slug: c.slug, name: c.name, lat: c.lat, lng: c.lng,
    bbox, z14: cells, tiles: cells * 5,
    scope: SCOPE === "block" ? `${COLS}x${ROWS} block` : `archive footprint (${c.cols}x${c.rows})`,
  };
});

const selected = LIMIT > 0 ? cities.slice(0, LIMIT) : cities;

const doc = {
  generatedAt: new Date().toISOString(),
  scope: SCOPE,
  cols: COLS,
  rows: ROWS,
  cities: selected,
  skippedNoZ14: skippedNoTiles,
  totals: {
    cities: selected.length,
    z14Cells: selected.reduce((n, c) => n + c.z14, 0),
    tiles3d: selected.reduce((n, c) => n + c.tiles, 0),
  },
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(doc, null, 1));

console.log(`scope=${SCOPE}  cities=${selected.length}  z14 cells=${doc.totals.z14Cells}  3D tiles=${doc.totals.tiles3d}`);
console.log(`render tasks = 3D tiles (one render per tile) = ${doc.totals.tiles3d}`);
console.log(`skipped (no z14 in the satellite archive): ${skippedNoTiles.length} ${skippedNoTiles.join(", ")}`);
console.log(`wrote ${OUT}`);
