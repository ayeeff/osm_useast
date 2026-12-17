// Capture Manhattan base tiles on a GitHub Actions runner.
//
// Runs a shard of the plan (see plan-manhattan.mjs) against the vendored
// isometric renderer and writes 512x512 PNG tiles plus a shard manifest.
//
//   node scripts/isometric-capture/capture-base-tiles.mjs \
//     --plan scripts/isometric-capture/manhattan-base-tiles-plan.json \
//     --shard 0 --shards 10 --out out
//
// The renderer is built and served by this script so CI needs nothing but
// node + playwright/chromium.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const sharp = require("sharp");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const RENDERER_DIR = path.resolve(arg("renderer-dir", path.join(REPO_ROOT, "scripts", "isometric-render")));
const PLAN_PATH = path.resolve(arg("plan", path.join(HERE, "manhattan-base-tiles-plan.json")));
const SHARD = parseInt(arg("shard", process.env.SHARD ?? "0"), 10);
const SHARDS = parseInt(arg("shards", process.env.SHARD_COUNT ?? "1"), 10);
if (!Number.isFinite(SHARD) || !Number.isFinite(SHARDS) || SHARDS < 1) {
  console.error("bad shard configuration: shard=" + SHARD + " shards=" + SHARDS);
  process.exit(5);
}
const OUT = path.resolve(arg("out", path.join(REPO_ROOT, "out")));
// The renderer port is assigned by the OS unless one is forced. A fixed
// 4173+shard port is a trap: on the runner image shard 17's port (4190)
// bound, printed its URL, and then never answered the health check -- and
// that shard lost every one of its 182 tasks, twice. An OS-assigned port
// cannot collide with whatever the image is already listening on.
const PORT_ARG = parseInt(arg("port", "0"), 10);
let PORT = PORT_ARG;
const NO_SAT = argv.includes("--no-sat") || String(process.env.NO_SAT ?? "").toLowerCase() === "true";
const LIMIT = parseInt(arg("limit", "0"), 10);

const plan = JSON.parse(fs.readFileSync(PLAN_PATH, "utf8"));
const myTasks = plan.tasks.filter((_, i) => i % SHARDS === SHARD).slice(0, LIMIT > 0 ? LIMIT : undefined);
console.log(`shard ${SHARD}/${SHARDS}: ${myTasks.length} tasks of ${plan.tasks.length}`);

// ---------------------------------------------------------------- renderer
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: "inherit", shell: process.platform === "win32", ...opts });
    p.on("error", reject);
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(cmd + " exited " + code))));
  });
}

async function probe(url) {
  try {
    const res = await fetch(url);
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, status: "ERR " + String((err && err.message) || err).slice(0, 120) };
  }
}

async function waitForServer(url, timeoutMs = 45000) {
  const t0 = Date.now();
  const alt = url.replace("127.0.0.1", "localhost");
  let last = "no attempt";
  while (Date.now() - t0 < timeoutMs) {
    for (const u of alt === url ? [url] : [url, alt]) {
      const p = await probe(u);
      if (p.ok) return true;
      last = u + " -> " + p.status;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("renderer did not come up at " + url + " (last: " + last + ")");
}

async function pickFreePort() {
  const net = await import("node:net");
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

// Kill the whole process tree. `npx` spawns `vite` as a child, so killing
// npx alone leaves vite holding the port and the next attempt dies with
// EADDRINUSE instead of getting a clean retry.
function killTree(srv) {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(srv.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try { process.kill(-srv.pid, "SIGKILL"); } catch { try { srv.kill("SIGKILL"); } catch {} }
    }
  } catch {}
}

// refuse to run against a foreign server already on the port: that would
// silently capture the wrong renderer build
async function assertPortFree(port) {
  const net = await import("node:net");
  await new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", (e) => {
      console.error("port " + port + " is already in use (" + e.code + "). Another renderer is running; stop it or pass --port.");
      process.exit(4);
    });
    srv.listen(port, "127.0.0.1", () => srv.close(resolve));
  });
}
let BASE_URL = "";

// The renderer is a local vite preview server. Starting it is cheap, so a
// failed bind is retried on a FRESH port each time; a flaky port must not
// cost a shard 182 tasks.
async function startRenderer(attempts = 4) {
  for (let a = 1; a <= attempts; a++) {
    const port = PORT_ARG || (await pickFreePort());
    if (PORT_ARG) await assertPortFree(PORT_ARG);
    const base = "http://127.0.0.1:" + port;
    const srv = spawn("npx", ["vite", "preview", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
      cwd: RENDERER_DIR,
      stdio: "inherit",
      shell: process.platform === "win32",
      detached: process.platform !== "win32",
    });
    try {
      await waitForServer(base + "/");
      PORT = port;
      BASE_URL = base;
      console.log("renderer up on port " + port + " (attempt " + a + "/" + attempts + ")");
      return srv;
    } catch (err) {
      console.error("renderer attempt " + a + "/" + attempts + " failed on port " + port + ": " + err.message);
      killTree(srv);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw new Error("renderer did not come up after " + attempts + " attempts");
}

console.log("starting renderer preview");
const server = await startRenderer();
const shutdown = () => { try { server.kill(); } catch {} };
process.on("exit", shutdown);
process.on("SIGINT", () => { shutdown(); process.exit(130); });

// ---------------------------------------------------------------- browser
const launchArgs = [
  "--enable-webgl",
  "--ignore-gpu-blocklist",
  "--force-color-profile=sRGB",
  "--enable-font-antialiasing",
];
if (process.platform !== "win32") {
  // headless Linux has no GPU: force ANGLE's SwiftShader rasteriser
  launchArgs.push("--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader");
}
const browser = await chromium.launch({
  headless: true,
  ...(process.platform === "win32"
    ? { executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" }
    : {}),
  args: launchArgs,
});
const ctx = await browser.newContext({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const consoleErrors = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 200)); });
page.on("pageerror", (e) => consoleErrors.push("PAGEERROR " + String(e).slice(0, 200)));

// ---------------------------------------------------------------- capture
function renderUrl(t) {
  const p = new URLSearchParams({ export: "true", lat: String(t.lat), lon: String(t.lon), width: String(t.sizePx), height: String(t.sizePx), fov: String(t.fov) });
  if (t.kind === "topdown") {
    p.set("zoom", String(t.zoom));
    p.set("azimuth", String(t.azimuth));
    p.set("pitch", String(t.pitch));
    p.set("style", t.style);
    p.set("sat", String(NO_SAT ? 0 : t.sat));
    p.set("terrain", String(NO_SAT ? 0 : t.terrain));
  } else {
    p.set("azimuth", String(t.azimuth));
    p.set("elevation", String(t.elevation));
    p.set("view_height", String(t.viewHeight));
    p.set("style", t.style);
    p.set("sat", String(NO_SAT ? 0 : 1));
    p.set("terrain", String(NO_SAT ? 0 : 1));
  }
  return BASE_URL + "/?" + p.toString();
}

// Slice the capture in-page so no image library is needed for the tiling step.
async function sliceCapture(t, pngB64) {
  return await page.evaluate(async ({ src, t }) => {
    const img = new Image();
    img.src = "data:image/png;base64," + src;
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 512;
    const g = canvas.getContext("2d");
    g.imageSmoothingEnabled = false;
    const out = [];
    for (const o of t.outputs) {
      const [sx, sy, sw, sh] = o.src;
      g.clearRect(0, 0, 512, 512);
      g.drawImage(img, sx, sy, sw, sh, 0, 0, 512, 512);
      const px = g.getImageData(256, 256, 1, 1).data;
      out.push({
        z: o.z,
        x: o.x,
        y: o.y,
        file: o.file,
        meanR: px[0], meanG: px[1], meanB: px[2],
        b64: canvas.toDataURL("image/png").split(",")[1],
      });
    }
    return out;
  }, { src: pngB64, t });
}

const shardManifest = { shard: SHARD, shards: SHARDS, tasks: [], consoleErrors: [], startedAt: new Date().toISOString() };
let done = 0;
for (const t of myTasks) {
  const url = renderUrl(t);
  let ok = false;
  let lastErr = "";
  for (let attempt = 1; attempt <= 3 && !ok; attempt++) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120000 });
      await page.waitForFunction("window.TILES_LOADED === true", null, { timeout: 240000 });
      await page.waitForTimeout(500);
      const raw = await page.screenshot({ type: "png" });
      const slices = await sliceCapture(t, raw.toString("base64"));
      for (const s of slices) {
        const dest = path.join(OUT, s.file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, Buffer.from(s.b64, "base64"));
      }
      shardManifest.tasks.push({
        id: t.id, kind: t.kind, z: t.z, x: t.x, y: t.y,
        lat: t.lat, lon: t.lon,
        bytes: raw.length,
        tiles: slices.map((s) => ({ z: s.z, x: s.x, y: s.y, file: s.file, centrePixel: [s.meanR, s.meanG, s.meanB] })),
      });
      ok = true;
    } catch (err) {
      lastErr = String(err).slice(0, 300);
      console.error("  attempt " + attempt + " failed for " + t.id + ": " + lastErr);
      await page.waitForTimeout(1500);
    }
  }
  if (!ok) {
    shardManifest.tasks.push({ id: t.id, kind: t.kind, z: t.z, x: t.x, y: t.y, failed: true, error: lastErr });
    console.error("  GIVING UP on " + t.id);
  }
  done++;
  console.log("[" + done + "/" + myTasks.length + "] " + t.id + " " + (ok ? "ok" : "FAILED"));
}

await ctx.close();
await browser.close();
shutdown();

shardManifest.finishedAt = new Date().toISOString();
shardManifest.consoleErrors = consoleErrors.slice(0, 50);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "shard-" + SHARD + "-manifest.json"), JSON.stringify(shardManifest, null, 1));

// blank-tile audit so a silently black render cannot pass unnoticed
// A tile is only an empty render when it is BOTH flat and dark. Open
// water is a uniform gradient: it is flat, but it is as bright as the rest
// of the map (mean ~106), so a flatness-only test rejects good ocean tiles
// and takes a whole shard down with them.
const BLANK_STDDEV = 6;
const BLANK_MEAN = 45;
let audited = 0;
let blanks = [];
let flattest = [];
for (const rec of shardManifest.tasks) {
  for (const tl of rec.tiles || []) {
    const p = path.join(OUT, tl.file);
    const st = await sharp(p).stats();
    const avg = st.channels.reduce((a, c) => a + c.stdev, 0) / st.channels.length;
    const mean = st.channels.slice(0, 3).reduce((a, c) => a + c.mean, 0) / 3;
    flattest.push({ file: tl.file, stddev: +avg.toFixed(2), mean: +mean.toFixed(1) });
    if (avg < BLANK_STDDEV && mean < BLANK_MEAN) {
      blanks.push({ file: tl.file, stddev: +avg.toFixed(2), mean: +mean.toFixed(1) });
    }
    audited++;
  }
}
flattest.sort((a, b) => a.stddev - b.stddev);
fs.writeFileSync(path.join(OUT, "shard-" + SHARD + "-audit.json"), JSON.stringify({ audited, blanks, flattest: flattest.slice(0, 20) }, null, 1));
console.log("tiles written: " + audited + "   blank: " + blanks.length + "   console errors: " + consoleErrors.length);
console.log("flattest tiles: " + JSON.stringify(flattest.slice(0, 5)));
if (blanks.length) {
  console.error("BLANK TILES: " + JSON.stringify(blanks.slice(0, 20)));
  process.exit(2);
}
