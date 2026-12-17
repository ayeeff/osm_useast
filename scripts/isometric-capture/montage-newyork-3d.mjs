// Montage the 4 z14-3d tiles of the delivered newyork artifact to judge seam behaviour.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const req = createRequire("D:/github/geo/site/package.json");
const sharp = req("sharp");

const ROOT = process.argv[2] || "D:/github/osm/artifact/newyork-base-tiles";
const DIR = ROOT + "/z14-3d";
const DIR2D = ROOT + "/z14";
const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".png"));
// x_y : sort by y then x  ->  TL, TR, BL, BR
files.sort((a, b) => {
  const [ax, ay] = a.replace(".png", "").split("_").map(Number);
  const [bx, by] = b.replace(".png", "").split("_").map(Number);
  return ay - by || ax - bx;
});
const comps = [];
for (let i = 0; i < files.length; i++) {
  const buf = fs.readFileSync(path.join(DIR, files[i]));
  comps.push({ input: await sharp(buf).png().toBuffer(), left: (i % 2) * 512, top: Math.floor(i / 2) * 512 });
}
const out = "D:/github/isometric/scratch/newyork-z14-3d-2x2.png";
await sharp({ create: { width: 1024, height: 1024, channels: 3, background: { r: 255, g: 0, b: 255 } } })
  .composite(comps).png().toFile(out);
console.log("wrote " + out + "  files: " + files.join(", "));

// also a side-by-side of one z14 (2D) and one z14-3d for comparison
const a = fs.readFileSync(DIR2D + "/" + files[0]);
const b = fs.readFileSync(path.join(DIR, files[0]));
const out2 = "D:/github/isometric/scratch/newyork-2d-vs-3d.png";
await sharp({ create: { width: 1024, height: 512, channels: 3, background: { r: 20, g: 20, b: 20 } } })
  .composite([
    { input: await sharp(a).resize(512, 512).png().toBuffer(), left: 0, top: 0 },
    { input: await sharp(b).resize(512, 512).png().toBuffer(), left: 512, top: 0 },
  ]).png().toFile(out2);
console.log("wrote " + out2 + "  (left = 2D z14, right = 3D z14, same cell " + files[0] + ")");
