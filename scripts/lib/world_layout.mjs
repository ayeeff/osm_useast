// scripts/lib/world_layout.mjs
// World-anchored deterministic helpers shared by whitebox + style renderers.
// Coordinates passed here are usually "local cell pixels" plus a world origin so
// adjacent cells hash/sample the same detail across tile boundaries.

export function hashU32(x, y, salt = 0) {
  let h = (Math.imul((x | 0) + 0x7f4a7c15, 0x9e3779b1) ^ Math.imul((y | 0) + 0x85ebca6b, 0xc2b2ae35) ^ (salt | 0)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export function hash01(x, y, salt = 0) {
  return hashU32(x, y, salt) / 4294967296;
}

export function hashSigned(x, y, salt = 0) {
  return hash01(x, y, salt) * 2 - 1;
}

export function mulberry32(seed) {
  let a = (seed | 0) >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministic stream keyed by an integer world cell (x14, y14) and salt.
export function worldSeed(...parts) {
  let h = 0x9e3779b9;
  for (const p of parts) {
    h ^= (typeof p === "number" ? p : hashString(String(p))) + 0x9e3779b9 + ((h << 6) >>> 0) + (h >>> 2);
    h >>>= 0;
  }
  return h >>> 0;
}

export function hashString(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 3266489917) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) || 1;
}

// Merge road/transportation layers from a neighborhood into one synthetic layer
// whose coordinates are in pixels local to the centre cell. Neighbour tiles are
// offset by (gx*cellPx, gy*cellPx), so adjacent cells see identical world geometry.
export function combineLineLayers(entries, cellPx = 1024) {
  const features = [];
  const seenSeg = new Set();
  for (const ent of entries) {
    const layer = ent && (ent.layer || ent);
    if (!layer) continue;
    const gx = ent && ent.gx != null ? ent.gx : 0;
    const gy = ent && ent.gy != null ? ent.gy : 0;
    const ox = gx * cellPx, oy = gy * cellPx;
    const sc = cellPx / layer.extent;
    for (let i = 0; i < layer.length; i++) {
      const ft = layer.feature(i);
      if (!ft || ft.type !== 2) continue;
      const props = ft.properties || {};
      const geom0 = ft.loadGeometry();
      const geom = [];
      for (const line of geom0) {
        const out = [];
        for (const pt of line) out.push({ x: pt.x * sc + ox, y: pt.y * sc + oy });
        if (out.length >= 2) geom.push(out);
      }
      if (!geom.length) continue;
      // Drop exact duplicate edge segments repeated by clipped tile boundaries.
      const sig = geom.map((line) => line.map((p) => Math.round(p.x) + "," + Math.round(p.y)).join(";")).join("|") + "|" + (props.class || "") + "|" + (props.subtype || "");
      if (seenSeg.has(sig)) continue;
      seenSeg.add(sig);
      features.push({ type: 2, properties: props, geom });
    }
  }
  return {
    extent: cellPx,
    get length() { return features.length; },
    feature(i) {
      const f = features[i];
      if (!f) return null;
      return {
        type: f.type,
        properties: f.properties,
        loadGeometry() { return f.geom.map((line) => line.map((p) => ({ x: p.x, y: p.y }))); },
      };
    },
  };
}

// Sample points along road segments at a fixed spacing anchored to world
// coordinates (rather than to the clipped segment start). Adjacent cells and
// adjacent clipped tile segments therefore produce identical candidate points.
export function sampleSegmentsWorld(segments, step, cellPx, originX, originY, marginPx = 24) {
  const out = new Map();
  for (const s of segments) {
    const len = s.len != null ? s.len : Math.hypot(s.dx, s.dy);
    if (!(len > 0.01)) continue;
    const ux = s.dx / len, uy = s.dy / len;
    const awx = s.ax + originX, awy = s.ay + originY;
    const sA = awx * ux + awy * uy;
    const sB = sA + len;
    const k0 = Math.floor(Math.min(sA, sB) / step) - 1;
    const k1 = Math.ceil(Math.max(sA, sB) / step) + 1;
    for (let k = k0; k <= k1; k++) {
      const pos = k * step;
      const t = (pos - sA) / len;
      if (t < -1e-6 || t > 1 + 1e-6) continue;
      const lx = s.ax + s.dx * t, ly = s.ay + s.dy * t;
      if (lx < -marginPx || lx > cellPx + marginPx || ly < -marginPx || ly > cellPx + marginPx) continue;
      const wx = lx + originX, wy = ly + originY;
      const key = Math.round(wx) + "," + Math.round(wy);
      if (!out.has(key)) out.set(key, { key, x: lx, y: ly, wx, wy, ux, uy, t, seg: s });
    }
  }
  return [...out.values()];
}

// Deduplicate nodes across combined layers; keys are world-grid snapped so a
// junction vertex repeated by tile clipping is counted once per distinct arm.
export function collectNodesFromSegments(segments, cellPx, originX, originY, gridPx = 5) {
  const nodeMap = new Map();
  const add = (px, py, segKey, major) => {
    const key = Math.round((px + originX) / gridPx) + "," + Math.round((py + originY) / gridPx);
    let rec = nodeMap.get(key);
    if (!rec) { rec = { x: 0, y: 0, n: 0, arms: new Set(), major: false }; nodeMap.set(key, rec); }
    rec.x += px; rec.y += py; rec.n++;
    rec.arms.add(segKey);
    if (major) rec.major = true;
  };
  for (const s of segments) {
    const segKey = Math.round(s.ax) + "," + Math.round(s.ay) + "," + Math.round(s.bx) + "," + Math.round(s.by);
    add(s.ax, s.ay, segKey, s.major);
    add(s.bx, s.by, segKey, s.major);
  }
  const out = [];
  for (const rec of nodeMap.values()) {
    if (!rec.n) continue;
    out.push({ x: rec.x / rec.n, y: rec.y / rec.n, deg: rec.arms.size, major: rec.major });
  }
  return out;
}
