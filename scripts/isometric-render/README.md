Isometric MapLibre renderer (vendored)
========================================

Source: the isometric.nyc pixel-art renderer's `src/web_render` app, vendored
verbatim so a GitHub Actions runner can build and drive it without checking out
another repository.

Why it is vendored
------------------
* The renderer that produces the isometric base tiles is a Vite + MapLibre app.
  It is not published to any GitHub repository that a runner can check out:
  - `cannoneyed/isometric-nyc` `src/web_render` has since moved to a Google
    Photorealistic 3D-Tiles renderer that needs a `VITE_GOOGLE_TILES_API_KEY`
    and a paid/licensed API, and no longer contains this MapLibre app.
* This repo already renders basemap tiles with Playwright + MapLibre in CI
  (see `scripts/lib/pmtiles-merge-render.mjs`), so the runner, browser and
  WebGL stack are proven here.

Do not edit these files in place. They are a verbatim copy; re-vendor them from
the source of truth and re-run the capture workflow instead.

Files
-----
  main.js               URL params, camera, sources, TILES_LOADED handshake
  isoStyle.js           OpenMapTiles / Protomaps style layers + 3D extrusion
  simcityPass.js        pixel-art post-process (grid snap, palette, water)
  facadeTextures.js     procedural building facade textures
  surfaceTextures.js    procedural rooftop / surface textures
  cyberStyle.js         cyberpunk style variant
  cyberTextures.js      cyberpunk texture registry
  sinosphereStyle.js    sinosphere style variant
  sinosphereTextures.js sinosphere texture registry
  index.html            page shell
  styles.css            page styles
  vite.config.js        build config
  package.json          deps: vite, maplibre-gl, pmtiles

Build & serve
-------------
  npm install
  npm run build
  npm run preview -- --port 4173 --strictPort

Stage 2 local addition: styled 2D ground (2D-first workflow)
-----------------------------------------------------------
Unlike the verbatim source, this copy accepts a FLUX-styled flat 2D raster as
the ground plane for the iso3d camera (the flat tile is styled and gated first,
then buildings are extruded deterministically from vector geometry):

  main.js / isoStyle.js  URL param `styled_sat_pmtiles=<raster PMTiles>` (browser
                         preview) and style option `styledGround: true`, which
                         draws `satellite-ground` at opacity 1 with no
                         contrast/saturation shift and drops the flat vector
                         ground covers (landcover, parks, water, roads). The
                         extruded buildings and 3D canopies stay.
  capture runner         scripts/isometric-capture/capture-base-tiles-native.mjs
                         `--styled-pmtiles <file-or-https-url>` (iso3d tasks only)
  archive builder        scripts/isometric-capture/build-styled-ground-pmtiles.mjs
                         packs <dir>/z<z>/<x>_<y>.png styled tiles into raster
                         PMTiles (tileType 2/3/4 by extension)
  styled-ground source   scripts/isometric-capture/styled-ground.mjs serves the
                         archive to maplibre-gl-native; requests above the
                         archive max zoom are answered with the ancestor tile,
                         so a z14-only archive still grounds z15 iso3d children.
                         Set STYLED_DEBUG=1 to log each styled tile request.
