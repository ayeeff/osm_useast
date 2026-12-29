#!/usr/bin/env node
// scripts/check-style-sync.mjs
// Fast HeadObject-only drift checker comparing data/<slug>-2d/<slug>-whitebox-topdown.pmtiles
// against all 5 linked style PMTiles without downloading any archive bytes.
//
// Usage:
//   node scripts/check-style-sync.mjs --cities newyork,melbourne,london
//   node scripts/check-style-sync.mjs --styles isometric,sinosphere --json
import fs from "node:fs";
import path from "node:path";
import { S3Client, HeadObjectCommand } from "@aws-sdk/client-s3";
import { ALL_STYLES, classifyStyleSync } from "./lib/style_versions.mjs";

const BUCKET = process.env.R2_BUCKET || "globe";

function loadEnvIfPresent() {
  for (const p of [".env", "D:/github/geo/site/.env"]) {
    if (!fs.existsSync(p)) continue;
    for (const l of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
      const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "");
    }
    break;
  }
}

function parseArgs(argv) {
  const a = { cities: [], styles: ALL_STYLES, json: false, concurrency: 12 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === "--cities") { a.cities = v.split(",").map(s => s.trim().toLowerCase()).filter(Boolean); i++; }
    else if (k === "--styles") { a.styles = v.split(",").map(s => s.trim().toLowerCase()).filter(s => ALL_STYLES.includes(s)); i++; }
    else if (k === "--concurrency") { a.concurrency = Math.max(1, Number(v) || 12); i++; }
    else if (k === "--json") a.json = true;
  }
  if (!a.cities.length) {
    const p = path.resolve("scripts/proxyinput-cities.json");
    if (fs.existsSync(p)) a.cities = JSON.parse(fs.readFileSync(p, "utf8")).map(c => c.city);
  }
  return a;
}

function makeS3() {
  loadEnvIfPresent();
  const g = (...ks) => { for (const k of ks) if (process.env[k]) return process.env[k].trim(); return ""; };
  const id = g("CF_ACCOUNT_ID", "CLOUDFLARE_ACCOUNT_ID", "R2_DATALAKE_ACCOUNT_ID");
  const ak = g("R2_ACCESS_KEY_ID", "R2_DATALAKE_ACCESS_KEY_ID");
  const sk = g("R2_SECRET_ACCESS_KEY", "R2_DATALAKE_SECRET_ACCESS_KEY");
  if (!id || !ak || !sk) throw new Error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  return new S3Client({ region: "auto", endpoint: `https://${id}.r2.cloudflarestorage.com`, forcePathStyle: true, credentials: { accessKeyId: ak, secretAccessKey: sk } });
}

async function headOrNull(s3, key) {
  try { return await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key })); } catch { return null; }
}

const A = parseArgs(process.argv.slice(2));
const s3 = makeS3();
const results = [];
let idx = 0;

await Promise.all(Array.from({ length: Math.min(A.concurrency, Math.max(1, A.cities.length)) }, async () => {
  while (idx < A.cities.length) {
    const city = A.cities[idx++];
    const wbHead = await headOrNull(s3, `data/${city}-2d/${city}-whitebox-topdown.pmtiles`);
    const styleHeads = await Promise.all(A.styles.map(s => headOrNull(s3, `data/${city}-2d/${city}-${s}.pmtiles`)));
    const row = { city, whitebox: wbHead ? { sizeMB: +(Number(wbHead.ContentLength || 0) / 1e6).toFixed(1), modified: wbHead.LastModified?.toISOString() } : null, styles: {} };
    A.styles.forEach((s, i) => { row.styles[s] = classifyStyleSync(wbHead, styleHeads[i], s); });
    results.push(row);
  }
}));

results.sort((a, b) => a.city.localeCompare(b.city));
const summary = { IN_SYNC: 0, NEEDS_UPDATE: 0, NEEDS_BUILD: 0, NO_WHITEBOX: 0 };
for (const r of results) for (const s of A.styles) summary[r.styles[s].state]++;

if (A.json) {
  console.log(JSON.stringify({ summary, results }, null, 2));
} else {
  const hdr = ["city".padEnd(16), ...A.styles.map(s => s.padEnd(14))].join(" ");
  console.log(hdr);
  console.log("-".repeat(hdr.length));
  for (const r of results) {
    console.log([r.city.padEnd(16), ...A.styles.map(s => r.styles[s].state.padEnd(14))].join(" "));
  }
  console.log("\nSummary:", summary);
}
