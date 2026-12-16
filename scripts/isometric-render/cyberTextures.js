/**
 * Procedural Night City Cyberpunk 3D Pixel-Art textures (128x128 @2x) for MapLibre
 * fill-extrusion buildings, inspired by:
 *  - D:\github\geo\isometric\cyber.jpg (Night City corporate monoliths: Arasaka, Data Inc,
 *    Softsys, steel X-bracing, glowing neon hexagons, holographic geisha/billboard facades,
 *    warm amber/teal micro-window grids, cyan/magenta penthouse trim)
 *  - D:\github\geo\isometric\cyber.png (Electric cobalt towers, glowing neon rings & roof domes)
 *  - D:\github\geo\isometric\cyber2.png (Rainy neon mid-rises, vertical kana/neon bar signs)
 */

const INK = "#060813";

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

/**
 * Low/Mid-rise Night City district blocks (8 stories per 128px tile = 16px/story):
 * Dark slate/indigo/obsidian concrete with recessed warm amber & cool cyan office windows,
 * neon katakana/pixel signboards, and glowing street-level night market storefronts.
 */
function drawNightCityLowRise(s, seed) {
  const size = 128;
  const { ctx } = makeCtx(size);
  ctx.fillStyle = s.wall;
  ctx.fillRect(0, 0, size, size);

  // Subtle horizontal concrete spandrel courses
  for (let y = 0; y < size; y += 16) {
    ctx.fillStyle = INK;
    ctx.fillRect(0, y, size, 2);
    ctx.fillStyle = s.spandrel;
    ctx.fillRect(0, y + 2, size, 2);
  }

  // Vertical structural pilasters every 16px
  for (let x = 0; x < size; x += 16) {
    ctx.fillStyle = s.pilaster;
    ctx.fillRect(x, 0, 2, size);
    ctx.fillStyle = INK;
    ctx.fillRect(x + 15, 0, 1, size);
  }

  // 7 upper stories of crisp apartment/office windows (y=0..111)
  for (let row = 0; row < 7; row++) {
    const fy = row * 16 + 5;
    const rowLitChance = hash2d(row, 17, seed) < 0.55 ? 0.68 : 0.32;
    for (let col = 0; col < 8; col++) {
      const wx = col * 16 + 3;
      const r = hash2d(col, row, seed);
      ctx.fillStyle = INK;
      ctx.fillRect(wx - 1, fy - 1, 12, 10);

      if (r < rowLitChance * 0.65) {
        // Warm amber / tungsten office window strip (like cyber.jpg lower/mid floors)
        ctx.fillStyle = s.litWarm;
        ctx.fillRect(wx, fy, 10, 8);
        ctx.fillStyle = "#fff7d6";
        ctx.fillRect(wx + 1, fy + 1, 4, 2);
      } else if (r < rowLitChance) {
        // Cool cyan/teal computer-screen lit room
        ctx.fillStyle = s.litCool;
        ctx.fillRect(wx, fy, 10, 8);
        ctx.fillStyle = "#d6feff";
        ctx.fillRect(wx + 1, fy + 1, 3, 2);
      } else {
        // Dark reflective night glass
        ctx.fillStyle = s.darkGlass;
        ctx.fillRect(wx, fy, 10, 8);
        ctx.fillStyle = s.glint;
        ctx.fillRect(wx + 1, fy + 1, 2, 3);
      }
      // Window mullion divider
      ctx.fillStyle = INK;
      ctx.fillRect(wx + 4, fy, 2, 8);
      ctx.fillRect(wx, fy + 4, 10, 1);
    }
  }

  // Vertical hanging neon sign (echoing cyber2.png & cyber.jpg street signs)
  const signX = ((seed % 3) * 2 + 1) * 16 + 4;
  ctx.fillStyle = INK;
  ctx.fillRect(signX - 2, 10, 10, 76);
  ctx.fillStyle = s.neonAccent;
  ctx.fillRect(signX - 1, 11, 8, 74);
  ctx.fillStyle = "#12091c";
  ctx.fillRect(signX, 12, 6, 72);
  for (let sy = 15; sy < 80; sy += 8) {
    ctx.fillStyle = sy % 16 === 15 ? "#ffffff" : s.neonAccent;
    ctx.fillRect(signX + 1, sy, 4, 4);
    ctx.fillRect(signX + 2, sy + 4, 2, 2);
  }

  // Ground-floor neon arcade (y=112..127)
  ctx.fillStyle = INK;
  ctx.fillRect(0, 112, size, 16);
  ctx.fillStyle = s.neonAccent;
  ctx.fillRect(0, 112, size, 2);
  for (let col = 0; col < 8; col++) {
    const sx = col * 16 + 2;
    const isNeonShop = hash2d(col, 91, seed) < 0.65;
    ctx.fillStyle = isNeonShop ? s.litWarm : s.neonSub;
    ctx.fillRect(sx, 116, 12, 10);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(sx + 2, 117, 6, 2);
    ctx.fillStyle = INK;
    ctx.fillRect(sx + 5, 116, 2, 10);
  }

  return ctx.getImageData(0, 0, size, size);
}

/**
 * High-rise Night City Megacorp Skyscraper Curtainwall (16 stories per 128px tile = 8px/story):
 * Inspired directly by cyber.jpg (DATA INC, SOFTSYS, ARASAKA, Hologram Geisha billboard,
 * structural steel X-bracing, glowing neon corner strips & horizontal penthouse crowns).
 */
function drawMegacorpSkyscraper(s, seed) {
  const size = 128;
  const { ctx } = makeCtx(size);
  ctx.fillStyle = s.base;
  ctx.fillRect(0, 0, size, size);

  // 16 dense skyscraper floors (8px per floor)
  for (let row = 0; row < 16; row++) {
    const fy = row * 8;
    ctx.fillStyle = INK;
    ctx.fillRect(0, fy, size, 2);
    ctx.fillStyle = s.spandrel;
    ctx.fillRect(0, fy + 2, size, 1);

    // Continuous office floor light bands (characteristic of cyber.jpg skyscrapers)
    const bandRoll = hash2d(row, 31, seed);
    const bandMode = bandRoll < 0.28 ? "warmBand" : bandRoll < 0.52 ? "coolBand" : "mixed";

    for (let col = 0; col < 16; col++) {
      const fx = col * 8 + 1;
      const r = hash2d(col, row, seed);

      let paneColor = s.glassDark;
      if (bandMode === "warmBand") {
        paneColor = r < 0.78 ? s.litWarm : s.glassMid;
      } else if (bandMode === "coolBand") {
        paneColor = r < 0.75 ? s.litCool : s.glassMid;
      } else {
        paneColor = r < 0.16 ? s.litWarm : r < 0.34 ? s.litCool : r < 0.65 ? s.glassMid : s.glassDark;
      }

      ctx.fillStyle = paneColor;
      ctx.fillRect(fx, fy + 3, 6, 4);

      if (paneColor === s.litWarm || paneColor === s.litCool) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(fx + 1, fy + 3, 2, 1);
      }
      ctx.fillStyle = INK;
      ctx.fillRect(fx + 6, fy, 1, 8);
    }
  }

  // Architectural exoskeleton / mega-features from cyber.jpg
  if (s.feature === "xbrace") {
    // Dark steel megastructure X-bracing across the tower face (left tower in cyber.jpg)
    ctx.strokeStyle = INK;
    ctx.lineWidth = 5;
    for (let by = 0; by < size; by += 64) {
      ctx.beginPath();
      ctx.moveTo(8, by + 2);
      ctx.lineTo(120, by + 62);
      ctx.moveTo(120, by + 2);
      ctx.lineTo(8, by + 62);
      ctx.stroke();

      ctx.strokeStyle = s.spandrel;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(8, by + 2);
      ctx.lineTo(120, by + 62);
      ctx.moveTo(120, by + 2);
      ctx.lineTo(8, by + 62);
      ctx.stroke();
      ctx.strokeStyle = INK;
      ctx.lineWidth = 5;
    }
  } else if (s.feature === "holo-ad") {
    // Giant glowing holographic cyber-billboard embedded on the facade (center tower in cyber.jpg)
    const bx = 28, by = 14, bw = 72, bh = 100;
    ctx.fillStyle = INK;
    ctx.fillRect(bx - 2, by - 2, bw + 4, bh + 4);
    ctx.fillStyle = "#1a0b2e";
    ctx.fillRect(bx, by, bw, bh);

    // Synthwave magenta/purple/cyan hologram gradient bars
    for (let y = 0; y < bh; y += 2) {
      const t = y / bh;
      ctx.fillStyle = t < 0.35 ? "#7928ca" : t < 0.7 ? "#ff0080" : "#00f0ff";
      ctx.fillRect(bx + 2, by + y, bw - 4, 1);
    }
    // Stylized high-contrast pixel visor/emblem in center of hologram
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(bx + 20, by + 28, 32, 36);
    ctx.fillStyle = "#ff0055";
    ctx.fillRect(bx + 28, by + 34, 16, 10);
    ctx.fillStyle = "#00f0ff";
    ctx.fillRect(bx + 14, by + 72, 44, 6);
    ctx.fillStyle = "#ffe600";
    ctx.fillRect(bx + 20, by + 82, 32, 4);

    // Bright neon cyan frame
    ctx.fillStyle = "#00f0ff";
    ctx.fillRect(bx, by, bw, 2);
    ctx.fillRect(bx, by + bh - 2, bw, 2);
    ctx.fillRect(bx, by, 2, bh);
    ctx.fillRect(bx + bw - 2, by, 2, bh);
  } else if (s.feature === "hex-spine") {
    // Central glowing vertical conduit + neon hexagon emblem (center-left spire in cyber.jpg)
    ctx.fillStyle = INK;
    ctx.fillRect(54, 0, 20, size);
    ctx.fillStyle = s.neonEdge;
    ctx.fillRect(62, 0, 4, size);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(63, 0, 2, size);

    // Glowing white/gold hexagon ring at mid-tower
    ctx.fillStyle = INK;
    ctx.fillRect(48, 48, 32, 32);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(52, 52, 24, 3);
    ctx.fillRect(52, 73, 24, 3);
    ctx.fillRect(52, 52, 3, 24);
    ctx.fillRect(73, 52, 3, 24);
    ctx.fillStyle = s.neonEdge;
    ctx.fillRect(50, 50, 28, 2);
    ctx.fillRect(50, 76, 28, 2);
  } else if (s.feature === "corp-logo") {
    // Vertical "DATA INC" / "ARASAKA" style glowing white/cyan corporate sign band + top crown logo
    ctx.fillStyle = INK;
    ctx.fillRect(14, 6, 16, 116);
    ctx.fillStyle = s.neonEdge;
    ctx.fillRect(15, 8, 14, 112);
    ctx.fillStyle = "#091326";
    ctx.fillRect(17, 10, 10, 108);
    for (let ly = 14; ly < 110; ly += 10) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(19, ly, 6, 6);
      ctx.fillStyle = s.neonEdge;
      ctx.fillRect(20, ly + 2, 4, 2);
    }
  }

  // Twin vertical neon edge ribs on tower corners (just like the blue/cyan/red edge LEDs in cyber.jpg)
  ctx.fillStyle = s.neonEdge;
  ctx.fillRect(1, 0, 3, size);
  ctx.fillRect(size - 4, 0, 3, size);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(2, 0, 1, size);

  // Glowing penthouse crown band at top of tile
  ctx.fillStyle = s.neonEdge;
  ctx.fillRect(0, 0, size, 3);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(4, 1, size - 8, 1);

  return ctx.getImageData(0, 0, size, size);
}

function drawNightCityRoof(s) {
  const size = 128;
  const { ctx } = makeCtx(size);
  ctx.fillStyle = s.base;
  ctx.fillRect(0, 0, size, size);

  for (let i = 0; i < size; i += 16) {
    ctx.fillStyle = INK;
    ctx.fillRect(0, i, size, 1);
    ctx.fillRect(i, 0, 1, size);
  }

  // Outer dark parapet + glowing neon perimeter LED strip
  ctx.fillStyle = INK;
  ctx.fillRect(0, 0, size, 4);
  ctx.fillRect(0, 0, 4, size);
  ctx.fillRect(0, size - 4, size, 4);
  ctx.fillRect(size - 4, 0, 4, size);

  ctx.fillStyle = s.neon;
  ctx.fillRect(4, 4, size - 8, 2);
  ctx.fillRect(4, 4, 2, size - 8);
  ctx.fillRect(4, size - 6, size - 8, 2);
  ctx.fillRect(size - 6, 4, 2, size - 8);

  if (s.kind === "helipad") {
    // Glowing corporate AV landing pad ring (cyber.png / cyber.jpg)
    const cx = 64, cy = 64;
    for (let y = 24; y <= 104; y += 2) {
      for (let x = 24; x <= 104; x += 2) {
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d2 >= 780 && d2 <= 1250) {
          ctx.fillStyle = d2 >= 940 && d2 <= 1080 ? "#ffffff" : s.neon;
          ctx.fillRect(x, y, 2, 2);
        }
      }
    }
    // Center 'H' insignia
    ctx.fillStyle = s.neon;
    ctx.fillRect(54, 52, 4, 24);
    ctx.fillRect(70, 52, 4, 24);
    ctx.fillRect(54, 62, 20, 4);
  } else {
    // Industrial HVAC chillers & neon server banks
    const boxes = [[20, 20, 34, 26], [72, 20, 34, 26], [24, 68, 80, 34]];
    for (const [bx, by, bw, bh] of boxes) {
      ctx.fillStyle = INK;
      ctx.fillRect(bx - 2, by - 2, bw + 4, bh + 4);
      ctx.fillStyle = s.dark;
      ctx.fillRect(bx, by, bw, bh);
      ctx.fillStyle = s.neon;
      ctx.fillRect(bx + 2, by + 2, bw - 4, 2);
      ctx.fillRect(bx + 4, by + bh - 6, bw - 8, 2);
    }
  }
  return ctx.getImageData(0, 0, size, size);
}

const LOWRISE_SPECS = [
  { id: "cyber-facade-indigo", wall: "#121726", spandrel: "#1d253b", pilaster: "#182033", darkGlass: "#0a0e1a", glint: "#233554", litWarm: "#f5b041", litCool: "#29d8ff", neonAccent: "#00f0ff", neonSub: "#ff2a85" },
  { id: "cyber-facade-violet", wall: "#181326", spandrel: "#281f3d", pilaster: "#211933", darkGlass: "#0c0917", glint: "#3b2854", litWarm: "#ffbe55", litCool: "#ff4da6", neonAccent: "#ff2a85", neonSub: "#00f0ff" },
  { id: "cyber-facade-cobalt", wall: "#0f1a2e", spandrel: "#192b4d", pilaster: "#14233d", darkGlass: "#080e1a", glint: "#26457a", litWarm: "#ffd166", litCool: "#00f0ff", neonAccent: "#38bdf8", neonSub: "#f59e0b" },
  { id: "cyber-facade-synth", wall: "#1b1429", spandrel: "#2e2145", pilaster: "#241a38", darkGlass: "#0d0917", glint: "#48326b", litWarm: "#ff9f43", litCool: "#52f7ff", neonAccent: "#e056fd", neonSub: "#00f0ff" },
  { id: "cyber-facade-midnight", wall: "#0d121f", spandrel: "#172036", pilaster: "#131a2b", darkGlass: "#070a12", glint: "#22304f", litWarm: "#f7c96f", litCool: "#48dbfb", neonAccent: "#00f0ff", neonSub: "#a855f7" },
  { id: "cyber-facade-magenta", wall: "#1f1224", spandrel: "#361e3d", pilaster: "#2b1730", darkGlass: "#110814", glint: "#542c61", litWarm: "#ffd166", litCool: "#00f0ff", neonAccent: "#ff007f", neonSub: "#38bdf8" },
  { id: "cyber-facade-navy", wall: "#101929", spandrel: "#1c2c47", pilaster: "#162338", darkGlass: "#080d17", glint: "#2b446e", litWarm: "#ffbe55", litCool: "#72ffff", neonAccent: "#f5b041", neonSub: "#00f0ff" },
  { id: "cyber-facade-plum", wall: "#161426", spandrel: "#262340", pilaster: "#1e1b33", darkGlass: "#0b0a14", glint: "#3b3663", litWarm: "#f5a623", litCool: "#52f7ff", neonAccent: "#ff5ec0", neonSub: "#52f7ff" },
];

const MEGACORP_SPECS = [
  { id: "cyber-glass-cobalt", feature: "xbrace", base: "#0b1324", spandrel: "#1a2c4e", glassDark: "#080e1c", glassMid: "#152747", litWarm: "#ffcf70", litCool: "#38e8ff", neonEdge: "#00f0ff" },
  { id: "cyber-glass-cyan", feature: "corp-logo", base: "#091826", spandrel: "#143552", glassDark: "#06101a", glassMid: "#112d45", litWarm: "#ffe49e", litCool: "#52f7ff", neonEdge: "#52f7ff" },
  { id: "cyber-glass-magenta", feature: "holo-ad", base: "#140f24", spandrel: "#2c1f4a", glassDark: "#0b0814", glassMid: "#22183b", litWarm: "#ffbe55", litCool: "#ff4da6", neonEdge: "#ff2a85" },
  { id: "cyber-glass-synth", feature: "hex-spine", base: "#0f1424", spandrel: "#202b4a", glassDark: "#090c17", glassMid: "#18213b", litWarm: "#fff0b8", litCool: "#48dbfb", neonEdge: "#ffe066" },
  { id: "cyber-glass-gold", feature: "corp-logo", base: "#12131f", spandrel: "#282a42", glassDark: "#0a0b12", glassMid: "#1d1f33", litWarm: "#ffc44d", litCool: "#29d8ff", neonEdge: "#ff3864" },
  { id: "cyber-glass-electric", feature: "holo-ad", base: "#0a1529", spandrel: "#17305c", glassDark: "#070f1f", glassMid: "#13294f", litWarm: "#ffd166", litCool: "#00f0ff", neonEdge: "#00f0ff" },
];

const ROOF_SPECS = [
  { id: "cyber-roof-holo-cyan", kind: "helipad", base: "#0d1324", dark: "#070a14", neon: "#00f0ff" },
  { id: "cyber-roof-holo-pink", kind: "helipad", base: "#161024", dark: "#0b0714", neon: "#ff2a85" },
  { id: "cyber-roof-hvac-cyan", kind: "hvac", base: "#0e1729", dark: "#080d17", neon: "#38e8ff" },
  { id: "cyber-roof-hvac-magenta", kind: "hvac", base: "#171126", dark: "#0c0814", neon: "#e056fd" },
  { id: "cyber-roof-hvac-gold", kind: "hvac", base: "#121524", dark: "#090b14", neon: "#ffc44d" },
];

export function registerCyberpunkTextures(map) {
  if (!map || typeof map.addImage !== "function") return;
  const add = (id, imgData) => {
    try {
      if (map.hasImage && map.hasImage(id)) map.removeImage(id);
      map.addImage(id, imgData, { pixelRatio: 2 });
    } catch (err) {}
  };
  LOWRISE_SPECS.forEach((s, i) => add(s.id, drawNightCityLowRise(s, 301 + i * 19)));
  MEGACORP_SPECS.forEach((s, i) => add(s.id, drawMegacorpSkyscraper(s, 401 + i * 23)));
  ROOF_SPECS.forEach((s) => add(s.id, drawNightCityRoof(s)));
}
