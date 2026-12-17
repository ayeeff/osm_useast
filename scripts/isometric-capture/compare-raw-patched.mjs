// Compare the patched and raw satellite for one z14 cell: did the patch apply?
//
// Usage:
//   node scripts/isometric-capture/compare-raw-patched.mjs <city> <z14-x-y>
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const req = createRequire(import.meta.url);
const { PMTiles } = req("pmtiles");
const sharp = req("sharp");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CITY = process.argv[2] || "newyork";
const CELL = (process.argv[3] || "4840/6172").split("/").map(Number);
const accountId = (process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID || "").trim();
const accessKeyId = (process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID || "").trim();
const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY || "").trim();
const BUCKET = process.env.R2_BUCKET || "globe";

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

const { S3Client, GetObjectCommand } = await import("@aws-sdk/client-s3");
const s3 = new S3Client({
  region: "auto",
  endpoint: "https://" + accountId + ".r2.cloudflarestorage.com",
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
});
async function fetchPmtiles(key, dest) {
  const res = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  fs.writeFileSync(dest, Buffer.from(await res.Body.transformToByteArray()));
  return dest;
}

async function stats(file, label) {
  const src = new FileSource(file);
  const pm = new PMTiles(src);
  const t = await pm.getZxy(14, CELL[0], CELL[1]).catch(() => null);
  src.close();
  if (!t || !t.data) { console.log(label + ": no tile"); return null; }
  const st = await sharp(t.data).stats();
  const m = st.channels.map((c) => Math.round(c.mean));
  console.log(label + ": mean RGB " + m.join(",") + "  stdev " + st.channels.map((c) => c.stdev.toFixed(1)).join(","));
  return m;
}

const tmp = process.env.SCRATCH_DIR || path.join(REPO_ROOT, "scratch");
fs.mkdirSync(tmp, { recursive: true });
const rawPath = await fetchPmtiles("data/" + CITY + "-2d/" + CITY + "-satellite.pmtiles", path.join(tmp, CITY + "-satellite.pmtiles"));
const patchedPath = path.join(tmp, CITY + "-satellite-patched-v6.pmtiles");
console.log("cell 14/" + CELL[0] + "/" + CELL[1]);
await stats(rawPath, "raw     ");
await stats(patchedPath, "patched ");