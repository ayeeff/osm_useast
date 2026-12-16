/**
 * Sinosphere 3D Isometric Pixel-Art Style Layers for MapLibre (style=sinosphere),
 * matched directly to the color palette of D:\github\geo\isometric\asian2.jpg:
 *  - Cool lavender-slate stone ground (#8b93a8) with sakura petals
 *  - Abundant pink sakura cherry blossom & deep cypress park canopies
 *  - Cerulean lake water with coral-peach sunset reflections
 *  - Vermilion-orange pillars, cream plaster, glowing amber shoji windows
 *  - Teal-turquoise glazed pagoda roofs (#157f9e), indigo slate, and imperial gold
 */

function exprs() {
  const rawH = ["coalesce", ["get", "render_height"], ["get", "height"], 14];
  const h = ["*", rawH, 1.35];
  const base = ["*", ["coalesce", ["get", "render_min_height"], ["get", "min_height"], 0], 1.35];
  const seed = ["abs", ["+", ["round", ["*", rawH, 3.7]], ["to-number", ["coalesce", ["id"], 0], 0]]];

  const lowWalls = [
    "match", ["%", seed, 3],
    0, "sino-facade-vermilion-dougong",
    1, "sino-facade-siheyuan-gray",
    "sino-facade-temple-red",
  ];
  const midWalls = [
    "match", ["%", seed, 3],
    0, "sino-facade-vermilion-dougong",
    1, "sino-facade-temple-red",
    "sino-facade-siheyuan-gray",
  ];
  const highWalls = [
    "match", ["%", seed, 3],
    0, "sino-facade-glass-jade",
    1, "sino-facade-vermilion-dougong",
    "sino-facade-temple-red",
  ];

  const wall = ["case", ["<", rawH, 16], lowWalls, ["<", rawH, 36], midWalls, highWalls];

  // asian2.jpg color hierarchy:
  // - Low-rise: Teal-turquoise glazed roofs (primary), deep indigo-slate, and jade pavilions
  // - Mid-rise: Teal pagoda roofs, jade pavilions, and imperial gold
  // - High-rise / Palaces: Imperial gold and teal-turquoise pagoda crowns
  const lowRoofs = [
    "match", ["%", seed, 7],
    0, "sino-roof-teal-pagoda",
    1, "sino-roof-indigo-tile",
    2, "sino-roof-teal-pagoda",
    3, "sino-roof-jade-pavilion",
    4, "sino-roof-indigo-tile",
    "sino-roof-teal-pagoda",
  ];
  const midRoofs = [
    "match", ["%", seed, 4],
    0, "sino-roof-teal-pagoda",
    1, "sino-roof-jade-pavilion",
    2, "sino-roof-imperial-gold",
    "sino-roof-indigo-tile",
  ];
  const highRoofs = [
    "match", ["%", seed, 3],
    0, "sino-roof-imperial-gold",
    1, "sino-roof-teal-pagoda",
    "sino-roof-imperial-gold",
  ];

  const roof = ["case", ["<", rawH, 14], lowRoofs, ["<", rawH, 32], midRoofs, highRoofs];

  return { rawH, h, base, wall, roof };
}

export function buildSinosphereStyleLayers({ flagship = false, buildingSource = "vec" } = {}) {
  const { h, base, wall, roof } = exprs();

  const roadFilter = ["in", ["get", "class"], ["literal", ["motorway", "trunk", "primary", "secondary", "tertiary", "minor", "service", "path"]]];
  const majorFilter = ["in", ["get", "class"], ["literal", ["motorway", "trunk", "primary", "secondary"]]];

  return {
    baseLayers: [
      {
        id: "bg",
        type: "background",
        paint: { "background-color": "#8b93a8" }, // Lavender-slate stone base (asian2.jpg stairs)
      },
    ],
    overlayLayers: [
      {
        id: "sino-ground-stone",
        type: "fill",
        source: "vec",
        "source-layer": "landuse",
        paint: {
          "fill-pattern": "sino-courtyard-stone",
          "fill-opacity": 0.92,
        },
      },
      {
        id: "sino-landcover",
        type: "fill",
        source: "vec",
        "source-layer": "landcover",
        filter: ["in", ["get", "class"], ["literal", ["wood", "grass", "farmland", "wetland"]]],
        paint: {
          "fill-pattern": "sino-sakura-park",
          "fill-opacity": 0.96,
        },
      },
      {
        id: "sino-park",
        type: "fill",
        source: "vec",
        "source-layer": "park",
        paint: {
          "fill-pattern": "sino-sakura-park",
          "fill-opacity": 0.98,
        },
      },
      {
        id: "sino-water",
        type: "fill",
        source: "vec",
        "source-layer": "water",
        paint: {
          "fill-pattern": "sino-water-jade",
          "fill-outline-color": "#083b4c",
        },
      },
      {
        id: "sino-waterway",
        type: "line",
        source: "vec",
        "source-layer": "waterway",
        paint: {
          "line-color": "#1d8cb8",
          "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.5, 16, 4.5],
        },
      },
      {
        id: "sino-road-sidewalk",
        type: "line",
        source: "vec",
        "source-layer": "transportation",
        filter: roadFilter,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "#f4c2a1", // Warm sunset-lit stone curb (asian2.jpg bridge/stairs)
          "line-width": ["interpolate", ["linear"], ["zoom"], 12, 3.6, 15, 9.5, 17, 20],
        },
      },
      {
        id: "sino-road-casing",
        type: "line",
        source: "vec",
        "source-layer": "transportation",
        filter: roadFilter,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": "#382f3a",
          "line-width": ["interpolate", ["linear"], ["zoom"], 12, 2.4, 15, 6.6, 17, 14.5],
        },
      },
      {
        id: "sino-roads",
        type: "line",
        source: "vec",
        "source-layer": "transportation",
        filter: roadFilter,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: {
          "line-color": [
            "match", ["get", "class"],
            "motorway", "#f77f5e",
            "trunk", "#f77f5e",
            "primary", "#f4a261",
            "secondary", "#7b849b",
            "tertiary", "#697287",
            "#5a6275",
          ],
          "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.5, 15, 4.8, 17, 11.5],
        },
      },
      {
        id: "sino-road-centerline",
        type: "line",
        source: "vec",
        "source-layer": "transportation",
        filter: majorFilter,
        paint: {
          "line-color": "#fff4e6",
          "line-width": 1.1,
          "line-dasharray": [2, 3],
        },
      },
      {
        id: "sino-rail",
        type: "line",
        source: "vec",
        "source-layer": "transportation",
        filter: ["==", ["get", "class"], "rail"],
        paint: {
          "line-color": "#e63946", // Vermilion rail bridge line
          "line-width": 1.8,
        },
      },
      {
        id: "sino-shadow-cast",
        type: "fill",
        source: buildingSource,
        "source-layer": "building",
        minzoom: 12,
        paint: {
          "fill-color": "rgba(22, 26, 42, 0.42)",
          "fill-translate": [5, 5],
          "fill-translate-anchor": "viewport",
        },
      },
      {
        id: "sino-outline",
        type: "line",
        source: buildingSource,
        "source-layer": "building",
        minzoom: 12,
        paint: {
          "line-color": "#1a1f2e",
          "line-width": flagship
            ? ["interpolate", ["linear"], ["zoom"], 12, 0.8, 16, 1.6]
            : ["interpolate", ["linear"], ["zoom"], 12, 0.6, 16, 1.3],
          "line-opacity": 0.88,
        },
      },
      {
        id: "sino-walls",
        type: "fill-extrusion",
        source: buildingSource,
        "source-layer": "building",
        minzoom: 11,
        paint: {
          "fill-extrusion-height": h,
          "fill-extrusion-base": base,
          "fill-extrusion-pattern": wall,
          "fill-extrusion-vertical-gradient": true,
          "fill-extrusion-opacity": 1.0,
        },
      },
      // Vibrant vermilion-orange eave bracket band under every roof (asian2.jpg pagoda eaves)
      {
        id: "sino-eave-bracket",
        type: "fill-extrusion",
        source: buildingSource,
        "source-layer": "building",
        minzoom: 12,
        paint: {
          "fill-extrusion-height": ["+", h, 0.7],
          "fill-extrusion-base": ["max", 0, ["-", h, 0.4]],
          "fill-extrusion-color": "#f74d28",
          "fill-extrusion-vertical-gradient": false,
          "fill-extrusion-opacity": 1.0,
        },
      },
      // Teal-turquoise / Indigo / Imperial Gold glazed roof cap
      {
        id: "sino-roofs",
        type: "fill-extrusion",
        source: buildingSource,
        "source-layer": "building",
        minzoom: 11,
        paint: {
          "fill-extrusion-height": ["+", h, 1.4],
          "fill-extrusion-base": ["+", h, 0.65],
          "fill-extrusion-pattern": roof,
          "fill-extrusion-vertical-gradient": false,
          "fill-extrusion-opacity": 1.0,
        },
      },
    ],
  };
}
