import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { FileSource, PMTiles, zxyToTileId } from "pmtiles";

const HEADER_SIZE = 127;
// PMTiles readers (pmtiles-js, pmtiles go, maplibre) load the first 16 KiB of the
// archive in one request and slice the ROOT directory out of that buffer. A root
// directory larger than 16384 - 127 bytes is therefore silently truncated, which
// surfaces as `Z_BUF_ERROR / unexpected end of file` from the gzip stage. Anything
// past that must live in leaf directories.
const ROOT_READ_BUDGET = 16384 - HEADER_SIZE;
const LEAF_ENTRY_CHUNK = 1024;

function writeVarint(buf, n) {
  let v = n;
  while (v >= 0x80) {
    buf.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  buf.push(v);
}

function serializeDirectory(entries) {
  const bytes = [];
  writeVarint(bytes, entries.length);

  let lastId = 0;
  for (const e of entries) {
    writeVarint(bytes, e.tileId - lastId);
    lastId = e.tileId;
  }
  for (const e of entries) writeVarint(bytes, e.runLength);
  for (const e of entries) writeVarint(bytes, e.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i > 0 && e.offset === entries[i - 1].offset + entries[i - 1].length) {
      writeVarint(bytes, 0);
    } else {
      writeVarint(bytes, e.offset + 1);
    }
  }
  return Buffer.from(bytes);
}

function writeUint64LE(view, offset, val) {
  const low = val >>> 0;
  const high = Math.floor(val / 4294967296) >>> 0;
  view.setUint32(offset, low, true);
  view.setUint32(offset + 4, high, true);
}

/**
 * Builds the (root, leaves) directory pair. A single flat root is used while it
 * still fits the 16 KiB header read; larger archives are split into leaf
 * directories addressed by runLength:0 root entries (PMTiles v3 spec).
 */
function buildDirectories(entries) {
  const flat = gzipSync(serializeDirectory(entries));
  if (flat.length <= ROOT_READ_BUDGET) {
    return { rootGz: flat, leafGzs: [] };
  }

  for (let chunk = LEAF_ENTRY_CHUNK; chunk >= 1; chunk = Math.floor(chunk / 2)) {
    const leafGzs = [];
    const rootEntries = [];
    let offset = 0;
    for (let i = 0; i < entries.length; i += chunk) {
      const slice = entries.slice(i, i + chunk);
      const gz = gzipSync(serializeDirectory(slice));
      rootEntries.push({ tileId: slice[0].tileId, runLength: 0, offset, length: gz.length });
      offset += gz.length;
      leafGzs.push(gz);
    }
    const rootGz = gzipSync(serializeDirectory(rootEntries));
    if (rootGz.length <= ROOT_READ_BUDGET || chunk === 1) {
      return { rootGz, leafGzs };
    }
  }
  throw new Error("unreachable: unable to fit root directory in 16 KiB");
}

export function writePmtilesV3(outputPath, tileRecords, opts) {
  const entries = tileRecords
    .map((t) => ({
      tileId: zxyToTileId(t.z, t.x, t.y),
      data: t.data,
      runLength: 1,
      offset: 0,
      length: t.data.length,
    }))
    .sort((a, b) => a.tileId - b.tileId);

  let dataOffset = 0;
  for (const e of entries) {
    e.offset = dataOffset;
    dataOffset += e.length;
  }

  const metaGz = gzipSync(Buffer.from(JSON.stringify(opts.metadata || {}), "utf8"));
  const { rootGz, leafGzs } = buildDirectories(entries);
  const leafLen = leafGzs.reduce((n, b) => n + b.length, 0);

  const rootDirectoryOffset = HEADER_SIZE;
  const rootDirectoryLength = rootGz.length;
  const leafDirectoryOffset = rootDirectoryOffset + rootDirectoryLength;
  const leafDirectoryLength = leafLen;
  const jsonMetadataOffset = leafDirectoryOffset + leafDirectoryLength;
  const jsonMetadataLength = metaGz.length;
  const tileDataOffset = jsonMetadataOffset + jsonMetadataLength;
  const tileDataLength = dataOffset;

  const header = new ArrayBuffer(HEADER_SIZE);
  const bytes = new Uint8Array(header);
  const view = new DataView(header);

  bytes.set([0x50, 0x4d, 0x54, 0x69, 0x6c, 0x65, 0x73, 3], 0);
  writeUint64LE(view, 8, rootDirectoryOffset);
  writeUint64LE(view, 16, rootDirectoryLength);
  writeUint64LE(view, 24, jsonMetadataOffset);
  writeUint64LE(view, 32, jsonMetadataLength);
  writeUint64LE(view, 40, leafDirectoryLength ? leafDirectoryOffset : 0);
  writeUint64LE(view, 48, leafDirectoryLength);
  writeUint64LE(view, 56, tileDataOffset);
  writeUint64LE(view, 64, tileDataLength);
  writeUint64LE(view, 72, entries.length);
  writeUint64LE(view, 80, entries.length);
  writeUint64LE(view, 88, entries.length);

  view.setUint8(96, 1);
  view.setUint8(97, 2);
  view.setUint8(98, 1);
  view.setUint8(99, opts.tileType ?? 4);
  view.setUint8(100, opts.minZoom);
  view.setUint8(101, opts.maxZoom);
  view.setInt32(102, Math.round(opts.bounds[0] * 1e7), true);
  view.setInt32(106, Math.round(opts.bounds[1] * 1e7), true);
  view.setInt32(110, Math.round(opts.bounds[2] * 1e7), true);
  view.setInt32(114, Math.round(opts.bounds[3] * 1e7), true);
  view.setUint8(118, opts.centerZoom);
  view.setInt32(119, Math.round(opts.center[0] * 1e7), true);
  view.setInt32(123, Math.round(opts.center[1] * 1e7), true);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const fd = fs.openSync(outputPath, "w");
  try {
    fs.writeSync(fd, bytes);
    fs.writeSync(fd, rootGz);
    for (const leaf of leafGzs) fs.writeSync(fd, leaf);
    fs.writeSync(fd, metaGz);
    for (const e of entries) fs.writeSync(fd, e.data);
  } finally {
    fs.closeSync(fd);
  }
  return { numTiles: entries.length, numLeaves: leafGzs.length, rootBytes: rootGz.length };
}

export async function verifyPmtilesV3(filePath, sampleZxys) {
  const buf = fs.readFileSync(filePath);
  const pm = new PMTiles(new FileSource(new Blob([buf])));
  const h = await pm.getHeader();
  const rootBytes = h.rootDirectoryOffset + h.rootDirectoryLength;
  if (rootBytes > 16384) {
    throw new Error(`Root directory ends at byte ${rootBytes} (> 16384); readers would truncate it`);
  }
  const samples = Array.isArray(sampleZxys) ? sampleZxys : [sampleZxys];
  for (const s of samples) {
    const sample = await pm.getZxy(s.z, s.x, s.y);
    if (!sample || !sample.data || sample.data.byteLength < 50) {
      throw new Error(`Sample tile ${s.z}/${s.x}/${s.y} missing or tiny`);
    }
  }
  return {
    fileSizeBytes: buf.length,
    numTiles: h.numAddressedTiles,
    minZoom: h.minZoom,
    maxZoom: h.maxZoom,
  };
}
