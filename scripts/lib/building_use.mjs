// scripts/lib/building_use.mjs
// Classifies Overture building features into 4 visual archetypes:
//   "sporting"    -> open-air stadiums, grandstands, arenas, sporting pavilions (NO solid roof!)
//   "retail"      -> shops, supermarkets, malls, markets (prominent awnings, fascia, skylight bays)
//   "commercial"  -> offices, towers, civic, hospitals, hotels, industrial (flat/curtain-wall/HVAC/dome)
//   "residential" -> houses, terraces, apartments (pitched/pagoda/storybook roofs, warm windows)
// Also provides shared open-air stadium grandstand SVG renderer parameterized per art style.

const SPORTING_CLASSES = new Set([
  "grandstand", "stadium", "sports_centre", "sports_hall",
  "arena", "pavilion", "bleachers", "riding_hall",
]);
const RETAIL_CLASSES = new Set([
  "retail", "supermarket", "mall", "kiosk", "shop", "marketplace", "department_store",
]);
const COMMERCIAL_SUBTYPES = new Set([
  "commercial", "civic", "medical", "education", "transportation", "industrial", "service", "military",
]);
const COMMERCIAL_CLASSES = new Set([
  "commercial", "office", "warehouse", "industrial", "hospital", "university", "hotel",
  "public", "civic", "train_station", "school", "college", "fire_station", "government",
  "parking", "factory", "manufacture", "hangar", "transportation",
]);
const RESIDENTIAL_CLASSES = new Set([
  "house", "apartments", "terrace", "detached", "semidetached_house", "bungalow",
  "dormitory", "residential", "cabin", "hut", "garage", "houseboat", "static_caravan",
]);

const SPORTING_NAME_RE = /\b(cricket ground|stadium|grandstand|velodrome|sports arena|members reserve|olympic stand|ponsford stand|shane warne stand|southern stand|northern stand|great southern stand|rod laver|margaret court|john cain|marvel stadium|wembley|twickenham|lord'?s|yankee stadium|citi field|madison square garden)\b/i;
const ENT_SPORT_RE = /\b(stand|stadium|arena|cricket|oval|bowl|velodrome|grandstand|pavilion|court|track|field)\b/i;

export function classifyBuildingUse(props, hgt = 0, areaM2 = 0) {
  const p = props || {};
  const sub = String(p.subtype || "").toLowerCase().trim();
  const cls = String(p.class || "").toLowerCase().trim();
  const name = String(p.names?.primary || p.name || "").trim();

  if (SPORTING_CLASSES.has(cls) || sub === "sports") return "sporting";
  if (sub === "entertainment" && ENT_SPORT_RE.test(name)) return "sporting";
  if (name && SPORTING_NAME_RE.test(name)) return "sporting";

  if (RETAIL_CLASSES.has(cls) || sub === "retail") return "retail";

  if (COMMERCIAL_SUBTYPES.has(sub) || COMMERCIAL_CLASSES.has(cls)) return "commercial";

  if (sub === "residential" || RESIDENTIAL_CLASSES.has(cls)) return "residential";

  // Fallback for untagged buildings: tall or large-footprint structures read as commercial
  if (hgt >= 18 || areaM2 >= 450) return "commercial";
  return "residential";
}

const f1 = (n) => String(Math.round(n * 10) / 10);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const polyD = (pts) => "M" + pts.map(p => f1(p.x) + "," + f1(p.y)).join("L") + "Z";
const ringsD = (rings) => rings.map(r => polyD(r)).join("");

// Style-matched color palettes for open-air sporting grounds / stadium grandstands
export const SPORTING_PALETTES = {
  isometric: {
    deck: "#d8d3cc", deckDark: "#b3aca3", seatA: "#3d6791", seatB: "#547ea6",
    aisle: "#ebe6df", rim: "#f2efea", truss: "#7a8086", ink: "#161713", light: "#fff8d6",
  },
  sinosphere: {
    deck: "#d9cfb8", deckDark: "#b5a68a", seatA: "#2f7a68", seatB: "#459680",
    aisle: "#f3ead0", rim: "#a35042", truss: "#c7a25a", ink: "#231f19", light: "#f8efca",
  },
  rainforest: {
    deck: "#d6b084", deckDark: "#a87e54", seatA: "#4c7a3d", seatB: "#6a994e",
    aisle: "#ebd5b3", rim: "#c88a5c", truss: "#785138", ink: "#262015", light: "#effbfe",
  },
  magical: {
    deck: "#e6dbc0", deckDark: "#c2b393", seatA: "#5b9a84", seatB: "#7bb8a2",
    aisle: "#f5ebd1", rim: "#6cb39a", truss: "#875f36", ink: "#2a2621", light: "#f2c864",
  },
  cyberpunk: {
    deck: "#21283d", deckDark: "#141a2b", seatA: "#1e4b63", seatB: "#2d6d8c",
    aisle: "#3e617c", rim: "#4de0e8", truss: "#646a73", ink: "#0c1222", light: "#4de0e8",
  },
};

// Render an open-air stadium grandstand / sporting bowl (NO solid house roof!):
// - Concrete/timber/stone concourse deck
// - Stepped concentric seating tiers with aisle stripes
// - Radial structural truss ribs across the seating bowl
// - Crisp open perimeter rim (cantilevered canopy edge only, interior seating stays exposed)
// - Floodlight masts on corners for tall grandstands
export function drawSportingGrandstandSvg(out, roofRings, rcX, rcY, rw, rh, hpx, styleName, rnd) {
  const pal = SPORTING_PALETTES[styleName] || SPORTING_PALETTES.isometric;
  const outer = roofRings[0];
  if (!outer || outer.length < 3) return;
  const minDim = Math.min(rw, rh);
  const scaleRing = (ring, fac, dy = 0) => ring.map(p => ({
    x: rcX + (p.x - rcX) * fac,
    y: rcY + (p.y - rcY) * fac + dy,
  }));

  // 1) Base concourse deck (flat open-air concrete/stone — never a pitched roof)
  out.push('<path d="' + ringsD(roofRings) + '" fill="' + pal.deck + '" fill-rule="evenodd" stroke="' + pal.ink + '" stroke-opacity="0.7" stroke-width="0.95" stroke-linejoin="round"/>');

  // 2) Stepped open-air seating tiers stepping inward & slightly down toward the playing field
  const tierSpecs = [
    { fac: 0.88, dy: 0.5, fill: pal.seatA, stroke: pal.aisle, sw: 0.75 },
    { fac: 0.72, dy: 1.0, fill: pal.seatB, stroke: pal.aisle, sw: 0.65 },
    { fac: 0.54, dy: 1.5, fill: pal.seatA, stroke: pal.deckDark, sw: 0.60 },
    { fac: 0.36, dy: 1.9, fill: pal.deckDark, stroke: pal.ink, sw: 0.50 },
  ];
  for (const t of tierSpecs) {
    if (minDim < 7 && t.fac < 0.7) continue;
    const tr = roofRings.map(r => scaleRing(r, t.fac, t.dy));
    out.push('<path d="' + ringsD(tr) + '" fill="' + t.fill + '" fill-rule="evenodd" stroke="' + t.stroke + '" stroke-opacity="0.85" stroke-width="' + t.sw + '" stroke-linejoin="round"/>');
  }

  // 3) Radial structural truss ribs & aisle stairs across the grandstand
  const innerRing = scaleRing(outer, 0.36, 1.9);
  const ribStep = Math.max(1, Math.floor(outer.length / 10));
  const ribPaths = [];
  for (let i = 0; i < outer.length; i += ribStep) {
    const a = outer[i], b = innerRing[i];
    if (Math.hypot(a.x - b.x, a.y - b.y) >= 2.2) {
      ribPaths.push("M" + f1(a.x) + "," + f1(a.y) + "L" + f1(b.x) + "," + f1(b.y));
    }
  }
  if (ribPaths.length) {
    out.push('<path d="' + ribPaths.join("") + '" fill="none" stroke="' + pal.truss + '" stroke-opacity="0.72" stroke-width="0.75"/>');
  }

  // 4) Crisp open-air cantilevered canopy rim around the outer edge ONLY (center stays open)
  out.push('<path d="' + polyD(outer) + '" fill="none" stroke="' + pal.rim + '" stroke-width="' + f1(clamp(minDim * 0.08, 1.0, 2.4)) + '" stroke-linejoin="round"/>');
  out.push('<path d="' + polyD(outer) + '" fill="none" stroke="' + pal.ink + '" stroke-opacity="0.55" stroke-width="0.6" stroke-linejoin="round"/>');

  // 5) Stadium floodlight masts on outer corners for grandstands (hpx >= 10)
  if (hpx >= 10 && minDim >= 8) {
    const nLights = Math.min(3, Math.max(1, Math.floor(outer.length / 6)));
    const step = Math.max(1, Math.floor(outer.length / nLights));
    const mastH = clamp(hpx * 0.35, 4.5, 11.5);
    for (let k = 0; k < nLights; k++) {
      const p = outer[(k * step) % outer.length];
      const tx = p.x - 0.8, ty = p.y - mastH;
      out.push('<path d="M' + f1(p.x) + "," + f1(p.y) + "L" + f1(tx) + "," + f1(ty) + '" stroke="' + pal.ink + '" stroke-width="1.3" stroke-linecap="round"/>');
      out.push('<path d="M' + f1(p.x) + "," + f1(p.y) + "L" + f1(tx) + "," + f1(ty) + '" stroke="' + pal.truss + '" stroke-width="0.7" stroke-linecap="round"/>');
      out.push('<rect x="' + f1(tx - 1.6) + '" y="' + f1(ty - 1.1) + '" width="3.2" height="1.6" fill="' + pal.light + '" stroke="' + pal.ink + '" stroke-width="0.45"/>');
    }
  }
}

// Retail skylight / sawtooth roof strips helper (distinct from flat commercial HVAC & pitched residential roofs)
export function drawRetailSkylightsSvg(out, rcX, rcY, rw, rh, strokeCol, glassCol, inkCol) {
  const minDim = Math.min(rw, rh);
  if (minDim < 7) return;
  const horiz = rw >= rh;
  const nBays = clamp(Math.floor((horiz ? rh : rw) / 5.5), 1, 3);
  const len = clamp((horiz ? rw : rh) * 0.54, 4, 24);
  const wid = clamp(minDim * 0.14, 1.5, 3.6);
  const gap = wid * 1.65;
  const totalSpan = (nBays - 1) * gap;
  for (let i = 0; i < nBays; i++) {
    const off = -totalSpan / 2 + i * gap;
    const x = horiz ? rcX - len / 2 : rcX + off - wid / 2;
    const y = horiz ? rcY + off - wid / 2 : rcY - len / 2;
    const w = horiz ? len : wid;
    const h = horiz ? wid : len;
    out.push('<rect x="' + f1(x) + '" y="' + f1(y) + '" width="' + f1(w) + '" height="' + f1(h) + '" fill="' + glassCol + '" stroke="' + inkCol + '" stroke-opacity="0.65" stroke-width="0.5"/>');
    out.push('<path d="M' + f1(x) + "," + f1(y + h * 0.5) + "L" + f1(x + w) + "," + f1(y + h * 0.5) + '" stroke="' + strokeCol + '" stroke-opacity="0.7" stroke-width="0.45"/>');
  }
}
