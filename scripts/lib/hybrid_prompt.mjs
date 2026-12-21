// scripts/lib/hybrid_prompt.mjs
//
// The prompt that is actually sent for a cell when both prompt sources are kept.
//
//   base    the preflight class prompt (lib/prompts.mjs): it carries the routing,
//           the per-cell verified-water clause, the anti-reference-copy rule and
//           the canonical full-bleed clause.
//   detail  the theme prompt's style description (lib/themes.mjs), filtered so it
//           cannot introduce a noun the class forbids.
//
// The audit is the point. preflight audits the string IT builds; if a run sends
// something else, W5/W6/W7/F2 silently stop applying. So the final string - the
// one that will be paid for - is audited here, and a failure is fatal before any
// credit is spent.

import { auditPrompt, WATER_WORDS, LAND_OBJECT_WORDS } from "./preflight.mjs";

// Which noun families a class may never gain from the appended detail.
//
// FOREST also forbids urban nouns: the class is "foliage only, no urban nouns,
// no water nouns" (lib/prompts.mjs). The shared audit only checks water words on
// a FOREST cell, so the filter is where that intent is enforced.
const FORBIDDEN_BY_CLASS = {
  LAND: [WATER_WORDS, LAND_OBJECT_WORDS],
  FOREST: [WATER_WORDS, LAND_OBJECT_WORDS],
  WATER_ONLY: [LAND_OBJECT_WORDS],
  WATER_STYLE: [LAND_OBJECT_WORDS],
};

function wordCount(s) {
  return String(s).trim().split(/\s+/).filter(Boolean).length;
}

function cleanJoin(phrases) {
  const out = phrases.slice();
  out[0] = out[0].replace(/^and\s+/i, "");
  return out.join(", ");
}

/**
 * The part of a theme prompt that is safe to append for this class.
 *
 * - the leading "Transform ..." sentence is dropped: the base already carries
 *   the transform instruction, and two of them contradict each other;
// - the theme's own full-bleed sentence is dropped: the base carries the
//   canonical FULL_BLEED_CLAUSE that F2 checks for;
 * - the style description ("Render ...") is filtered phrase by phrase, so one
 *   forbidden noun costs one phrase instead of the whole description;
 * - any other sentence is kept whole or dropped whole, never partially - a
 *   half-instruction is worse than none.
 */
export function classSafeThemeDetail({ themePrompt, promptClass }) {
  const forbidden = FORBIDDEN_BY_CLASS[promptClass] || [];
  const text = String(themePrompt || "")
    .replace(/\bimage 0\b/g, "input_image_0")
    .replace(/\bimage 1\b/g, "input_image_1");
  const sentences = text.split(/(?<=\.)\s+/).map((s) => s.trim()).filter(Boolean);
  const kept = [];
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    if (i === 0 && /^Transform\b/i.test(s)) continue;
    if (/^Full-bleed\b/i.test(s)) continue;
    const hits = forbidden.some((re) => re.test(s));
    if (/^Render\b/i.test(s)) {
      const phrases = s.split(/,\s*/).map((p) => p.trim()).filter(Boolean);
      const safe = phrases.filter((p) => !forbidden.some((re) => re.test(p)) && wordCount(p) >= 3);
      if (safe.length) kept.push(cleanJoin(safe).replace(/\.$/, ""));
      continue;
    }
    if (hits) continue;
    kept.push(s.replace(/\.$/, ""));
  }
  return kept.length ? kept.join(". ") + "." : "";
}

/**
 * Build the exact string to send, and audit it.
 *
 //   mode "hybrid"    preflight base + class-safe theme detail, audited
 //   mode "preflight" preflight base only, audited
 //   mode "theme"     theme prompt with the pipeline's water suffix, not audited
 //                    (the legacy behaviour, kept for comparison)
 */
export function buildRunPrompt({ mode = "hybrid", cell, themePrompt, hasWater = false, waterSuffix = "" }) {
  const m = String(mode || "hybrid").toLowerCase();
  if (m === "theme") {
    const prompt = String(themePrompt || "") + (hasWater ? String(waterSuffix || "") : "");
    return { prompt, mode: m, audited: false, ok: true, audit: null, detail: "" };
  }
  const base = cell && cell.prompt ? String(cell.prompt) : "";
  if (!base) {
    throw new Error("[prompt] no preflight prompt for this cell - run preflight before rendering");
  }
  const promptClass = (cell && cell.promptClass) || "LAND";
  const bridgesOverWaterVerified = !!(cell && cell.hasBridgesOverWater);
  const detail = m === "hybrid" ? classSafeThemeDetail({ themePrompt, promptClass }) : "";
  const prompt = detail ? base + " Style detail: " + detail : base;
  const audit = auditPrompt({ promptClass, prompt, bridgesOverWaterVerified });
  return { prompt, mode: m, audited: true, ok: audit.ok === true, audit, detail, promptClass };
}
