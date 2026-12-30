// scripts/lib/whitebox_diff.mjs
// Fast PMTiles v3 tile-table reader and per-z14-cell byte diff for incremental style updates.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { PMTiles, tileIdToZxy, zxyToTileId } from "pmtiles";

export class FdSource {
  constructor(p) { this.p = p; this.fd = fs.openSync(p, "r"); }
  getKey() { return this.p; }
  async getBytes(o, l) {
    const b = Buffer.alloc(l);
    const n = fs.readSync(this.fd, b, 0, l, o);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) };
  }
  close() { fs.closeSync(this.fd); }
}

function readVarint(buf, st) {
  let res = 0, shift = 0;
  while (true) {
    const b = buf[st.pos++];
    res += (b & 0x7f) * (2 ** shift);
    if ((b & 0x80) === 0) return res;
    shift += 7;
  }
}

function parseDir(gzBuf) {
  const buf = gunzipSync(gzBuf);
  const st = { pos: 0 };
  const n = readVarint(buf, st);
  const ids = new Array(n), runs = new Array(n), lens = new Array(n), offs = new Array(n);
  let last = 0;
  for (let i = 0; i < n; i++) { last += readVarint(buf, st); ids[i] = last; }
  for (let i = 0; i < n; i++) runs[i] = readVarint(buf, st);
  for (let i = 0; i < n; i++) lens[i] = readVarint(buf, st);
  for (let i = 0; i < n; i++) {
    const v = readVarint(buf, st);
    offs[i] = (i > 0 && v === 0) ? offs[i - 1] + lens[i - 1] : v - 1;
  }
  const out = [];
  for (let i = 0; i < n; i++) out.push({ tileId: ids[i], runLength: runs[i], length: lens[i], offset: offs[i] });
  return out;
}

export function serializeDirectory(entries) {
  const writeVarint = (buf, n) => { let v = n; while (v >= 0x80) { buf.push((v % 0x80) | 0x80); v = Math.floor(v / 0x80); } buf.push(v); };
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

export async function indexPmtiles(pmPath) {
  const src = new FdSource(pmPath);
  const pm = new PMTiles(src);
  const h = await pm.getHeader();
  const rootBuf = Buffer.alloc(h.rootDirectoryLength);
  fs.readSync(src.fd, rootBuf, 0, h.rootDirectoryLength, h.rootDirectoryOffset);
  const root = parseDir(rootBuf);
  const z15Map = new Map();
  const otherTiles = [];
  const collect = (entries) => {
    for (const e of entries) {
      if (e.runLength === 0) {
        const lb = Buffer.alloc(e.length);
        fs.readSync(src.fd, lb, 0, e.length, h.leafDirectoryOffset + e.offset);
        collect(parseDir(lb));
      } else {
        for (let r = 0; r < e.runLength; r++) {
          const id = e.tileId + r;
          const [z, x, y] = tileIdToZxy(id);
          const rec = { tileId: id, z, x, y, offset: h.tileDataOffset + e.offset, length: e.length };
          if (z === 15) z15Map.set(id, rec);
          else otherTiles.push(rec);
        }
      }
    }
  };
  collect(root);
  src.close();
  const cellSet = new Map();
  for (const t of z15Map.values()) {
    const cx = t.x >> 1, cy = t.y >> 1;
    cellSet.set(`${cx}_${cy}`, [cx, cy]);
  }
  const cells = [...cellSet.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  return { header: h, z15Map, otherTiles, cells };
}

/**
 * Diffs two whitebox-topdown PMTiles archives at the z14 cell level (4 z15 children per cell).
 * Returns { allCells, dirtyCells, cleanCount }. If prevPath is null/missing, all cells are dirty.
 */
export async function diffWhiteboxCells(prevPath, currPath) {
  const curr = await indexPmtiles(currPath);
  if (!prevPath || !fs.existsSync(prevPath)) {
    return { allCells: curr.cells, dirtyCells: curr.cells, cleanCount: 0, curr };
  }
  const prev = await indexPmtiles(prevPath);
  const fdP = fs.openSync(prevPath, "r");
  const fdC = fs.openSync(currPath, "r");
  const dirtyCells = [];
  let cleanCount = 0;
  let bufP = Buffer.alloc(1 << 18), bufC = Buffer.alloc(1 << 18);
  try {
    for (const [cx, cy] of curr.cells) {
      let dirty = false;
      for (let qy = 0; qy < 2 && !dirty; qy++) {
        for (let qx = 0; qx < 2 && !dirty; qx++) {
          const id = zxyToTileId(15, cx * 2 + qx, cy * 2 + qy);
          const tp = prev.z15Map.get(id);
          const tc = curr.z15Map.get(id);
          if (!tc && !tp) continue;
          if (!tc || !tp || tc.length !== tp.length) { dirty = true; break; }
          if (tc.length > bufC.length) { bufC = Buffer.alloc(tc.length); bufP = Buffer.alloc(tc.length); }
          fs.readSync(fdP, bufP, 0, tp.length, tp.offset);
          fs.readSync(fdC, bufC, 0, tc.length, tc.offset);
          if (bufP.subarray(0, tp.length).compare(bufC.subarray(0, tc.length)) !== 0) dirty = true;
        }
      }
      if (dirty) dirtyCells.push([cx, cy]);
      else cleanCount++;
    }
  } finally {
    fs.closeSync(fdP);
    fs.closeSync(fdC);
  }
  return { allCells: curr.cells, dirtyCells, cleanCount, curr };
}

export function writePmtilesV3(outPath, srcH, entries, meta) {
  // Content-hash deduplication: identical tiles (e.g. pure water / empty fringe) share one offset
  const fdMap = new Map();
  const getFd = (p) => { if (!fdMap.has(p)) fdMap.set(p, fs.openSync(p, "r")); return fdMap.get(p); };
  let buf = Buffer.alloc(1 << 20);
  const byHash = new Map();
  const uniqueWrites = [];
  let tileBytes = 0, rawBytes = 0;
  const dedupEntries = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.length > buf.length) buf = Buffer.alloc(e.length);
    const n = fs.readSync(getFd(e.file), buf, 0, e.length, e.srcOffset);
    if (n !== e.length) throw new Error(`short read ${n} != ${e.length}`);
    rawBytes += e.length;
    const hash = createHash("sha256").update(buf.subarray(0, n)).digest("base64");
    let off = byHash.get(hash);
    if (off === undefined) {
      off = tileBytes;
      byHash.set(hash, off);
      uniqueWrites.push(e);
      tileBytes += e.length;
    }
    dedupEntries[i] = { tileId: e.tileId, offset: off, length: e.length, runLength: 1 };
  }

  const LEAF = 1500, leaves = [], rootEntries = [];
  let leafOff = 0;
  for (let i = 0; i < dedupEntries.length; i += LEAF) {
    const chunk = dedupEntries.slice(i, i + LEAF);
    const gz = gzipSync(serializeDirectory(chunk), { level: 9 });
    rootEntries.push({ tileId: chunk[0].tileId, offset: leafOff, length: gz.length, runLength: 0 });
    leafOff += gz.length;
    leaves.push(gz);
  }
  const rootGz = gzipSync(serializeDirectory(rootEntries), { level: 9 });
  const metaGz = gzipSync(Buffer.from(JSON.stringify(meta)), { level: 9 });

  const header = Buffer.alloc(127);
  header.write("PMTiles", 0, "ascii"); header.writeUInt8(3, 7);
  const w64 = (o2, v) => { header.writeUInt32LE(v >>> 0, o2); header.writeUInt32LE(Math.floor(v / 4294967296) >>> 0, o2 + 4); };
  const rootOffset = 127, metaOffset = rootOffset + rootGz.length, leafOffset = metaOffset + metaGz.length, tileOffset = leafOffset + leafOff;
  w64(8, rootOffset); w64(16, rootGz.length); w64(24, metaOffset); w64(32, metaGz.length);
  w64(40, leafOffset); w64(48, leafOff); w64(56, tileOffset); w64(64, tileBytes);
  w64(72, dedupEntries.length); w64(80, dedupEntries.length); w64(88, uniqueWrites.length);
  header.writeUInt8(1, 96); header.writeUInt8(2, 97); header.writeUInt8(1, 98); header.writeUInt8(4, 99);
  header.writeUInt8(srcH.minZoom, 100); header.writeUInt8(srcH.maxZoom, 101);
  header.writeInt32LE(Math.round(srcH.minLon * 1e7), 102); header.writeInt32LE(Math.round(srcH.minLat * 1e7), 106);
  header.writeInt32LE(Math.round(srcH.maxLon * 1e7), 110); header.writeInt32LE(Math.round(srcH.maxLat * 1e7), 114);
  header.writeUInt8(srcH.centerZoom || 15, 118);
  header.writeInt32LE(Math.round(srcH.centerLon * 1e7), 119); header.writeInt32LE(Math.round(srcH.centerLat * 1e7), 123);

  const outFd = fs.openSync(outPath, "w");
  fs.writeSync(outFd, header); fs.writeSync(outFd, rootGz); fs.writeSync(outFd, metaGz);
  for (const l of leaves) fs.writeSync(outFd, l);

  for (const e of uniqueWrites) {
    if (e.length > buf.length) buf = Buffer.alloc(e.length);
    const n = fs.readSync(getFd(e.file), buf, 0, e.length, e.srcOffset);
    if (n !== e.length) throw new Error(`short read ${n} != ${e.length}`);
    fs.writeSync(outFd, buf, 0, n);
  }
  fs.closeSync(outFd);
  for (const fd of fdMap.values()) fs.closeSync(fd);
  return { totalTiles: dedupEntries.length, uniqueTiles: uniqueWrites.length, tileBytes, savedBytes: rawBytes - tileBytes };
}
