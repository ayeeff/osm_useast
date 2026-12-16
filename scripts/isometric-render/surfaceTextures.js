/**
 * Procedural 64x64 pixel-art surface & rooftop textures for MapLibre patterns.
 * Covers architectural roofs (mansard slate, HVAC gravel, terracotta, skylights, copper),
 * 3D-shaded pixel tree canopies & park lawns, and dappled water ripples.
 */

function hash2d(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = ((h ^ (h >> 13)) * 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967295;
}

function drawTreeCrown(ctx, cx, cy, r, size = 64) {
  const mask = size - 1;
  const sx = (cx + 2) & mask;
  const sy = (cy + 2) & mask;
  // Ground shadow (wrapped per pixel so 128x128 tiles stay seamless)
  ctx.fillStyle = "rgba(18, 38, 16, 0.48)";
  for (let dy = -r + 1; dy <= r - 1; dy++) {
    for (let dx = -r + 1; dx <= r - 1; dx++) {
      if (dx * dx + dy * dy <= r * r) {
        ctx.fillRect((sx + dx + size) & mask, (sy + dy + size) & mask, 1, 1);
      }
    }
  }

  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const dist = dx * dx + dy * dy;
      if (dist > r * r) continue;
      const px = (cx + dx + size) & mask;
      const py = (cy + dy + size) & mask;
      if (dx + dy < -r * 0.55) {
        ctx.fillStyle = "#9adb5c"; // Top-left sunlight crown
      } else if (dx + dy < r * 0.25) {
        ctx.fillStyle = "#62ab3b"; // Mid foliage
      } else if (dist > r * r * 0.65) {
        ctx.fillStyle = "#234a19"; // Dark canopy rim
      } else {
        ctx.fillStyle = "#3c7528"; // Shaded underside
      }
      ctx.fillRect(px, py, 1, 1);
    }
  }
}

function drawRoofTexture(spec, seed) {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = spec.base;
  ctx.fillRect(0, 0, size, size);

  // Subtle pixel gravel / tile courses
  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const r = hash2d(x, y, seed);
      if (r < 0.22) {
        ctx.fillStyle = spec.dark;
        ctx.fillRect(x, y, 2, 2);
      } else if (r > 0.82) {
        ctx.fillStyle = spec.light;
        ctx.fillRect(x, y, 2, 2);
      }
    }
  }

  // Architectural seams / standing zinc ribs or tile ridges
  if (spec.kind === "seamed") {
    for (let x = 0; x < size; x += 8) {
      ctx.fillStyle = spec.trimDark;
      ctx.fillRect(x, 0, 1, size);
      ctx.fillStyle = spec.trimLight;
      ctx.fillRect(x + 1, 0, 1, size);
    }
    // Mansard skylights / chimneys
    ctx.fillStyle = spec.trimDark;
    ctx.fillRect(11, 11, 10, 8);
    ctx.fillStyle = spec.accent;
    ctx.fillRect(10, 10, 10, 7);
    ctx.fillStyle = spec.trimDark;
    ctx.fillRect(43, 39, 9, 9);
    ctx.fillStyle = spec.accent;
    ctx.fillRect(42, 38, 9, 8);
  } else if (spec.kind === "skylight") {
    ctx.fillStyle = spec.trimDark;
    ctx.fillRect(8, 8, 48, 48);
    for (let ry = 10; ry < 54; ry += 11) {
      for (let rx = 10; rx < 54; rx += 11) {
        ctx.fillStyle = (rx + ry) % 22 === 0 ? spec.accent : spec.light;
        ctx.fillRect(rx, ry, 9, 9);
        ctx.fillStyle = "#cdeef7";
        ctx.fillRect(rx + 1, ry + 1, 3, 2);
      }
    }
  } else {
    // Parapet border + HVAC / penthouse units with cast shadow
    ctx.fillStyle = spec.trimLight;
    ctx.fillRect(0, 0, size, 2);
    ctx.fillRect(0, 0, 2, size);
    ctx.fillStyle = spec.trimDark;
    ctx.fillRect(0, size - 2, size, 2);
    ctx.fillRect(size - 2, 0, 2, size);

    ctx.fillStyle = spec.trimDark;
    ctx.fillRect(14, 15, 13, 10);
    ctx.fillStyle = spec.accent;
    ctx.fillRect(12, 13, 13, 10);
    ctx.fillStyle = spec.trimDark;
    ctx.fillRect(15, 16, 7, 4);

    ctx.fillStyle = spec.trimDark;
    ctx.fillRect(40, 41, 11, 11);
    ctx.fillStyle = spec.accent;
    ctx.fillRect(38, 39, 11, 11);
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawTreesDense() {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#2d5920";
  ctx.fillRect(0, 0, size, size);

  const crowns = [
    [8, 10, 6], [22, 8, 7], [38, 11, 6], [54, 9, 7],
    [14, 24, 7], [30, 22, 6], [46, 25, 7], [59, 23, 5],
    [7, 40, 6], [21, 39, 7], [37, 41, 6], [53, 38, 7],
    [14, 55, 7], [30, 54, 6], [46, 56, 7], [59, 55, 5],
  ];
  for (const [cx, cy, r] of crowns) {
    drawTreeCrown(ctx, cx, cy, r);
  }
  return ctx.getImageData(0, 0, size, size);
}

function drawParkLawn() {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  // Dappled park meadow without mechanical stripes
  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const r = hash2d(x, y, 701);
      ctx.fillStyle = r > 0.82 ? "#79b850" : r < 0.22 ? "#508f34" : "#60a13e";
      ctx.fillRect(x, y, 2, 2);
    }
  }

  // Organic multi-tree groves along edges & clearings (non-grid)
  const groves = [
    [12, 16, 7], [22, 12, 8], [31, 20, 6], [19, 25, 5],
    [72, 18, 8], [84, 14, 7], [92, 24, 6], [80, 29, 5],
    [110, 44, 7], [118, 55, 6], [104, 57, 5],
    [24, 68, 7], [34, 75, 8], [43, 66, 6], [28, 84, 5],
    [76, 86, 8], [88, 92, 7], [98, 82, 6], [83, 76, 5],
    [54, 110, 7], [65, 116, 6], [12, 114, 6],
  ];
  for (const [cx, cy, r] of groves) {
    drawTreeCrown(ctx, cx, cy, r, size);
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawGrassLight() {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const r = hash2d(x, y, 809);
      ctx.fillStyle = r < 0.25 ? "#5c993b" : r > 0.78 ? "#81bf56" : "#6ca846";
      ctx.fillRect(x, y, 2, 2);
    }
  }
  return ctx.getImageData(0, 0, size, size);
}

function drawWaterPixel() {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#265363";
  ctx.fillRect(0, 0, size, size);

  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 4) {
      const r = hash2d(x, y, 911);
      if (r < 0.14) {
        ctx.fillStyle = "#3c798c";
        ctx.fillRect(x, y, 3, 1);
      } else if (r > 0.90) {
        ctx.fillStyle = "#62a3b5";
        ctx.fillRect(x + 1, y, 2, 1);
      } else if (r > 0.50 && r < 0.60) {
        ctx.fillStyle = "#1b3d4a";
        ctx.fillRect(x, y + 1, 3, 1);
      }
    }
  }
  return ctx.getImageData(0, 0, size, size);
}

const ROOF_SPECS = [
  {
    id: "roof-slate-mansard",
    kind: "seamed",
    base: "#53677d",
    dark: "#46586b",
    light: "#697f96",
    trimDark: "#2f3c4a",
    trimLight: "#879cb3",
    accent: "#cfc7b4",
  },
  {
    id: "roof-gravel-hvac",
    kind: "hvac",
    base: "#8a877e",
    dark: "#75726a",
    light: "#9e9b91",
    trimDark: "#4a4843",
    trimLight: "#bab5a8",
    accent: "#c7c3b7",
  },
  {
    id: "roof-terracotta-tile",
    kind: "seamed",
    base: "#a65d44",
    dark: "#8f4d37",
    light: "#bf745a",
    trimDark: "#5e3021",
    trimLight: "#cf8b72",
    accent: "#d6cab8",
  },
  {
    id: "roof-glass-skylight",
    kind: "skylight",
    base: "#485866",
    dark: "#3b4954",
    light: "#5d8496",
    trimDark: "#26313a",
    trimLight: "#7c9db0",
    accent: "#72b3c7",
  },
  {
    id: "roof-copper-patina",
    kind: "seamed",
    base: "#588276",
    dark: "#476b61",
    light: "#71a193",
    trimDark: "#2e4a42",
    trimLight: "#8ebdb0",
    accent: "#c4ccc6",
  },
  {
    id: "roof-concrete-mech",
    kind: "hvac",
    base: "#7a7d82",
    dark: "#65686d",
    light: "#919499",
    trimDark: "#3e4145",
    trimLight: "#b5b8bd",
    accent: "#c4c7cc",
  },
];

export function registerSurfaceTextures(map) {
  ROOF_SPECS.forEach((spec, i) => {
    if (!map.hasImage(spec.id)) {
      map.addImage(spec.id, drawRoofTexture(spec, i + 301), { pixelRatio: 2 });
    }
  });
  if (!map.hasImage("surface-trees-dense")) {
    map.addImage("surface-trees-dense", drawTreesDense(), { pixelRatio: 2 });
  }
  if (!map.hasImage("surface-park-lawn")) {
    map.addImage("surface-park-lawn", drawParkLawn(), { pixelRatio: 2 });
  }
  if (!map.hasImage("surface-grass-light")) {
    map.addImage("surface-grass-light", drawGrassLight(), { pixelRatio: 2 });
  }
  if (!map.hasImage("surface-water-pixel")) {
    map.addImage("surface-water-pixel", drawWaterPixel(), { pixelRatio: 2 });
  }
}
