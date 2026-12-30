# FLUX-ground hybrid styled PMTiles (`--flux-ground`)

Photoreal hybrid styled archives combine:

- **ground** — the finished FLUX.2 Klein photoreal ground layer `data/<slug>-2d/<slug>-flux-ground.pmtiles`
  (`flux-ground-2x2-v1`: z14 only, 512x512 WebP per z14 cell, rendered as 2x2 supertiles, water/parks/roads/empty lots), and
- **structures** — the 3D buildings, roofs, road motifs and decor of each of the five deterministic style
  renderers (isometric, sinosphere, rainforest, magical, cyberpunk), rendered from
  `<slug>-whitebox-topdown.pmtiles` + Overture buildings/transportation.

Output keys are new, so the live `<slug>-<style>.pmtiles` archives stay untouched for A/B and rollback:

`data/<slug>-2d/<slug>-<style>-flux.pmtiles`  (style = isometric | sinosphere | rainforest | magical | cyberpunk)

No paid API is used: the FLUX ground render already exists in R2 and is only read.

## How it works

Each style script's per-z14-cell pipeline is unchanged (assemble whitebox `base` from 4 z15 tiles ->
`wmask` + building footprints/heights from whitebox -> grade ground -> composite building SVG chunks,
road motifs, decor -> slice to 4 z15 tiles -> WebP). `--flux-ground` changes only the ground raster:

1. `scripts/lib/flux_ground_base.mjs` opens the FLUX archive once per worker (`openFluxGround`) and
   returns the 1024x1024 RGB ground for a z14 cell (`fluxBaseForCell`): FLUX z14 tile `(14, x14, y14)`
   (512px) is upsampled 2x with lanczos3 — one FLUX tile covers exactly the 4 z15 whitebox tiles of the cell.
2. `wmask` and every building footprint/height still come from the **whitebox** base, so water skipping,
   `paintedMask` and building placement are identical to the non-flux archive.
3. Before swapping, `blendWaterLock(fluxRaw, wbRaw, wmask)` keeps water authoritative (same rule as
   `applyWaterAndParkLock` in `build-flux-ground-pmtiles.mjs`): where whitebox says water but FLUX rendered
   land, the pixel blends 72% toward the whitebox water colour; FLUX pools on whitebox land are flattened.
4. `gradeBaseGround` is **skipped** for FLUX pixels. Instead `gradeFluxGround` (in
   `scripts/lib/style_ground_grade.mjs`) mixes each pixel toward the full signature grade by at most 15%
   (isometric 6%, sinosphere 12%, rainforest 10%, magical 12%, cyberpunk 15% — cool/teal) so the photoreal
   ground is not re-tinted. Cyberpunk ground therefore stays daylight-photoreal, only slightly cooler.
5. **Fallback**: cells missing from the FLUX archive (rural / outside `city + metro + surrounded`) keep the
   existing whitebox-graded ground, so coverage, tile count, `minZoom/maxZoom` and `bounds` match the
   current `<slug>-<style>.pmtiles`. The zone where FLUX coverage ends is a hard photoreal/whitebox edge.
6. **Seams**: `fluxBaseForCell` feather-cross-fades the outer 8 px of every cell edge toward the
   neighbouring FLUX tile (both sides converge to the 50/50 border colour), smoothing the independently
   generated 2x2 supertile borders. `opts.feather` overrides the width (0 = off).
7. **Parks / decor**: parkland voxel trees are **not** drawn on FLUX cells by default
   (`--no-park-trees-on-flux` is the default; `--park-trees-on-flux` opts in) because FLUX parks already
   carry tree canopy. Exposed-grey-slab roofs (sinosphere/artstyle) are skipped on FLUX cells: that
   detector keys on flat grey pixels from the whitebox and would paint roofs onto photoreal pavement.
   isometric `paintedMask`/voxel trees, road motifs, Paifang gates, CBD gates and skybridges are unchanged.

### Metadata

PMTiles v3 JSON metadata and R2 object metadata:

| Field | Value |
|---|---|
| `style_version` / `style-version` | `FLUX_STYLE_VERSIONS[style]` = `<STYLE_VERSIONS[style]>-flux-v1` (e.g. `isometric-v9-flux-v1`), from `scripts/lib/style_versions.mjs` |
| `source_whitebox_version` / `source-whitebox-version` | via `extractWhiteboxStamp` |
| `source_whitebox_etag` / `source-whitebox-etag` | whitebox-topdown ETag |
| `ground_source` / `ground-source` | `flux-ground-2x2-v1` |
| `flux_ground_etag` / `flux-ground-etag` | ETag of `<slug>-flux-ground.pmtiles` |

FLUX archives use their own version line so bumping them never marks the live non-flux archives as stale.
A rebuild is skipped when the output already carries the current `flux-ground-etag` + `source-whitebox-etag`
(idempotent re-runs; pass `--force` / workflow `force=true` to rebuild).

### CLI flags (all five style build scripts; default off, non-flux builds unchanged)

```
--flux-ground [<local.pmtiles>]          enable FLUX ground (default: read data/<slug>-2d/<slug>-flux-ground.pmtiles from R2)
--ground-pmtiles <path|r2>               same, explicit local path or "r2"
--no-park-trees-on-flux / --park-trees-on-flux   (isometric; default: no voxel park trees on FLUX cells)
--force                                  assemble: rebuild even when metadata already matches
--sample-dir <dir>                       worker: also write rendered z15 WebP tiles locally (for visual QA)
--limit-cells N                          worker: render only the first N assigned cells
--no-upload                              worker: keep the shard local (never uploads)
```

Local one-cell-style check (runs shard 0/1 in-process, no upload, needs CF_ACCOUNT_ID / R2_ACCESS_KEY_ID /
R2_SECRET_ACCESS_KEY or the R2_DATALAKE_* aliases in the environment):

```powershell
node scripts/isometric/build-isometric-pmtiles.mjs --slug sydney --flux-ground --limit-cells 4 --sample-dir scratch/iso
node scripts/artstyle/build-cyberpunk-pmtiles.mjs --slug sydney --style cyberpunk --flux-ground --cells-file cells.json --sample-dir scratch/cyber
```

## GitHub Actions — `.github/workflows/build-flux-styled-pmtiles.yml`

Present in `osm_others` (sydney, melbourne), `osm_eastasia` (tokyo) and `osm_useast` (newyork; melbourne
also exists there but is built from `osm_others` only).

```powershell
# sydney only first
gh workflow run build-flux-styled-pmtiles.yml --repo ayeeff/osm_others -f cities="sydney" -f parts=16
# later: newyork (useast), melbourne (others), tokyo (eastasia)
gh workflow run build-flux-styled-pmtiles.yml --repo ayeeff/osm_useast -f cities="newyork"
gh workflow run build-flux-styled-pmtiles.yml --repo ayeeff/osm_others -f cities="melbourne"
gh workflow run build-flux-styled-pmtiles.yml --repo ayeeff/osm_eastasia -f cities="tokyo"
```

- Inputs: `cities` (required), `styles` (default `isometric,sinosphere,rainforest,magical,cyberpunk`),
  `parts` (shards per city x style, default 16), `force`.
- Plan job verifies per city that whitebox-topdown exists and that the FLUX archive carries
  `flux-ground-schema=flux-ground-2x2-v1` + `z14-cells > 0`, then emits a `city x style x part` worker
  matrix and one assemble entry per `city x style`. `parts` is auto-capped so the worker matrix stays
  <= 240 jobs (GitHub's matrix limit is 256; 4 cities x 5 styles -> 12 parts).
- Workers: `max-parallel: 16`, `fail-fast: false`, `timeout-minutes: 90`; upload `tmp/<style>-build/<slug>/<run_id>/part-<n>.bin` shards.
- Assemble job per `city x style`: backs up any existing target to `backups/pmtiles/<YYYYMMDD>/<slug>-<style>-flux.pmtiles`
  first, then `--assemble` (re)builds from the shards, verifies PMTiles v3, uploads to R2 bucket `globe` and deletes the temp shards.

## How to add a city

1. Make sure `data/<slug>-2d/<slug>-flux-ground.pmtiles` exists in R2 `globe` with metadata
   `flux-ground-schema=flux-ground-2x2-v1` and `z14-cells > 0` (no flux ground -> plan skips the city).
2. Make sure `data/<slug>-2d/<slug>-whitebox-topdown.pmtiles` exists (source of coverage, buildings, fallback ground).
3. Dispatch `build-flux-styled-pmtiles.yml` in the city's region repo with `cities=<slug>`.
4. The first build has no prior target, so the backup step is a no-op; re-runs back up the previous `-flux` file first.
   Promotion into the artwork viewer / site is a separate, manually approved step.

## Resolution caveat

FLUX ground is **z14 only, 512x512 per cell** — half the linear resolution of the whitebox z15 base
(512px per z15 tile, 1024px per z14 cell). It is upscaled 2x with lanczos3, so ground detail (water edges,
roads, park texture, empty lots) is softer than the old whitebox ground at z15, while building layers stay
crisp at the full 384px z15 tile size. The FLUX render also follows its white-masked conditioning input:
masked urban blocks come back as pale concrete/pavement (sometimes with faint lot texture), and it is
not re-generated here.

## Mirroring

The shared libraries and the five style build scripts are mirrored across all seven `osm_*` repos
(and `osm/scripts/lib`): `scripts/lib/flux_ground_base.mjs`, `scripts/lib/style_ground_grade.mjs`,
`scripts/lib/style_versions.mjs`, `scripts/isometric/build-isometric-pmtiles.mjs`,
`scripts/sinosphere/build-sinosphere-pmtiles.mjs`, `scripts/artstyle/build-artstyle-pmtiles.mjs`.
`osm_useast` carries its own QA-hardened variant of the isometric/sinosphere scripts (world-anchored
detail, `computeCellQa`), patched with the same `--flux-ground` behaviour.
