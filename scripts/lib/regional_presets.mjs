// scripts/lib/regional_presets.mjs
//
// Region-specific architectural & vegetation density blocks for FLUX.2 Klein 4B
// 90-degree nadir orthographic map renders.
//
// INVARIANT: Every preset block is strictly DRY-SAFE (zero water/pool/pond/
// riverbank/sea/bay words) so W5-water-word-in-inland-prompt never fires when
// wf == 0.00. Water rules are appended separately only when wf > 0.00.

export const REGIONAL_PRESETS = {
  eastasia:
    "Fill all urban and residential blocks with dense, tightly packed clusters of three-story East Asian townhouses and village houses featuring flat concrete rooftops with rooftop solar panels and utility units, warm terracotta and grey tiled roofs, narrow paved pedestrian lanes, and compact paved courtyards — never replace housing blocks with empty grey plazas or oversized parks. Render green-masked areas strictly as flat, round top-down subtropical broadleaf tree canopies and hillside scrub.",

  anz_canada:
    "Fill all residential blocks along the streets and cul-de-sacs with neat, tightly spaced rows of single-story detached Australian and Canadian suburban homes featuring hipped Colorbond corrugated steel roofs in charcoal grey, slate, and terracotta tile, concrete driveways, small fenced backyards with paved patios, and grassy nature strips — never replace housing blocks with empty asphalt plazas or oversized parks. Confine flat, round top-down eucalyptus and maple tree canopies strictly to green-masked park strips and street verges.",

  usa:
    "Fill all residential blocks with dense, uniform rows of two-story American suburban tract houses featuring cross-gabled grey and brown asphalt shingle roofs, wide light-grey concrete driveways with attached two-car garages, manicured green front lawns, fenced backyards with wooden decks and patios, and wide asphalt streets with yellow centerlines — never replace housing blocks with empty grey plazas or oversized parks. Keep flat, round top-down oak and shade tree canopies strictly along green-masked parkways and backyard edges.",

  uk:
    "Fill all residential blocks with tightly packed rows of British red-brick terraced houses and semi-detached homes featuring pitched dark-grey Welsh slate and weathered clay-tile roofs, brick chimney stacks, small paved front drives, and narrow rectangular green back gardens separated by brick walls and hedges — never replace housing rows with empty grey plazas or oversized parks. Confine flat, round top-down broadleaf tree canopies strictly to green-masked commons, hedgerows, and park patches.",

  europe:
    "Fill all residential and urban blocks with dense European suburban villas, multi-family townhouses, and perimeter courtyard blocks featuring warm orange and red-terracotta clay barrel-tile roofs, dormer windows, plaster facades, enclosed inner garden courtyards, narrow paved lanes, and small stone-paved neighborhood squares — never replace residential blocks with empty grey asphalt plazas or oversized forests. Render green-masked areas strictly as flat, round top-down linden and plane tree canopies lining avenues and parks.",

  japan:
    "Fill all residential blocks with ultra-dense, tightly packed grids of compact two-story Japanese detached houses featuring pitched dark-slate grey, navy-blue, and silver glazed kawara ceramic tile roofs, tiny walled side yards, compact carport spaces, white-lined narrow asphalt residential streets, and small neighborhood pocket shrines or playgrounds — never replace housing grids with empty grey plazas or oversized parks. Confine flat, round top-down green tree canopies strictly to green-masked temple grounds, green embankments, and park strips.",

  mena:
    "Fill all residential blocks with dense, neatly arranged grids and curved clusters of two-story Arabian and Middle Eastern desert villas featuring flat sand-beige, off-white, and light terracotta parapet roofs with rooftop HVAC units, high perimeter privacy walls enclosing paved stone courtyards and shaded pergolas, shaded carport canopies, and wide tan-paved streets with sandy desert verges — never replace residential blocks with empty grey asphalt plazas or oversized forests. Confine flat, round top-down date palm rosettes and manicured green lawn patches strictly to green-masked roundabout medians, villa courtyards, and park strips.",

  latam:
    "Fill all residential blocks with dense, tightly packed rows of Latin American suburban houses and low-rise townhouses featuring warm terracotta clay-tile roofs, flat concrete roof terraces with rooftop utility units, stuccoed pastel and earth-toned walls, enclosed inner garden patios, narrow cobblestone and asphalt streets, and small neighborhood corner plazas — never replace residential blocks with empty grey asphalt plazas or oversized forests. Confine flat, round top-down tropical broadleaf and jacaranda tree canopies strictly to green-masked central plazas, boulevard medians, and park strips.",

  africa:
    "Fill all residential blocks with dense, neatly arranged clusters of African suburban single-story houses and gated family compounds featuring pitched corrugated metal roofs in weathered silver-grey, rust-red, and muted blue, high concrete block perimeter walls enclosing swept red-earth and paved inner courtyards, narrow unpaved warm terracotta laterite lanes branching off paved main avenues, and small roadside market stalls — never replace residential blocks with empty grey asphalt plazas or oversized forests. Confine flat, round top-down acacia, mango, and broadleaf tree canopies strictly to green-masked compound yards, green verges, and park strips.",
};

const CITY_REGION_SETS = {
  eastasia: new Set([
    "hongkong", "shenzhen", "guangzhou", "macau", "taipei", "kaohsiung", "taichung",
    "shanghai", "beijing", "chengdu", "chongqing", "wuhan", "nanjing", "hangzhou",
    "suzhou", "tianjin", "xian", "qingdao", "dalian", "xiamen", "fuzhou", "kunming",
    "changsha", "zhengzhou", "jinan", "ningbo", "wuxi", "dongguan", "foshan", "zhuhai",
    "hefei", "harbin", "shenyang", "changchun", "nanchang", "nanning", "guiyang",
    "lanzhou", "urumqi", "haikou", "sanya", "seoul", "busan", "incheon", "daegu",
    "singapore", "kualalumpur", "penang", "bangkok", "chiangmai", "hanoi", "hochiminh",
    "manila", "cebu", "jakarta", "surabaya", "bandung", "bali", "phnompenh", "yangon",
  ]),
  japan: new Set([
    "tokyo", "osaka", "kyoto", "yokohama", "nagoya", "sapporo", "fukuoka", "kobe",
    "sendai", "hiroshima", "naha", "kanazawa", "nagasaki", "kitakyushu", "kawasaki",
    "saitama", "chiba", "niigata", "hamamatsu", "kumamoto", "okayama", "shizuoka",
  ]),
  anz_canada: new Set([
    "melbourne", "sydney", "brisbane", "perth", "adelaide", "canberra", "hobart",
    "darwin", "goldcoast", "newcastle", "auckland", "wellington", "christchurch",
    "toronto", "vancouver", "montreal", "calgary", "edmonton", "ottawa", "winnipeg",
    "quebeccity", "halifax", "victoria", "hamilton",
  ]),
  usa: new Set([
    "newyork", "losangeles", "chicago", "houston", "phoenix", "philadelphia", "sanantonio",
    "sandiego", "dallas", "sanjose", "austin", "jacksonville", "fortworth", "columbus",
    "charlotte", "sanfrancisco", "indianapolis", "seattle", "denver", "washingtondc",
    "boston", "nashville", "detroit", "portland", "lasvegas", "memphis", "louisville",
    "baltimore", "milwaukee", "albuquerque", "tucson", "fresno", "sacramento", "atlanta",
    "miami", "minneapolis", "cleveland", "neworleans", "tampa", "orlando", "pittsburgh",
    "cincinnati", "stlouis", "kansascity", "saltlakecity", "raleigh", "honolulu", "anchorage",
  ]),
  uk: new Set([
    "london", "manchester", "birmingham", "leeds", "glasgow", "liverpool", "edinburgh",
    "bristol", "sheffield", "newcastleupontyne", "cardiff", "belfast", "nottingham",
    "southampton", "leicester", "brighton", "oxford", "cambridge", "york", "dublin", "cork",
  ]),
  europe: new Set([
    "paris", "berlin", "madrid", "rome", "milan", "naples", "turin", "florence", "venice",
    "barcelona", "valencia", "seville", "bilbao", "lisbon", "porto", "amsterdam", "rotterdam",
    "brussels", "antwerp", "vienna", "zurich", "geneva", "basel", "munich", "hamburg",
    "frankfurt", "cologne", "stuttgart", "dusseldorf", "prague", "warsaw", "krakow",
    "budapest", "bucharest", "sofia", "athens", "thessaloniki", "stockholm", "gothenburg",
    "oslo", "copenhagen", "helsinki", "tallinn", "riga", "vilnius", "lyon", "marseille",
    "toulouse", "nice", "bordeaux", "belgrade", "zagreb", "ljubljana", "bratislava", "kyiv",
  ]),
  mena: new Set([
    "dubai", "abudhabi", "sharjah", "doha", "riyadh", "jeddah", "mecca", "medina", "dammam",
    "kuwait", "kuwaitcity", "manama", "muscat", "amman", "beirut", "cairo", "alexandria",
    "giza", "telaviv", "jerusalem", "istanbul", "ankara", "izmir", "casablanca", "rabat",
    "marrakesh", "tunis", "algiers", "baghdad", "tehran", "muscat", "aden",
  ]),
  latam: new Set([
    "mexicocity", "guadalajara", "monterrey", "cancun", "tijuana", "puebla", "bogota",
    "medellin", "cali", "cartagena", "lima", "cusco", "santiago", "valparaiso", "buenosaires",
    "cordoba", "rosario", "montevideo", "saopaulo", "riodejaneiro", "brasilia", "salvador",
    "fortaleza", "belohorizonte", "curitiba", "recife", "portoalegre", "quito", "guayaquil",
    "caracas", "panamacity", "sanjosecr", "havana", "santodomingo", "guatemalacity", "lapaz",
  ]),
  africa: new Set([
    "lagos", "abuja", "kano", "ibadan", "nairobi", "mombasa", "johannesburg", "capetown",
    "durban", "pretoria", "accra", "kumasi", "addisababa", "daressalaam", "kampala", "kigali",
    "dakar", "abidjan", "luanda", "kinshasa", "harare", "lusaka", "maputo", "gaborone",
    "windhoek", "antananarivo", "douala", "yaounde", "bamako", "ouagadougou",
  ]),
};

import sharp from "sharp";

export function regionForCity(city = "") {
  const slug = String(city || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!slug) return "";
  for (const [region, set] of Object.entries(CITY_REGION_SETS)) {
    if (set.has(slug)) return region;
  }
  return "";
}

export function regionalUrbanBlock(city = "") {
  const region = regionForCity(city);
  return region ? REGIONAL_PRESETS[region] : "";
}

// RGB tuples: { primary: [R,G,B], secondary: [R,G,B], verge: [R,G,B] }
export const REGIONAL_PALETTES = {
  eastasia:   { primary: [140, 141, 142], secondary: [179, 106, 76],  verge: [168, 165, 158] },
  europe:     { primary: [196, 98, 59],   secondary: [184, 90, 58],   verge: [199, 188, 168] },
  latam:      { primary: [196, 98, 59],   secondary: [184, 90, 58],   verge: [199, 188, 168] },
  japan:      { primary: [86, 99, 115],   secondary: [109, 115, 122], verge: [138, 142, 145] },
  mena:       { primary: [223, 201, 168], secondary: [234, 224, 208], verge: [214, 190, 150] },
  uk:         { primary: [143, 74, 62],   secondary: [82, 86, 94],    verge: [75, 115, 68] },
  anz_canada: { primary: [94, 100, 107],  secondary: [166, 94, 70],   verge: [122, 130, 86] },
  usa:        { primary: [110, 104, 98],  secondary: [138, 118, 98],  verge: [138, 142, 126] },
  africa:     { primary: [154, 160, 166], secondary: [158, 75, 54],   verge: [168, 104, 72] },
};

const DEFAULT_STYLE_PALETTE_BLEND = {
  studioghibli: 0.45,
  isometric: 0.45,
  sinosphere: 0.0,
  rainforest: 0.0,
  cyberpunk: 0.0,
};

function rgbHueDeg(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let h;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

/**
 * Pre-tints unmasked urban/suburban midtones (70 <= V <= 210) and bright verges
 * (V > 210) toward the city's regional roof/ground palette while preserving dark
 * shadow troughs (V < 70), water pixels, and green forest canopy pixels.
 */
export async function applyRegionalPalette(imgBuf, { city = "", style = "", blend = null } = {}) {
  const region = regionForCity(city);
  const palette = region ? REGIONAL_PALETTES[region] : null;
  if (!palette) return { buf: imgBuf, applied: false, region: "", blend: 0 };

  const envBlend = process.env.REGIONAL_PALETTE_BLEND;
  const effBlend = blend !== null
    ? Number(blend)
    : envBlend !== undefined && envBlend !== ""
      ? Number(envBlend)
      : (DEFAULT_STYLE_PALETTE_BLEND[String(style || "").toLowerCase()] ?? 0.45);

  if (!(effBlend > 0)) return { buf: imgBuf, applied: false, region, blend: 0 };

  const { data, info } = await sharp(imgBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const keep = 1.0 - effBlend;
  const { primary, secondary, verge } = palette;

  for (let i = 0; i + 2 < data.length; i += 3) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const v = Math.max(r, g, b);
    // Preserve dark shadow troughs & structural road/building edges
    if (v < 70) continue;
    // Preserve verified/patched water (blue-dominant) and forest canopies (green-dominant)
    if (b >= r + 14 && b >= g + 6) continue;
    if (g >= r + 12 && g >= b + 10) continue;

    let target;
    if (v > 210) {
      target = verge;
    } else {
      // OpenCV H < 35 (0..179 scale) == 0..70 deg warm hue
      const hue = rgbHueDeg(r, g, b);
      target = hue < 70 || hue >= 330 ? primary : secondary;
    }

    data[i] = Math.min(255, Math.max(0, Math.round(r * keep + target[0] * effBlend)));
    data[i + 1] = Math.min(255, Math.max(0, Math.round(g * keep + target[1] * effBlend)));
    data[i + 2] = Math.min(255, Math.max(0, Math.round(b * keep + target[2] * effBlend)));
  }

  const out = await sharp(data, { raw: { width: info.width, height: info.height, channels: 3 } })
    .jpeg({ quality: 92 })
    .toBuffer();
  return { buf: out, applied: true, region, blend: effBlend };
}
