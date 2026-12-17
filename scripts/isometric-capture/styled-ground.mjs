// Stage 2 of the 2D-first workflow: the graded ground plane for the iso3d
// render comes from a raster PMTiles archive of FLUX-styled, gate-passed flat
// 2D tiles instead of ESRI satellite imagery. This module resolves that archive
// for @maplibre/maplibre-gl-native, whose request hook fetches every tile URL
// itself (no pmtiles:// protocol there).
//
// The URL template uses a reserved host the native request hook intercepts, the
// same pattern as overture-buildings.mjs. The archive may be a runner-local
// file (the artifact of build-styled-ground-pmtiles.mjs) or an https URL (R2).
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { PMTiles, FetchSource } = require("pmtiles");

export const STYLED_GROUND_TILE_TEMPLATE =
  "https://styled-ground.local/ground/{z}/{x}/{y}.png";

const TILE_RE =
  /^https:\/\/styled-ground\.local\/ground\/(\d+)\/(\d+)\/(\d+)\.png(?:\?.*)?$/;

export function isStyledGroundTileUrl(url) {
  return typeof url === "string" && TILE_RE.test(url);
}

// Minimal local-file pmtiles source. The package's browser FileSource expects a
// Blob; a city archive can be tens of megabytes, so read byte ranges straight
// from the descriptor instead of loading the whole file into memory.
class FsSource {
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, "r");
  }
  getKey() {
    return this.file;
  }
  async getBytes(offset, length) {
    const b = Buffer.allocUnsafe(length);
    const n = fs.readSync(this.fd, b, 0, length, offset);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) };
  }
  close() {
    try {
      fs.closeSync(this.fd);
    } catch {}
  }
}

export async function createStyledGroundSource({ url, maxEntries = 128 } = {}) {
  const target = String(url || "").trim();
  if (!target) throw new Error("styled-ground: url is required");
  const isRemote = /^https?:\/\//i.test(target);
  let local = null;
  if (!isRemote) {
    if (!fs.existsSync(target)) {
      throw new Error("styled-ground: archive not found: " + target);
    }
    local = new FsSource(target);
  }
  const archive = new PMTiles(isRemote ? new FetchSource(target) : local);
  let minZoom = 14;
  let maxZoom = 14;
  try {
    const header = await archive.getHeader();
    if (Number.isFinite(header.minZoom)) minZoom = header.minZoom;
    if (Number.isFinite(header.maxZoom)) maxZoom = header.maxZoom;
  } catch (err) {
    if (local) local.close();
    throw new Error(
      "styled-ground: cannot read archive header: " + ((err && err.message) || err)
    );
  }

  const cache = new Map();
  const inFlight = new Map();

  // The archive stores the styled flat tiles at capture zoom (one 1024px raster
  // per z14 cell). Requests above maxZoom (e.g. z15 iso3d children, or a camera
  // closer than the archive zoom) are answered with the ancestor tile: the
  // PMTiles entry is missing at that zoom and the raster layer would silently
  // fall back to the style background.
  function clampToArchiveZoom(z, x, y) {
    if (z <= maxZoom) return [z, x, y];
    const dz = z - maxZoom;
    return [maxZoom, Math.floor(x / 2 ** dz), Math.floor(y / 2 ** dz)];
  }

  async function getTile(z, x, y) {
    const [az, ax, ay] = clampToArchiveZoom(z, x, y);
    const key = `${az}/${ax}/${ay}`;
    if (cache.has(key)) return cache.get(key);
    if (inFlight.has(key)) return inFlight.get(key);
    const p = archive.getZxy(az, ax, ay).then(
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
    const m = TILE_RE.exec(String(u || ""));
    if (!m) return null;
    return getTile(Number(m[1]), Number(m[2]), Number(m[3]));
  }

  function close() {
    if (local) local.close();
  }

  return { handleUrl, getTile, minZoom, maxZoom, close };
}
