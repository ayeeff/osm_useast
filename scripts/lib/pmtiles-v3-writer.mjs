import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { FileSource, PMTiles, zxyToTileId } from "pmtiles";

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
  let rootDirGz = gzipSync(serializeDirectory(entries));
  let leafBuffers = [];
  let leafDirectoriesLength = 0;

  // PMTiles v3 clients fetch bytes 0..16383 for header + root directory; split into leaf dirs if > 16257B.
  if (rootDirGz.length > 16257) {
    let leafSize = 4096;
    while (leafSize <= entries.length) {
      const chunks = [];
      const rootEntries = [];
      let leafOffset = 0;
      for (let i = 0; i < entries.length; i += leafSize) {
        const slice = entries.slice(i, i + leafSize);
        const gz = gzipSync(serializeDirectory(slice));
        chunks.push(gz);
        rootEntries.push({
          tileId: slice[0].tileId,
          runLength: 0,
          offset: leafOffset,
          length: gz.length,
        });
        leafOffset += gz.length;
      }
      const candidateRootGz = gzipSync(serializeDirectory(rootEntries));
      if (candidateRootGz.length <= 16257) {
        rootDirGz = candidateRootGz;
        leafBuffers = chunks;
        leafDirectoriesLength = leafOffset;
        break;
      }
      leafSize *= 2;
    }
    if (rootDirGz.length > 16257) {
      throw new Error(`Root directory exceeds 16257 bytes even with leaf splitting (${rootDirGz.length})`);
    }
  }

  const HEADER_SIZE = 127;
  const rootDirectoryOffset = HEADER_SIZE;
  const rootDirectoryLength = rootDirGz.length;
  const jsonMetadataOffset = rootDirectoryOffset + rootDirectoryLength;
  const jsonMetadataLength = metaGz.length;
  const leafDirectoriesOffset = leafDirectoriesLength > 0 ? jsonMetadataOffset + jsonMetadataLength : 0;
  const tileDataOffset = jsonMetadataOffset + jsonMetadataLength + leafDirectoriesLength;
  const tileDataLength = dataOffset;

  const header = new ArrayBuffer(HEADER_SIZE);
  const bytes = new Uint8Array(header);
  const view = new DataView(header);

  bytes.set([0x50, 0x4d, 0x54, 0x69, 0x6c, 0x65, 0x73, 3], 0);
  writeUint64LE(view, 8, rootDirectoryOffset);
  writeUint64LE(view, 16, rootDirectoryLength);
  writeUint64LE(view, 24, jsonMetadataOffset);
  writeUint64LE(view, 32, jsonMetadataLength);
  writeUint64LE(view, 40, leafDirectoriesOffset);
  writeUint64LE(view, 48, leafDirectoriesLength);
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
    fs.writeSync(fd, rootDirGz);
    fs.writeSync(fd, metaGz);
    for (const lb of leafBuffers) fs.writeSync(fd, lb);
    for (const e of entries) fs.writeSync(fd, e.data);
  } finally {
    fs.closeSync(fd);
  }
}

export async function verifyPmtilesV3(filePath, sampleZxy) {
  const buf = fs.readFileSync(filePath);
  const pm = new PMTiles(new FileSource(new Blob([buf])));
  const h = await pm.getHeader();
  const sample = await pm.getZxy(sampleZxy.z, sampleZxy.x, sampleZxy.y);
  if (!sample || !sample.data || sample.data.byteLength < 50) {
    throw new Error(`Sample tile ${sampleZxy.z}/${sampleZxy.x}/${sampleZxy.y} missing or tiny`);
  }
  return {
    fileSizeBytes: buf.length,
    numTiles: h.numAddressedTiles,
    minZoom: h.minZoom,
    maxZoom: h.maxZoom,
    sampleBytes: sample.data.byteLength,
  };
}
