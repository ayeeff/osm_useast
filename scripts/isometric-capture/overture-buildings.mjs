// Overture Maps building footprints as a supplementary vector-tile source for
// the box-line render. OpenFreeMap planet (OpenMapTiles) only carries OSM
// footprints, and large commuter/suburban areas have almost none; Overture
// merges OSM with Microsoft/Google ML buildings, filling those real gaps
// without inventing geometry. Tiles are read on demand from the public
// Overture buildings PMTiles archive via HTTP range requests.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PMTiles, FetchSource } = require("pmtiles");

export const OVERTURE_RELEASE = process.env.OVERTURE_RELEASE || "2026-12-16.0";
export const OVERTURE_BUILDINGS_PMTILES =
  process.env.OVERTURE_BUILDINGS_PMTILES ||
  `https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${OVERTURE_RELEASE}/buildings.pmtiles`;

// URL template for the MapLibre vector source. The native capture request hook
// intercepts this host and resolves tiles from the PMTiles archive.
export const OVERTURE_TILE_TEMPLATE =
  "https://overture.local/buildings/{z}/{x}/{y}.mvt";
const TILE_RE =
  /^https:\/\/overture\.local\/buildings\/(\d+)\/(\d+)\/(\d+)\.mvt(?:\?.*)?$/;

export function isOvertureTileUrl(url) {
  return typeof url === "string" && TILE_RE.test(url);
}

export function createOvertureBuildingSource({
  url = OVERTURE_BUILDINGS_PMTILES,
  maxEntries = 256,
} = {}) {
  const archive = new PMTiles(new FetchSource(url));
  const cache = new Map();
  const inFlight = new Map();

  async function getTile(z, x, y) {
    const key = `${z}/${x}/${y}`;
    if (cache.has(key)) return cache.get(key);
    if (inFlight.has(key)) return inFlight.get(key);
    const p = archive
      .getZxy(z, x, y)
      .then(
        (res) => {
          inFlight.delete(key);
          const data = res && res.data ? Buffer.from(res.data) : Buffer.alloc(0);
          if (cache.size >= maxEntries) cache.delete(cache.keys().next().value);
          cache.set(key, data);
          return data;
        },
        (err) => {
          inFlight.delete(key);
          throw err;
        }
      );
    inFlight.set(key, p);
    return p;
  }

  async function handleUrl(u) {
    const m = TILE_RE.exec(u);
    if (!m) return null;
    return getTile(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  return { handleUrl, getTile };
}
