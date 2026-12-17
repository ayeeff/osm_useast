#!/usr/bin/env node
// scripts/isometric-capture/estimate-flight.mjs
//
// What a flight would cost, before it is flown.
//
// Reads the sweep plan and prints the number of renderer invocations, the
// number of PNG artifacts, and the wall-clock estimate at the given runner
// concurrency. Nothing is dispatched and nothing is spent.
//
// The render time is an INPUT, not a constant, because the two measured
// numbers differ by an order of magnitude:
//
//   3.647 s   the local Chrome+GPU median for the iso3d camera
//             (scripts/isometric-capture/bench-cameras.mjs)
//   ~8-10 s   a GitHub runner has no GPU: MapLibre falls back to software
//             WebGL, which is much slower. No capture run has completed on
//             CI yet, so this figure is an estimate and not a measurement.
//
// The workflow prints both bounds rather than pretending to know one.
//
// Usage:
//   node scripts/isometric-capture/estimate-flight.mjs --sweep sweep.json
//   node scripts/isometric-capture/estimate-flight.mjs --sweep sweep.json --cameras both --runners 20

import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf("--" + n);
  if (i < 0) return d;
  const v = argv[i + 1];
  return v === undefined || v.startsWith("--") ? d : v;
};

const SWEEP = path.resolve(arg("sweep", "sweep.json"));
const CAMERAS = (arg("cameras", "iso3d") || "iso3d").trim().toLowerCase();
const RUNNERS = Math.max(1, parseInt(arg("runners", "20"), 10) || 20);
const RENDER_S = parseFloat(arg("render-seconds", "8"));
const OPTIMISTIC_S = parseFloat(arg("optimistic-render-seconds", "3.647"));
const CITY_OVERHEAD_S = parseFloat(arg("city-overhead-seconds", "900"));
const OUT_ARG = arg("out", "");
const OUT = OUT_ARG ? path.resolve(OUT_ARG) : "";

if (!fs.existsSync(SWEEP)) {
  console.error("sweep plan not found: " + SWEEP);
  process.exit(2);
}

// Per z14 cell: 1 topdown task (1 z14 + 4 z15 PNGs), 1 iso3d-z14 task and
// 4 iso3d-z15 tasks. The same arithmetic the capture plan uses.
const PER_CELL = {
  iso3d: { renders: 5, pngs: 5 },
  topdown: { renders: 1, pngs: 5 },
  both: { renders: 6, pngs: 10 },
};
const per = PER_CELL[CAMERAS];
if (!per) {
  console.error("unknown camera mode: " + CAMERAS + " (iso3d | topdown | both)");
  process.exit(2);
}

const plan = JSON.parse(fs.readFileSync(SWEEP, "utf8"));
const cells = plan.totals ? plan.totals.z14Cells : 0;
const cities = plan.totals ? plan.totals.cities : (plan.cities || []).length;
const renders = cells * per.renders;
const pngs = cells * per.pngs;

// Wall-clock hours: renders per runner times the seconds each render takes.
function hours(seconds, runners) {
  return ((renders / runners) * seconds) / 3600;
}

const optimisticH = hours(OPTIMISTIC_S, RUNNERS);
const realisticH = hours(RENDER_S, RUNNERS);
const overheadH = (cities * CITY_OVERHEAD_S) / 3600;

const doc = {
  generatedAt: new Date().toISOString(),
  cameras: CAMERAS,
  runners: RUNNERS,
  cities,
  z14Cells: cells,
  renders,
  pngArtifacts: pngs,
  renderSecondsPerTile: RENDER_S,
  optimisticRenderSecondsPerTile: OPTIMISTIC_S,
  cityOverheadSeconds: CITY_OVERHEAD_S,
  estimate: {
    optimisticHours: +optimisticH.toFixed(2),
    realisticHours: +realisticH.toFixed(2),
    cityOverheadHours: +overheadH.toFixed(2),
    realisticTotalHours: +(realisticH + overheadH).toFixed(2),
    realisticTotalDays: +((realisticH + overheadH) / 24).toFixed(2),
  },
  note:
    "The optimistic bound is the local Chrome+GPU median. The realistic bound uses a software-WebGL CI runner. No capture run has completed on CI yet, so the CI figure is an estimate.",
};

if (OUT) {
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(doc, null, 2));
}

console.log("cities          " + cities);
console.log("z14 cells       " + cells.toLocaleString("en-US"));
console.log("renders         " + renders.toLocaleString("en-US") + "   (" + CAMERAS + ")");
console.log("PNG artifacts   " + pngs.toLocaleString("en-US"));
console.log("runners         " + RUNNERS);
console.log("optimistic      " + doc.estimate.optimisticHours + " h   (" + OPTIMISTIC_S + " s/tile, local GPU)");
console.log("realistic       " + doc.estimate.realisticHours + " h   (" + RENDER_S + " s/tile, software WebGL)");
console.log("city overhead   " + doc.estimate.cityOverheadHours + " h   (" + cities + " cities)");
console.log("total           " + doc.estimate.realisticTotalHours + " h  = " + doc.estimate.realisticTotalDays + " days");

