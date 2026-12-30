// Streaming PMTiles v3 writer: tiles are spooled to a temp file in render order,
// then assembled in tileId order. Keeps memory flat for archives with tens of
// thousands of tiles (an in-memory tile array would hold several GB).
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { zxyToTileId } from "pmtiles";

const HEADER_SIZE = 127;
const ROOT_READ_BUDGET = 16384 - HEADER_SIZE;
const LEAF_ENTRY_CHUNK = 1024;

function writeVarint(buf, n) {
  let v = n;
  while (v >= 0x80) { buf.push((v % 0x80) | 0x80); v = Math.floor(v / 0x80); }
  buf.push(v);
}

function serializeDirectory(entries) {
  const bytes = [];
  writeVarint(bytes, entries.length);
  let lastId = 0;
  for (const e of entries) { writeVarint(bytes, e.tileId - lastId); lastId = e.tileId; }
  for (const e of entries) writeVarint(bytes, e.runLength);
  for (const e of entries) writeVarint(bytes, e.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (i > 0 && e.offset === entries[i - 1].offset + entries[i - 1].length) writeVarint(bytes, 0);
    else writeVarint(bytes, e.offset + 1);
  }
  return Buffer.from(bytes);
}

function writeUint64LE(view, offset, val) {
  const low = val >>> 0;
  const high = Math.floor(val / 4294967296) >>> 0;
  view.setUint32(offset, low, true);
  view.setUint32(offset + 4, high, true);
}

function buildDirectories(entries) {
  const flat = gzipSync(serializeDirectory(entries));
  if (flat.length <= ROOT_READ_BUDGET) return { rootGz: flat, leafGzs: [] };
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
    if (rootGz.length <= ROOT_READ_BUDGET || chunk === 1) return { rootGz, leafGzs };
  }
  throw new Error("unreachable: unable to fit root directory in 16 KiB");
}

function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

export class PmtilesSpoolWriter {
  constructor(spoolPath) {
    fs.mkdirSync(path.dirname(spoolPath), { recursive: true });
    this.spoolPath = spoolPath;
    this.fd = fs.openSync(spoolPath, "w");
    this.entries = [];
    this.byHash = new Map();
    this.spoolOffset = 0;
  }

  add(z, x, y, data) {
    if (!data || !data.length) throw new Error("empty tile data");
    const hash = createHash("sha256").update(data).digest("base64");
    const hit = this.byHash.get(hash);
    if (hit) {
      this.entries.push({ tileId: zxyToTileId(z, x, y), spoolOffset: hit.spoolOffset, length: hit.length });
      return;
    }
    const spoolOffset = this.spoolOffset;
    writeAll(this.fd, data);
    this.byHash.set(hash, { spoolOffset, length: data.length });
    this.entries.push({ tileId: zxyToTileId(z, x, y), spoolOffset, length: data.length });
    this.spoolOffset += data.length;
  }

  finalize(outputPath, opts) {
    if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; }
    const sorted = this.entries.slice().sort((a, b) => a.tileId - b.tileId);
    let dataOffset = 0;
    const seenSpool = new Map();
    const uniqueWrites = [];
    const entries = sorted.map((e) => {
      let off = seenSpool.get(e.spoolOffset);
      if (off === undefined) {
        off = dataOffset;
        seenSpool.set(e.spoolOffset, off);
        uniqueWrites.push({ spoolOffset: e.spoolOffset, length: e.length });
        dataOffset += e.length;
      }
      return { tileId: e.tileId, runLength: 1, offset: off, length: e.length, spoolOffset: e.spoolOffset };
    });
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
    writeUint64LE(view, 64, dataOffset);
    writeUint64LE(view, 72, entries.length);
    writeUint64LE(view, 80, entries.length);
    writeUint64LE(view, 88, uniqueWrites.length);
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
    const fdIn = fs.openSync(this.spoolPath, "r");
    const fd = fs.openSync(outputPath, "w");
    try {
      writeAll(fd, Buffer.from(bytes));
      writeAll(fd, rootGz);
      for (const leaf of leafGzs) writeAll(fd, leaf);
      writeAll(fd, metaGz);
      const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
      for (const e of uniqueWrites) {
        let remaining = e.length, srcOff = e.spoolOffset;
        while (remaining > 0) {
          const want = Math.min(chunk.length, remaining);
          const got = fs.readSync(fdIn, chunk, 0, want, srcOff);
          if (got <= 0) throw new Error("spool read failed at " + srcOff);
          writeAll(fd, chunk.subarray(0, got));
          srcOff += got; remaining -= got;
        }
      }
    } finally {
      fs.closeSync(fd);
      fs.closeSync(fdIn);
    }
    return { numTiles: entries.length, uniqueTiles: uniqueWrites.length, numLeaves: leafGzs.length, rootBytes: rootGz.length, dataBytes: dataOffset };
  }
}
