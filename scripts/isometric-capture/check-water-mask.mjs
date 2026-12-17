// Do the open-ocean cells in the capture scope carry a water-mask tile?
// A cell with no mask tile is left unpatched, so its conditioning image stays
// raw (near-black over deep water) instead of flat blue.
//
// Usage:
//   node scripts/isometric-capture/check-water-mask.mjs <city> <plan.json>
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const req = createRequire(import.meta.url);
const { PMTiles } = req("pmtiles");
const sharp = req("sharp");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CITY = process.argv[2] || "newyork";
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
  const buf = Buffer.from(await res.Body.transformToByteArray());
  fs.writeFileSync(dest, buf);
  return dest;
}

const tmp = process.env.SCRATCH_DIR || path.join(REPO_ROOT, "scratch");
const PLAN_PATH = process.argv[3] || path.join(tmp, "nyc-3d.json");
fs.mkdirSync(tmp, { recursive: true });
const maskPath = await fetchPmtiles("data/" + CITY + "-2d/" + CITY + "-watermask-v2.pmtiles", path.join(tmp, CITY + "-watermask-v2.pmtiles"));
const src = new FileSource(maskPath);
const pm = new PMTiles(src);

const plan = JSON.parse(fs.readFileSync(PLAN_PATH, "utf8"));
const seen = new Map();
for (const t of plan.tasks) if (t.z === 14 && !seen.has(t.x + "_" + t.y)) seen.set(t.x + "_" + t.y, { x: t.x, y: t.y });
const z14 = [...seen.values()];
let present = 0; const absentList = [];
for (const c of z14) {
  let t = null;
  try { t = await pm.getZxy(14, c.x, c.y); } catch { t = null; }
  if (t && t.data) present++; else if (absentList.length < 15) absentList.push(c.x + "_" + c.y);
}
src.close();
console.log("watermask-v2 coverage over the " + z14.length + " z14 cells of " + PLAN_PATH + ": " + present + " present, " + (z14.length - present) + " absent");
console.log("absent sample: " + absentList.join(", "));