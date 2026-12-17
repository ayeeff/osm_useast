/**
 * High-detail isometric pixel-art MapLibre style layers for Protomaps and OpenMapTiles.
 * Uses procedural facade textures, detailed rooftops, 3D shaded tree canopies,
 * rippled water, and dashed avenues echoing parisenpixels.fr & tiny.london.
 */

function buildingBucketExpression(heightExpr) {
  return [
    "%",
    ["abs", ["+", ["to-number", ["id"], 0], ["round", ["*", heightExpr, 3.7]]]],
    6,
  ];
}

function buildingPatternExpression(heightExpr) {
  const bucket = buildingBucketExpression(heightExpr);
  const masonry = [
    "match", bucket,
    0, "facade-brownstone",
    1, "facade-brick",
    2, "facade-limestone",
    3, "facade-sandstone",
    4, "facade-cream-deco",
    "facade-concrete-mid",
  ];
  const midMix = [
    "match", bucket,
    0, "facade-limestone",
    1, "facade-teal-glass",
    2, "facade-brick",
    3, "facade-blue-glass",
    4, "facade-cream-deco",
    "facade-bronze-glass",
  ];
  const highGlass = [
    "match", bucket,
    0, "facade-teal-glass",
    1, "facade-blue-glass",
    2, "facade-emerald-glass",
    3, "facade-bronze-glass",
    4, "facade-slate-glass",
    "facade-silver-glass",
  ];
  return ["case", ["<", heightExpr, 22], masonry, ["<", heightExpr, 55], midMix, highGlass];
}

function roofPatternExpression(heightExpr) {
  const bucket = buildingBucketExpression(heightExpr);
  const lowRoofs = [
    "match", bucket,
    0, "roof-slate-mansard",
    1, "roof-gravel-hvac",
    2, "roof-terracotta-tile",
    3, "roof-concrete-mech",
    4, "roof-copper-patina",
    "roof-gravel-hvac",
  ];
  const midRoofs = [
    "match", bucket,
    0, "roof-gravel-hvac",
    1, "roof-glass-skylight",
    2, "roof-slate-mansard",
    3, "roof-concrete-mech",
    4, "roof-copper-patina",
    "roof-gravel-hvac",
  ];
  const highRoofs = [
    "match", bucket,
    0, "roof-glass-skylight",
    1, "roof-concrete-mech",
    2, "roof-copper-patina",
    3, "roof-gravel-hvac",
    4, "roof-concrete-mech",
    "roof-glass-skylight",
  ];
  return ["case", ["<", heightExpr, 22], lowRoofs, ["<", heightExpr, 55], midRoofs, highRoofs];
}

function buildBuildingLayers(sourceLayer, hExpr, minHeightExpr, boxline = false, buildingSource = "vec") {
  if (boxline) {
    // Flat, high-contrast prism: mid-tone walls + bright roof cap, no window
    // patterns. Combined with the mask-pass ink outlines this reads as a clean
    // box for AI conditioning.
    return [
      {
        id: "buildings-3d-walls",
        type: "fill-extrusion",
        source: buildingSource,
        "source-layer": sourceLayer,
        minzoom: 11,
        filter: ["!=", ["get", "is_underground"], true],
        paint: {
          "fill-extrusion-height": hExpr,
          "fill-extrusion-base": minHeightExpr,
          "fill-extrusion-color": "#93897a",
          "fill-extrusion-vertical-gradient": true,
          "fill-extrusion-opacity": 1.0,
        },
      },
      {
        id: "buildings-3d-roofs",
        type: "fill-extrusion",
        source: buildingSource,
        "source-layer": sourceLayer,
        minzoom: 11,
        filter: ["!=", ["get", "is_underground"], true],
        minzoom: 11,
        paint: {
          "fill-extrusion-height": ["+", hExpr, 0.35],
          "fill-extrusion-base": ["max", 0, ["-", hExpr, 0.8]],
          "fill-extrusion-color": "#f6f0e2",
          "fill-extrusion-vertical-gradient": false,
          "fill-extrusion-opacity": 1.0,
        },
      },
    ];
  }
  return [
    {
      id: "buildings-shadow",
      type: "line",
      source: "vec",
      "source-layer": sourceLayer,
      minzoom: 12,
      paint: {
        "line-color": "#26221e",
        "line-width": 1.4,
        "line-opacity": 0.78,
      },
    },
    {
      id: "buildings-3d-walls",
      type: "fill-extrusion",
      source: "vec",
      "source-layer": sourceLayer,
      minzoom: 11,
      paint: {
        "fill-extrusion-height": hExpr,
        "fill-extrusion-base": minHeightExpr,
        "fill-extrusion-pattern": buildingPatternExpression(hExpr),
        "fill-extrusion-vertical-gradient": true,
        "fill-extrusion-opacity": 1.0,
      },
    },
    {
      id: "buildings-3d-roofs",
      type: "fill-extrusion",
      source: "vec",
      "source-layer": sourceLayer,
      minzoom: 11,
      paint: {
        "fill-extrusion-height": ["+", hExpr, 0.35],
        "fill-extrusion-base": ["max", 0, ["-", hExpr, 0.8]],
        "fill-extrusion-pattern": roofPatternExpression(hExpr),
        "fill-extrusion-vertical-gradient": false,
        "fill-extrusion-opacity": 1.0,
      },
    },
  ];
}

function buildRoadLayers(sourceLayer, isProtomaps, hasSatellite = false, boxline = false) {
  const majorFilter = isProtomaps
    ? ["in", ["get", "kind"], ["literal", ["highway", "major_road"]]]
    : ["in", ["get", "class"], ["literal", ["motorway", "trunk", "primary", "secondary"]]];
  const allFilter = isProtomaps
    ? ["in", ["get", "kind"], ["literal", ["highway", "major_road", "medium_road", "minor_road", "path"]]]
    : ["in", ["get", "class"], ["literal", ["motorway", "trunk", "primary", "secondary", "tertiary", "minor", "service", "path"]]];
  const kindKey = isProtomaps ? "kind" : "class";
  const roadOpacity = boxline ? 1.0 : hasSatellite ? 0.72 : 1.0;

  return [
    {
      id: "roads-sidewalk",
      type: "line",
      source: "vec",
      "source-layer": sourceLayer,
      filter: allFilter,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#dcd6c8",
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 3.6, 15, 9.5, 17, 20],
        "line-opacity": hasSatellite ? 0.45 : 1.0,
      },
    },
    {
      id: "roads-casing",
      type: "line",
      source: "vec",
      "source-layer": sourceLayer,
      filter: allFilter,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#383530",
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 2.4, 15, 6.6, 17, 14.5],
        "line-opacity": roadOpacity,
      },
    },
    {
      id: "roads-fill",
      type: "line",
      source: "vec",
      "source-layer": sourceLayer,
      filter: allFilter,
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": [
          "match", ["get", kindKey],
          "highway", "#7c7870",
          "motorway", "#7c7870",
          "trunk", "#7c7870",
          "major_road", "#6b6861",
          "primary", "#6b6861",
          "#5e5c56",
        ],
        "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.5, 15, 5.0, 17, 11.5],
        "line-opacity": roadOpacity,
      },
    },
    {
      id: "roads-dashes",
      type: "line",
      source: "vec",
      "source-layer": sourceLayer,
      minzoom: 14,
      filter: majorFilter,
      paint: {
        "line-color": "#d6d0c4",
        "line-width": ["interpolate", ["linear"], ["zoom"], 14, 0.7, 16, 1.2],
        "line-dasharray": [2, 3],
        "line-opacity": 0.75,
      },
    },
  ];
}

export function buildSatelliteAndTerrainLayers({
  enableSatellite = true,
  enableTerrain = true,
  styledGround = false,
} = {}) {
  const layers = [];
  if (enableSatellite) {
    layers.push({
      id: "satellite-ground",
      type: "raster",
      source: "sat",
      paint: styledGround
        ? {
            // Stage 2 (2D-first workflow): the ground is a FLUX-styled, gated flat
            // 2D tile, so it is drawn unmodified at full opacity. The contrast /
            // saturation shift below exists to pull raw satellite toward the
            // illustration palette and would double-grade an already styled tile.
            "raster-opacity": 1.0,
          }
        : {
            "raster-opacity": 0.85,
            "raster-contrast": 0.12,
            "raster-saturation": -0.08,
          },
    });
  }
  if (enableTerrain) {
    layers.push({
      id: "terrain-hillshade",
      type: "hillshade",
      source: "terrain-dem",
      paint: {
        "hillshade-exaggeration": 0.38,
        "hillshade-shadow-color": "#1e293b",
        "hillshade-highlight-color": "#fff8e7",
        "hillshade-accent-color": "#334155",
      },
    });
  }
  return layers;
}

export function buildProtomapsStyleLayers(options = {}) {
  const { enableSatellite = true, enableTerrain = true, styledGround = false } = options;
  const hExpr = [
    "coalesce",
    ["get", "height"],
    ["*", ["coalesce", ["get", "levels"], 3], 3.6],
    12,
  ];
  const minHExpr = ["coalesce", ["get", "min_height"], 0];
  const parkOpacity = enableSatellite ? 0.45 : 0.92;

  return {
    baseLayers: [{ id: "bg", type: "background", paint: { "background-color": "#c9c2b2" } }],
    overlayLayers: [
      ...buildSatelliteAndTerrainLayers({ enableSatellite, enableTerrain, styledGround }),
      // Stage 2: with a styled 2D ground raster the flat vector ground covers
      // (earth, parks, water, roads) are omitted - the styled tile already paints
      // them in the target palette. Only the extruded 3D layers remain.
      ...(styledGround ? [] : [
      {
        id: "earth",
        type: "fill",
        source: "vec",
        "source-layer": "earth",
        paint: {
          "fill-color": "#c9c2b2",
          "fill-opacity": enableSatellite ? 0.14 : 1.0,
        },
      },
      {
        id: "landuse-park",
        type: "fill",
        source: "vec",
        "source-layer": "landuse",
        filter: ["in", ["get", "kind"], ["literal", ["park", "forest", "wood", "grass", "recreation_ground", "garden", "cemetery", "nature_reserve", "golf_course"]]],
        paint: {
          "fill-pattern": [
            "match", ["get", "kind"],
            "forest", "surface-trees-dense",
            "wood", "surface-trees-dense",
            "nature_reserve", "surface-trees-dense",
            "grass", "surface-grass-light",
            "golf_course", "surface-grass-light",
            "surface-park-lawn",
          ],
          "fill-opacity": parkOpacity,
        },
      },
      {
        id: "water",
        type: "fill",
        source: "vec",
        "source-layer": "water",
        paint: {
          "fill-pattern": "surface-water-pixel",
          "fill-opacity": enableSatellite ? 0.85 : 1.0,
        },
      },
      ...buildRoadLayers("roads", true, enableSatellite),
      ]),
      {
        id: "trees-3d-canopy",
        type: "fill-extrusion",
        source: "vec",
        "source-layer": "landuse",
        minzoom: 12,
        filter: ["in", ["get", "kind"], ["literal", ["forest", "wood"]]],
        paint: {
          "fill-extrusion-height": 8.5,
          "fill-extrusion-base": 0,
          "fill-extrusion-pattern": "surface-trees-dense",
          "fill-extrusion-vertical-gradient": true,
          "fill-extrusion-opacity": 0.96,
        },
      },
      ...buildBuildingLayers("buildings", hExpr, minHExpr),
    ],
  };
}

// Building-only flat colour mask for the box-line ink pass.
// background = 0, walls = 154, roofs = 255 so a local range threshold cleanly
// separates silhouette (bg/wall) and roofline (wall/roof) edges.
export function buildOpenMapTilesBoxMaskLayers({ buildingSource = "vec" } = {}) {
  const hExpr = ["coalesce", ["get", "render_height"], ["get", "height"], 12];
  const minHExpr = ["coalesce", ["get", "render_min_height"], ["get", "min_height"], 0];
  return [
    { id: "mask-bg", type: "background", paint: { "background-color": "#000000" } },
    {
      id: "mask-walls",
      type: "fill-extrusion",
      source: buildingSource,
      "source-layer": "building",
      minzoom: 11,
      filter: ["!=", ["get", "is_underground"], true],
      paint: {
        "fill-extrusion-height": hExpr,
        "fill-extrusion-base": minHExpr,
        "fill-extrusion-color": "#9a9a9a",
        "fill-extrusion-vertical-gradient": false,
        "fill-extrusion-opacity": 1.0,
      },
    },
    {
      id: "mask-roofs",
      type: "fill-extrusion",
      source: buildingSource,
      "source-layer": "building",
      minzoom: 11,
      filter: ["!=", ["get", "is_underground"], true],
      paint: {
        "fill-extrusion-height": ["+", hExpr, 0.35],
        "fill-extrusion-base": ["max", 0, ["-", hExpr, 0.8]],
        "fill-extrusion-color": "#ffffff",
        "fill-extrusion-vertical-gradient": false,
        "fill-extrusion-opacity": 1.0,
      },
    },
  ];
}

export function buildOpenMapTilesStyleLayers(options = {}) {
  const { enableSatellite = true, enableTerrain = true, boxline = false, buildingSource = "vec", styledGround = false } = options;
  const hExpr = ["coalesce", ["get", "render_height"], ["get", "height"], 12];
  const minHExpr = ["coalesce", ["get", "render_min_height"], ["get", "min_height"], 0];
  const parkOpacity = enableSatellite ? 0.45 : 0.92;

  return {
    baseLayers: [{ id: "bg", type: "background", paint: { "background-color": "#c9c2b2" } }],
    overlayLayers: [
      ...buildSatelliteAndTerrainLayers({ enableSatellite, enableTerrain, styledGround }),
      // Stage 2: the FLUX-styled 2D tile is the ground; flat vector covers
      // (landcover, parks, water, roads) would repaint over it in the generic
      // palette, so they are omitted. Extruded 3D layers stay: deterministic
      // buildings and 3D canopies come from vector geometry, never from the model.
      ...(styledGround ? [] : [
      {
        id: "landcover-green",
        type: "fill",
        source: "vec",
        "source-layer": "landcover",
        filter: ["in", ["get", "class"], ["literal", ["wood", "grass", "wetland"]]],
        paint: boxline
          ? {
              "fill-color": [
                "match", ["get", "class"],
                "wood", "#7f9462",
                "wetland", "#8b9d95",
                "#a4b285",
              ],
              "fill-opacity": 1.0,
            }
          : {
              "fill-pattern": [
                "match", ["get", "class"],
                "wood", "surface-trees-dense",
                "grass", "surface-grass-light",
                "surface-park-lawn",
              ],
              "fill-opacity": parkOpacity,
            },
      },
      {
        id: "landuse-park",
        type: "fill",
        source: "vec",
        "source-layer": "landuse",
        filter: ["in", ["get", "class"], ["literal", ["park", "cemetery", "stadium", "pitch", "playground"]]],
        paint: boxline
          ? {
              "fill-color": [
                "match", ["get", "class"],
                "pitch", "#a4b285",
                "stadium", "#a4b285",
                "#adba90",
              ],
              "fill-opacity": 1.0,
            }
          : {
              "fill-pattern": [
                "match", ["get", "class"],
                "pitch", "surface-grass-light",
                "stadium", "surface-grass-light",
                "surface-park-lawn",
              ],
              "fill-opacity": parkOpacity,
            },
      },
      {
        id: "park",
        type: "fill",
        source: "vec",
        "source-layer": "park",
        paint: boxline
          ? { "fill-color": "#adba90", "fill-opacity": 1.0 }
          : { "fill-pattern": "surface-park-lawn", "fill-opacity": parkOpacity },
      },
      {
        id: "water",
        type: "fill",
        source: "vec",
        "source-layer": "water",
        paint: boxline
          ? { "fill-color": "#86a3b3", "fill-opacity": 1.0 }
          : {
              "fill-pattern": "surface-water-pixel",
              "fill-opacity": enableSatellite ? 0.85 : 1.0,
            },
      },
      { id: "waterway", type: "line", source: "vec", "source-layer": "waterway", paint: { "line-color": "#4c6b78", "line-width": 2.5 } },
      ...buildRoadLayers("transportation", false, enableSatellite, boxline),
      ]),
      {
        id: "trees-3d-canopy",
        type: "fill-extrusion",
        source: "vec",
        "source-layer": "landcover",
        minzoom: 12,
        filter: ["==", ["get", "class"], "wood"],
        paint: boxline
          ? {
              "fill-extrusion-height": 6.5,
              "fill-extrusion-base": 0,
              "fill-extrusion-color": "#6f8654",
              "fill-extrusion-vertical-gradient": true,
              "fill-extrusion-opacity": 1.0,
            }
          : {
              "fill-extrusion-height": 8.5,
              "fill-extrusion-base": 0,
              "fill-extrusion-pattern": "surface-trees-dense",
              "fill-extrusion-vertical-gradient": true,
              "fill-extrusion-opacity": 0.96,
            },
      },
      ...buildBuildingLayers("building", hExpr, minHExpr, boxline, buildingSource),
    ],
  };
}
