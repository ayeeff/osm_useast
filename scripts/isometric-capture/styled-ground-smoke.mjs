// Self-test for Stage 2 of the 2D-first workflow:
// the styled 2D ground style option and the styled-ground raster PMTiles
// builder/source pair. Pure Node (pmtiles only): no @maplibre native module,
// no network, no paid call.
// Run: node scripts/isometric-capture/styled-ground-smoke.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  buildOpenMapTilesStyleLayers,
  buildProtomapsStyleLayers,
  buildSatelliteAndTerrainLayers,
} from "../isometric-render/isoStyle.js";
import {
  STYLED_GROUND_TILE_TEMPLATE,
  isStyledGroundTileUrl,
  createStyledGroundSource,
} from "./styled-ground.mjs";
import {
  collectStyledTiles,
  summarizeStyledTiles,
  buildStyledGroundPmtiles,
} from "./build-styled-ground-pmtiles.mjs";

let pass = 0;
const fails = [];
function check(name, cond, detail = "") {
  if (cond) pass++;
  else fails.push(`${name}${detail ? ` (${detail})` : ""}`);
}

const ids = (layers) => layers.map((l) => l.id).join(",");
const byId = (layers, id) => layers.find((l) => l.id === id);

// ---------------------------------------------------------------------------
// Style: default behaviour is untouched, styledGround swaps the ground rule
// ---------------------------------------------------------------------------
let s = buildOpenMapTilesStyleLayers({ enableSatellite: true, enableTerrain: false });
let sat = byId(s.overlayLayers, "satellite-ground");
check("default OMT: ground colour-graded as before", sat.paint["raster-opacity"] === 0.85 && sat.paint["raster-contrast"] === 0.12 && sat.paint["raster-saturation"] === -0.08);
check("default OMT: flat covers present", ["landcover-green", "landuse-park", "park", "water", "waterway", "roads-fill"].every((id) => byId(s.overlayLayers, id)));
check("default OMT: satellite-ground is first overlay", s.overlayLayers[0].id === "satellite-ground");

s = buildOpenMapTilesStyleLayers({ enableSatellite: true, enableTerrain: false, boxline: true, buildingSource: "ovb", styledGround: true });
check("styled OMT boxline: layer order", ids(s.overlayLayers) === "satellite-ground,trees-3d-canopy,buildings-3d-walls,buildings-3d-roofs", ids(s.overlayLayers));
sat = byId(s.overlayLayers, "satellite-ground");
check("styled OMT: ground drawn unmodified at full opacity", sat.paint["raster-opacity"] === 1 && sat.paint["raster-contrast"] === undefined && sat.paint["raster-saturation"] === undefined, JSON.stringify(sat.paint));
check("styled OMT: no flat cover repaints styled tile", !["landcover-green", "landuse-park", "park", "water", "waterway", "roads-sidewalk", "roads-casing", "roads-fill", "roads-dashes"].some((id) => byId(s.overlayLayers, id)));
const walls = byId(s.overlayLayers, "buildings-3d-walls");
const roofs = byId(s.overlayLayers, "buildings-3d-roofs");
check("styled OMT: buildings extruded from chosen source", walls && roofs && walls.type === "fill-extrusion" && roofs.type === "fill-extrusion" && walls.source === "ovb" && walls["source-layer"] === "building" && roofs.source === "ovb");
check("styled OMT: extrusion height expression kept", walls && Array.isArray(walls.paint["fill-extrusion-height"]) && walls.paint["fill-extrusion-height"].length > 1);
check("styled OMT: bg base layer unchanged", s.baseLayers.length === 1 && s.baseLayers[0].id === "bg");

s = buildOpenMapTilesStyleLayers({ enableSatellite: true, enableTerrain: false, boxline: false, styledGround: true });
check("styled OMT non-boxline: patterned walls kept, covers gone", byId(s.overlayLayers, "buildings-3d-walls").paint["fill-extrusion-pattern"] !== undefined && !byId(s.overlayLayers, "landcover-green") && !byId(s.overlayLayers, "roads-fill"));
check("styled OMT non-boxline: 3d canopy kept", byId(s.overlayLayers, "trees-3d-canopy") && byId(s.overlayLayers, "trees-3d-canopy").type === "fill-extrusion");

s = buildOpenMapTilesStyleLayers({ enableSatellite: false, enableTerrain: false, boxline: true, styledGround: true });
check("styled OMT sat off: no satellite-ground layer", !byId(s.overlayLayers, "satellite-ground"));

let p = buildProtomapsStyleLayers({ enableSatellite: true, enableTerrain: false });
check("default protomaps: covers present", ["earth", "landuse-park", "water", "roads-fill", "trees-3d-canopy", "buildings-3d-walls"].every((id) => byId(p.overlayLayers, id)));
p = buildProtomapsStyleLayers({ enableSatellite: true, enableTerrain: false, styledGround: true });
check("styled protomaps: covers dropped, extrusion kept", !byId(p.overlayLayers, "earth") && !byId(p.overlayLayers, "landuse-park") && !byId(p.overlayLayers, "water") && !byId(p.overlayLayers, "roads-fill") && byId(p.overlayLayers, "buildings-3d-walls") && byId(p.overlayLayers, "trees-3d-canopy"));
check("styled protomaps: ground unmodified", byId(p.overlayLayers, "satellite-ground").paint["raster-opacity"] === 1 && byId(p.overlayLayers, "satellite-ground").paint["raster-contrast"] === undefined);

const direct = buildSatelliteAndTerrainLayers({ enableSatellite: true, enableTerrain: false, styledGround: true });
check("direct builder: single styled ground layer", direct.length === 1 && direct[0].id === "satellite-ground" && direct[0].paint["raster-opacity"] === 1);

// ---------------------------------------------------------------------------
// URL template matcher
// ---------------------------------------------------------------------------
const tpl = STYLED_GROUND_TILE_TEMPLATE.replace("{z}", "14").replace("{x}", "13470").replace("{y}", "5300");
check("template is the reserved-host url", STYLED_GROUND_TILE_TEMPLATE === "https://styled-ground.local/ground/{z}/{x}/{y}.png");
check("template expands to a styled url", isStyledGroundTileUrl(tpl));
check("non-matching urls rejected", !isStyledGroundTileUrl("https://overture.local/buildings/14/1/2.mvt") && !isStyledGroundTileUrl("https://styled-ground.local/ground/14/1/2.pbf") && !isStyledGroundTileUrl(null) && !isStyledGroundTileUrl(""));

// ---------------------------------------------------------------------------
// Tiny valid PNG + PMTiles builder/source round trip
// ---------------------------------------------------------------------------
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function makePng(w, h, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + w * 3;
  const raw = Buffer.alloc(rowLen * h);
  for (let y = 0; y < h; y++) {
    raw[y * rowLen] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * rowLen + 1 + x * 3;
      raw[o] = (rgb[0] + x * 7 + y * 3) & 255;
      raw[o + 1] = (rgb[1] + y * 5) & 255;
      raw[o + 2] = (rgb[2] + x * 11) & 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "styled-ground-smoke-"));
try {
  const dir = path.join(tmp, "styled");
  fs.mkdirSync(path.join(dir, "z14"), { recursive: true });
  fs.mkdirSync(path.join(dir, "z15"), { recursive: true });
  const a = makePng(16, 16, [200, 180, 150]);
  const b = makePng(16, 16, [40, 160, 170]);
  const c = makePng(16, 16, [90, 190, 120]);
  fs.writeFileSync(path.join(dir, "z14", "13470_5300.png"), a);
  fs.writeFileSync(path.join(dir, "z14", "13471_5300.png"), b);
  fs.writeFileSync(path.join(dir, "z15", "26940_10600.png"), c);
  check("fixture: valid png over 50 bytes", a.length > 50 && a[0] === 0x89 && a[1] === 0x50 && a[2] === 0x4e && a[3] === 0x47);

  const tiles = collectStyledTiles(dir);
  check("collect: three tiles across z14/z15", tiles.length === 3 && tiles[0].z === 14 && tiles[2].z === 15, `n=${tiles.length}`);
  const sum = summarizeStyledTiles(tiles);
  check("summarize: png type and zoom range", sum.tileType === 2 && sum.format === "png" && sum.minZoom === 14 && sum.maxZoom === 15);
  const westOf = (13470 / 16384) * 360 - 180;
  const eastOf = (13472 / 16384) * 360 - 180;
  check("summarize: bounds bracket tile extents", sum.bounds[0] <= westOf + 1e-9 && sum.bounds[2] >= eastOf - 1e-9 && sum.bounds[1] < sum.bounds[3], JSON.stringify(sum.bounds));
  check("summarize: centre on highest zoom", sum.centerZoom === 15 && Number.isFinite(sum.center[0]) && Number.isFinite(sum.center[1]));

  const out = path.join(tmp, "out", "styled-ground.pmtiles");
  const res = await buildStyledGroundPmtiles({ inputDir: dir, outputPath: out });
  check("builder: archive written with all tiles", res.tiles === 3 && res.minZoom === 14 && res.maxZoom === 15 && res.format === "png" && fs.existsSync(out) && res.bytes > 127, JSON.stringify({ tiles: res.tiles, bytes: res.bytes }));

  const src = await createStyledGroundSource({ url: out });
  check("source: header zoom range read", src.minZoom === 14 && src.maxZoom === 15, `${src.minZoom}-${src.maxZoom}`);
  const got = await src.handleUrl(tpl);
  check("source: handleUrl returns exact png bytes", got && Buffer.compare(Buffer.from(got), a) === 0, `len=${got ? got.length : -1} want=${a.length}`);
  const got2 = await src.getTile(15, 26940, 10600);
  check("source: getTile returns the z15 tile", Buffer.compare(Buffer.from(got2), c) === 0);
  const missing = await src.getTile(14, 0, 0);
  check("source: missing tile is empty buffer", missing && missing.length === 0);
  const over = await src.getTile(16, 26940 * 2 + 1, 10600 * 2 + 1);
  check("source: overzoom request clamps to ancestor tile", Buffer.compare(Buffer.from(over), c) === 0, `len=${over ? over.length : -1}`);
  const over2 = await src.getTile(17, 26940 * 4 + 3, 10600 * 4 + 2);
  check("source: deep overzoom clamps to nearest ancestor", Buffer.compare(Buffer.from(over2), c) === 0);
  check("source: non-template url returns null", (await src.handleUrl("https://example.com/14/1/2.png")) === null);
  src.close();

  const only14 = collectStyledTiles(dir, { levels: [14] });
  check("collect: levels filter", only14.length === 2 && only14.every((t) => t.z === 14));

  const flat = path.join(tmp, "flat");
  fs.mkdirSync(flat, { recursive: true });
  fs.writeFileSync(path.join(flat, "100_200.png"), a);
  let threw = false;
  try { collectStyledTiles(flat); } catch { threw = true; }
  check("collect: flat dir without zoom throws", threw);
  const flatTiles = collectStyledTiles(flat, { zoom: 12 });
  check("collect: flat dir with zoom parses tile", flatTiles.length === 1 && flatTiles[0].z === 12 && flatTiles[0].x === 100 && flatTiles[0].y === 200);

  const mixed = path.join(tmp, "mixed");
  fs.mkdirSync(path.join(mixed, "z14"), { recursive: true });
  fs.writeFileSync(path.join(mixed, "z14", "1_2.png"), a);
  fs.writeFileSync(path.join(mixed, "z14", "1_3.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]));
  threw = false;
  try {
    await buildStyledGroundPmtiles({ inputDir: mixed, outputPath: path.join(tmp, "mixed.pmtiles") });
  } catch (e) {
    threw = /mixed tile formats/.test(String(e && e.message));
  }
  check("builder: mixed tile formats rejected", threw);

  const empty = path.join(tmp, "empty");
  fs.mkdirSync(empty);
  threw = false;
  try {
    await buildStyledGroundPmtiles({ inputDir: empty, outputPath: path.join(tmp, "e.pmtiles") });
  } catch (e) {
    threw = /no styled tiles/.test(String(e && e.message));
  }
  check("builder: empty dir rejected", threw);

  threw = false;
  try { await createStyledGroundSource({ url: path.join(tmp, "nope.pmtiles") }); } catch (e) { threw = /not found/.test(String(e && e.message)); }
  check("source: missing local archive rejected", threw);
  threw = false;
  try { await createStyledGroundSource({}); } catch { threw = true; }
  check("source: missing url rejected", threw);

  // default output path lives inside the input dir
  const res2 = await buildStyledGroundPmtiles({ inputDir: dir });
  check("builder: default output next to tiles", res2.outputPath === path.join(dir, "styled-ground.pmtiles") && fs.existsSync(res2.outputPath));

  const jpgDir = path.join(tmp, "jpg");
  fs.mkdirSync(path.join(jpgDir, "z14"), { recursive: true });
  fs.writeFileSync(path.join(jpgDir, "z14", "5_6.jpg"), Buffer.alloc(64, 0xff));
  const jsum = summarizeStyledTiles(collectStyledTiles(jpgDir));
  check("summarize: jpg maps to tileType 3", jsum.tileType === 3 && jsum.format === "jpg");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(fails.length
  ? `styled-ground-smoke: ${pass} passed, ${fails.length} failed\n  ${fails.join("\n  ")}`
  : `styled-ground-smoke: ${pass} passed, 0 failed`);
process.exit(fails.length ? 1 : 0);
