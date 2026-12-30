// scripts/lib/style_ground_grade.mjs
// In-place RGB color-grading of the 1024x1024 whitebox-topdown base raster (roads, parks, water)
// BEFORE compositing per-building SVGs, so each art style's ground atmosphere matches its buildings
// and reference art (e.g. nocturnal gunmetal/cyan for cyberpunk, warm cream cobblestones for magical,
// emerald-teal waterways for rainforest, ink-wash harmony for sinosphere).

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : (v + 0.5) | 0);

export function gradeBaseGround(base, style, W = 1024, H = 1024) {
  if (!base || !style) return;
  const N = W * H;

  if (style === "cyberpunk") {
    // Nocturnal metallic gunmetal asphalt, dark bioluminescent teal-indigo parks, deep cyber-cyan water
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const r = base[o], g = base[o + 1], b = base[o + 2];
      const isWater = b > r + 24 && b > g - 6 && b > 95;
      const isPark = !isWater && g > r + 8 && g > b + 6;
      if (isWater) {
        base[o]     = clamp255(r * 0.14 + 6);
        base[o + 1] = clamp255(g * 0.36 + 18);
        base[o + 2] = clamp255(b * 0.54 + 34);
      } else if (isPark) {
        base[o]     = clamp255(r * 0.18 + 8);
        base[o + 1] = clamp255(g * 0.34 + 16);
        base[o + 2] = clamp255(b * 0.44 + 26);
      } else {
        // Asphalt / ground / rail -> cool dark midnight slate-indigo
        base[o]     = clamp255(r * 0.27 + 10);
        base[o + 1] = clamp255(g * 0.30 + 13);
        base[o + 2] = clamp255(b * 0.42 + 24);
      }
    }
    return;
  }

  if (style === "magical") {
    // Studio Ghibli sunlit atmosphere: warm cream/sand cobblestones, painterly sunlit greens, turquoise water
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const r = base[o], g = base[o + 1], b = base[o + 2];
      const isWater = b > r + 24 && b > g - 6 && b > 95;
      const isPark = !isWater && g > r + 8 && g > b + 6;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (isWater) {
        base[o]     = clamp255(r * 0.78 + 8);
        base[o + 1] = clamp255(g * 1.12 + 18);
        base[o + 2] = clamp255(b * 1.10 + 14);
      } else if (isPark) {
        base[o]     = clamp255(r * 1.07 + 8);
        base[o + 1] = clamp255(g * 1.08 + 8);
        base[o + 2] = clamp255(b * 0.86 + 2);
      } else if (sat < 26 && r < 145) {
        // Lift dark charcoal asphalt into warm sunlit cobblestone cream/limestone
        const l = (r + g + b) / 3;
        const lift = 92 + l * 0.72;
        base[o]     = clamp255(lift * 1.06);
        base[o + 1] = clamp255(lift * 1.01);
        base[o + 2] = clamp255(lift * 0.89);
      } else {
        base[o]     = clamp255(r * 1.05 + 6);
        base[o + 1] = clamp255(g * 1.03 + 4);
        base[o + 2] = clamp255(b * 0.94);
      }
    }
    return;
  }

  if (style === "rainforest") {
    // Solarpunk lush emerald parks, deep emerald-teal rivers, warm stone-slate roads
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const r = base[o], g = base[o + 1], b = base[o + 2];
      const isWater = b > r + 24 && b > g - 6 && b > 95;
      const isPark = !isWater && g > r + 8 && g > b + 6;
      if (isWater) {
        base[o]     = clamp255(r * 0.68);
        base[o + 1] = clamp255(g * 1.08 + 12);
        base[o + 2] = clamp255(b * 0.98 + 6);
      } else if (isPark) {
        base[o]     = clamp255(r * 0.86);
        base[o + 1] = clamp255(g * 1.12 + 8);
        base[o + 2] = clamp255(b * 0.78);
      } else {
        base[o]     = clamp255(r * 1.04 + 4);
        base[o + 1] = clamp255(g * 1.04 + 4);
        base[o + 2] = clamp255(b * 0.97);
      }
    }
    return;
  }

  if (style === "sinosphere") {
    // Subtle warm ink-wash parchment harmony + jade-tinted waterways
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      const r = base[o], g = base[o + 1], b = base[o + 2];
      const isWater = b > r + 24 && b > g - 6 && b > 95;
      if (isWater) {
        base[o]     = clamp255(r * 0.78 + 4);
        base[o + 1] = clamp255(g * 1.08 + 10);
        base[o + 2] = clamp255(b * 0.98 + 4);
      } else {
        base[o]     = clamp255(r * 1.03 + 3);
        base[o + 1] = clamp255(g * 1.01 + 2);
        base[o + 2] = clamp255(b * 0.95);
      }
    }
    return;
  }

  if (style === "isometric") {
    // Subtle warm sunlight lift for crisp architectural contrast
    for (let i = 0; i < N; i++) {
      const o = i * 3;
      base[o]     = clamp255(base[o] * 1.03 + 2);
      base[o + 1] = clamp255(base[o + 1] * 1.02 + 1);
      base[o + 2] = clamp255(base[o + 2] * 0.99);
    }
  }
}
