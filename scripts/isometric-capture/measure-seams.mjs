// Objective seam test: do adjacent tiles actually tile?
//
// Seam error   = mean abs diff between the last column of tile A and the first
//                column of its right neighbour B (and likewise row 511 vs row 0).
// Interior ref = mean abs diff between two ADJACENT columns INSIDE one tile
//                (255 vs 256). In dense urban texture that is the natural
//                sample-to-sample noise floor.
// Non-adj ref  = the same metric between two tiles that do NOT touch.
//
// If seam ~= interior  -> the seam is as smooth as the imagery itself: continuous.
// If seam >> interior  -> a real jump: the tiles do not tile.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const req = createRequire("D:/github/geo/site/package.json");
const sharp = req("sharp");

const ROOT = process.argv[2] || "D:/github/osm/artifact/newyork-base-tiles";

async function raw(file) {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}
function colDiff(a, b, xa, xb) {
  let s = 0;
  for (let y = 0; y < a.h; y++) {
    const ia = (y * a.w + xa) * 3, ib = (y * b.w + xb) * 3;
    s += Math.abs(a.data[ia] - b.data[ib]) + Math.abs(a.data[ia + 1] - b.data[ib + 1]) + Math.abs(a.data[ia + 2] - b.data[ib + 2]);
  }
  return s / (a.h * 3);
}
function rowDiff(a, b, ya, yb) {
  let s = 0;
  for (let x = 0; x < a.w; x++) {
    const ia = (ya * a.w + x) * 3, ib = (yb * b.w + x) * 3;
    s += Math.abs(a.data[ia] - b.data[ib]) + Math.abs(a.data[ia + 1] - b.data[ib + 1]) + Math.abs(a.data[ia + 2] - b.data[ib + 2]);
  }
  return s / (a.w * 3);
}
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

for (const dir of ["z14", "z14-3d"]) {
  const d = path.join(ROOT, dir);
  const files = fs.readdirSync(d).filter((f) => f.endsWith(".png"));
  const key = (f) => f.replace(".png", "").split("_").map(Number);
  const byXY = new Map(files.map((f) => [key(f).join("_"), f]));
  const seams = [], interior = [], nonAdj = [];
  const pairs = [];
  for (const f of files) {
    const [x, y] = key(f);
    const right = byXY.get((x + 1) + "_" + y);
    const below = byXY.get(x + "_" + (y + 1));
    if (right) pairs.push({ k: "vertical", a: f, b: right });
    if (below) pairs.push({ k: "horizontal", a: f, b: below });
  }
  for (const p of pairs) {
    const A = await raw(path.join(d, p.a)), B = await raw(path.join(d, p.b));
    seams.push(p.k === "vertical" ? colDiff(A, B, A.w - 1, 0) : rowDiff(A, B, A.h - 1, 0));
  }
  for (const f of files) {
    const A = await raw(path.join(d, f));
    interior.push(colDiff(A, A, 255, 256));
    interior.push(rowDiff(A, A, 255, 256));
  }
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      const [ax, ay] = key(files[i]), [bx, by] = key(files[j]);
      if (Math.abs(ax - bx) + Math.abs(ay - by) <= 1) continue;
      const A = await raw(path.join(d, files[i])), B = await raw(path.join(d, files[j]));
      nonAdj.push(colDiff(A, B, A.w - 1, 0));
    }
  }
  console.log("\n=== " + dir + " (" + files.length + " tiles) ===");
  for (const p of pairs) {
    const A = await raw(path.join(d, p.a)), B = await raw(path.join(d, p.b));
    const v = p.k === "vertical" ? colDiff(A, B, A.w - 1, 0) : rowDiff(A, B, A.h - 1, 0);
    console.log("  seam " + p.k.padEnd(10) + p.a.replace(".png", "") + " -> " + p.b.replace(".png", "") + "  " + v.toFixed(1));
  }
  console.log("  MEDIAN seam error        : " + med(seams).toFixed(1));
  console.log("  interior noise floor     : " + med(interior).toFixed(1) + "   (col255 vs col256 inside one tile)");
  console.log("  non-adjacent baseline    : " + med(nonAdj).toFixed(1) + "   (tiles that do not touch)");
  console.log("  verdict                  : " + (med(seams) < med(interior) * 1.5
    ? "CONTINUOUS - seam is as smooth as the imagery"
    : "DISCONTINUOUS - seam is a real jump, the tiles do not tile"));
}
