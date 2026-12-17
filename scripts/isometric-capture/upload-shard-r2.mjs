#!/usr/bin/env node
// Upload a captured shard directory directly to Cloudflare R2 and optionally
// notify the Cloudflare Merge Worker webhook.
//
//   node scripts/isometric-capture/upload-shard-r2.mjs \
//     --city newyork --run-id 49960476893 --shard 0 --shards 20 --in out
import fs from "node:fs";
import path from "node:path";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const CITY = (arg("city", "") || "").trim().toLowerCase();
const RUN_ID = (arg("run-id", process.env.GITHUB_RUN_ID || "local") || "local").trim();
const SHARD = parseInt(arg("shard", process.env.SHARD ?? "0"), 10);
const SHARDS = parseInt(arg("shards", process.env.SHARD_COUNT ?? "1"), 10);
const IN_DIR = path.resolve(arg("in", "out"));
const BUCKET = (process.env.R2_BUCKET || "globe").trim();
const CONCURRENCY = Math.max(1, parseInt(arg("concurrency", "16"), 10));

if (!CITY) {
  console.error("--city is required");
  process.exit(2);
}

const accountId = (process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
const accessKeyId = (process.env.R2_ACCESS_KEY_ID || "").trim();
const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || "").trim();
if (!accountId || !accessKeyId || !secretAccessKey) {
  console.error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
  process.exit(2);
}

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
  forcePathStyle: true,
  credentials: { accessKeyId, secretAccessKey },
});

function walkFiles(dir, base = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, base));
    else if (ent.isFile()) out.push({ full, rel: path.relative(base, full).replace(/\\/g, "/") });
  }
  return out;
}

const prefix = `tmp/base-tiles/${CITY}/${RUN_ID}/shard-${SHARD}`;
const files = walkFiles(IN_DIR);
if (!files.length) {
  console.error("No files found in " + IN_DIR);
  process.exit(1);
}

let idx = 0;
let uploaded = 0;
async function worker() {
  while (idx < files.length) {
    const item = files[idx++];
    const key = `${prefix}/${item.rel}`;
    const ext = path.extname(item.rel).toLowerCase();
    const contentType = ext === ".png" ? "image/png" : ext === ".json" ? "application/json" : "application/octet-stream";
    await s3.send(new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: fs.readFileSync(item.full),
      ContentType: contentType,
    }));
    uploaded++;
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()));
console.log(`Uploaded ${uploaded} files to r2://${BUCKET}/${prefix}/`);

const webhookUrl = (process.env.MERGE_WEBHOOK_URL || "").trim();
if (webhookUrl) {
  const auditPath = path.join(IN_DIR, `shard-${SHARD}-audit.json`);
  const audit = fs.existsSync(auditPath) ? JSON.parse(fs.readFileSync(auditPath, "utf8")) : {};
  const headers = { "content-type": "application/json" };
  const token = (process.env.MERGE_WEBHOOK_TOKEN || "").trim();
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(webhookUrl.replace(/\/+$/, "") + "/shard-done", {
    method: "POST",
    headers,
    body: JSON.stringify({
      city: CITY,
      runId: RUN_ID,
      shard: SHARD,
      shardCount: SHARDS,
      prefix,
      audited: audit.audited ?? 0,
      blanks: (audit.blanks || []).length,
    }),
  });
  console.log(`Webhook response: ${res.status} ${await res.text()}`);
}
