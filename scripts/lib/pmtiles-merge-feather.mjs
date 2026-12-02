/**
 * scripts/lib/pmtiles-merge-feather.mjs
 *
 * Smoothly alpha-feathers the outer 64px (at z14; equivalent 128px at z15, 256px at z16)
 * of AI perimeter tiles over the matching styled Protomaps skirt so there is no hard
 * rectangular seam between AI-generated tiles and bordering non-AI skirt tiles.
 */

import sharp from "sharp";

function smoothRamp(dist, width) {
  if (dist >= width) return 1;
  if (dist <= 0) return 0;
  return 0.5 - 0.5 * Math.cos((Math.PI * dist) / width);
}

export function getPerimeterZ14Coords(aiZ14Map) {
  const list = [];
  for (const t of aiZ14Map.values()) {
    const w = !aiZ14Map.has(`${t.x - 1}/${t.y}`);
    const e = !aiZ14Map.has(`${t.x + 1}/${t.y}`);
    const n = !aiZ14Map.has(`${t.x}/${t.y - 1}`);
    const s = !aiZ14Map.has(`${t.x}/${t.y + 1}`);
    if (w || e || n || s) list.push({ x: t.x, y: t.y, edges: { w, e, n, s } });
  }
  return list;
}

export async function blendFeatheredTile(aiBuf, skirtBuf, edges, featherPx, quality = 85) {
  const size = 512;
  const aiRaw = await sharp(aiBuf).resize(size, size, { kernel: "lanczos3" }).ensureAlpha().raw().toBuffer();
  const skRaw = await sharp(skirtBuf).resize(size, size, { kernel: "lanczos3" }).ensureAlpha().raw().toBuffer();
  const out = Buffer.allocUnsafe(size * size * 4);

  const f = Math.min(size, Math.max(1, Math.round(featherPx)));
  for (let py = 0; py < size; py++) {
    let ay = 1;
    if (edges.n && py < f) ay *= smoothRamp(py, f);
    if (edges.s && py >= size - f) ay *= smoothRamp(size - 1 - py, f);
    const rowOff = py * size * 4;
    for (let px = 0; px < size; px++) {
      let a = ay;
      if (edges.w && px < f) a *= smoothRamp(px, f);
      if (edges.e && px >= size - f) a *= smoothRamp(size - 1 - px, f);
      const i = rowOff + px * 4;
      if (a >= 0.999) {
        out[i] = aiRaw[i];
        out[i + 1] = aiRaw[i + 1];
        out[i + 2] = aiRaw[i + 2];
        out[i + 3] = 255;
      } else if (a <= 0.001) {
        out[i] = skRaw[i];
        out[i + 1] = skRaw[i + 1];
        out[i + 2] = skRaw[i + 2];
        out[i + 3] = 255;
      } else {
        const inv = 1 - a;
        out[i] = Math.round(aiRaw[i] * a + skRaw[i] * inv);
        out[i + 1] = Math.round(aiRaw[i + 1] * a + skRaw[i + 1] * inv);
        out[i + 2] = Math.round(aiRaw[i + 2] * a + skRaw[i + 2] * inv);
        out[i + 3] = 255;
      }
    }
  }
  return sharp(out, { raw: { width: size, height: size, channels: 4 } }).webp({ quality }).toBuffer();
}

export async function featherAiPerimeterTiles({ tileMap, aiZ14Map, skirtZ14Map, perimeterList, featherPx = 64 }) {
  let count14 = 0;
  let count15 = 0;
  let count16 = 0;

  for (const item of perimeterList) {
    const { x, y, edges } = item;
    const key14 = `${x}/${y}`;
    const ai14 = aiZ14Map.get(key14);
    const sk14 = skirtZ14Map.get(`14/${x}/${y}`);
    if (!ai14 || !sk14) continue;

    // 1. Feather z14 tile over its matching 512x512 skirt tile
    const feathered14 = await blendFeatheredTile(ai14.data, sk14.data, edges, featherPx, 86);
    const rec14 = { z: 14, x, y, data: feathered14 };
    tileMap.set(`14/${x}/${y}`, rec14);
    aiZ14Map.set(key14, rec14);
    count14++;

    // 2. Feather exposed z15 children (128px feather = same geographic width as 64px at z14)
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const cEdges = {
          w: edges.w && dx === 0,
          e: edges.e && dx === 1,
          n: edges.n && dy === 0,
          s: edges.s && dy === 1,
        };
        if (!cEdges.w && !cEdges.e && !cEdges.n && !cEdges.s) continue;
        const k15 = `15/${x * 2 + dx}/${y * 2 + dy}`;
        const ai15 = tileMap.get(k15);
        if (!ai15) continue;
        const skQuad = await sharp(sk14.data)
          .extract({ left: dx * 256, top: dy * 256, width: 256, height: 256 })
          .resize(512, 512, { kernel: "lanczos3" })
          .toBuffer();
        const feathered15 = await blendFeatheredTile(ai15.data, skQuad, cEdges, featherPx * 2, 85);
        tileMap.set(k15, { z: 15, x: x * 2 + dx, y: y * 2 + dy, data: feathered15 });
        count15++;
      }
    }

    // 3. Feather exposed z16 children (256px feather = same geographic width as 64px at z14)
    for (let dy = 0; dy < 4; dy++) {
      for (let dx = 0; dx < 4; dx++) {
        const cEdges = {
          w: edges.w && dx === 0,
          e: edges.e && dx === 3,
          n: edges.n && dy === 0,
          s: edges.s && dy === 3,
        };
        if (!cEdges.w && !cEdges.e && !cEdges.n && !cEdges.s) continue;
        const k16 = `16/${x * 4 + dx}/${y * 4 + dy}`;
        const ai16 = tileMap.get(k16);
        if (!ai16) continue;
        const skSub = await sharp(sk14.data)
          .extract({ left: dx * 128, top: dy * 128, width: 128, height: 128 })
          .resize(512, 512, { kernel: "lanczos3" })
          .toBuffer();
        const feathered16 = await blendFeatheredTile(ai16.data, skSub, cEdges, featherPx * 4, 84);
        tileMap.set(k16, { z: 16, x: x * 4 + dx, y: y * 4 + dy, data: feathered16 });
        count16++;
      }
    }
  }

  console.log(`  Feathered AI perimeter seam (${featherPx}px @ z14): z14=${count14}, z15=${count15}, z16=${count16}`);
}
