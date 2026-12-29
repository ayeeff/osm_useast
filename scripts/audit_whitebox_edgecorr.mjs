#!/usr/bin/env node
/**
 * audit_whitebox_edgecorr.mjs
 *
 * 100%-coverage z15 audit comparing data/<city>-2d/<city>-whitebox-topdown.pmtiles
 * against data/<city>-2d/<city>-satellite.pmtiles in Cloudflare R2 (`globe`).
 *
 * Computes across EVERY z15 tile (no sampling):
 *   - Mean / median / p05 / min / max Sobel edgeCorr & edgeSSIM
 *   - Urban high-edge edgeCorr & edgeSSIM (wbEdge >= 60 & satEdge >= 60)
 *   - EdgeF1 & lumaCorr
 *   - Pitch-black hole tiles & total black-hole pixels (rgb <= 15)
 *   - Giant flat-slab hallucination candidates (flat slate-grey >= 22% over high-edge satellite)
 *   - Water/land mismatch & top worst tiles with lat/lon
 *   - Optional Before vs. After delta against `--baseline-tag`
 */
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { PMTiles, tileIdToZxy } from "pmtiles";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";

const BUCKET = process.env.R2_BUCKET || "globe";

function parseArgs(argv) {
  const out = { city: "", tag: "before", baselineTag: "", workDir: "work/audit", concurrency: 16, upload: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--city") out.city = argv[++i];
    else if (a === "--tag") out.tag = argv[++i];
    else if (a === "--baseline-tag") out.baselineTag = argv[++i] || "";
    else if (a === "--work-dir") out.workDir = argv[++i];
    else if (a === "--concurrency") out.concurrency = Math.max(1, Number(argv[++i]) || 16);
    else if (a === "--upload") out.upload = true;
  }
  if (!out.city) throw new Error("--city <slug> required");
  return out;
}

function makeS3() {
  const g = (...k) => { for (const x of k) if (process.env[x]) return process.env[x].trim(); return ""; };
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID", "Access_Key_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY", "Secret_Access_Key");
  if (!id || !ak || !sk) throw new Error("Missing R2 credentials");
  return new S3Client({
    region: "auto",
    endpoint: `https://${id}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: { accessKeyId: ak, secretAccessKey: sk },
    maxAttempts: 4,
  });
}

async function headObj(s3, key) {
  try {
    const r = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return { size: Number(r.ContentLength || 0), lastModified: r.LastModified?.toISOString() || "" };
  } catch { return null; }
}

async function downloadR2(s3, key, destPath, expectedSize) {
  if (fs.existsSync(destPath) && fs.statSync(destPath).size === expectedSize) return destPath;
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = destPath + ".part";
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      const out = fs.createWriteStream(tmp);
      await new Promise((resolve, reject) => {
        r.Body.on("data", (c) => out.write(c));
        r.Body.on("end", () => out.end(resolve));
        r.Body.on("error", reject);
        out.on("error", reject);
      });
      fs.renameSync(tmp, destPath);
      return destPath;
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((res) => setTimeout(res, 1000 * attempt));
    }
  }
}

class FdSource {
  constructor(p) { this.p = p; this.fd = fs.openSync(p, "r"); }
  getKey() { return this.p; }
  async getBytes(offset, length) {
    const b = Buffer.allocUnsafe(length);
    const { bytesRead } = await new Promise((res, rej) =>
      fs.read(this.fd, b, 0, length, offset, (err, bytesRead) => (err ? rej(err) : res({ bytesRead })))
    );
    return { data: b.buffer.slice(b.byteOffset, b.byteOffset + bytesRead) };
  }
  close() { fs.closeSync(this.fd); }
}

async function listAllZ15(pm, header) {
  const entries = [];
  async function walk(off, len) {
    const dir = await pm.cache.getDirectory(pm.source, off, len, header);
    for (const e of dir) {
      if (e.runLength === 0) {
        await walk(header.leafDirectoryOffset + e.offset, e.length);
      } else {
        for (let i = 0; i < e.runLength; i++) {
          const [z, x, y] = tileIdToZxy(e.tileId + i);
          if (z === 15) entries.push({ x, y, length: e.length });
        }
      }
    }
  }
  await walk(header.rootDirectoryOffset, header.rootDirectoryLength);
  return entries;
}

const xToLon = (x, n) => (x / n) * 360 - 180;
const yToLat = (y, n) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;

function sobelEdges(gray, w, h) {
  const out = new Float32Array((w - 2) * (h - 2));
  let idx = 0, sum = 0;
  for (let y = 1; y < h - 1; y++) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const gx = -gray[r0 + x - 1] + gray[r0 + x + 1] - 2 * gray[r1 + x - 1] + 2 * gray[r1 + x + 1] - gray[r2 + x - 1] + gray[r2 + x + 1];
      const gy = -gray[r0 + x - 1] - 2 * gray[r0 + x] - gray[r0 + x + 1] + gray[r2 + x - 1] + 2 * gray[r2 + x] + gray[r2 + x + 1];
      const mag = Math.hypot(gx, gy);
      out[idx++] = mag;
      sum += mag;
    }
  }
  return { edges: out, mean: sum / out.length };
}

function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma, db = b[i] - mb;
    sab += da * db; saa += da * da; sbb += db * db;
  }
  const d = Math.sqrt(saa * sbb);
  return d < 1e-9 ? 0 : sab / d;
}

function computeEdgeMetrics(eA, meanA, eB, meanB) {
  const n = eA.length;
  let varA = 0, varB = 0, cov = 0;
  const thrA = Math.max(40, meanA * 1.4), thrB = Math.max(40, meanB * 1.4);
  let inter = 0, cntA = 0, cntB = 0;
  for (let i = 0; i < n; i++) {
    const da = eA[i] - meanA, db = eB[i] - meanB;
    varA += da * da; varB += db * db; cov += da * db;
    const bA = eA[i] >= thrA, bB = eB[i] >= thrB;
    if (bA) cntA++;
    if (bB) cntB++;
    if (bA && bB) inter++;
  }
  varA /= n; varB /= n; cov /= n;
  const edgeCorr = varA > 1e-9 && varB > 1e-9 ? cov / Math.sqrt(varA * varB) : 0;
  const edgeSSIM = ((2 * meanA * meanB + 100) * (2 * cov + 900)) / ((meanA * meanA + meanB * meanB + 100) * (varA + varB + 900));
  const edgeF1 = cntA + cntB > 0 ? (2 * inter) / (cntA + cntB) : 0;
  return { edgeCorr, edgeSSIM, edgeF1 };
}

function pctStats(vals) {
  if (!vals.length) return { n: 0, min: null, p05: null, p10: null, median: null, mean: null, p95: null, max: null };
  const s = Float64Array.from(vals).sort();
  const p = (q) => +s[Math.min(s.length - 1, Math.floor(s.length * q))].toFixed(4);
  let sum = 0;
  for (let i = 0; i < s.length; i++) sum += s[i];
  return { n: s.length, min: p(0), p05: p(0.05), p10: p(0.10), median: p(0.50), mean: +(sum / s.length).toFixed(4), p95: p(0.95), max: p(1) };
}

const args = parseArgs(process.argv.slice(2));
const s3 = makeS3();
const wbKey = `data/${args.city}-2d/${args.city}-whitebox-topdown.pmtiles`;
const satKey = `data/${args.city}-2d/${args.city}-satellite.pmtiles`;
const [wbHead, satHead] = await Promise.all([headObj(s3, wbKey), headObj(s3, satKey)]);
if (!wbHead || !satHead) {
  console.log(`SKIP ${args.city}: wb=${!!wbHead} sat=${!!satHead}`);
  process.exit(0);
}

const workDir = path.resolve(args.workDir);
fs.mkdirSync(workDir, { recursive: true });
const t0 = Date.now();
const [wbPath, satPath] = await Promise.all([
  downloadR2(s3, wbKey, path.join(workDir, `${args.city}-whitebox-topdown.pmtiles`), wbHead.size),
  downloadR2(s3, satKey, path.join(workDir, `${args.city}-satellite.pmtiles`), satHead.size),
]);
console.log(`[${args.city}] downloaded wb=${(wbHead.size / 1e6).toFixed(1)}MB sat=${(satHead.size / 1e6).toFixed(1)}MB in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

const wbSrc = new FdSource(wbPath);
const satSrc = new FdSource(satPath);
const wbPm = new PMTiles(wbSrc);
const satPm = new PMTiles(satSrc);
const wbHdr = await wbPm.getHeader();
const satHdr = await satPm.getHeader();
const satZ = Math.min(14, satHdr.maxZoom);
const allZ15 = await listAllZ15(wbPm, wbHdr);
console.log(`[${args.city}] auditing 100% of z15 tiles: ${allZ15.length} (satellite maxZoom=${satHdr.maxZoom}, using z${satZ})`);

// Group z15 tiles by parent z14 tile so each z14 satellite tile is decoded once
const parents = new Map();
for (const e of allZ15) {
  const pk = `${e.x >> 1}_${e.y >> 1}`;
  if (!parents.has(pk)) parents.set(pk, { x14: e.x >> 1, y14: e.y >> 1, children: [] });
  parents.get(pk).children.push(e);
}
const parentList = [...parents.values()];

const edgeCorrs = [], edgeSSIMs = [], edgeF1s = [], lumaCorrs = [];
const urbanEdgeCorrs = [], urbanEdgeSSIMs = [];
let missingSatParent = 0, blackHoleTiles = 0, totalBlackHolePx = 0, giantSlabTiles = 0, waterMismatchTiles = 0, urbanLowEdgeCorr = 0;
const worstUrban = [], worstBlack = [], worstSlabs = [];
const n15 = 1 << 15;

const pushTop = (arr, item, cmp, maxLen) => {
  arr.push(item);
  if (arr.length > maxLen * 2) { arr.sort(cmp); arr.length = maxLen; }
};

let pIdx = 0, doneZ15 = 0;
async function worker() {
  while (pIdx < parentList.length) {
    const p = parentList[pIdx++];
    const dz = Math.max(0, 14 - satZ);
    const satR = await satPm.getZxy(satZ, p.x14 >> dz, p.y14 >> dz);
    if (!satR || !satR.data || !satR.data.byteLength) { missingSatParent += p.children.length; continue; }
    let satRgb256;
    if (dz === 0) {
      satRgb256 = await sharp(Buffer.from(satR.data)).removeAlpha().resize(256, 256, { fit: "fill" }).raw().toBuffer();
    } else {
      const base256 = await sharp(Buffer.from(satR.data)).removeAlpha().resize(256, 256, { fit: "fill" }).raw().toBuffer();
      const sub = 256 >> dz;
      const ox = (p.x14 & ((1 << dz) - 1)) * sub;
      const oy = (p.y14 & ((1 << dz) - 1)) * sub;
      satRgb256 = await sharp(base256, { raw: { width: 256, height: 256, channels: 3 } })
        .extract({ left: ox, top: oy, width: sub, height: sub })
        .resize(256, 256, { kernel: "cubic" })
        .raw()
        .toBuffer();
    }

    for (const c of p.children) {
      const wbR = await wbPm.getZxy(15, c.x, c.y);
      if (!wbR || !wbR.data || !wbR.data.byteLength) continue;
      const wbRgb = await sharp(Buffer.from(wbR.data)).removeAlpha().resize(128, 128, { fit: "fill" }).raw().toBuffer();

      const qx = (c.x & 1) * 128, qy = (c.y & 1) * 128;
      const wbGray = new Uint8Array(16384), satGray = new Uint8Array(16384);
      let blkPx = 0, waterMismatch = 0;
      const isSlate = new Uint8Array(16384);

      for (let y = 0; y < 128; y++) {
        for (let x = 0; x < 128; x++) {
          const i = y * 128 + x, wo = i * 3;
          const so = ((qy + y) * 256 + (qx + x)) * 3;
          const wr = wbRgb[wo], wg = wbRgb[wo + 1], wb = wbRgb[wo + 2];
          const sr = satRgb256[so], sg = satRgb256[so + 1], sb = satRgb256[so + 2];
          const wl = Math.round(0.299 * wr + 0.587 * wg + 0.114 * wb);
          const sl = Math.round(0.299 * sr + 0.587 * sg + 0.114 * sb);
          wbGray[i] = wl; satGray[i] = sl;
          if (wr <= 15 && wg <= 15 && wb <= 15) blkPx++;
          const wbW = wb > wr + 22 && wb > wg + 8 && wb > 110;
          const satW = sl < 62 && sb >= sr - 4;
          if (wbW !== satW) waterMismatch++;
          if (wr >= 72 && wr <= 122 && wg >= 75 && wg <= 124 && wb >= 78 && wb <= 130 && (Math.max(wr, wg, wb) - Math.min(wr, wg, wb) <= 20)) {
            isSlate[i] = 1;
          }
        }
      }

      const eWb = sobelEdges(wbGray, 128, 128);
      const eSat = sobelEdges(satGray, 128, 128);
      const { edgeCorr, edgeSSIM, edgeF1 } = computeEdgeMetrics(eWb.edges, eWb.mean, eSat.edges, eSat.mean);
      const lumaCorr = pearson(wbGray, satGray);

      // Flat slate slab fraction (slate pixels with low local Sobel gradient)
      let flatSlate = 0;
      for (let y = 1; y < 127; y++) {
        for (let x = 1; x < 127; x++) {
          if (isSlate[y * 128 + x] && eWb.edges[(y - 1) * 126 + (x - 1)] < 24) flatSlate++;
        }
      }
      const slateFlatPct = (flatSlate / 15876) * 100;
      const waterMisPct = (waterMismatch / 16384) * 100;

      edgeCorrs.push(edgeCorr); edgeSSIMs.push(edgeSSIM); edgeF1s.push(edgeF1); lumaCorrs.push(lumaCorr);
      totalBlackHolePx += blkPx;
      if (blkPx >= 15) blackHoleTiles++;
      if (waterMisPct >= 15) waterMismatchTiles++;

      const isUrban = eWb.mean >= 60 && eSat.mean >= 60;
      if (isUrban) {
        urbanEdgeCorrs.push(edgeCorr);
        urbanEdgeSSIMs.push(edgeSSIM);
        if (edgeCorr < 0.15) urbanLowEdgeCorr++;
      }
      const isSlab = slateFlatPct >= 22 && eSat.mean >= 60 && edgeCorr < 0.10;
      if (isSlab) giantSlabTiles++;

      const mkRec = () => ({
        tile: `15/${c.x}/${c.y}`,
        lat: +yToLat(c.y + 0.5, n15).toFixed(5),
        lon: +xToLon(c.x + 0.5, n15).toFixed(5),
        edgeCorr: +edgeCorr.toFixed(4),
        edgeSSIM: +edgeSSIM.toFixed(4),
        wbEdge: +eWb.mean.toFixed(1),
        satEdge: +eSat.mean.toFixed(1),
        blkPx,
        slateFlatPct: +slateFlatPct.toFixed(1),
      });
      if (isUrban && edgeCorr < 0.12) pushTop(worstUrban, mkRec(), (a, b) => a.edgeCorr - b.edgeCorr, 15);
      if (blkPx >= 15) pushTop(worstBlack, mkRec(), (a, b) => b.blkPx - a.blkPx, 10);
      if (isSlab) pushTop(worstSlabs, mkRec(), (a, b) => b.slateFlatPct - a.slateFlatPct, 10);

      doneZ15++;
      if (doneZ15 % 4000 === 0) console.log(`[${args.city}] ${doneZ15}/${allZ15.length} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    }
  }
}
await Promise.all(Array.from({ length: args.concurrency }, worker));
wbSrc.close();
satSrc.close();

worstUrban.sort((a, b) => a.edgeCorr - b.edgeCorr); worstUrban.length = Math.min(15, worstUrban.length);
worstBlack.sort((a, b) => b.blkPx - a.blkPx); worstBlack.length = Math.min(10, worstBlack.length);
worstSlabs.sort((a, b) => b.slateFlatPct - a.slateFlatPct); worstSlabs.length = Math.min(10, worstSlabs.length);

const report = {
  city: args.city,
  variant: "whitebox-topdown",
  tag: args.tag,
  auditedAt: new Date().toISOString(),
  wbSizeMB: +(wbHead.size / 1048576).toFixed(2),
  wbLastModified: wbHead.lastModified,
  satSizeMB: +(satHead.size / 1048576).toFixed(2),
  satMaxZoom: satHdr.maxZoom,
  satCompareZoom: satZ,
  totalZ15Tiles: allZ15.length,
  comparedZ15Tiles: edgeCorrs.length,
  missingSatParentTiles: missingSatParent,
  coveragePct: +((edgeCorrs.length / Math.max(1, allZ15.length)) * 100).toFixed(2),
  edgeCorr: pctStats(edgeCorrs),
  edgeSSIM: pctStats(edgeSSIMs),
  edgeF1: pctStats(edgeF1s),
  lumaCorr: pctStats(lumaCorrs),
  urban: {
    count: urbanEdgeCorrs.length,
    lowEdgeCorrCount: urbanLowEdgeCorr,
    lowEdgeCorrPct: +((urbanLowEdgeCorr / Math.max(1, urbanEdgeCorrs.length)) * 100).toFixed(1),
    edgeCorr: pctStats(urbanEdgeCorrs),
    edgeSSIM: pctStats(urbanEdgeSSIMs),
  },
  defects: {
    blackHoleTiles,
    blackHoleTilePct: +((blackHoleTiles / Math.max(1, edgeCorrs.length)) * 100).toFixed(2),
    totalBlackHolePx,
    giantSlabTiles,
    giantSlabTilePct: +((giantSlabTiles / Math.max(1, edgeCorrs.length)) * 100).toFixed(2),
    waterMismatchTiles,
  },
  topWorstUrban: worstUrban,
  topWorstBlackHoles: worstBlack,
  topWorstSlabs: worstSlabs,
};

if (args.baselineTag) {
  try {
    const bKey = `qa/whitebox-audit/${args.baselineTag}/${args.city}-whitebox-topdown.json`;
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: bKey }));
    const base = JSON.parse(await r.Body.transformToString());
    report.baselineTag = args.baselineTag;
    report.delta = {
      meanEdgeCorr: +(report.edgeCorr.mean - (base.edgeCorr?.mean ?? 0)).toFixed(4),
      meanEdgeSSIM: +(report.edgeSSIM.mean - (base.edgeSSIM?.mean ?? 0)).toFixed(4),
      urbanMeanEdgeCorr: +((report.urban.edgeCorr.mean ?? 0) - (base.urban?.edgeCorr?.mean ?? 0)).toFixed(4),
      blackHoleTiles: report.defects.blackHoleTiles - (base.defects?.blackHoleTiles ?? 0),
      totalBlackHolePx: report.defects.totalBlackHolePx - (base.defects?.totalBlackHolePx ?? 0),
      giantSlabTiles: report.defects.giantSlabTiles - (base.defects?.giantSlabTiles ?? 0),
    };
  } catch (e) {
    report.baselineError = `Could not load baseline ${args.baselineTag}: ${e.message}`;
  }
}

const outFile = path.join(workDir, `${args.city}-whitebox-topdown.json`);
fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
if (args.upload) {
  const r2OutKey = `qa/whitebox-audit/${args.tag}/${args.city}-whitebox-topdown.json`;
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET, Key: r2OutKey, Body: JSON.stringify(report, null, 2), ContentType: "application/json",
  }));
  console.log(`[${args.city}] uploaded s3://${BUCKET}/${r2OutKey}`);
}
console.log(
  `DONE ${args.city}: tiles=${report.comparedZ15Tiles}/${report.totalZ15Tiles} | ` +
  `Mean edgeCorr=${report.edgeCorr.mean} (urban=${report.urban.edgeCorr.mean}) | ` +
  `Mean edgeSSIM=${report.edgeSSIM.mean} | blackHoles=${blackHoleTiles} (${totalBlackHolePx}px) | giantSlabs=${giantSlabTiles}`
);
