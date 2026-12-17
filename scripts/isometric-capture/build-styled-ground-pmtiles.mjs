#!/usr/bin/env node
// Stage 2 companion: pack FLUX-styled flat 2D tiles (Stage 1 output) into a
// raster PMTiles archive that the iso3d capture uses as its ground plane.
//
//   node scripts/isometric-capture/build-styled-ground-pmtiles.mjs \
//     --in work/styled-flat --out work/styled-flat/styled-ground.pmtiles
//
// Input layout: <in>/z<zoom>/<x>_<y>.png - the same layout the topdown capture
// writes (z14/, z15/). A flat directory of <x>_<y>.<ext> is also accepted with
// an explicit --zoom <z>. Tiles may be PNG, JPEG, or WebP, but one archive has
// one PMTiles tile type, so all tiles must share a format:
//   png -> tileType 2, jpeg -> 3, webp -> 4
//
// The styled tiles are written by the Stage 1 flat-2D flow (flat2d_prompts.mjs
// + flat2d_gate.mjs in imageschedule2); a tile that failed the 2D gate must not
// reach this builder. This script only packs bytes and computes the archive
// header (zoom range, bounds, centre) from the tiles themselves.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writePmtilesV3, verifyPmtilesV3 } from "../lib/pmtiles_v3_writer.mjs";

const TILE_TYPES = Object.freeze({ ".png": 2, ".jpg": 3, ".jpeg": 3, ".webp": 4 });
const FORMAT_NAME = Object.freeze({ 2: "png", 3: "jpg", 4: "webp" });
const TILE_NAME_RE = /^(\d+)_(\d+)\.(png|jpe?g|webp)$/i;

const tile2lon = (x, z) => (x / 2 ** z) * 360 - 180;
function tile2lat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

export function collectStyledTiles(inputDir, { zoom = null, levels = null } = {}) {
  const root = path.resolve(String(inputDir || ""));
  if (!inputDir || !fs.existsSync(root)) throw new Error("styled tiles dir not found: " + root);
  const allowedLevels = levels && levels.length ? new Set(levels) : null;
  const found = [];
  const pushTile = (zText, name, file) => {
    const m = TILE_NAME_RE.exec(name);
    if (!m) return;
    const z = Number(zText);
    const x = Number(m[1]);
    const y = Number(m[2]);
    const max = 2 ** z;
    if (!Number.isInteger(z) || z < 0 || z > 24 || x >= max || y >= max) {
      throw new Error(`tile ${name} out of range for z${zText}`);
    }
    if (allowedLevels && !allowedLevels.has(z)) return;
    const ext = "." + m[3].toLowerCase();
    found.push({ z, x, y, file, ext, tileType: TILE_TYPES[ext], name });
  };
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const m = /^z(\d+)$/i.exec(entry.name);
      if (!m) continue;
      for (const f of fs.readdirSync(full, { withFileTypes: true })) {
        if (f.isFile()) pushTile(m[1], f.name, path.join(full, f.name));
      }
    } else if (entry.isFile()) {
      if (zoom === null || zoom === undefined) {
        if (TILE_NAME_RE.test(entry.name)) {
          throw new Error("flat tile directory needs --zoom <z>: " + root);
        }
        continue;
      }
      pushTile(String(zoom), entry.name, full);
    }
  }
  found.sort((a, b) => a.z - b.z || a.y - b.y || a.x - b.x);
  return found;
}

export function summarizeStyledTiles(tiles) {
  if (!tiles || !tiles.length) throw new Error("no styled tiles found");
  const formats = new Set(tiles.map((t) => t.tileType));
  if (formats.size > 1) {
    throw new Error(
      "mixed tile formats in one archive: " +
        [...formats].map((f) => FORMAT_NAME[f] || String(f)).join(", ")
    );
  }
  const tileType = tiles[0].tileType;
  let minZoom = Infinity, maxZoom = -Infinity;
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const t of tiles) {
    minZoom = Math.min(minZoom, t.z);
    maxZoom = Math.max(maxZoom, t.z);
    minLon = Math.min(minLon, tile2lon(t.x, t.z));
    maxLon = Math.max(maxLon, tile2lon(t.x + 1, t.z));
    minLat = Math.min(minLat, tile2lat(t.y + 1, t.z));
    maxLat = Math.max(maxLat, tile2lat(t.y, t.z));
  }
  let clon = 0, clat = 0, cn = 0;
  for (const t of tiles) {
    if (t.z !== maxZoom) continue;
    clon += (tile2lon(t.x, t.z) + tile2lon(t.x + 1, t.z)) / 2;
    clat += (tile2lat(t.y, t.z) + tile2lat(t.y + 1, t.z)) / 2;
    cn++;
  }
  return {
    tileType,
    format: FORMAT_NAME[tileType],
    minZoom,
    maxZoom,
    bounds: [minLon, minLat, maxLon, maxLat],
    center: [clon / cn, clat / cn],
    centerZoom: maxZoom,
  };
}

export async function buildStyledGroundPmtiles({
  inputDir,
  outputPath = "",
  zoom = null,
  levels = null,
  metadata = {},
  verify = true,
} = {}) {
  const tiles = collectStyledTiles(inputDir, { zoom, levels });
  if (!tiles.length) throw new Error("no styled tiles found in " + path.resolve(String(inputDir || "")));
  const summary = summarizeStyledTiles(tiles);
  const records = tiles.map((t) => {
    const data = fs.readFileSync(t.file);
    if (!data.length) throw new Error("empty tile: " + t.file);
    return { z: t.z, x: t.x, y: t.y, data };
  });
  const out = path.resolve(outputPath || path.join(inputDir, "styled-ground.pmtiles"));
  const written = writePmtilesV3(out, records, {
    tileType: summary.tileType,
    minZoom: summary.minZoom,
    maxZoom: summary.maxZoom,
    bounds: summary.bounds,
    centerZoom: summary.centerZoom,
    center: summary.center,
    metadata: {
      name: "styled-ground",
      provenance: "stage1-styled-flat-2d",
      tile_format: summary.format,
      tiles: records.length,
      ...metadata,
    },
  });
  if (verify) {
    const sample = records[records.length - 1];
    await verifyPmtilesV3(out, { z: sample.z, x: sample.x, y: sample.y });
  }
  return {
    outputPath: out,
    tiles: records.length,
    ...summary,
    ...written,
    bytes: fs.statSync(out).size,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const arg = (n, d) => {
    const i = argv.indexOf("--" + n);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
  };
  const inputDir = arg("in", "");
  if (!inputDir) {
    console.error("usage: node build-styled-ground-pmtiles.mjs --in <styled-tile-dir> [--out <file.pmtiles>] [--zoom <z>] [--levels 14,15] [--no-verify]");
    process.exit(2);
  }
  const zoomArg = arg("zoom", "");
  const levelsArg = arg("levels", "");
  const zoom = zoomArg !== "" ? Number(zoomArg) : null;
  const levels = levelsArg
    ? levelsArg.split(",").map((s) => Number(s.trim())).filter((v) => Number.isFinite(v))
    : null;
  const res = await buildStyledGroundPmtiles({
    inputDir,
    outputPath: arg("out", ""),
    zoom,
    levels,
    verify: !argv.includes("--no-verify"),
  });
  console.log(
    `styled-ground: wrote ${res.tiles} tiles (z${res.minZoom}-z${res.maxZoom}, ${res.format}) -> ${res.outputPath} (${res.bytes} bytes, ${res.numLeaves} leaves)`
  );
}
