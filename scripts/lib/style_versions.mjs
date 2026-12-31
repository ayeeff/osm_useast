// scripts/lib/style_versions.mjs
// Shared version metadata contract for whitebox-topdown and all 5 linked style PMTiles.
// Stored in both R2 custom object metadata (for 20ms HeadObject checks) and PMTiles v3 JSON metadata.

export const WHITEBOX_SCHEMA_VERSION = "whitebox-topdown-v3";

// Bump a style's version whenever its SVG exterior generator or structural look changes
// to signal that existing archives need a full build (build-<style>-pmtiles.mjs).
export const STYLE_VERSIONS = {
  isometric: "isometric-v10",
  sinosphere: "sinosphere-v10",
  rainforest: "rainforest-v7",
  magical: "magical-v7",
  cyberpunk: "cyberpunk-v8",
};

// FLUX-ground hybrid archives (`<slug>-<style>-flux.pmtiles`) keep their own version line so
// bumping them never marks the live non-flux <slug>-<style>.pmtiles archives as stale.
export const FLUX_GROUND_VERSION = "flux-v1";

export const FLUX_STYLE_VERSIONS = Object.fromEntries(
  Object.entries(STYLE_VERSIONS).map(([style, v]) => [style, `${v}-${FLUX_GROUND_VERSION}`]),
);

export const fluxStyleVersion = (style) => FLUX_STYLE_VERSIONS[style] || `${style}-${FLUX_GROUND_VERSION}`;

export const ALL_STYLES = Object.keys(STYLE_VERSIONS);

export function cleanEtag(etag) {
  return String(etag || "").replace(/^W\//, "").replace(/^"+|"+$/g, "").trim();
}

export function makeWhiteboxVersion(sha = "") {
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const shortSha = String(sha || process.env.GITHUB_SHA || "local").slice(0, 7);
  return `${WHITEBOX_SCHEMA_VERSION}-${ymd}-${shortSha}`;
}

export function extractWhiteboxStamp(headResp) {
  if (!headResp) return null;
  const meta = headResp.Metadata || {};
  const etag = cleanEtag(headResp.ETag);
  const version = meta["whitebox-version"] || (etag ? `etag-${etag.slice(0, 12)}` : "");
  return { version, etag, size: Number(headResp.ContentLength || 0), lastModified: headResp.LastModified };
}

export function classifyStyleSync(wbHead, styleHead, style) {
  const targetStyleVersion = STYLE_VERSIONS[style] || `${style}-v1`;
  if (!wbHead) return { state: "NO_WHITEBOX", reason: "whitebox-topdown missing", targetStyleVersion };
  const wb = extractWhiteboxStamp(wbHead);
  if (!styleHead) {
    return { state: "NEEDS_BUILD", reason: "style archive absent", wbVersion: wb.version, wbEtag: wb.etag, targetStyleVersion };
  }
  const sm = styleHead.Metadata || {};
  const styleVersion = sm["style-version"] || "";
  const srcWbVersion = sm["source-whitebox-version"] || "";
  const srcWbEtag = cleanEtag(sm["source-whitebox-etag"] || "");

  if (styleVersion && styleVersion !== targetStyleVersion) {
    return {
      state: "NEEDS_BUILD",
      reason: `style-version drift (${styleVersion} != ${targetStyleVersion})`,
      wbVersion: wb.version, wbEtag: wb.etag, srcWbVersion, srcWbEtag, styleVersion, targetStyleVersion,
    };
  }
  const etagMatch = srcWbEtag && wb.etag && srcWbEtag === wb.etag;
  const verMatch = srcWbVersion && wb.version && srcWbVersion === wb.version;
  if (!etagMatch && !verMatch) {
    return {
      state: "NEEDS_UPDATE",
      reason: srcWbEtag || srcWbVersion
        ? `whitebox drift (${srcWbVersion || srcWbEtag} != ${wb.version})`
        : "unversioned legacy style archive",
      wbVersion: wb.version, wbEtag: wb.etag, srcWbVersion, srcWbEtag, styleVersion, targetStyleVersion,
    };
  }
  return {
    state: "IN_SYNC",
    reason: "up to date",
    wbVersion: wb.version, wbEtag: wb.etag, srcWbVersion, srcWbEtag, styleVersion: styleVersion || targetStyleVersion, targetStyleVersion,
  };
}
