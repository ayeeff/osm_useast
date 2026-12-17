// Benchmark: how long does one render take for the top-down (2D) camera vs the
// legacy isometric (3D) camera, on the same cells?
//
// Mirrors capture-base-tiles.mjs exactly: same URL params, same browser flags,
// same wait for window.TILES_LOADED, same 1024x1024 screenshot.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const RENDERER_DIR = path.join(REPO_ROOT, "scripts", "isometric-render");
const PLAN = process.argv[2] || "D:/github/osm_useast/scratch-test4/plan-newyork.json";
const PORT = 4199;
const plan = JSON.parse(fs.readFileSync(PLAN, "utf8"));

const topdown = plan.tasks.filter((t) => t.kind === "topdown");
const iso3d14 = plan.tasks.filter((t) => t.kind === "iso3d" && t.z === 14);
const iso3d15 = plan.tasks.filter((t) => t.kind === "iso3d" && t.z === 15);

function renderUrl(t, base) {
  const p = new URLSearchParams({
    export: "true", lat: String(t.lat), lon: String(t.lon),
    width: String(t.sizePx), height: String(t.sizePx), fov: String(t.fov),
  });
  if (t.kind === "topdown") {
    p.set("zoom", String(t.zoom));
    p.set("azimuth", String(t.azimuth));
    p.set("pitch", String(t.pitch));
    p.set("style", t.style);
    p.set("sat", String(t.sat));
    p.set("terrain", String(t.terrain));
  } else {
    p.set("azimuth", String(t.azimuth));
    p.set("elevation", String(t.elevation));
    p.set("view_height", String(t.viewHeight));
    p.set("style", t.style);
    p.set("sat", "1");
    p.set("terrain", "1");
  }
  return base + "/?" + p.toString();
}

async function waitForServer(url, timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const r = await fetch(url); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("renderer did not come up");
}

const server = spawn("npx", ["vite", "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
  cwd: RENDERER_DIR, stdio: "ignore", shell: process.platform === "win32",
});
process.on("exit", () => { try { server.kill(); } catch {} });
const BASE = "http://127.0.0.1:" + PORT;
await waitForServer(BASE + "/");
console.log("renderer up on " + BASE);

const browser = await chromium.launch({
  headless: true,
  ...(process.platform === "win32" ? { executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" } : {}),
  args: ["--enable-webgl", "--ignore-gpu-blocklist", "--force-color-profile=sRGB", "--enable-font-antialiasing"],
});
const ctx = await browser.newContext({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();

async function timeRender(t) {
  const url = renderUrl(t, BASE);
  const t0 = Date.now();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120000 });
  const tNav = Date.now() - t0;
  await page.waitForFunction("window.TILES_LOADED === true", null, { timeout: 240000 });
  const tLoad = Date.now() - t0;
  await page.waitForTimeout(500);
  const buf = await page.screenshot({ type: "png" });
  const tShot = Date.now() - t0;
  return { id: t.id, nav: tNav, load: tLoad, total: tShot, bytes: buf.length };
}

// warm the browser cache the way a shard does: one render first
console.log("\n--- warmup (cold cache) ---");
const warm = await timeRender(topdown[0]);
console.log(`  warmup ${warm.id}: ${warm.total} ms (${(warm.bytes/1024).toFixed(0)} KB)`);

console.log("\n--- topdown (2D): sat=0 terrain=0, zoom 15, pitch 34 ---");
const td = [];
for (const t of topdown.slice(1)) td.push(await timeRender(t));
for (const r of td) console.log(`  ${r.id}: nav ${r.nav} ms | tiles loaded ${r.load} ms | shot ${r.total} ms | ${(r.bytes/1024).toFixed(0)} KB`);

console.log("\n--- iso3d z14 (3D): sat=1 terrain=1, azimuth -15 elevation -45 ---");
const i3 = [];
for (const t of iso3d14) i3.push(await timeRender(t));
for (const r of i3) console.log(`  ${r.id}: nav ${r.nav} ms | tiles loaded ${r.load} ms | shot ${r.total} ms | ${(r.bytes/1024).toFixed(0)} KB`);

console.log("\n--- iso3d z15 (3D) ---");
const i3b = [];
for (const t of iso3d15.slice(0, 3)) i3b.push(await timeRender(t));
for (const r of i3b) console.log(`  ${r.id}: nav ${r.nav} ms | tiles loaded ${r.load} ms | shot ${r.total} ms | ${(r.bytes/1024).toFixed(0)} KB`);

const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const tdMed = med(td.map((r) => r.total));
const i3Med = med([...i3, ...i3b].map((r) => r.total));
console.log("\n=== medians (warm) ===");
console.log("  topdown render : " + tdMed + " ms");
console.log("  iso3d   render : " + i3Med + " ms");
console.log("  ratio iso3d/topdown : " + (i3Med / tdMed).toFixed(2) + "x");

// extrapolate the per-z14-cell cost of the two task mixes
for (const N of [728, 440]) {
  const full = N * tdMed + N * 5 * i3Med;
  const only3d = N * 5 * i3Med;
  console.log(`  N=${N} z14 cells -> full mix ${(full/3600000).toFixed(1)} runner-hours | 3D-only ${(only3d/3600000).toFixed(1)} runner-hours | saves ${(100*(1-only3d/full)).toFixed(1)}%`);
}

await ctx.close();
await browser.close();
server.kill();
