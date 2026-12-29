// Merge sharded whitebox part archives (data/<city>-2d/whitebox-parts/<city>-part-<i>of<N>.pmtiles)
// into the final data/<city>-2d/<city>-whitebox.pmtiles and upload it to R2.
//
//   node scripts/merge_whitebox_parts.mjs --city helsinki --parts 2 --upload
//   node scripts/merge_whitebox_parts.mjs --city cairo --parts 2 --local-dir work/whitebox   (offline test)
import fs from "node:fs";
import path from "node:path";
import { PMTiles, tileIdToZxy } from "pmtiles";
import {
  S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, CopyObjectCommand,
  CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import { PmtilesSpoolWriter } from "./lib/pmtiles_v3_spool_writer.mjs";
import { WHITEBOX_SCHEMA_VERSION, makeWhiteboxVersion } from "./lib/style_versions.mjs";

const BUCKET = process.env.R2_BUCKET || "globe";
const OVERTURE_RELEASE = process.env.OVERTURE_RELEASE || "2026-12-16.0";

function parseArgs(argv) {
  const out = { city: "", parts: 0, workDir: "work/whitebox", localDir: "", upload: false, keepParts: false, force: false, variant: "oblique" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--city") out.city = argv[++i];
    else if (a === "--parts") out.parts = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--work-dir") out.workDir = argv[++i];
    else if (a === "--local-dir") out.localDir = argv[++i];
    else if (a === "--upload") out.upload = true;
    else if (a === "--keep-parts") out.keepParts = true;
    else if (a === "--force") out.force = true;
    else if (a === "--variant") out.variant = String(argv[++i]).toLowerCase();
  }
  if (!out.city) throw new Error("--city <slug> required");
  if (!(out.parts >= 2)) throw new Error("--parts N (N >= 2) required");
  if (!["oblique", "topdown", "exterior48", "isometric"].includes(out.variant)) throw new Error("--variant must be 'oblique', 'topdown', 'isometric' or 'exterior48'");
  return out;
}

function makeS3() {
  const g = (...k) => { for (const x of k) if (process.env[x]) return process.env[x].trim(); return ""; };
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY");
  if (!id || !ak || !sk) throw new Error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  return new S3Client({
    region: "auto",
    endpoint: `https://${id}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId: ak, secretAccessKey: sk },
  });
}

async function headObjectSize(s3, key) {
  try { const r = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); return Number(r.ContentLength || 0); } catch { return 0; }
}

async function downloadR2(s3, key, localPath, force) {
  if (!force && fs.existsSync(localPath) && fs.statSync(localPath).size > 1000) return localPath;
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  const buf = Buffer.from(await r.Body.transformToByteArray());
  fs.writeFileSync(localPath, buf);
  console.log(`downloaded ${key} (${(buf.length / 1e6).toFixed(1)} MB)`);
  return localPath;
}

async function uploadFileR2(s3, filePath, key, contentType, metadata = undefined) {
  const stat = fs.statSync(filePath);
  const partSize = 16 * 1024 * 1024;
  if (stat.size <= partSize) {
    await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: fs.readFileSync(filePath), ContentType: contentType, ...(metadata ? { Metadata: metadata } : {}) }));
    console.log(`UPLOADED R2: ${BUCKET}/${key} (${(stat.size / 1e6).toFixed(1)} MB)`);
    return;
  }
  const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: key, ContentType: contentType, ...(metadata ? { Metadata: metadata } : {}) }));
  const totalParts = Math.ceil(stat.size / partSize);
  const fd = fs.openSync(filePath, "r");
  const parts = new Array(totalParts);
  try {
    let nextPart = 0;
    async function upWorker() {
      while (nextPart < totalParts) {
        const pIdx = nextPart++;
        const offset = pIdx * partSize;
        const len = Math.min(partSize, stat.size - offset);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, offset);
        let res;
        for (let attempt = 0; attempt < 4; attempt++) {
          try { res = await s3.send(new UploadPartCommand({ Bucket: BUCKET, Key: key, UploadId, PartNumber: pIdx + 1, Body: buf })); break; }
          catch (err) { if (attempt === 3) throw err; await new Promise((r) => setTimeout(r, 600 * (attempt + 1))); }
        }
        parts[pIdx] = { ETag: res.ETag, PartNumber: pIdx + 1 };
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, totalParts) }, () => upWorker()));
    await s3.send(new CompleteMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId, MultipartUpload: { Parts: parts } }));
  } catch (err) {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: key, UploadId })).catch(() => {});
    throw err;
  } finally { fs.closeSync(fd); }
  console.log(`UPLOADED R2: ${BUCKET}/${key} (${(stat.size / 1e6).toFixed(1)} MB, ${totalParts} parts)`);
}

class FdSource {
  constructor(p) { this.p = p; this.fd = fs.openSync(p, "r"); }
  getKey() { return this.p; }
  async getBytes(o, l) {
    const b = Buffer.alloc(l);
    const n = fs.readSync(this.fd, b, 0, l, o);
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + n) };
  }
}

async function listTileIds(pm, h) {
  const ids = [];
  async function walk(off, len) {
    const dir = await pm.cache.getDirectory(pm.source, off, len, h);
    for (const e of dir) {
      if (e.runLength === 0) await walk(h.leafDirectoryOffset + e.offset, e.length);
      else for (let i = 0; i < e.runLength; i++) ids.push(e.tileId + i);
    }
  }
  await walk(h.rootDirectoryOffset, h.rootDirectoryLength);
  return ids;
}

const args = parseArgs(process.argv.slice(2));
const CITY = args.city;
const N = args.parts;
const WORK_DIR = path.resolve(args.workDir);
const TOPDOWN = args.variant === "topdown";
const EXTERIOR = args.variant === "exterior48" || args.variant === "isometric";
const VARIANT = EXTERIOR ? "isometric" : (TOPDOWN ? "whitebox-topdown" : "whitebox");
const PART_DIR = EXTERIOR ? "isometric-parts" : (TOPDOWN ? "whitebox-topdown-parts" : "whitebox-parts");
const OUT_KEY = `data/${CITY}-2d/${CITY}-${VARIANT}.pmtiles`;
const partKey = (i) => `data/${CITY}-2d/${PART_DIR}/${CITY}-part-${i}of${N}.pmtiles`;

const needS3 = args.upload || !args.localDir;
const s3 = needS3 ? makeS3() : null;
if (args.upload && !args.force) {
  const existing = await headObjectSize(s3, OUT_KEY);
  if (existing > 1000) { console.log(`SKIP merge: ${OUT_KEY} already exists in R2 (${(existing / 1e6).toFixed(1)} MB)`); process.exit(0); }
}

const t0 = Date.now();
const spool = new PmtilesSpoolWriter(path.join(WORK_DIR, `${CITY}-${VARIANT}-merge.spool.bin`));
const seen = new Set();
let totalInputBytes = 0;

for (let i = 0; i < N; i++) {
  const localPath = args.localDir
    ? path.join(args.localDir, `${CITY}-${VARIANT}-part-${i}of${N}.pmtiles`)
    : await downloadR2(s3, partKey(i), path.join(WORK_DIR, `${CITY}-part-${i}of${N}.pmtiles`), true);
  if (!fs.existsSync(localPath)) throw new Error(`missing part ${i}: ${localPath}`);
  totalInputBytes += fs.statSync(localPath).size;
  const pm = new PMTiles(new FdSource(localPath));
  const h = await pm.getHeader();
  if (h.tileType !== 4 || h.minZoom !== 15 || h.maxZoom !== 15) throw new Error(`part ${i}: unexpected header tileType=${h.tileType} z${h.minZoom}-${h.maxZoom}`);
  const ids = await listTileIds(pm, h);
  if (Number(h.numAddressedTiles) !== ids.length) throw new Error(`part ${i}: header count ${h.numAddressedTiles} != directory ${ids.length}`);
  for (const id of ids) {
    if (seen.has(id)) throw new Error(`part ${i}: duplicate tileId ${id} across parts`);
    seen.add(id);
    const [z, x, y] = tileIdToZxy(id);
    const t = await pm.getZxy(z, x, y);
    if (!t || !t.data || t.data.byteLength === 0) throw new Error(`part ${i}: unreadable tile ${z}/${x}/${y}`);
    spool.add(z, x, y, Buffer.from(t.data));
  }
  console.log(`[${CITY}] loaded part ${i + 1}/${N}: ${ids.length} tiles`);
}
if (!spool.entries.length) throw new Error("no tiles across parts");

let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
for (const t of spool.entries) {
  const [, x, y] = tileIdToZxy(t.tileId);
  if (x < minX) minX = x; if (x > maxX) maxX = x;
  if (y < minY) minY = y; if (y > maxY) maxY = y;
}
const n15 = 1 << 15;
const bounds = [
  (minX / n15) * 360 - 180,
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * (maxY + 1)) / n15))) * 180) / Math.PI,
  ((maxX + 1) / n15) * 360 - 180,
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * minY) / n15))) * 180) / Math.PI,
];
const center = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
const wbVersion = makeWhiteboxVersion();
const outPath = path.join(WORK_DIR, `${CITY}-${VARIANT}.pmtiles`);
const res = spool.finalize(outPath, {
  tileType: 4, minZoom: 15, maxZoom: 15, bounds, center, centerZoom: 15,
  metadata: {
    name: `${CITY}-${VARIANT}`, format: "webp", type: "baselayer", minzoom: "15", maxzoom: "15",
    version: EXTERIOR ? "whitebox-topdown-exterior-v2-48c" : (TOPDOWN ? WHITEBOX_SCHEMA_VERSION : "whitebox-v1"),
    ...(TOPDOWN ? { whitebox_version: wbVersion } : {}),
    view: EXTERIOR || TOPDOWN ? "topdown" : "oblique",
    ...(TOPDOWN || EXTERIOR ? { look: "v2" } : {}),
    description: EXTERIOR
      ? `Top-down 2.5D whitebox z15 (512x512) tiles with building exteriors re-skinned in the isometric.nyc 48-colour SVG palette (exterior48); footprints, heights, roof shifts, ground and shadows preserved; buildings split across tile borders are merged per Overture building id and skinned with one seed so there are no exterior seams (Overture ${OVERTURE_RELEASE})`
      : TOPDOWN
      ? `Top-down 2.5D whitebox z15 (512x512) tiles (golden-hour look v2: warm palette, two-tone facades, soft shadows, roof detail) built from ${CITY}-proxyinput + Overture buildings (${OVERTURE_RELEASE})`
      : `Axonometric iso3d whitebox z15 (512x512) tiles built from ${CITY}-proxyinput + Overture buildings (${OVERTURE_RELEASE})`,
    source: EXTERIOR ? `data/${CITY}-2d/${CITY}-whitebox-topdown.pmtiles` : `data/${CITY}-2d/${CITY}-proxyinput.pmtiles`,
  },
});
console.log(`WROTE ${outPath}: ${(fs.statSync(outPath).size / 1e6).toFixed(1)} MB, ${res.numTiles} tiles, ${res.numLeaves} leaves, root ${res.rootBytes} B`);

// self-verify: reopen merged archive, count tiles, read one tile
{
  const pmOut = new PMTiles(new FdSource(outPath));
  const h2 = await pmOut.getHeader();
  if (Number(h2.numAddressedTiles) !== spool.entries.length) throw new Error("tile count mismatch " + h2.numAddressedTiles + " vs " + spool.entries.length);
  const ids2 = await listTileIds(pmOut, h2);
  if (ids2.length !== spool.entries.length) throw new Error("directory count mismatch " + ids2.length + " vs " + spool.entries.length);
  const [z, x, y] = tileIdToZxy(ids2[Math.floor(ids2.length / 2)]);
  const st = await pmOut.getZxy(z, x, y);
  if (!st || !st.data || st.data.byteLength < 100) throw new Error("sample tile unreadable");
  console.log(`VERIFIED ${CITY}-${VARIANT}.pmtiles: ${h2.numAddressedTiles} tiles, sample ${(st.data.byteLength / 1024).toFixed(0)} KB`);
}

if (args.upload) {
  if (TOPDOWN) {
    const prevSz = await headObjectSize(s3, OUT_KEY);
    if (prevSz > 1000) {
      const prevKey = `backups/pmtiles/prev/${CITY}-whitebox-topdown.pmtiles`;
      try {
        await s3.send(new CopyObjectCommand({ Bucket: BUCKET, CopySource: `${BUCKET}/${OUT_KEY}`, Key: prevKey }));
        console.log(`SNAPSHOT PREV WHITEBOX: ${BUCKET}/${OUT_KEY} -> ${BUCKET}/${prevKey}`);
      } catch (e) { console.log(`WARN prev whitebox snapshot failed: ${e.name || e.message}`); }
    }
  }
  const uploadMeta = TOPDOWN ? { "whitebox-version": wbVersion, "whitebox-schema": WHITEBOX_SCHEMA_VERSION } : undefined;
  await uploadFileR2(s3, outPath, OUT_KEY, "application/vnd.pmtiles", uploadMeta);
  if (!args.keepParts) {
    const keys = Array.from({ length: N }, (_, i) => partKey(i));
    try {
      await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
      console.log(`deleted ${keys.length} part(s) from R2`);
    } catch (e) { console.log(`WARN could not delete parts: ${e.name || e.message}`); }
  }
}
console.log(`DONE ${CITY} merge: ${spool.entries.length} tiles from ${N} parts (${(totalInputBytes / 1e6).toFixed(1)} MB in) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
