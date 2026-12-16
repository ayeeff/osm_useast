/**
 * Night City cyberpunk style layers for the offline tile renderer (style=cyberpunk).
 * OpenMapTiles schema (OpenFreeMap planet). Mirrors site-pv2/public/js/atlas-2d-cyberpunk.js
 * so the baked -cyberpunk.pmtiles match the live renderer the user approved.
 */

function exprs() {
  const h = ["coalesce", ["get", "render_height"], ["get", "height"], 18];
  const base = ["coalesce", ["get", "render_min_height"], ["get", "min_height"], 0];
  const seed = ["abs", ["+", ["round", ["*", h, 4.1]], ["to-number", ["coalesce", ["id"], 0], 0]]];
  const low = ["match", ["%", seed, 8], 0, "cyber-facade-indigo", 1, "cyber-facade-violet", 2, "cyber-facade-cobalt",
    3, "cyber-facade-synth", 4, "cyber-facade-midnight", 5, "cyber-facade-magenta", 6, "cyber-facade-navy", "cyber-facade-plum"];
  const mega = ["match", ["%", seed, 6], 0, "cyber-glass-cobalt", 1, "cyber-glass-cyan", 2, "cyber-glass-magenta",
    3, "cyber-glass-synth", 4, "cyber-glass-gold", "cyber-glass-electric"];
  const wall = ["case", [">=", h, 28], mega, low];
  const roof = ["case",
    ["all", [">=", h, 55], ["==", ["%", seed, 7], 0]],
    ["match", ["%", seed, 2], 0, "cyber-roof-holo-cyan", "cyber-roof-holo-pink"],
    ["match", ["%", seed, 3], 0, "cyber-roof-hvac-cyan", 1, "cyber-roof-hvac-magenta", "cyber-roof-hvac-gold"]];
  return { h, base, wall, roof };
}

export function buildCyberpunkStyleLayers({ flagship = false } = {}) {
  const { h, base, wall, roof } = exprs();
  const road = ["match", ["get", "class"], "motorway", "#00f0ff", "trunk", "#00f0ff", "primary", "#ffbe55",
    "secondary", "#ffbe55", "tertiary", "#d946ef", "rgba(56,189,248,0.5)"];
  const roadFilter = ["in", ["get", "class"], ["literal", ["motorway", "trunk", "primary", "secondary", "tertiary", "minor", "service"]]];
  return {
    baseLayers: [{ id: "bg", type: "background", paint: { "background-color": "#050711" } }],
    overlayLayers: [
      { id: "cy-landcover", type: "fill", source: "vec", "source-layer": "landcover",
        paint: { "fill-color": "#0a1c26", "fill-opacity": 0.9 } },
      { id: "cy-park", type: "fill", source: "vec", "source-layer": "park",
        paint: { "fill-color": "#0b2630", "fill-opacity": 0.95 } },
      { id: "cy-water", type: "fill", source: "vec", "source-layer": "water",
        paint: { "fill-color": "#050a18", "fill-outline-color": "#00b4d8" } },
      { id: "cy-waterway", type: "line", source: "vec", "source-layer": "waterway",
        paint: { "line-color": "#0c2d48", "line-width": 2 } },
      { id: "cy-road-casing", type: "line", source: "vec", "source-layer": "transportation", filter: roadFilter,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "rgba(0,240,255,0.28)", "line-width": ["interpolate", ["linear"], ["zoom"], 12, 2.4, 15, 7, 17, 15] } },
      { id: "cy-roads", type: "line", source: "vec", "source-layer": "transportation", filter: roadFilter,
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": road, "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.2, 15, 4, 17, 9] } },
      { id: "cy-rail", type: "line", source: "vec", "source-layer": "transportation", filter: ["==", ["get", "class"], "rail"],
        paint: { "line-color": "#ff2a85", "line-width": 1.6 } },
      { id: "cy-shadow", type: "fill", source: "vec", "source-layer": "building", minzoom: 12,
        paint: { "fill-color": "rgba(3,4,12,0.78)", "fill-translate": [6, 6], "fill-translate-anchor": "viewport" } },
      { id: "cy-outline", type: "line", source: "vec", "source-layer": "building", minzoom: 12,
        paint: {
          "line-color": ["case", [">=", h, 45], "#00f0ff", [">=", h, 24], "#ff2a85", flagship ? "#38bdf8" : "#1e293b"],
          "line-width": flagship ? ["interpolate", ["linear"], ["zoom"], 12, 0.9, 16, 2.2] : ["interpolate", ["linear"], ["zoom"], 12, 0.7, 16, 1.6],
          "line-opacity": flagship ? 0.95 : 0.85 } },
      { id: "cy-walls", type: "fill-extrusion", source: "vec", "source-layer": "building", minzoom: 11.5,
        paint: { "fill-extrusion-height": h, "fill-extrusion-base": base, "fill-extrusion-pattern": wall,
          "fill-extrusion-vertical-gradient": true, "fill-extrusion-opacity": 0.98 } },
      { id: "cy-roofs", type: "fill-extrusion", source: "vec", "source-layer": "building", minzoom: 11.5,
        paint: { "fill-extrusion-height": ["+", h, 1.3], "fill-extrusion-base": ["max", 0, ["-", h, 0.2]],
          "fill-extrusion-pattern": roof, "fill-extrusion-vertical-gradient": false, "fill-extrusion-opacity": 0.98 } },
    ],
  };
}
