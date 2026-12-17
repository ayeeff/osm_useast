import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { PMTiles, Protocol } from "pmtiles";
import { registerFacadeTextures } from "./facadeTextures";
import { registerSurfaceTextures } from "./surfaceTextures";
import {
  buildOpenMapTilesStyleLayers,
  buildProtomapsStyleLayers,
} from "./isoStyle";
import { applySimcityPass } from "./simcityPass";
import { registerCyberpunkTextures } from "./cyberTextures";
import { buildCyberpunkStyleLayers } from "./cyberStyle";
import { registerSinosphereTextures } from "./sinosphereTextures";
import { buildSinosphereStyleLayers } from "./sinosphereStyle";

const OPENFREEMAP_TILEJSON = "https://tiles.openfreemap.org/planet";
const ESRI_SATELLITE_TILES =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const AWS_TERRARIUM_TILES =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

const urlParams = new URLSearchParams(window.location.search);
const EXPORT_MODE = urlParams.get("export") === "true";
const WIDTH = parseInt(urlParams.get("width") || "", 10) || 1024;
const HEIGHT = parseInt(urlParams.get("height") || "", 10) || 1024;
const LAT = parseFloat(urlParams.get("lat") || "") || 40.7484;
const LON = parseFloat(urlParams.get("lon") || "") || -73.9857;
const AZIMUTH = urlParams.has("azimuth") ? parseFloat(urlParams.get("azimuth")) : 38;
const ELEVATION = urlParams.has("elevation") ? parseFloat(urlParams.get("elevation")) : -45;
const VIEW_HEIGHT_METERS = parseFloat(urlParams.get("view_height") || "") || 1100;
const FOV = parseFloat(urlParams.get("fov") || "") || 8;
const ZOOM_OVERRIDE = urlParams.has("zoom") ? parseFloat(urlParams.get("zoom")) : null;
const PITCH_OVERRIDE = urlParams.has("pitch") ? parseFloat(urlParams.get("pitch")) : null;
const STYLE_MODE = (urlParams.get("style") || "simcity").toLowerCase();
const RENDER_MODE = (urlParams.get("mode") || "day").toLowerCase();
const ENABLE_SATELLITE = urlParams.get("sat") !== "0";
const ENABLE_TERRAIN = urlParams.get("terrain") !== "0";
const SAT_PMTILES = (urlParams.get("sat_pmtiles") || "").trim();
// Stage 2 (2D-first workflow): a raster PMTiles archive of FLUX-styled flat 2D
// tiles used as the ground plane. When present it replaces the raw satellite
// raster and the style stops repainting flat vector ground covers over it.
const STYLED_SAT_PMTILES = (urlParams.get("styled_sat_pmtiles") || "").trim();
const STYLED_GROUND = STYLED_SAT_PMTILES.length > 0;
const DEM_PMTILES = (urlParams.get("dem_pmtiles") || "").trim();
const SLUG = (urlParams.get("slug") || "").trim().toLowerCase();
const PMTILES_PARAM = (urlParams.get("pmtiles") || "").trim();
const BUILDINGS_PMTILES_PARAM = (urlParams.get("buildings_pmtiles") || "").trim();
const PMTILES_BASE_URL = (import.meta.env.VITE_PMTILES_BASE_URL || "").replace(/\/+$/, "");
const DEFAULT_R2_SITE_URL = "https://geo-astro-site.foodstarmelbourne.workers.dev";

window.TILES_LOADED = false;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function computeZoom(lat, viewHeightMeters, heightPx) {
  const metersPerPixel = viewHeightMeters / Math.max(1, heightPx);
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const rawZoom = Math.log2((156543.03392 * cosLat) / metersPerPixel) - 0.95;
  return clamp(rawZoom, 10, 18.5);
}

async function resolveSourceConfig() {
  const candidates = [];
  if (PMTILES_PARAM) {
    candidates.push(PMTILES_PARAM);
  } else if (PMTILES_BASE_URL && SLUG) {
    candidates.push(`${PMTILES_BASE_URL}/data/${SLUG}-2d/${SLUG}.pmtiles`);
    candidates.push(`${PMTILES_BASE_URL}/basemaps/${SLUG}.pmtiles`);
  }

  const styleOpts = {
    enableSatellite: ENABLE_SATELLITE,
    enableTerrain: ENABLE_TERRAIN,
    styledGround: STYLED_GROUND && ENABLE_SATELLITE,
  };

  for (const pmUrl of candidates) {
    try {
      const pm = new PMTiles(pmUrl);
      const meta = await pm.getMetadata();
      const layerNames = new Set((meta?.vector_layers || []).map((l) => l.id));
      const isProtomaps = layerNames.has("buildings") || layerNames.has("roads");
      console.log(`Using PMTiles source: ${pmUrl} (schema=${isProtomaps ? "protomaps" : "openmaptiles"})`);
      const styleLayers = isProtomaps
        ? buildProtomapsStyleLayers(styleOpts)
        : buildOpenMapTilesStyleLayers(styleOpts);
      return {
        source: { type: "vector", url: `pmtiles://${pmUrl}` },
        ...styleLayers,
      };
    } catch (err) {
      console.warn(`PMTiles candidate failed (${pmUrl}): ${err.message}`);
    }
  }

  console.log(`Using OpenFreeMap vector source: ${OPENFREEMAP_TILEJSON}`);
  return {
    source: { type: "vector", url: OPENFREEMAP_TILEJSON },
    ...buildOpenMapTilesStyleLayers(styleOpts),
  };
}

async function resolveBuildingSource() {
  const candidates = [];
  if (BUILDINGS_PMTILES_PARAM) {
    candidates.push(BUILDINGS_PMTILES_PARAM);
  } else if (SLUG) {
    const base = PMTILES_BASE_URL || DEFAULT_R2_SITE_URL;
    candidates.push(`${base}/data/${SLUG}-2d/buildings.pmtiles`);
  }
  for (const url of candidates) {
    try {
      const r = await fetch(url, { method: "HEAD" });
      if (r.ok) {
        console.log(`Using self-hosted R2 buildings PMTiles: ${url}`);
        return { type: "vector", url: `pmtiles://${url}` };
      }
    } catch (err) {
      console.warn(`Buildings PMTiles probe failed (${url}): ${err.message}`);
    }
  }
  return null;
}

function buildExtraSources() {
  const extra = {};
  if (ENABLE_SATELLITE) {
    const satUrl = STYLED_SAT_PMTILES || SAT_PMTILES;
    extra.sat = satUrl
      ? { type: "raster", url: `pmtiles://${satUrl}`, tileSize: STYLED_GROUND ? 512 : 256 }
      : { type: "raster", tiles: [ESRI_SATELLITE_TILES], tileSize: 256, maxzoom: 18 };
  }
  if (ENABLE_TERRAIN) {
    extra["terrain-dem"] = DEM_PMTILES
      ? { type: "raster-dem", url: `pmtiles://${DEM_PMTILES}`, encoding: "terrarium", tileSize: 256 }
      : { type: "raster-dem", tiles: [AWS_TERRARIUM_TILES], encoding: "terrarium", tileSize: 256, maxzoom: 15 };
  }
  return extra;
}

function registerAllTextures(map) {
  registerFacadeTextures(map);
  registerSurfaceTextures(map);
  if (STYLE_MODE === "cyberpunk") registerCyberpunkTextures(map);
  if (STYLE_MODE === "sinosphere" || STYLE_MODE === "asian") registerSinosphereTextures(map);
}

async function init() {
  const mapEl = document.getElementById("map");
  if (EXPORT_MODE && mapEl) {
    mapEl.style.width = `${WIDTH}px`;
    mapEl.style.height = `${HEIGHT}px`;
  }

  const protocol = new Protocol();
  maplibregl.addProtocol("pmtiles", protocol.tile);

  const [resolved, bldgSource] = await Promise.all([resolveSourceConfig(), resolveBuildingSource()]);
  const source = resolved.source;
  const buildingSource = bldgSource ? "bldg" : "vec";
  const isCyber = STYLE_MODE === "cyberpunk";
  const isSino = STYLE_MODE === "sinosphere" || STYLE_MODE === "asian";
  const customStyle = isCyber
    ? buildCyberpunkStyleLayers({ flagship: urlParams.get("tier") === "flagship" })
    : (isSino ? buildSinosphereStyleLayers({ flagship: urlParams.get("tier") === "flagship", buildingSource }) : null);
  const baseLayers = customStyle ? customStyle.baseLayers : resolved.baseLayers;
  const rawOverlayLayers = customStyle ? customStyle.overlayLayers : resolved.overlayLayers;
  const overlayLayers = bldgSource
    ? rawOverlayLayers.map((l) =>
        (l["source-layer"] === "building" || l["source-layer"] === "buildings")
          ? { ...l, source: "bldg", "source-layer": "building" }
          : l
      )
    : rawOverlayLayers;
  const extraSources = buildExtraSources();
  if (bldgSource) extraSources.bldg = bldgSource;
  const zoom = ZOOM_OVERRIDE !== null && !Number.isNaN(ZOOM_OVERRIDE)
    ? ZOOM_OVERRIDE
    : computeZoom(LAT, VIEW_HEIGHT_METERS, HEIGHT);
  const pitch = PITCH_OVERRIDE !== null && !Number.isNaN(PITCH_OVERRIDE)
    ? clamp(PITCH_OVERRIDE, 0, 75)
    : clamp(Math.abs(ELEVATION) + 13, 45, 60);

  const styleObj = {
    version: 8,
    light: {
      anchor: "viewport",
      color: "#fff6e5",
      intensity: 0.72,
      position: [1.8, 125, 38],
    },
    sources: { vec: source, ...extraSources },
    layers: baseLayers,
  };
  if (ENABLE_TERRAIN) {
    styleObj.terrain = { source: "terrain-dem", exaggeration: 1.35 };
  }

  const map = new maplibregl.Map({
    container: "map",
    center: [LON, LAT],
    zoom,
    bearing: AZIMUTH,
    pitch,
    maxPitch: 75,
    fadeDuration: 0,
    attributionControl: false,
    canvasContextAttributes: {
      preserveDrawingBuffer: true,
      antialias: true,
    },
    style: styleObj,
  });

  map.setVerticalFieldOfView(clamp(FOV, 4, 45));

  map.on("styleimagemissing", () => {
    registerAllTextures(map);
  });

  map.once("style.load", () => {
    registerAllTextures(map);
    for (const layer of overlayLayers) {
      map.addLayer(layer);
    }
  });

  map.once("idle", () => {
    map.triggerRepaint();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (STYLE_MODE !== "raw" && STYLE_MODE !== "cyberpunk" && STYLE_MODE !== "sinosphere" && STYLE_MODE !== "asian") {
          applySimcityPass(map.getCanvas(), mapEl, { mode: RENDER_MODE });
        }
        window.TILES_LOADED = true;
        console.log(
          `TILES_LOADED=true (zoom=${zoom.toFixed(2)}, pitch=${pitch}, bearing=${AZIMUTH}, fov=${FOV}, mode=${RENDER_MODE})`,
        );
      });
    });
  });

  map.on("error", (e) => {
    console.warn("MapLibre tile warning:", e?.error?.message || e);
  });
}

init();
