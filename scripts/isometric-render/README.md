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
