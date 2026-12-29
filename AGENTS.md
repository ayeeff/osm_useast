# AGENTS.md - osm_useast

> Region repo for the OSM city pipeline: neighbourhood and street extracts,
> the 3D base-tile capture, the forest + water satellite patch, and the
> stage-1 preflight gates. Read this before touching
> `scripts/isometric-capture/` or `.github/workflows/`.

## What this repo is

`ayeeff/osm_useast` holds one region of the OSM city pipeline:
**189 cities** in `cities-neighborhoods.json`, each with an extract, a
bbox and a cluster.

The workflow in this repo is identical to every other region repo and reads
only `cities-neighborhoods.json`, so the region is defined entirely by that
file. Do not hand-edit it: `geo/site/scripts/split-city-regions.mjs`
regenerates it whenever the city list or the staged extracts change.

| file | what it holds |
|---|---|
| `cities-neighborhoods.json` | the region: slug, label, extract, bbox, cluster, fallback, country |
| `scripts/satellite-city-scopes.json` | the cities here that have a satellite PMTiles archive, with their z14 cell counts |
| `scripts/isometric-capture/` | the 3D capture scripts and the preflight runner |
| `scripts/build_satellite_patched_v6_r2.mjs` | the forest + water archive patcher (R2 to R2) |
| `scripts/isometric-render/` | the vendored renderer the capture drives |

## R2 layout

Everything lives in one bucket: **`globe`**. Never upload to
`globe-preview`.

| key | what |
|---|---|
| `data/<slug>-2d/<slug>.pmtiles` | the OSM vector archive |
| `data/<slug>-2d/<slug>-satellite.pmtiles` | the raw Sentinel-2 satellite archive |
| `data/<slug>-2d/<slug>-watermask-v2.pmtiles` | the verified satellite water mask |
| `data/<slug>-2d/<slug>-forestmask-v2.pmtiles` | the verified forest mask |
| `data/<slug>-2d/<slug>-satellite-patched-v6.pmtiles` | the patched archive (water + forest) |
| `backups/pmtiles/<YYYYMMDD>/` | the dated pre-patch snapshot |

## The four stages

### 1. Extract

`osm-city-neighborhoods.yml` and `osm-city-streets.yml` cut each city out of
its country extract with `osmium` and publish the result to R2.

### 2. The 3D base-tile capture

`capture-city-base-tiles.yml`, jobs `plan` -> `satellite` -> `capture` ->
`merge`.

Inputs: `mode` (cbd|manhattan), `city`, `lat`, `lon`, `cells`, `cameras`
(both|topdown|iso3d), `bbox`, `sat_levels`, `shards`, `no_sat`,
`patch_satellite`.

Scope comes in three shapes and they are not interchangeable:

- `mode=cbd` with `lat`/`lon`/`cells` - a square block of z14 cells around a point.
- `bbox=minLon,minLat,maxLon,maxLat` - a rectangle of z14 cells.
- the archive tile set - the city own satellite archive. This is what the
  preflight runner uses.

**The cell set must be the archive own tile list, not its bbox rectangle.**
The city is a ragged shape inside a square, and a cell with no imagery fails
the extraction step.

Tile math, per z14 cell:

| camera | tasks | PNGs |
|---|---|---|
| `topdown` only | 1 | 5 (1 z14 + 4 z15) |
| `iso3d` only | 5 | 5 (1 z14 + 4 z15) |
| `both` | 6 | 10 |

A task is one renderer invocation. A city of N z14 cells is 6N tasks and 10N
PNGs with both cameras, 5N tasks and 5N PNGs with iso3d only.

### 3. The forest + water satellite patch

`patch-satellite-v6.yml` runs `scripts/build_satellite_patched_v6_r2.mjs`,
which reads the raw satellite archive plus the vector archive and writes
three objects: the patched archive, the water mask and the forest mask.

The palette is fixed and the patched-satellite gate checks for it exactly:
water `#164a7a`, legacy teal water `#2b7a8c`, forest `#2d8a3e`.

The patcher skips a city whose patched archive already exists unless
`--force` is given, so it is safe to re-run. It takes a dated snapshot under
`backups/pmtiles/<YYYYMMDD>/` before it writes.

**Every destructive `.pmtiles` patch must take that pre-patch snapshot
first.** Never overwrite the only live copy, and never sync a broken
overwrite on top of the only Drive mirror before the output is verified.

### 4. The preflight runner (stage 1)

`preflight-satellite-patch.yml` runs
`scripts/isometric-capture/run-preflight.mjs`:

```
gate -> archive patch -> fetch -> plan -> extract -> stage-1 gates ->
cell patch -> sample -> verdict
```

It never calls a model and never spends credit. The only money figure it
prints is the estimate for the stage that comes after it.

The stage-1 cell gates live in `ayeeff/imageschedule`
(`scripts/run_preflight.mjs` and its `lib/`), checked out at run time rather
than vendored, so the gates stay in one place. Those gates judge every cell
against the v1-v5 defect classes before any paid call: ocean and water rules
(W1-W6), ground truth and geography rules (G0, G1), conditioning rules (C1)
and the fog-border and pasted-block rules (F1-F6).

The patched-source gate belongs to the runner, not to the shared script. The
shared gate samples a fixed number of patched water and forest tiles - its
water minimum is floored at 1 - and fails the run when it cannot find them.
That is right for a whole city and wrong for a capped run over cells that
hold neither, which is why cairo was failing. The runner asks the same
shared gate function for the real counts and compares them with what the
run own cell set can produce.

## Commands

```powershell
# the gate: does R2 hold the sources this city needs?
node scripts\isometric-capture\gate-satellite-sources.mjs --city newyork --out gate.json
#   exit 0 = both required sources present, 3 = a source is missing, 2 = config error

# the whole preflight runner, one city
node scripts\isometric-capture\run-preflight.mjs --city newyork
node scripts\isometric-capture\run-preflight.mjs --city tokyo --limit 16 --work-dir work
node scripts\isometric-capture\run-preflight.mjs --city cairo --min-forest-tiles 0

# the cell set, from the archive own tile list
node scripts\isometric-capture\build-preflight-jobs.mjs --city newyork --from-satellite work\pmtiles\newyork-satellite.pmtiles --out work\jobs.json

# what a sweep of this region would cost in renders
node scripts\isometric-capture\plan-sweep.mjs --out sweep.json
node scripts\isometric-capture\plan-city.mjs --city newyork --bbox -74.1902,40.5115,-73.6476,40.9571 --cameras iso3d --out plan.json
```

### Runner options

| flag | meaning |
|---|---|
| `--city <slug>` | required |
| `--work-dir <dir>` | default `work` |
| `--style <style>` | the jobs-file style key, default `isometric` |
| `--ref <file>` | the style reference image, default `<style>_ref_16x9.jpg` |
| `--limit <n>` | cap the cells; 0 = all. A capped run spreads across the city |
| `--sample <n>` | how many raw vs patched pairs to write for a human to look at |
| `--min-water-tiles <n>` | patched water tiles the city archive must carry, default 3 |
| `--min-forest-tiles <n>` | patched forest tiles the city archive must carry, default 3. Use 0 for a city with no forest |
| `--patch-archives false` | skip the archive patch |
| `--force` | rebuild the patched archive even if one exists |
| `--strict-style-refs` | enforce the style-reference sync gate (a workstation check) |
| `--preflight-root <dir>` | the imageschedule checkout holding the gate scripts |
| `--out <file>` | the summary JSON, default `<work-dir>/preflight-summary.json` |

Exit codes: `0` ready for the render stage, `1` a cell failed closed, `2`
inputs missing, `3` a required R2 source is missing, `4` the patched-sample
gate did not pass.

### The artifacts

| file | what |
|---|---|
| `<work-dir>/preflight.json` | the gate artifact the renderer requires |
| `<work-dir>/preflight-report.md` | the per-cell human report |
| `<work-dir>/preflight-summary.json` | the runner summary: counts, verdict, estimate |
| `<work-dir>/jobs.json` | the jobs file the renderer consumes |
| `<work-dir>/satellite-gate.json` | the R2 source gate result |
| `<work-dir>/satellite-raw/` | the raw per-cell 1024x1024 JPEGs |
| `<work-dir>/satellite-patched-v6/` | the archive-level patch, per cell |
| `<work-dir>/satellite-patched/` | the cell-level 2-pass patch: the render input |
| `<work-dir>/sample/` | a few raw vs patched pairs to look at |

## What the measurements say

Do not promise a seamless mosaic. Measured on the delivered New York tiles:

| measure | value |
|---|---|
| z14 (2D) median seam error | 35.5 |
| z14 (3D) median seam error | 43.5 |
| interior noise floor | 22.2 (2D) / 17.0 (3D) |
| non-adjacent baseline | 15.5 (2D) / 20.8 (3D) |
| topdown capture, median | 4,392 ms |
| iso3d capture, median | 3,647 ms |

Both cameras are discontinuous. East-west seams are near-continuous;
north-south seams are hard cuts, caused by the camera pitch. The 3D tiles
are framed per cell - the view height is scaled to the cell footprint - so
they do not tile.

The 3D camera is not the expensive one. Dropping the 2D pass takes a city
from 6N tasks to 5N and from 10N PNGs to 5N PNGs.

To match the legacy isometric.nyc look you need that pipeline own global
camera (fixed `view_height=300`, a 150 m quadrant step) plus the FLUX
pixel-art pass. The camera in this repo does not reproduce it.

## Scale of this region

| measure | value |
|---|---|
| cities in the region | 189 |
| cities with a satellite archive | 18 |
| z14 cells across those cities | 28,544 |
| 3D tiles (z14 + z15) | 142,720 |

The reusable-workflow calls need the callee permissions the caller does not
grant by default. An explicit permissions block on the caller restricts the
callee to it, and the capture workflow asks for actions: read for the merge
job artifact pulls. Without that grant the call fails at startup with
actions: none and no job is created, which reads like a missing workflow.
A full sweep of that many tiles does not fit a free-tier week. It has to be
chunked and opted into city by city, never dispatched wholesale.

### The flight runner

`city-flight-runner.yml` is the one entry point for a flight over the cities of
this region: the 3D capture, the forest + water archive patch, then the
stage-1 preflight, per city.

**A flight does not start by itself.** The `plan` job prints the number of
renders and the wall-clock estimate and stops. Flying needs `confirm=true`,
because a whole region is tens of thousands of renderer invocations and the
runners are a shared, free-tier resource.

```powershell
# what a flight would cost, locally
node scripts\isometric-capture\plan-sweep.mjs --out sweep.json
node scripts\isometric-capture\estimate-flight.mjs --sweep sweep.json --cameras iso3d --runners 20
```

The render time is an input, not a constant. The optimistic bound is the local
Chrome+GPU median for the iso3d camera (3.647 s). The realistic bound uses a
CI runner, which has no GPU and falls back to software WebGL. No capture run
has completed on CI yet, so the CI figure is an estimate, not a measurement.

## Rules

1. **One bucket.** `globe`. Never `globe-preview`.
2. **Preflight is free, the render is not.** Never dispatch a workflow that
   calls a paid API (FLUX.2, Gemini, Vertex, Replicate, a paid geocoder)
   without telling the user the workflow, the repo, the scope and the cost,
   and getting an explicit yes first. The capture and the preflight use only
   free tile servers and R2, so they need no such approval.
3. **Fail closed.** A gate that cannot prove the ground truth rejects the
   cell. Fix the ground truth or the conditioning, never the gate.
4. **Never force-push a shared branch.** `master` and `preview` are shared.
5. **Stage explicit files.** Never `git add -A`; another session may be
   working in the same worktree.
6. **Keep scripts under 500 lines**, target around 300. Split a long script
   into focused modules behind one facade.
7. **A destructive `.pmtiles` patch snapshots first**, under
   `backups/pmtiles/<YYYYMMDD>/`.
8. **Always mirror shared changes across every region repo.** The region repos
   (`osm_useast`, `osm_eastasia`, `osm_eu`, `osm_mena`, `osm_others`,
   `osm_theamericas`, `osm_uswest`) carry copies of the same pipeline:
   `scripts/isometric-capture/`, `scripts/isometric-render/` and
   `.github/workflows/`. Only region data (`cities-neighborhoods.json`,
   `scripts/satellite-city-scopes.json`, `scripts/iso-cities.json`) is meant
   to differ, though a few shared files have drifted between repos, so check
   the target copy before overwriting. Apply every shared change to all seven
   region repos in the same session, verify the touched files are hash-equal
   across repos, and say which repos were mirrored. Never land a shared fix
   in one region only.

9. **Supertile bench runs are versioned globally and ledgered in
   `D:/github/imageschedule2/AGENTS.md` Section 8** (mirrored in
   `imageschedule/AGENTS.md`, hash-equal). `scratch/supertile-bench/out-vN-*`
   uses one monotonic counter across all style tracks; the highest issued
   number is `v69`, so the next run is `v70`. Never reuse a number for a second
   folder and never cite a bare `vNN` (v47 already names two folders) - use the
   full folder name. Allocation is forced by
   `D:/github/imageschedule2/scripts/supertile-versions.ps1`: run
   `-Action next -Track <track> -Slug <slug> -Note "<fix>"` to reserve the next
   number and get the `--out-dir`; `supertile_bench.mjs` refuses any `--out-dir`
   under a bench root holding `versions.json` unless it is that registered
   `out-vNN-*` folder, and finalizes the ledger row automatically when
   `report.json` is written. `-Action check` validates the registry and
   AGENTS.md mirrors. `out-v47-cyber-contrast` is not the latest; latest cyber
   is `out-v68-cyber-FIXED`.

## Whitebox & Linked Style PMTiles (Build vs. Update)

All 5 deterministic exterior style archives (`<slug>-isometric.pmtiles`,
`<slug>-sinosphere.pmtiles`, `<slug>-rainforest.pmtiles`,
`<slug>-magical.pmtiles`, `<slug>-cyberpunk.pmtiles`) derive from
`data/<slug>-2d/<slug>-whitebox-topdown.pmtiles` + Overture buildings and use
batched 1-SVG-per-cell compositing (`--concurrency 4`, zero paid APIs). Build
and Update are split:

- **Build (`.github/workflows/build-style-pmtiles.yml`)** â€” use for **first-time
  style creation** or when changing SVG style generators/structure. Runs a full
  100%-cell sharded build via per-style builders:
  `scripts/isometric/build-isometric-pmtiles.mjs`,
  `scripts/sinosphere/build-sinosphere-pmtiles.mjs`, and
  `scripts/artstyle/build-{rainforest,magical,cyberpunk}-pmtiles.mjs`.
- **Update (`.github/workflows/build-whitebox-pmtiles.yml` â†’
  `scripts/isometric/update-isometric-pmtiles.mjs`,
  `scripts/sinosphere/update-sinosphere-pmtiles.mjs`,
  `scripts/artstyle/update-{rainforest,magical,cyberpunk}-pmtiles.mjs` â†’
  `scripts/update-style-pmtiles.mjs` + `scripts/lib/whitebox_diff.mjs`)** â€” runs
  automatically after every `view=topdown` whitebox rebuild (`rebuild_styles:
  true`, or `styles_only: true`). Before overwriting
  `<slug>-whitebox-topdown.pmtiles`, the whitebox builder snapshots the prior
  file to `backups/pmtiles/prev/<slug>-whitebox-topdown.pmtiles`. The updater
  then refreshes **only styles that already exist in R2** for that city,
  byte-diffs z14 cells against the prior whitebox, re-renders **only dirty
  cells** (`--cells-file`), splices them into the existing
  `<slug>-<style>.pmtiles` (copying unchanged tiles byte-for-byte), backs up to
  `backups/pmtiles/<YYYYMMDD>/`, verifies PMTiles v3, and uploads. Falls back
  to all cells automatically if no `prev` snapshot exists or
  `full_style_update=true`.
- **Version Sync (`scripts/lib/style_versions.mjs` +
  `scripts/check-style-sync.mjs`)** â€” stamps `whitebox-version` on whitebox
  uploads and `source-whitebox-version`, `source-whitebox-etag`, and
  `style-version` on style uploads (both R2 custom metadata and PMTiles v3 JSON
  metadata) without changing filenames. Run
  `node scripts/check-style-sync.mjs [--cities a,b] [--json]` to classify every
  `(city, style)` as `IN_SYNC`, `NEEDS_UPDATE`, `NEEDS_BUILD`, or `NO_WHITEBOX`
  via `HeadObject` in seconds.
