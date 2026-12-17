import http from "node:http";
import { S3Client, ListObjectsV2Command, GetObjectCommand, CopyObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

const BUCKET = (process.env.R2_BUCKET || "globe").trim();
const accountId = (process.env.CF_ACCOUNT_ID || "").trim();
const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
  forcePathStyle: true,
  credentials: {
    accessKeyId: (process.env.R2_ACCESS_KEY_ID || "").trim(),
    secretAccessKey: (process.env.R2_SECRET_ACCESS_KEY || "").trim(),
  },
});

async function listAll(prefix) {
  const keys = [];
  let token;
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix, ContinuationToken: token }));
    for (const o of res.Contents || []) keys.push(o.Key);
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

async function mergeRun({ city, runId }) {
  if (!city || !runId) throw new Error("city and runId are required");
  const srcPrefix = `tmp/base-tiles/${city}/${runId}/`;
  const dstPrefix = `data/base-tiles/${city}/`;
  const keys = await listAll(srcPrefix);
  const pngs = keys.filter((k) => k.endsWith(".png"));
  const audits = keys.filter((k) => k.endsWith("-audit.json"));

  let blanks = 0;
  for (const ak of audits) {
    const obj = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: ak }));
    const data = JSON.parse(await obj.Body.transformToString());
    blanks += (data.blanks || []).length;
  }

  let copied = 0;
  let idx = 0;
  const copyWorker = async () => {
    while (idx < pngs.length) {
      const k = pngs[idx++];
      const rel = k.slice(srcPrefix.length).replace(/^shard-\d+\//, "");
      await s3.send(new CopyObjectCommand({
        Bucket: BUCKET,
        CopySource: `${BUCKET}/${k}`,
        Key: `${dstPrefix}${rel}`,
      }));
      copied++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, Math.max(1, pngs.length)) }, () => copyWorker()));

  const summary = { city, runId, tiles: copied, audits: audits.length, blanks, mergedAt: new Date().toISOString() };
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: `${dstPrefix}merge-summary.json`,
    Body: JSON.stringify(summary, null, 2),
    ContentType: "application/json",
  }));
  return summary;
}

http.createServer(async (req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "POST" && req.url === "/merge") {
    let raw = "";
    for await (const c of req) raw += c;
    try {
      const summary = await mergeRun(JSON.parse(raw));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(summary));
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
}).listen(8080, () => console.log("MergeContainer listening on :8080"));
