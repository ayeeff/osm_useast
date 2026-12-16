/**
 * Procedural Sinosphere 3D Pixel-Art textures (64x64 & 128x128) matched directly
 * to the color palette of D:\github\geo\isometric\asian2.jpg:
 *  - Teal-turquoise glazed pagoda roofs (#0d5c75, #157f9e, #1da1bf, #072430)
 *  - Vibrant vermilion-orange pillars & dougong brackets (#f74d28, #e63946)
 *  - Sunlit cream plaster & glowing amber-orange shoji panels (#fff8eb, #ff9f1c, #ffb703)
 *  - Cool lavender-slate stone stairs & courtyard paving (#7b849b, #9aa3b8) with sakura petals
 *  - Abundant pink sakura blossoms (#ffb4c2, #ff85a1) + deep cypress greens (#0d2e24, #388e3c)
 *  - Cerulean lake water (#146c94, #1d8cb8) with coral-peach sunset reflections (#f4978e)
 */

function hash2d(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
  h = ((h ^ (h >> 13)) * 1274126177) | 0;
  return ((h ^ (h >> 16)) >>> 0) / 4294967295;
}

function makeCtx(size) {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  return { canvas, ctx: canvas.getContext("2d") };
}

/* =========================================================================
 * FACADE TEXTURES (asian2.jpg pagoda & valley architecture)
 * ========================================================================= */

function drawPagodaVermilionFacade(seed) {
  const size = 64;
  const { ctx } = makeCtx(size);

  // Sunlit cream/white plaster wall (pagoda in asian2.jpg)
  ctx.fillStyle = "#fff4e6";
  ctx.fillRect(0, 0, size, size);

  for (let row = 0; row < 4; row++) {
    const y0 = row * 16;

    // Vibrant vermilion-orange dougong bracket beam
    ctx.fillStyle = "#9e1b14";
    ctx.fillRect(0, y0, size, 1);
    ctx.fillStyle = "#f74d28";
    ctx.fillRect(0, y0 + 1, size, 3);
    for (let bx = 0; bx < size; bx += 4) {
      ctx.fillStyle = "#ffb703";
      ctx.fillRect(bx + 1, y0 + 1, 2, 1);
    }

    // Vermilion red-orange pillars & glowing amber shoji doors
    for (let col = 0; col < 4; col++) {
      const x0 = col * 16;
      ctx.fillStyle = "#e63946";
      ctx.fillRect(x0, y0 + 4, 3, 12);
      ctx.fillStyle = "#f74d28";
      ctx.fillRect(x0 + 1, y0 + 4, 1, 12);

      const lit = hash2d(col, row, seed) < 0.78;
      ctx.fillStyle = "#b5171e";
      ctx.fillRect(x0 + 4, y0 + 5, 11, 10);
      ctx.fillStyle = lit ? "#ff9f1c" : "#fff4e6";
      ctx.fillRect(x0 + 5, y0 + 6, 9, 8);
      if (lit) {
        ctx.fillStyle = "#ffd166";
        ctx.fillRect(x0 + 6, y0 + 7, 7, 6);
      }
      ctx.fillStyle = "#e63946";
      ctx.fillRect(x0 + 9, y0 + 6, 1, 8);
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawStoneTerraceFacade(seed) {
  const size = 64;
  const { ctx } = makeCtx(size);

  // Lavender-slate ashlar retaining wall (foreground stairs/wall in asian2.jpg)
  ctx.fillStyle = "#7b849b";
  ctx.fillRect(0, 0, size, size);

  for (let y = 0; y < size; y += 8) {
    ctx.fillStyle = "#484f63";
    ctx.fillRect(0, y, size, 1);
    ctx.fillStyle = "#9aa3b8";
    ctx.fillRect(0, y + 1, size, 1);
    for (let x = (y % 16 === 0 ? 0 : 8); x < size; x += 16) {
      ctx.fillStyle = "#484f63";
      ctx.fillRect(x, y + 1, 1, 7);
    }
  }

  // Warm glowing lantern windows + vermilion frames
  for (let row = 0; row < 4; row++) {
    const wy = row * 16 + 4;
    for (let col = 0; col < 4; col++) {
      const wx = col * 16 + 3;
      const lit = hash2d(col, row, seed) < 0.65;
      ctx.fillStyle = "#e63946";
      ctx.fillRect(wx - 1, wy - 1, 12, 10);
      ctx.fillStyle = lit ? "#ffb703" : "#484f63";
      ctx.fillRect(wx, wy, 10, 8);
      if (lit) {
        ctx.fillStyle = "#fff3d1";
        ctx.fillRect(wx + 2, wy + 2, 6, 4);
      }
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawTempleVermilionFacade(seed) {
  const size = 64;
  const { ctx } = makeCtx(size);

  // Deep vermilion temple wall with bright orange-gold trim
  ctx.fillStyle = "#c1121f";
  ctx.fillRect(0, 0, size, size);

  for (let row = 0; row < 4; row++) {
    const y0 = row * 16;
    ctx.fillStyle = "#157f9e"; // Teal frieze matching pagoda roof
    ctx.fillRect(0, y0, size, 2);
    ctx.fillStyle = "#ffb703";
    ctx.fillRect(0, y0 + 2, size, 1);

    for (let col = 0; col < 4; col++) {
      const x0 = col * 16;
      ctx.fillStyle = "#f74d28";
      ctx.fillRect(x0, y0 + 3, 3, 13);
      ctx.fillStyle = "#780000";
      ctx.fillRect(x0 + 4, y0 + 4, 10, 11);
      ctx.fillStyle = "#ffb703";
      ctx.fillRect(x0 + 6, y0 + 6, 2, 2);
      ctx.fillRect(x0 + 10, y0 + 6, 2, 2);
      ctx.fillRect(x0 + 6, y0 + 10, 2, 2);
      ctx.fillRect(x0 + 10, y0 + 10, 2, 2);
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawTealGlassTower(seed) {
  const size = 64;
  const { ctx } = makeCtx(size);

  // Modern Sinosphere teal-blue & gold tower matching asian2.jpg palette
  ctx.fillStyle = "#0d5c75";
  ctx.fillRect(0, 0, size, size);

  for (let x = 0; x < size; x += 8) {
    ctx.fillStyle = "#f74d28"; // Subtle vermilion vertical fin
    ctx.fillRect(x, 0, 1, size);
    ctx.fillStyle = "#ffb703";
    ctx.fillRect(x + 1, 0, 1, size);
  }
  for (let y = 0; y < size; y += 8) {
    ctx.fillStyle = "#072430";
    ctx.fillRect(0, y, size, 2);
  }

  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const r = hash2d(col, row, seed);
      ctx.fillStyle = r < 0.25 ? "#ffb703" : (r < 0.65 ? "#1da1bf" : "#083b4c");
      ctx.fillRect(col * 8 + 2, row * 8 + 2, 6, 6);
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

/* =========================================================================
 * GLAZED ROOF TEXTURES (asian2.jpg signature teal-blue, indigo, imperial gold)
 * ========================================================================= */

function drawGlazedRoof(spec) {
  const size = 64;
  const { ctx } = makeCtx(size);

  ctx.fillStyle = spec.base;
  ctx.fillRect(0, 0, size, size);

  // Crisp curved tile ribs
  for (let x = 0; x < size; x += 8) {
    ctx.fillStyle = spec.valley;
    ctx.fillRect(x, 0, 2, size);
    ctx.fillStyle = spec.highlight;
    ctx.fillRect(x + 3, 0, 2, size);
  }

  for (let y = 0; y < size; y += 8) {
    ctx.fillStyle = spec.valley;
    ctx.fillRect(0, y, size, 1);
  }

  // Decorative ridge crest
  ctx.fillStyle = spec.ridge;
  ctx.fillRect(0, 0, size, 3);
  ctx.fillRect(0, 30, size, 3);
  ctx.fillStyle = spec.ridgeAccent;
  ctx.fillRect(0, 1, size, 1);
  ctx.fillRect(0, 31, size, 1);

  return ctx.getImageData(0, 0, size, size);
}

/* =========================================================================
 * LANDSCAPE & SURFACE TEXTURES (asian2.jpg sakura, cypress, cerulean lake)
 * ========================================================================= */

function drawTreeCrown(ctx, cx, cy, r, type, size = 128) {
  const mask = size - 1;
  ctx.fillStyle = "rgba(13, 46, 36, 0.42)";
  for (let dy = -r + 1; dy <= r - 1; dy++) {
    for (let dx = -r + 1; dx <= r - 1; dx++) {
      if (dx * dx + dy * dy <= r * r) {
        ctx.fillRect((cx + 2 + dx + size) & mask, (cy + 2 + dy + size) & mask, 1, 1);
      }
    }
  }

  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const dist = dx * dx + dy * dy;
      if (dist > r * r) continue;
      const px = (cx + dx + size) & mask;
      const py = (cy + dy + size) & mask;
      if (type === "sakura") {
        // Vivid sakura pink blossoms (asian2.jpg)
        if (dx + dy < -r * 0.4) ctx.fillStyle = "#ffd6e0";
        else if (dx + dy < r * 0.3) ctx.fillStyle = "#ff9ebb";
        else if (dist > r * r * 0.65) ctx.fillStyle = "#d6456b";
        else ctx.fillStyle = "#ff7597";
      } else if (type === "cypress") {
        // Deep dark cypress/pine cones (asian2.jpg left hillside)
        if (dx + dy < -r * 0.4) ctx.fillStyle = "#1b5e4a";
        else if (dist > r * r * 0.55) ctx.fillStyle = "#081f18";
        else ctx.fillStyle = "#0d2e24";
      } else {
        // Sunlit emerald & golden-lime foliage
        if (dx + dy < -r * 0.45) ctx.fillStyle = "#a5d66b";
        else if (dx + dy < r * 0.3) ctx.fillStyle = "#4ca650";
        else if (dist > r * r * 0.65) ctx.fillStyle = "#1b4d2e";
        else ctx.fillStyle = "#2e7d45";
      }
      ctx.fillRect(px, py, 1, 1);
    }
  }
}

function drawSakuraParkTexture() {
  const size = 128;
  const { ctx } = makeCtx(size);

  // Rich emerald garden lawn
  ctx.fillStyle = "#2e7d45";
  ctx.fillRect(0, 0, size, size);
  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const r = hash2d(x, y, 301);
      if (r < 0.24) {
        ctx.fillStyle = "#1b4d2e";
        ctx.fillRect(x, y, 2, 2);
      } else if (r > 0.82) {
        ctx.fillStyle = "#66bb6a";
        ctx.fillRect(x, y, 2, 2);
      }
    }
  }

  // Abundant sakura blossoms (55%) + cypress (25%) + emerald (20%)
  for (let i = 0; i < 28; i++) {
    const cx = Math.floor(hash2d(i, 7, 309) * size);
    const cy = Math.floor(hash2d(i, 19, 309) * size);
    const rad = 5 + Math.floor(hash2d(i, 31, 309) * 5);
    const pick = hash2d(i, 43, 309);
    const type = pick < 0.55 ? "sakura" : (pick < 0.80 ? "cypress" : "emerald");
    drawTreeCrown(ctx, cx, cy, rad, type, size);
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawCeruleanWaterTexture() {
  const size = 64;
  const { ctx } = makeCtx(size);

  // Cerulean lake water with coral-peach sunset shimmer (asian2.jpg)
  ctx.fillStyle = "#146c94";
  ctx.fillRect(0, 0, size, size);

  for (let y = 0; y < size; y += 4) {
    for (let x = 0; x < size; x += 6) {
      const r = hash2d(x, y, 405);
      if (r < 0.16) {
        ctx.fillStyle = "#f4978e"; // Sunset coral reflection
        ctx.fillRect(x, y, 4, 1);
      } else if (r < 0.36) {
        ctx.fillStyle = "#6ec4db"; // Bright cerulean ripple
        ctx.fillRect(x, y, 4, 1);
      } else if (r > 0.78) {
        ctx.fillStyle = "#0b4663";
        ctx.fillRect(x, y + 1, 5, 1);
      }
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

function drawCourtyardStoneTexture() {
  const size = 64;
  const { ctx } = makeCtx(size);

  // Cool lavender-slate stone paving with warm peach sunlight & sakura petals (asian2.jpg stairs)
  ctx.fillStyle = "#8b93a8";
  ctx.fillRect(0, 0, size, size);

  for (let y = 0; y < size; y += 8) {
    ctx.fillStyle = "#5a6275";
    ctx.fillRect(0, y, size, 1);
    for (let x = (y % 16 === 0 ? 0 : 8); x < size; x += 16) {
      ctx.fillStyle = "#697287";
      ctx.fillRect(x, y, 1, 8);
      const r = hash2d(x, y, 501);
      if (r < 0.28) {
        ctx.fillStyle = "#a3abc0";
        ctx.fillRect(x + 2, y + 2, 12, 4);
      } else if (r > 0.85) {
        ctx.fillStyle = "#f4c2a1"; // Warm sunlit stone slab
        ctx.fillRect(x + 2, y + 2, 12, 4);
      }
      // Fallen pink sakura petals
      if (hash2d(x, y, 777) < 0.25) {
        ctx.fillStyle = "#ff85a1";
        ctx.fillRect(x + 5, y + 4, 2, 1);
      }
    }
  }

  return ctx.getImageData(0, 0, size, size);
}

export function registerSinosphereTextures(map) {
  if (!map || map.__sinosphereTexturesRegistered) return;
  map.__sinosphereTexturesRegistered = true;

  const textures = [
    // Facades
    { name: "sino-facade-vermilion-dougong", fn: () => drawPagodaVermilionFacade(11) },
    { name: "sino-facade-siheyuan-gray", fn: () => drawStoneTerraceFacade(22) },
    { name: "sino-facade-temple-red", fn: () => drawTempleVermilionFacade(33) },
    { name: "sino-facade-glass-jade", fn: () => drawTealGlassTower(55) },

    // Glazed Roofs (asian2.jpg teal-turquoise primary + indigo + imperial gold)
    {
      name: "sino-roof-teal-pagoda",
      fn: () => drawGlazedRoof({
        base: "#157f9e",
        valley: "#072430",
        highlight: "#2cb5d4",
        ridge: "#f74d28",
        ridgeAccent: "#ffb703",
      }),
    },
    {
      name: "sino-roof-indigo-tile",
      fn: () => drawGlazedRoof({
        base: "#1b4965",
        valley: "#091e2c",
        highlight: "#3b7fa8",
        ridge: "#9aa3b8",
        ridgeAccent: "#fff4e6",
      }),
    },
    {
      name: "sino-roof-imperial-gold",
      fn: () => drawGlazedRoof({
        base: "#f59e0b",
        valley: "#92400e",
        highlight: "#ffd166",
        ridge: "#fff4e6",
        ridgeAccent: "#e63946",
      }),
    },
    {
      name: "sino-roof-jade-pavilion",
      fn: () => drawGlazedRoof({
        base: "#1b5e4a",
        valley: "#08291f",
        highlight: "#38a37f",
        ridge: "#f74d28",
        ridgeAccent: "#ffb703",
      }),
    },

    // Surfaces
    { name: "sino-sakura-park", fn: drawSakuraParkTexture },
    { name: "sino-water-jade", fn: drawCeruleanWaterTexture },
    { name: "sino-courtyard-stone", fn: drawCourtyardStoneTexture },
  ];

  for (const t of textures) {
    try {
      if (map.hasImage && map.hasImage(t.name)) continue;
      map.addImage(t.name, t.fn(), { pixelRatio: 1 });
    } catch (err) {
      console.warn(`Failed to register Sinosphere texture "${t.name}":`, err.message);
    }
  }
}
