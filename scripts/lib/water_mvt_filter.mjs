/**
 * scripts/lib/water_mvt_filter.mjs
 *
 * Selective OSM/Protomaps MVT decoder and geometric open-water filter.
 * Masks ONLY large, unimpeded open water passages (seas, oceans, wide bays,
 * and massive open lakes). Explicitly excludes urban rivers, canals, streams,
 * ponds, basins, docks, reservoirs, fountains, and swimming pools, AND cuts
 * out OSM road/rail bridge corridors (`is_bridge`) so AI-rendered bridges are
 * never overwritten by the synthetic water filter.
 */

import zlib from "node:zlib";
import sharp from "sharp";

const EXCLUDED_WATER_DETAILS = new Set([
  "river", "riverbank", "canal", "stream", "drain", "ditch",
  "basin", "pond", "reservoir", "moat", "lock", "oxbow",
  "reflecting_pool", "wastewater", "fishpond", "salt_pond",
  "harbour", "harbor", "marina", "dock", "pier", "berth",
  "turning_basin", "water_park", "fountain", "swimming_pool",
  "wetland", "marsh", "swamp", "mud", "tidalflat",
]);

const LARGE_OPEN_WATER_DETAILS = new Set([
  "", "sea", "ocean", "bay", "strait", "gulf", "lagoon", "lake",
]);

const GRID = 128; // 8px/cell @ 1024px for fast exact distance transforms

export function readVarint(buf, pos) {
  let val = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    val += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { val, pos };
}

export function skipField(buf, pos, wireType) {
  if (wireType === 0) return readVarint(buf, pos).pos;
  if (wireType === 1) return pos + 8;
  if (wireType === 2) {
    const { val, pos: p2 } = readVarint(buf, pos);
    return p2 + val;
  }
  if (wireType === 5) return pos + 4;
  return buf.length;
}

function zigzag(n) {
  return (n >>> 1) ^ -(n & 1);
}

function parseMvtValue(buf, start, end) {
  let pos = start;
  while (pos < end) {
    const t = readVarint(buf, pos);
    pos = t.pos;
    const fn = t.val >>> 3;
    const wt = t.val & 7;
    if (fn === 1 && wt === 2) {
      const len = readVarint(buf, pos);
      return buf.subarray(len.pos, len.pos + len.val).toString("utf8");
    }
    if (fn === 4 || fn === 5) return readVarint(buf, pos).val;
    if (fn === 6) return zigzag(readVarint(buf, pos).val);
    if (fn === 7) return Boolean(readVarint(buf, pos).val);
    pos = skipField(buf, pos, wt);
  }
  return null;
}

export function decodeGeometryPath(buf, geomStart, geomEnd, closeRings) {
  const cmds = [];
  let p = geomStart;
  while (p < geomEnd) {
    const v = readVarint(buf, p);
    cmds.push(v.val >>> 0);
    p = v.pos;
  }
  let cx = 0, cy = 0, i = 0, d = "";
  while (i < cmds.length) {
    const cmdInt = cmds[i++];
    const cmdId = cmdInt & 0x7;
    const count = cmdInt >>> 3;
    if (cmdId === 1) {
      for (let k = 0; k < count && i + 1 < cmds.length; k++) {
        cx += zigzag(cmds[i++]);
        cy += zigzag(cmds[i++]);
        d += `M${cx} ${cy}`;
      }
    } else if (cmdId === 2) {
      for (let k = 0; k < count && i + 1 < cmds.length; k++) {
        cx += zigzag(cmds[i++]);
        cy += zigzag(cmds[i++]);
        d += `L${cx} ${cy}`;
      }
    } else if (cmdId === 7 && closeRings) {
      d += "Z";
    }
  }
  return d;
}

export function parseFeature(buf, start, end, keys, values) {
  let pos = start, geomType = 0, geomStart = -1, geomEnd = -1;
  const props = {};
  while (pos < end) {
    const tag = readVarint(buf, pos);
    pos = tag.pos;
    const fieldNum = tag.val >>> 3;
    const wireType = tag.val & 7;
    if (fieldNum === 2 && wireType === 2) {
      const len = readVarint(buf, pos);
      const tEnd = len.pos + len.val;
      let tp = len.pos;
      while (tp < tEnd) {
        const ki = readVarint(buf, tp);
        tp = ki.pos;
        if (tp >= tEnd) break;
        const vi = readVarint(buf, tp);
        tp = vi.pos;
        if (keys[ki.val] !== undefined) props[keys[ki.val]] = values[vi.val];
      }
      pos = tEnd;
    } else if (fieldNum === 3 && wireType === 0) {
      const v = readVarint(buf, pos);
      geomType = v.val;
      pos = v.pos;
    } else if (fieldNum === 4 && wireType === 2) {
      const len = readVarint(buf, pos);
      geomStart = len.pos;
      geomEnd = len.pos + len.val;
      pos = geomEnd;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { geomType, geomStart, geomEnd, props };
}

export function parseLayer(buf, start, end) {
  let pos = start, name = "", extent = 4096;
  const keys = [], values = [], featureSlices = [];
  while (pos < end) {
    const tag = readVarint(buf, pos);
    pos = tag.pos;
    const fieldNum = tag.val >>> 3;
    const wireType = tag.val & 7;
    if (fieldNum === 1 && wireType === 2) {
      const len = readVarint(buf, pos);
      name = buf.subarray(len.pos, len.pos + len.val).toString("utf8");
      pos = len.pos + len.val;
    } else if (fieldNum === 5 && wireType === 0) {
      const v = readVarint(buf, pos);
      extent = v.val || 4096;
      pos = v.pos;
    } else if (fieldNum === 2 && wireType === 2) {
      const len = readVarint(buf, pos);
      featureSlices.push([len.pos, len.pos + len.val]);
      pos = len.pos + len.val;
    } else if (fieldNum === 3 && wireType === 2) {
      const len = readVarint(buf, pos);
      keys.push(buf.subarray(len.pos, len.pos + len.val).toString("utf8"));
      pos = len.pos + len.val;
    } else if (fieldNum === 4 && wireType === 2) {
      const len = readVarint(buf, pos);
      values.push(parseMvtValue(buf, len.pos, len.pos + len.val));
      pos = len.pos + len.val;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { name, extent, keys, values, featureSlices };
}

/**
 * Decode open-water polygons (`oceanPaths`, `largeWaterPaths`) and road/rail
 * bridge centerlines (`bridges`) from a raw (or gzipped) Protomaps MVT tile.
 */
export function decodeWaterAndBridgesFromMvt(rawBuf) {
  if (!rawBuf || rawBuf.length < 2) {
    return { extent: 4096, oceanPaths: [], largeWaterPaths: [], bridges: [] };
  }
  const buf = rawBuf[0] === 0x1f && rawBuf[1] === 0x8b ? zlib.gunzipSync(rawBuf) : rawBuf;
  let pos = 0, extent = 4096;
  const oceanPaths = [], largeWaterPaths = [], bridges = [];

  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.pos;
    const fieldNum = tag.val >>> 3;
    const wireType = tag.val & 7;
    if (fieldNum === 3 && wireType === 2) {
      const len = readVarint(buf, pos);
      const layerEnd = len.pos + len.val;
      const layer = parseLayer(buf, len.pos, layerEnd);
      if (layer.name === "water") {
        extent = layer.extent;
        for (const [fStart, fEnd] of layer.featureSlices) {
          const f = parseFeature(buf, fStart, fEnd, layer.keys, layer.values);
          if (f.geomType !== 3 || f.geomStart < 0) continue;
          const kind = String(f.props.kind || "").toLowerCase();
          const detail = String(f.props.kind_detail || "").toLowerCase();
          if (kind !== "ocean" && kind !== "water") continue;
          if (EXCLUDED_WATER_DETAILS.has(detail)) continue;
          const d = decodeGeometryPath(buf, f.geomStart, f.geomEnd, true);
          if (!d) continue;
          if (kind === "ocean") oceanPaths.push(d);
          else if (LARGE_OPEN_WATER_DETAILS.has(detail)) largeWaterPaths.push(d);
        }
      } else if (layer.name === "roads") {
        for (const [fStart, fEnd] of layer.featureSlices) {
          const f = parseFeature(buf, fStart, fEnd, layer.keys, layer.values);
          if (f.geomType !== 2 || f.geomStart < 0) continue;
          const isBridge =
            f.props.is_bridge === true ||
            f.props.bridge === true ||
            f.props.bridge === "yes" ||
            String(f.props.kind_detail || "").toLowerCase() === "bridge";
          if (!isBridge) continue;
          const d = decodeGeometryPath(buf, f.geomStart, f.geomEnd, false);
          if (!d) continue;
          const kind = String(f.props.kind || "").toLowerCase();
          const width =
            kind === "highway" || kind === "motorway" || kind === "trunk" ? 38
              : kind === "major_road" || kind === "primary" || kind === "secondary" || kind === "rail" ? 30
                : 22;
          bridges.push({ d, width, extent: layer.extent });
        }
      }
      pos = layerEnd;
    } else {
      pos = skipField(buf, pos, wireType);
    }
  }
  return { extent, oceanPaths, largeWaterPaths, bridges };
}

/**
 * Exact O(w*h) 2D Euclidean distance transform (Felzenszwalb & Huttenlocher).
 * `bin[i] === 0` is obstacle (land/bridge), `bin[i] === 1` is water.
 * Tile borders are NOT treated as obstacles so open seas retain true coast distance.
 */
function distanceToObstacle(bin, w, h) {
  const INF = 1e9;
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = bin[i] ? INF : 0;

  const maxN = Math.max(w, h);
  const v = new Int32Array(maxN);
  const z = new Float32Array(maxN + 1);
  const f = new Float32Array(maxN);
  const out = new Float32Array(maxN);

  const dt1d = (n) => {
    let k = 0;
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s;
      while (true) {
        const r = v[k];
        s = (f[q] + q * q - (f[r] + r * r)) / (2 * (q - r));
        if (s > z[k]) break;
        k--;
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      const dq = q - v[k];
      out[q] = dq * dq + f[v[k]];
    }
  };

  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = g[y * w + x];
    dt1d(h);
    for (let y = 0; y < h; y++) g[y * w + x] = out[y];
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) f[x] = g[row + x];
    dt1d(w);
    for (let x = 0; x < w; x++) g[row + x] = Math.sqrt(out[x]);
  }
  return g;
}

function markWideBorderRuns(bin, w, h, minRun) {
  const wide = new Uint8Array(w * h);
  const scan = (indices) => {
    let start = -1;
    for (let i = 0; i <= indices.length; i++) {
      const ok = i < indices.length && bin[indices[i]] === 1;
      if (ok && start < 0) start = i;
      else if (!ok && start >= 0) {
        if (i - start >= minRun) {
          for (let j = start; j < i; j++) wide[indices[j]] = 1;
        }
        start = -1;
      }
    }
  };
  const top = [], bot = [], left = [], right = [];
  for (let x = 0; x < w; x++) { top.push(x); bot.push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { left.push(y * w); right.push(y * w + (w - 1)); }
  scan(top); scan(bot); scan(left); scan(right);
  return wide;
}

/**
 * Keep only wide, unimpeded open-water passages from a raw 1024x1024 water mask:
 *  - `ocean`: morphological opening (R=5 cells ≈ 40px) + wide border continuity.
 *  - `largeWater`: requires massive unobstructed expanse touching a tile edge
 *    (Great Lakes, wide lagoons, open harbours), rejecting urban basins/lakes.
 */
export async function filterWideOpenWaterMask(rawMask, bridgeMask, size, mode) {
  const { data: smallWater } = await sharp(Buffer.from(rawMask), {
    raw: { width: size, height: size, channels: 1 },
  })
    .resize(GRID, GRID, { fit: "fill", kernel: "nearest" })
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });

  let smallBridge = null;
  if (bridgeMask) {
    const res = await sharp(Buffer.from(bridgeMask), {
      raw: { width: size, height: size, channels: 1 },
    })
      .resize(GRID, GRID, { fit: "fill", kernel: "nearest" })
      .extractChannel(0)
      .raw()
      .toBuffer({ resolveWithObject: true });
    smallBridge = res.data;
  }

  const bin = new Uint8Array(GRID * GRID);
  let waterCells = 0;
  for (let i = 0; i < bin.length; i++) {
    if (smallWater[i] >= 128 && (!smallBridge || smallBridge[i] < 128)) {
      bin[i] = 1;
      waterCells++;
    }
  }
  if (waterCells === 0) return new Uint8Array(size * size);
  if (waterCells === bin.length) return Uint8Array.from(rawMask);

  const dist = distanceToObstacle(bin, GRID, GRID);
  const openR = mode === "ocean" ? 5 : 10;
  const wideBorder = markWideBorderRuns(bin, GRID, GRID, mode === "ocean" ? 12 : 36);
  const core = new Uint8Array(GRID * GRID);

  if (mode === "ocean") {
    for (let i = 0; i < bin.length; i++) {
      if (bin[i] && (dist[i] >= openR || (wideBorder[i] && dist[i] >= 2))) core[i] = 1;
    }
  } else {
    const visited = new Uint8Array(GRID * GRID);
    const queue = new Int32Array(GRID * GRID);
    for (let i = 0; i < bin.length; i++) {
      if (!bin[i] || visited[i]) continue;
      let head = 0, tail = 0, maxD = 0, hasWideEdge = false;
      queue[tail++] = i;
      visited[i] = 1;
      const comp = [];
      while (head < tail) {
        const cur = queue[head++];
        comp.push(cur);
        if (dist[cur] > maxD) maxD = dist[cur];
        if (wideBorder[cur]) hasWideEdge = true;
        const cx = cur % GRID;
        const cy = (cur - cx) / GRID;
        if (cx > 0 && bin[cur - 1] && !visited[cur - 1]) { visited[cur - 1] = 1; queue[tail++] = cur - 1; }
        if (cx + 1 < GRID && bin[cur + 1] && !visited[cur + 1]) { visited[cur + 1] = 1; queue[tail++] = cur + 1; }
        if (cy > 0 && bin[cur - GRID] && !visited[cur - GRID]) { visited[cur - GRID] = 1; queue[tail++] = cur - GRID; }
        if (cy + 1 < GRID && bin[cur + GRID] && !visited[cur + GRID]) { visited[cur + GRID] = 1; queue[tail++] = cur + GRID; }
      }
      const areaFrac = comp.length / bin.length;
      if ((hasWideEdge && maxD >= 22 && areaFrac >= 0.22) || (hasWideEdge && maxD >= 16 && areaFrac >= 0.35)) {
        for (const idx of comp) {
          if (dist[idx] >= openR || (wideBorder[idx] && dist[idx] >= 3)) core[idx] = 1;
        }
      }
    }
  }

  let coreCount = 0;
  for (let i = 0; i < core.length; i++) if (core[i]) coreCount++;
  if (coreCount === 0) return new Uint8Array(size * size);

  const invCore = new Uint8Array(GRID * GRID);
  for (let i = 0; i < core.length; i++) invCore[i] = core[i] ? 0 : 1;
  const distToCore = distanceToObstacle(invCore, GRID, GRID);
  const dilateR = openR + 1.5;

  const keptSmall = Buffer.alloc(GRID * GRID);
  for (let i = 0; i < keptSmall.length; i++) keptSmall[i] = distToCore[i] <= dilateR ? 255 : 0;

  const { data: keptFull } = await sharp(keptSmall, {
    raw: { width: GRID, height: GRID, channels: 1 },
  })
    .resize(size, size, { fit: "fill" })
    .extractChannel(0)
    .raw()
    .toBuffer({ resolveWithObject: true });

  const out = new Uint8Array(size * size);
  for (let i = 0; i < out.length; i++) out[i] = keptFull[i] >= 96 ? rawMask[i] : 0;
  return out;
}
