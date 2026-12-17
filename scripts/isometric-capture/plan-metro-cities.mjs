// Plan the metro-bbox capture for the six cities and print the scope each run
// will cover. Uses the metro bboxes from the repo's metro-transit-plan.json
// (bbox = [minLng, minLat, maxLng, maxLat]).
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const metro = JSON.parse(fs.readFileSync("D:/github/osm/metro-transit-plan.json", "utf8"));
const want = ["losangeles", "london", "tokyo", "cairo", "mexicocity", "jakarta"];
const out = [];

for (const slug of want) {
  const c = metro.cities.find((x) => x.slug === slug);
  if (!c) { console.log(slug + ": NOT IN metro-transit-plan.json"); continue; }
  const [minLng, minLat, maxLng, maxLat] = c.bbox;
  const bbox = [minLng, minLat, maxLng, maxLat].join(",");
  const planPath = "D:/github/osm_useast/scratch-test4/metro-" + slug + ".json";
  const r = spawnSync(process.execPath, [
    "D:/github/osm_useast/scripts/isometric-capture/plan-city.mjs",
    "--city", slug, "--bbox", bbox, "--cameras", "iso3d", "--out", planPath,
  ], { encoding: "utf8" });
  if (r.status !== 0) { console.log(slug + ": PLAN FAILED " + r.stderr); continue; }
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  const xs = [...new Set(plan.tasks.filter((t) => t.z === 14).map((t) => t.x))];
  const ys = [...new Set(plan.tasks.filter((t) => t.z === 14).map((t) => t.y))];
  console.log(slug.padEnd(12) + " bbox " + bbox);
  console.log("  z14 cells " + plan.counts.z14 + " (" + xs.length + " x " + ys.length + ")   z15 children " + plan.counts.z15Children + "   tasks " + plan.counts.tasks + "   tiles " + plan.counts.tiles);
  out.push({ slug, bbox, z14: plan.counts.z14, z15: plan.counts.z15Children, tasks: plan.counts.tasks });
}

console.log("=== totals ===");
console.log("  cities  " + out.length);
console.log("  z14-3d  " + out.reduce((n, o) => n + o.z14, 0));
console.log("  z15-3d  " + out.reduce((n, o) => n + o.z15, 0));
console.log("  tasks   " + out.reduce((n, o) => n + o.tasks, 0));
fs.writeFileSync("D:/github/osm_useast/scratch-test4/metro-runs.json", JSON.stringify(out, null, 1));