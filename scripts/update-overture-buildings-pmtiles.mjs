#!/usr/bin/env node
// scripts/update-overture-buildings-pmtiles.mjs
// Extracts per-city Overture Global Buildings PMTiles (OSM + Microsoft + Google Open Buildings)
// from the latest monthly Overture Maps S3 release into R2 globe: data/<slug>-2d/buildings.pmtiles.
// Enforces mandatory server-side pre-patch backup before overwriting existing R2 archives.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { S3Client, HeadObjectCommand, CopyObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

const OVERTURE_BUCKET_URL = 'https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com';
const STAC_CATALOG_URL = 'https://stac.overturemaps.org/catalog.json';

function parseArgs(argv) {
  const out = { slugs: [], release: '', force: false, dryRun: false, maxZoom: 14, pmtilesBin: 'pmtiles' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slugs' && argv[i + 1]) out.slugs = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === '--release' && argv[i + 1]) out.release = argv[++i].trim();
    else if (a === '--maxzoom' && argv[i + 1]) out.maxZoom = Number(argv[++i]) || 14;
    else if (a === '--pmtiles-bin' && argv[i + 1]) out.pmtilesBin = argv[++i];
    else if (a === '--force') out.force = true;
    else if (a === '--dry-run') out.dryRun = true;
  }
  return out;
}

async function discoverLatestRelease(override) {
  if (override) {
    const url = `${OVERTURE_BUCKET_URL}/tiles/${override}/buildings.pmtiles`;
    const r = await fetch(url, { method: 'HEAD' });
    if (!r.ok) throw new Error(`Overture release ${override} buildings.pmtiles returned HTTP ${r.status}`);
    return { release: override, url };
  }

  // 1. Primary: list tiles/ prefixes directly from Overture S3 bucket (guarantees tiles exist)
  try {
    const resp = await fetch(`${OVERTURE_BUCKET_URL}/?list-type=2&prefix=tiles/&delimiter=/`);
    if (resp.ok) {
      const xml = await resp.text();
      const releases = [...xml.matchAll(/<Prefix>tiles\/(\d{4}-\d{2}-\d{2}\.\d+)\/<\/Prefix>/g)]
        .map((m) => m[1])
        .sort()
        .reverse();
      for (const rel of releases) {
        const url = `${OVERTURE_BUCKET_URL}/tiles/${rel}/buildings.pmtiles`;
        const h = await fetch(url, { method: 'HEAD' });
        if (h.ok) return { release: rel, url };
      }
    }
  } catch (e) {
    console.warn('S3 prefix discovery failed, trying STAC catalog:', e.message);
  }

  // 2. Fallback: Overture STAC catalog latest field
  const stac = await fetch(STAC_CATALOG_URL).then((r) => r.json());
  if (!stac?.latest) throw new Error('Could not determine latest Overture release from S3 or STAC');
  const url = `${OVERTURE_BUCKET_URL}/tiles/${stac.latest}/buildings.pmtiles`;
  const h = await fetch(url, { method: 'HEAD' });
  if (!h.ok) throw new Error(`STAC latest ${stac.latest} buildings.pmtiles returned HTTP ${h.status}`);
  return { release: stac.latest, url };
}

function normBbox(b) {
  if (Array.isArray(b) && b.length === 4) return b.map(Number);
  if (typeof b === 'string') {
    const parts = b.split(',').map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite)) return parts;
  }
  return null;
}

function loadCityBboxes() {
  const map = new Map();
  const nbPath = path.resolve(process.cwd(), 'cities-neighborhoods.json');
  if (fs.existsSync(nbPath)) {
    const data = JSON.parse(fs.readFileSync(nbPath, 'utf8'));
    for (const c of data.cities || []) {
      const bbox = normBbox(c?.bbox);
      if (c?.slug && bbox) {
        map.set(c.slug.toLowerCase(), bbox);
      }
    }
  }
  const pxPath = path.resolve(process.cwd(), 'scripts/proxyinput-cities.json');
  if (fs.existsSync(pxPath)) {
    const arr = JSON.parse(fs.readFileSync(pxPath, 'utf8'));
    for (const c of arr || []) {
      const slug = (c?.city || c?.slug || '').toLowerCase();
      const bbox = normBbox(c?.bbox);
      if (slug && bbox && !map.has(slug)) {
        map.set(slug, bbox);
      }
    }
  }
  return map;
}

function makeS3Client() {
  const accountId = process.env.CF_ACCOUNT_ID || process.env.R2_DATALAKE_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID;
  const endpoint = process.env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const accessKeyId = process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('Missing R2 credentials (CF_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)');
  }
  return new S3Client({ region: 'auto', endpoint, credentials: { accessKeyId, secretAccessKey } });
}

async function headR2(s3, bucket, key) {
  try {
    return await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  } catch (e) {
    if (e?.$metadata?.httpStatusCode === 404) return null;
    throw e;
  }
}

async function backupBeforeOverwrite(s3, bucket, key, slug) {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backupKey = `backups/pmtiles/${ymd}/${slug}-buildings.pmtiles`;
  const already = await headR2(s3, bucket, backupKey);
  if (already) return backupKey;
  await s3.send(new CopyObjectCommand({
    Bucket: bucket,
    CopySource: `${bucket}/${key}`,
    Key: backupKey,
  }));
  return backupKey;
}

function verifyPmtilesMagic(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size < 4096) throw new Error(`Extracted PMTiles too small (${stat.size} bytes)`);
  const fd = fs.openSync(filePath, 'r');
  const magic = Buffer.alloc(7);
  fs.readSync(fd, magic, 0, 7, 0);
  fs.closeSync(fd);
  if (magic.toString('ascii') !== 'PMTiles') {
    throw new Error(`Invalid PMTiles magic header: ${magic.toString('hex')}`);
  }
  return stat.size;
}

async function main() {
  const args = parseArgs(process.argv);
  const bucket = process.env.R2_BUCKET || 'globe';
  const bboxes = loadCityBboxes();
  const slugs = args.slugs.length ? args.slugs : [...bboxes.keys()].sort();
  if (!slugs.length) throw new Error('No city slugs found');

  const { release, url } = await discoverLatestRelease(args.release);
  console.log(`[overture] release=${release} url=${url} cities=${slugs.length} bucket=${bucket}`);

  const s3 = args.dryRun ? null : makeS3Client();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overture-bldg-'));
  let updated = 0, skipped = 0, failed = 0;

  try {
    for (const slug of slugs) {
      const bbox = bboxes.get(slug);
      if (!bbox) {
        console.warn(`[skip] ${slug}: no bbox in cities-neighborhoods.json`);
        skipped++;
        continue;
      }

      const key = `data/${slug}-2d/buildings.pmtiles`;
      try {
        const existing = s3 ? await headR2(s3, bucket, key) : null;
        const curRel = existing?.Metadata?.['overture-release'] || '';
        if (!args.force && curRel === release) {
          console.log(`[up-to-date] ${slug}: already at Overture ${release}`);
          skipped++;
          continue;
        }

        const outFile = path.join(tmpDir, `${slug}-buildings.pmtiles`);
        const bboxArg = bbox.join(',');
        console.log(`[extract] ${slug} bbox=${bboxArg} -> ${outFile}`);
        execFileSync(
          args.pmtilesBin,
          ['extract', url, outFile, `--bbox=${bboxArg}`, `--maxzoom=${args.maxZoom}`],
          { stdio: 'inherit', timeout: Number(process.env.OVERTURE_EXTRACT_TIMEOUT_MS) || 600_000 }
        );

        const sizeBytes = verifyPmtilesMagic(outFile);
        const mb = (sizeBytes / 1048576).toFixed(2);

        if (args.dryRun) {
          console.log(`[dry-run] ${slug}: extracted ${mb} MB valid PMTiles v3`);
          fs.unlinkSync(outFile);
          updated++;
          continue;
        }

        if (existing) {
          const bk = await backupBeforeOverwrite(s3, bucket, key, slug);
          console.log(`[backup] ${slug}: ${key} -> ${bk}`);
        }

        const uploader = new Upload({
          client: s3,
          params: {
            Bucket: bucket,
            Key: key,
            Body: fs.createReadStream(outFile),
            ContentType: 'application/vnd.pmtiles',
            CacheControl: 'public, max-age=604800',
            Metadata: {
              'overture-release': release,
              'source': 'overture-global-buildings',
              'updated-at': new Date().toISOString(),
            },
          },
        });
        await uploader.done();
        fs.unlinkSync(outFile);
        console.log(`[uploaded] ${slug}: ${key} (${mb} MB, Overture ${release})`);
        updated++;
      } catch (err) {
        console.error(`[error] ${slug}:`, err.message || err);
        failed++;
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`[done] release=${release} updated=${updated} skipped=${skipped} failed=${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
