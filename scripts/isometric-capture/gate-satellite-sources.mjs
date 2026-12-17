#!/usr/bin/env node
// scripts/isometric-capture/gate-satellite-sources.mjs
//
// Gate: does this city have the R2 sources the water+forest satellite patcher
// needs? The patcher (scripts/build_satellite_patched_v6_r2.mjs) reads two
// objects from R2 and writes three. If either source is missing it cannot run,
// and it skips such cities silently -- so the gate makes the decision visible
// instead of inferred from an absent artifact.
//
// Required sources (HEAD on each):
//   data/<slug>-2d/<slug>-satellite.pmtiles   raw satellite archive
//   data/<slug>-2d/<slug>.pmtiles              OSM vector archive
//
// Informational (reported, never gate the run):
//   data/<slug>-2d/<slug>-satellite-patched-v6.pmtiles  already patched?
//   data/<slug>-2d/<slug>-watermask-v2.pmtiles          water mask present?
//
// Usage:
//   node gate-satellite-sources.mjs --city newyork --out satellite-gate.json
//
// Env (same names the patcher uses):
//   CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
//   R2_BUCKET   default: globe
//
// Exit codes:
//   0  both required sources present -> the patcher may run
//   3  a required source is missing   -> the patcher must not run
//   2  configuration or credential error (nothing was checked)
import fs from "node:fs";
import path from "node:path";
import { S3Client, HeadObjectCommand } from "@aws-sdk/client-s3";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const CITY = (arg("city", "") || "").trim().toLowerCase();
const BUCKET = (process.env.R2_BUCKET || "globe").trim();
const OUT = path.resolve(arg("out", "satellite-gate.json"));

if (!CITY) {
  console.error("--city is required");
  process.exit(2);
}

const accountId = (process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID || "").trim();
const accessKeyId = (process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID || "").trim();
const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY || "").trim();
if (!accountId || !accessKeyId || !secretAccessKey) {
  console.error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY - nothing was checked.");
  process.exit(2);
}

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
});

async function head(key) {
  try {
    const res = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return { key, exists: true, bytes: Number(res.ContentLength || 0), lastModified: res.LastModified ? new Date(res.LastModified).toISOString() : null };
  } catch (err) {
    const code = err && (err.name || err.Code || err.$metadata?.httpStatusCode);
    if (code === 404 || code === "NotFound" || code === "NoSuchKey") return { key, exists: false, bytes: 0, reason: "not found" };
    return { key, exists: false, bytes: 0, reason: "head failed: " + String(code || err?.message || err) };
  }
}

const required = [
  `data/${CITY}-2d/${CITY}-satellite.pmtiles`,
  `data/${CITY}-2d/${CITY}.pmtiles`,
];
const informational = [
  `data/${CITY}-2d/${CITY}-satellite-patched-v6.pmtiles`,
  `data/${CITY}-2d/${CITY}-watermask-v2.pmtiles`,
];

const reqResults = await Promise.all(required.map(head));
const infoResults = await Promise.all(informational.map(head));
const missing = reqResults.filter((r) => !r.exists);
const ok = missing.length === 0;

const alreadyPatched = infoResults[0] && infoResults[0].exists === true;

const doc = {
  gate: "satellite-sources",
  version: 1,
  checkedAt: new Date().toISOString(),
  city: CITY,
  bucket: BUCKET,
  ok,
  patcherMayRun: ok,
  alreadyPatched,
  waterMaskPresent: infoResults[1] ? infoResults[1].exists === true : false,
  required: reqResults,
  informational: infoResults,
  missing,
  reason: ok
    ? "both required sources present"
    : "missing required source(s): " + missing.map((m) => m.key).join(", "),
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(doc, null, 1));

for (const r of [...reqResults, ...infoResults]) {
  console.log(`  [${r.exists ? "ok " : "MISS"}] ${r.key}${r.exists ? `  (${(r.bytes / 1048576).toFixed(1)} MB)` : ""}${r.reason ? "  " + r.reason : ""}`);
}
console.log(`[gate] ${CITY}: ${ok ? "PASS" : "FAIL"} - ${doc.reason}`);
console.log(`[gate] artifact ${OUT}`);

process.exit(ok ? 0 : 3);
