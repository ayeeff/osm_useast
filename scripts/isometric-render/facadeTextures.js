/**
 * Procedural 64x64 pixel-art facade textures for MapLibre fill-extrusion-pattern.
 * Generates 6 masonry/historic window facades and 6 colored glass curtainwalls
 * with deterministic pseudo-random lit windows, mullions, cornices, and reflections.
 */

function hash2d(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = ((h ^ (h >> 13)) * 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967295;
}

function drawMasonryFacade(spec, seed) {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  // Base stone / brick wall
  ctx.fillStyle = spec.wall;
  ctx.fillRect(0, 0, size, size);

  // Subtle vertical masonry courses
  for (let y = 0; y < size; y += 8) {
    ctx.fillStyle = spec.cornice;
    ctx.fillRect(0, y, size, 1);
    ctx.fillStyle = spec.wallAlt;
    ctx.fillRect(0, y + 1, size, 1);
  }

  // Rhythmic pixel windows (8 cols x 8 floors)
  for (let row = 0; row < 8; row++) {
    const wy = row * 8 + 2;
    for (let col = 0; col < 8; col++) {
      const wx = col * 8 + 2;
      const r = hash2d(col, row, seed);

      // Lintel / sill accent
      ctx.fillStyle = spec.sill;
      ctx.fillRect(wx - 1, wy + 5, 6, 1);

      // Window glass pane
      if (r < 0.14) {
        ctx.fillStyle = spec.lit; // Warm lit apartment/office window
      } else if (r < 0.42) {
        ctx.fillStyle = spec.glassMid;
      } else {
        ctx.fillStyle = spec.glassDark;
      }
      ctx.fillRect(wx, wy, 4, 5);

      // Center mullion / reflection glint
      ctx.fillStyle = spec.glint;
      ctx.fillRect(wx, wy, 1, 2);
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawGlassFacade(spec, seed) {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");

  // Base mullion steel/aluminum frame
  ctx.fillStyle = spec.mullion;
  ctx.fillRect(0, 0, size, size);

  // Horizontal spandrel bands (16 floors per 64px tile -> dense skyscraper grid)
  for (let row = 0; row < 16; row++) {
    const fy = row * 4;
    ctx.fillStyle = spec.spandrel;
    ctx.fillRect(0, fy, size, 1);

    for (let col = 0; col < 16; col++) {
      const fx = col * 4 + 1;
      const r = hash2d(col, row, seed);
      // Diagonal sky reflection band across curtainwall
      const diag = ((col + row) % 16) / 16;

      let color = spec.glassBase;
      if (r < 0.08) {
        color = spec.lit;
      } else if (diag > 0.22 && diag < 0.45) {
        color = spec.glassHighlight;
      } else if (r > 0.72) {
        color = spec.glassShadow;
      }

      ctx.fillStyle = color;
      ctx.fillRect(fx, fy + 1, 3, 3);

      // Crisp 1px top-left sky glint on reflective panes
      if (diag > 0.25 && diag < 0.40 && r >= 0.08) {
        ctx.fillStyle = spec.glint;
        ctx.fillRect(fx, fy + 1, 1, 1);
      }
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

const MASONRY_SPECS = [
  {
    id: "facade-brownstone",
    wall: "#ad8163",
    wallAlt: "#9c7256",
    cornice: "#6e4e3a",
    sill: "#c99f81",
    glassDark: "#2b3544",
    glassMid: "#43556d",
    lit: "#f0d082",
    glint: "#849ebd",
  },
  {
    id: "facade-brick",
    wall: "#b8715a",
    wallAlt: "#a6624d",
    cornice: "#6e3c2e",
    sill: "#d9c6b0",
    glassDark: "#2a3342",
    glassMid: "#425369",
    lit: "#f5dc93",
    glint: "#869fbf",
  },
  {
    id: "facade-limestone",
    wall: "#c7bca4",
    wallAlt: "#b8ac94",
    cornice: "#756d5d",
    sill: "#ded5c1",
    glassDark: "#2a3542",
    glassMid: "#43556b",
    lit: "#f0d48a",
    glint: "#829cb8",
  },
  {
    id: "facade-sandstone",
    wall: "#bd9c74",
    wallAlt: "#ab8b65",
    cornice: "#6e5840",
    sill: "#d6ba96",
    glassDark: "#28323e",
    glassMid: "#3e4e63",
    lit: "#ebd07f",
    glint: "#7a92ad",
  },
  {
    id: "facade-cream-deco",
    wall: "#d4c8ae",
    wallAlt: "#c4b79d",
    cornice: "#827865",
    sill: "#e8dec8",
    glassDark: "#2d3a4a",
    glassMid: "#495d75",
    lit: "#f2db94",
    glint: "#8ba6c4",
  },
  {
    id: "facade-concrete-mid",
    wall: "#9c988e",
    wallAlt: "#8c887e",
    cornice: "#57544d",
    sill: "#b5b0a6",
    glassDark: "#26313d",
    glassMid: "#3d4f63",
    lit: "#e3c578",
    glint: "#7892b0",
  },
];

const GLASS_SPECS = [
  {
    id: "facade-teal-glass",
    mullion: "#3a555e",
    spandrel: "#2c424a",
    glassBase: "#61a6b3",
    glassHighlight: "#95d6e0",
    glassShadow: "#447e87",
    lit: "#fae6a2",
    glint: "#c9f0f7",
  },
  {
    id: "facade-blue-glass",
    mullion: "#364b63",
    spandrel: "#28394d",
    glassBase: "#6796c2",
    glassHighlight: "#9cc5eb",
    glassShadow: "#4b7194",
    lit: "#fae59d",
    glint: "#d4ebff",
  },
  {
    id: "facade-emerald-glass",
    mullion: "#334f49",
    spandrel: "#263d38",
    glassBase: "#5aa18e",
    glassHighlight: "#8ad1be",
    glassShadow: "#407869",
    lit: "#f7e197",
    glint: "#c0f2e0",
  },
  {
    id: "facade-bronze-glass",
    mullion: "#54473e",
    spandrel: "#40352e",
    glassBase: "#a38971",
    glassHighlight: "#cfb69b",
    glassShadow: "#78624f",
    lit: "#ffea9e",
    glint: "#edd9c2",
  },
  {
    id: "facade-slate-glass",
    mullion: "#3b434f",
    spandrel: "#2c333d",
    glassBase: "#768899",
    glassHighlight: "#a8bac9",
    glassShadow: "#556473",
    lit: "#f5de95",
    glint: "#d4e3f0",
  },
  {
    id: "facade-silver-glass",
    mullion: "#4d5661",
    spandrel: "#38404a",
    glassBase: "#8a99a8",
    glassHighlight: "#b9c8d6",
    glassShadow: "#647280",
    lit: "#f5de93",
    glint: "#e1ebf5",
  },
];

export function registerFacadeTextures(map) {
  MASONRY_SPECS.forEach((spec, i) => {
    if (!map.hasImage(spec.id)) {
      map.addImage(spec.id, drawMasonryFacade(spec, i + 11), { pixelRatio: 2 });
    }
  });
  GLASS_SPECS.forEach((spec, i) => {
    if (!map.hasImage(spec.id)) {
      map.addImage(spec.id, drawGlassFacade(spec, i + 101), { pixelRatio: 2 });
    }
  });
}
