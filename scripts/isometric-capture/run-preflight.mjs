#!/usr/bin/env node
// scripts/isometric-capture/run-preflight.mjs
//
// The preflight runner: one command per city that runs the whole zero-cost
// preparation pipeline for the FLUX render stage.
//
//   phase 1  gate      does R2 hold the sources this city needs?
//   phase 2  patch     forest + water tile patch, archive level (R2 -> R2)
//   phase 3  fetch     download the archives the run needs
//   phase 4  plan      the cell set: the archive's OWN z14 tile set
//   phase 5  extract   per-cell 1024^2 satellite JPEGs, raw and patched
//   phase 6  preflight stage-1 gates + the cell-level 2-pass water/forest patch
//   phase 7  sample    a few raw vs patched pairs to look at
//   phase 8  verdict   the patched-sample gate and the cost estimate
//
// It never calls a model and never spends credit. The only money figure it
// prints is the estimate for the stage that comes after it.
//
// The stage-1 cell gates live in the imageschedule repo (scripts/run_preflight.mjs
// and its lib/), so the runner takes them from --preflight-root rather than
// vendoring them. The cell set is the satellite archive's own tile list, not
// its bbox rectangle: the city is a ragged shape inside a square, and a cell
// with no imagery fails the extraction step.
//
// The patched-sample gate is decided HERE, not inside run_preflight.mjs. The
// shared script samples a fixed number of patched water and forest tiles and
// fails the run when it cannot find them; that is right for a whole city but
// wrong for a capped run over cells that hold no water or forest. This runner
// asks the shared gate function for the real counts and compares them with
// what the run's own cell set can produce, so a desert city is not a failure.
//
// Usage:
//   node scripts/isometric-capture/run-preflight.mjs --city newyork
//   node scripts/isometric-capture/run-preflight.mjs --city tokyo --limit 16
//   node scripts/isometric-capture/run-preflight.mjs --city cairo --min-forest-tiles 0
//
// Env (R2): CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
//   (CLOUDFLARE_ACCOUNT_ID, R2_ACCOUNT_ID and the R2_DATALAKE_* aliases also work)
// Env: R2_BUCKET default: globe
//
// Exit codes: 0 ready for the render stage, 1 a cell failed closed,
//             2 inputs missing, 3 a required R2 source is missing,
//             4 the patched-sample gate did not pass.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";
import { PMTiles } from "pmtiles";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v === undefined || v.startsWith("--") ? d : v;
};
const flag = (n) => argv.includes("--" + n);

const CITY = (arg("city", "") || "").trim().toLowerCase();
const STYLE = (arg("style", "isometric") || "isometric").trim().toLowerCase();
const REF = arg("ref", STYLE + "_ref_16x9.jpg");
const WORK = path.resolve(arg("work-dir", "work"));
const LIMIT = Math.max(0, parseInt(arg("limit", "0"), 10) || 0);
const SAMPLE = Math.max(0, parseInt(arg("sample", "12"), 10) || 0);
const MIN_WATER = Math.max(0, parseInt(arg("min-water-tiles", "3"), 10) || 0);
const MIN_FOREST = Math.max(0, parseInt(arg("min-forest-tiles", "3"), 10) || 0);
const PATCH_ARCHIVES = (arg("patch-archives", "true") || "true") !== "false";
const FORCE = flag("force");
const STRICT_REFS = flag("strict-style-refs");
const PREFLIGHT_ROOT = path.resolve(arg("preflight-root", process.env.PREFLIGHT_ROOT || "D:/github/imageschedule"));
const OUT = path.resolve(arg("out", path.join(WORK, "preflight-summary.json")));

if (!CITY) {
  console.error("--city is required");
  process.exit(2);
}

const PM_DIR = path.join(WORK, "pmtiles");
const RAW_DIR = path.join(WORK, "satellite-raw");
const V6_DIR = path.join(WORK, "satellite-patched-v6");
const PATCH_DIR = path.join(WORK, "satellite-patched");
const JOBS_PATH = path.join(WORK, "jobs.json");
const GATE_PATH = path.join(WORK, "satellite-gate.json");
const PREFLIGHT_JSON = path.join(WORK, "preflight.json");

function r2Config() {
  const accountId = (
    process.env.CF_ACCOUNT_ID ||
    process.env.CLOUDFLARE_ACCOUNT_ID ||
    process.env.R2_ACCOUNT_ID ||
    process.env.R2_DATALAKE_ACCOUNT_ID ||
    ""
  ).trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || process.env.R2_DATALAKE_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || process.env.R2_DATALAKE_SECRET_ACCESS_KEY || "").trim();
  const bucket = (process.env.R2_BUCKET || "globe").trim();
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    env: {
      CF_ACCOUNT_ID: accountId,
      CLOUDFLARE_ACCOUNT_ID: accountId,
      R2_ACCOUNT_ID: accountId,
      R2_DATALAKE_ACCOUNT_ID: accountId,
      R2_ACCESS_KEY_ID: accessKeyId,
      R2_DATALAKE_ACCESS_KEY_ID: accessKeyId,
      R2_SECRET_ACCESS_KEY: secretAccessKey,
      R2_DATALAKE_SECRET_ACCESS_KEY: secretAccessKey,
      R2_BUCKET: bucket,
    },
  };
}

const R2 = r2Config();
if (!R2.accountId || !R2.accessKeyId || !R2.secretAccessKey) {
  console.error("Missing CF_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY - nothing was checked.");
  process.exit(2);
}

function say(step, msg) {
  console.log("[preflight:" + step + "] " + msg);
}

function die(step, code, msg) {
  console.error("[preflight:" + step + "] " + msg);
  process.exit(code);
}

// Runs a script and keeps its stdout, so the driver can read what the stage
// reported as well as showing it live.
function runNode(scriptPath, scriptArgs, extraEnv = {}, cwd = REPO_ROOT) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...scriptArgs], {
      cwd,
      env: { ...process.env, ...R2.env, ...extraEnv },
      stdio: ["inherit", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
      process.stdout.write(d);
    });
    child.on("close", (code) => resolve({ status: code === null ? 1 : code, output: out }));
  });
}

// ---------------------------------------------------------------- phase 1: gate
say("gate", "checking R2 sources for " + CITY);
const gateRun = await runNode(path.join(HERE, "gate-satellite-sources.mjs"), ["--city", CITY, "--out", GATE_PATH]);
let gate = null;
try {
  gate = JSON.parse(fs.readFileSync(GATE_PATH, "utf8"));
} catch {
  gate = null;
}
if (gateRun.status !== 0) {
  die("gate", gateRun.status === 3 ? 3 : 2, "R2 source gate did not pass for " + CITY);
}

// -------------------------------------------------------------- phase 2: patch
if (PATCH_ARCHIVES) {
  if (gate.alreadyPatched && !FORCE) {
    say("patch", "archive already patched in R2 - skipped (use --force to rebuild)");
  } else {
    say("patch", "forest + water tile patch at archive level -> R2");
    const args = ["--cities", CITY];
    if (FORCE) args.push("--force");
    const st = await runNode(path.join(REPO_ROOT, "scripts", "build_satellite_patched_v6_r2.mjs"), args);
    if (st.status !== 0) die("patch", st.status, "archive patch failed for " + CITY);
  }
} else {
  say("patch", "skipped (--patch-archives false)");
}

// --------------------------------------------------------------- phase 3: fetch
const s3 = new S3Client({
  region: "auto",
  endpoint: "https://" + R2.accountId + ".r2.cloudflarestorage.com",
  forcePathStyle: true,
  credentials: { accessKeyId: R2.accessKeyId, secretAccessKey: R2.secretAccessKey },
});

async function download(name, required) {
  const key = "data/" + CITY + "-2d/" + name;
  const out = path.join(PM_DIR, name);
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: R2.bucket, Key: key }));
    const body = Buffer.from(await res.Body.transformToByteArray());
    fs.writeFileSync(out, body);
    say("fetch", name + " (" + (body.length / 1048576).toFixed(1) + " MB)");
    return { ok: true, bytes: body.length, file: out };
  } catch (err) {
    const code = err && (err.name || err.Code || err.$metadata?.httpStatusCode);
    if (!required) {
      say("fetch", name + " absent - continuing without it (" + String(code || err?.message || err) + ")");
      return { ok: false, bytes: 0, file: null };
    }
    die("fetch", 3, "required R2 object missing: " + key + " (" + String(code || err?.message || err) + ")");
  }
  return { ok: false, bytes: 0, file: null };
}

fs.mkdirSync(PM_DIR, { recursive: true });
fs.mkdirSync(RAW_DIR, { recursive: true });
fs.mkdirSync(V6_DIR, { recursive: true });
fs.mkdirSync(PATCH_DIR, { recursive: true });

const sat = await download(CITY + "-satellite.pmtiles", true);
const vector = await download(CITY + ".pmtiles", true);
const mask = await download(CITY + "-watermask-v2.pmtiles", true);
const v6 = await download(CITY + "-satellite-patched-v6.pmtiles", false);

// ---------------------------------------------------------------- phase 4: plan
const jobsArgs = ["--city", CITY, "--style", STYLE, "--ref", REF, "--out", JOBS_PATH, "--from-satellite", sat.file];
const planRun = await runNode(path.join(HERE, "build-preflight-jobs.mjs"), jobsArgs);
if (planRun.status !== 0) die("plan", planRun.status, "could not build the jobs file for " + CITY);

let jobs = JSON.parse(fs.readFileSync(JOBS_PATH, "utf8"));
const totalCells = jobs.length;
if (LIMIT > 0 && LIMIT < jobs.length) {
  // Evenly spaced cells, so a capped run still spans the city instead of
  // testing one corner of it.
  const picked = [];
  for (let i = 0; i < LIMIT; i++) picked.push(jobs[Math.floor((i * jobs.length) / LIMIT)]);
  jobs = picked;
  fs.writeFileSync(JOBS_PATH, JSON.stringify(jobs, null, 1));
}
say("plan", totalCells + " cell(s) in the archive" + (jobs.length < totalCells ? ", running " + jobs.length : ""));

// -------------------------------------------------------------- phase 5: extract
class FileSource {
  constructor(filePath) {
    this.filePath = filePath;
    this.fd = fs.openSync(filePath, "r");
  }
  getKey() {
    return this.filePath;
  }
  async getBytes(offset, length) {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(this.fd, buf, 0, length, offset);
    return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + n) };
  }
  close() {
    try {
      fs.closeSync(this.fd);
    } catch {
      /* already closed */
    }
  }
}

async function writeJpeg1024(rawBytes, outPath) {
  const buf = Buffer.from(rawBytes);
  const meta = await sharp(buf).metadata();
  if (meta.width === 1024 && meta.height === 1024 && meta.format === "jpeg") {
    await fs.promises.writeFile(outPath, buf);
    return;
  }
  await sharp(buf)
    .resize(1024, 1024, { fit: "fill", kernel: sharp.kernel.lanczos3 })
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toFile(outPath);
}

function parseTileId(tileId) {
  const m = String(tileId || "").match(/^z?(\d+)\/(\d+)\/(\d+)$/);
  if (!m) throw new Error("Invalid tileId: " + tileId);
  return { z: Number(m[1]), x: Number(m[2]), y: Number(m[3]) };
}

async function extractAll(srcFile, outDir, label) {
  if (!srcFile) return { written: 0, missing: [] };
  const src = new FileSource(srcFile);
  const pm = new PMTiles(src);
  const missing = [];
  let written = 0;
  try {
    for (const job of jobs) {
      const t = parseTileId(job.tileId);
      const satFile = job.satFile || CITY + "-z" + t.z + "-" + t.x + "-" + t.y + "-satellite-ref.jpg";
      const tile = await pm.getZxy(t.z, t.x, t.y).catch(() => null);
      if (!tile || !tile.data) {
        missing.push(job.tileId);
        continue;
      }
      await writeJpeg1024(tile.data, path.join(outDir, satFile));
      written++;
    }
  } finally {
    src.close();
  }
  say("extract", label + " " + written + "/" + jobs.length + " tile(s)");
  return { written, missing };
}

const rawOut = await extractAll(sat.file, RAW_DIR, "raw");
if (rawOut.missing.length) {
  die("extract", 3, rawOut.missing.length + " cell(s) have no imagery in the archive: " + rawOut.missing.slice(0, 5).join(", "));
}
const v6Out = await extractAll(v6.file, V6_DIR, "patched-v6");

// ------------------------------------------------------------ phase 6: preflight
const preflightScript = path.join(PREFLIGHT_ROOT, "scripts", "run_preflight.mjs");
if (!fs.existsSync(preflightScript)) {
  die("preflight", 2, "preflight scripts not found: " + preflightScript + " (set --preflight-root)");
}
say("preflight", "stage-1 gates via " + preflightScript);
const preflightRun = await runNode(preflightScript, [], {
  JOBS_PATH,
  SAT_ROOT: RAW_DIR,
  RAW_SAT_ROOT: RAW_DIR,
  PREFLIGHT_OUT: PREFLIGHT_JSON,
  VECTOR_PM: vector.file || "",
  SATELLITE_WATER_MASK_PM: mask.file || "",
  SAT_PMTILES: sat.file || "",
  // This runner owns the patched-source gate, so the shared script is asked
  // for the CELL gates only. The shared gate samples a fixed number of
  // patched water and forest tiles (its water minimum is floored at 1) and
  // fails the run when it cannot find them: right for a whole city, wrong
  // for a capped run over cells that hold neither. The verdict is computed in
  // phase 8 from the same shared gate function, measured against what this
  // run's own cell set can produce.
  ALLOW_UNPATCHED_SATELLITE: "1",
  // The style-ref sync gate compares three local workstation checkouts. CI has
  // one ref tree, so the gate is a no-op there and only meaningful locally.
  ALLOW_STYLE_REF_DRIFT: STRICT_REFS ? "0" : "1",
}, PREFLIGHT_ROOT);
const preflightStatus = preflightRun.status;

let doc = null;
try {
  doc = JSON.parse(fs.readFileSync(PREFLIGHT_JSON, "utf8"));
} catch {
  doc = null;
}

// ------------------------------------------------------- phase 7: cell patch
// The 2-pass water + forest patch over the run's own cells. The shared script
// would run this itself, but only together with its own patched-sample gate,
// so the runner drives it directly and judges the result in phase 8.
if (preflightStatus === 0 || preflightStatus === 1) {
  say("patch", "cell-level 2-pass water + forest patch -> " + PATCH_DIR);
  const patchScript = path.join(PREFLIGHT_ROOT, "scripts", "patch_satellite_lfw.mjs");
  if (!fs.existsSync(patchScript)) {
    die("patch", 2, "cell patch script not found: " + patchScript);
  }
  const patchRun = await runNode(patchScript, [], {
    JOBS_PATH,
    SAT_ROOT: RAW_DIR,
    RAW_SAT_ROOT: RAW_DIR,
    PATCH_SAT_OUT: PATCH_DIR,
    PREFLIGHT_PATH: PREFLIGHT_JSON,
    VECTOR_PM: vector.file || "",
    SATELLITE_WATER_MASK_PM: mask.file || "",
  }, PREFLIGHT_ROOT);
  if (patchRun.status !== 0) {
    die("patch", patchRun.status, "the cell-level satellite patch failed for " + CITY);
  }
} else {
  say("patch", "skipped - the stage-1 gates did not produce a usable artifact");
}

// ------------------------------------------------------- phase 8: sample output
if (SAMPLE > 0) {
  const sampleDir = path.join(WORK, "sample");
  fs.mkdirSync(path.join(sampleDir, "raw"), { recursive: true });
  fs.mkdirSync(path.join(sampleDir, "patched"), { recursive: true });
  const step = Math.max(1, Math.floor(jobs.length / SAMPLE));
  let n = 0;
  for (let i = 0; i < jobs.length && n < SAMPLE; i += step, n++) {
    const j = jobs[i];
    for (const pair of [["raw", RAW_DIR], ["patched", PATCH_DIR]]) {
      const src = path.join(pair[1], j.satFile);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(sampleDir, pair[0], j.satFile));
    }
  }
  say("sample", n + " cell(s) -> " + sampleDir);
}

// --------------------------------------------------------- phase 9: the verdict
// The patched-sample gate, decided here with the shared gate function so the
// rule lives in one place. Two questions:
//   1. does the city-wide patched archive really carry patched water and
//      forest tiles (the archive patch works for this city)?
//   2. does the run's own render input carry them (the cell patch works)?
// The second is measured against what this run's cell set can produce, so a
// capped run over desert cells is not a failure and a capped run over cells
// that SHOULD be water but were not patched is.
let sampleGate = null;
try {
  const libUrl = pathToFileURL(path.join(PREFLIGHT_ROOT, "scripts", "lib", "patched_sat_gate.mjs")).href;
  const { verifyPatchedWaterTiles } = await import(libUrl);
  const cells = doc && Array.isArray(doc.cells) ? doc.cells : [];
  const waterCells = cells.filter((c) => c.mode === "water").length;
  const forestCells = cells.filter((c) => c.promptClass === "FOREST").length;
  const enumerateTo = Math.max(MIN_WATER, MIN_FOREST, 12);
  const cellRes = await verifyPatchedWaterTiles({
    patchedSatRoot: PATCH_DIR,
    rawSatRoot: RAW_DIR,
    jobs,
    minPatched: enumerateTo,
    minPatchedForest: enumerateTo,
  });
  const archRes = v6.file
    ? await verifyPatchedWaterTiles({
        patchedPmtiles: v6.file,
        rawSatRoot: RAW_DIR,
        jobs,
        minPatched: MIN_WATER,
        minPatchedForest: MIN_FOREST,
      })
    : { found: [], foundForest: [], ok: false, reason: "no patched archive in R2" };
  const needWater = Math.min(MIN_WATER, waterCells);
  const needForest = Math.min(MIN_FOREST, forestCells);
  const cellWater = cellRes.found.length;
  const cellForest = cellRes.foundForest.length;
  const reasons = [];
  if (cellWater < needWater) reasons.push("cell patch: " + cellWater + " patched water tile(s), needed " + needWater);
  if (cellForest < needForest) reasons.push("cell patch: " + cellForest + " patched forest tile(s), needed " + needForest);
  if (!archRes.ok) reasons.push("city archive: " + (archRes.reason || "fewer patched water/forest tiles than the threshold"));
  sampleGate = {
    ok: reasons.length === 0,
    thresholds: { minWater: MIN_WATER, minForest: MIN_FOREST, needWater, needForest },
    cellSet: { waterCells, forestCells, total: cells.length },
    cellPatch: { water: cellWater, forest: cellForest, checked: cellRes.checked, source: cellRes.source, waterTiles: cellRes.found.map((x) => x.tileId), forestTiles: cellRes.foundForest.map((x) => x.tileId) },
    cityArchive: { water: archRes.found.length, forest: archRes.foundForest.length, checked: archRes.checked, ok: archRes.ok, reason: archRes.reason || null },
    reasons,
  };
  if (sampleGate.ok) {
    say("verdict", "patched-sample gate PASS (cell water " + cellWater + "/" + needWater + ", forest " + cellForest + "/" + needForest + ")");
  } else {
    say("verdict", "patched-sample gate FAIL: " + reasons.join("; "));
  }
} catch (err) {
  sampleGate = { ok: false, reasons: ["the patched-sample gate could not run: " + (err && err.message ? err.message : String(err))] };
  say("verdict", "patched-sample gate could not run: " + (err && err.message ? err.message : String(err)));
}

const patchLine = (preflightRun.output.match(/\[patch-sat\] total=\d+ patched=\d+ copied=\d+ maskMismatch=\d+/g) || []).join(" | ");

const summary = {
  runner: "run-preflight",
  version: 2,
  city: CITY,
  style: STYLE,
  ref: REF,
  checkedAt: new Date().toISOString(),
  workDir: WORK,
  cellScope: { mode: "archive tile set", totalCells, ranCells: jobs.length, capped: jobs.length < totalCells },
  gate: gate,
  archivePatch: { ran: PATCH_ARCHIVES, alreadyPatched: !!gate.alreadyPatched, forced: FORCE },
  r2: {
    satellite: sat.ok ? sat.bytes : 0,
    vector: vector.ok ? vector.bytes : 0,
    watermask: mask.ok ? mask.bytes : 0,
    patchedV6: v6.ok ? v6.bytes : 0,
  },
  extraction: { raw: rawOut.written, patchedV6: v6Out.written, patchReport: patchLine || null },
  preflight: doc
    ? {
        version: doc.preflightVersion,
        total: doc.summary?.total ?? 0,
        cleared: doc.summary?.preflightOk ?? 0,
        failedClosed: doc.summary?.failedClosed ?? 0,
        skipFlux: doc.summary?.skipFlux ?? 0,
        byMode: doc.summary?.byMode ?? {},
        byPromptClass: doc.summary?.byPromptClass ?? {},
        estimatedFluxCalls: doc.summary?.estimatedFluxCalls ?? 0,
        estimatedCostUsd: doc.summary?.estimatedCostUsd ?? 0,
        failedCells: (doc.cells || []).filter((c) => c.preflightOk !== true).map((c) => ({ tileId: c.tileId, failures: c.failures })),
      }
    : null,
  sampleGate: sampleGate,
  exitCode: preflightStatus,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(summary, null, 2));

say("report", "artifact " + OUT);
say("report", "report " + PREFLIGHT_JSON.replace(/\.json$/i, "") + "-report.md");
if (summary.preflight) {
  say("report", "cells " + summary.preflight.total + " (cleared " + summary.preflight.cleared + ", failed closed " + summary.preflight.failedClosed + ", skip-FLUX " + summary.preflight.skipFlux + ")");
  say("report", "next stage estimate $" + summary.preflight.estimatedCostUsd + " (printed estimate, not an invoice)");
}
if (preflightStatus !== 0) {
  console.error("[preflight:report] stage 1 exited " + preflightStatus + ". Nothing was rendered and nothing was spent.");
  process.exit(preflightStatus);
}
if (sampleGate && sampleGate.ok === false) {
  console.error("[preflight:report] the patched-sample gate did not pass: " + sampleGate.reasons.join("; "));
  process.exit(4);
}

