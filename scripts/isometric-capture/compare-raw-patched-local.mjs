// Raw vs patched satellite for one z14 cell, from two LOCAL pmtiles.
//   node compare-raw-patched-local.mjs <rawPmtiles> <patchedPmtiles> <x> <y> <outPng>
import fs from "node:fs";
import { createRequire } from "node:module";
const req = createRequire("D:/github/geo/site/package.json");
const { PMTiles } = req("pmtiles");
const sharp = req("sharp");

const [rawFile, patchedFile, xs, ys, out] = process.argv.slice(2);
const X = Number(xs), Y = Number(ys);

class FileSource {
  constructor(file) { this.file = file; this.fd = fs.openSync(file, "r"); }
  getKey() { return this.file; }
  async getBytes(offset, length) {
    const b = Buffer.allocUnsafe(length);
    const n = fs.readSync(this.fd, b, 0, length, offset);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) };
  }
  close() { try { fs.closeSync(this.fd); } catch {} }
}
async function tile(file, z, x, y) {
  const src = new FileSource(file);
  const pm = new PMTiles(src);
  const t = await pm.getZxy(z, x, y).catch(() => null);
  src.close();
  return t && t.data ? t.data : null;
}
async function j1024(buf) {
  return sharp(buf).resize(1024, 1024, { fit: "fill", kernel: sharp.kernel.lanczos3 })
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer();
}

const raw = await tile(rawFile, 14, X, Y);
const patched = await tile(patchedFile, 14, X, Y);
if (!raw || !patched) { console.error("missing tile " + X + "/" + Y); process.exit(3); }
const a = await j1024(raw), b = await j1024(patched);
await sharp({ create: { width: 2048, height: 1024, channels: 3, background: { r: 0, g: 0, b: 0 } } })
  .composite([
    { input: a, left: 0, top: 0 },
    { input: b, left: 1024, top: 0 },
  ]).png().toFile(out);
for (const [label, buf] of [["raw", a], ["patched", b]]) {
  const st = await sharp(buf).stats();
  console.log(label + ": mean RGB " + st.channels.map((c) => Math.round(c.mean)).join(",") +
    "  stdev " + st.channels.map((c) => c.stdev.toFixed(1)).join(","));
}
console.log("wrote " + out + "  (left = raw satellite, right = water+forest patched)");
