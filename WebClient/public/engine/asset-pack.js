/*
 * Pluggable Asset Pack contract.
 *
 * Decouples the ReKart engine and Web client from any hardcoded commercial
 * asset directory. Callers may:
 *   1. Use the default external pack mounted at `../assets/` (local CAS or
 *      user-provided compatible pack),
 *   2. Override the pack root at runtime via `setAssetPackRoot(url)` or
 *      URL query `?assetPack=<url>`, or
 *   3. Fall back automatically to the built-in zero-copyright procedural
 *      Demo Pack (`../assets/demo-pack/`) when no external pack is mounted.
 *
 * Pure view-independent module: never touches DOM (`document`).
 */

export const ASSET_PACK_MANIFEST_SCHEMA = "rekart-asset-pack-manifest/v1";
export const CATALOG_METADATA_SCHEMA = "rekart-catalog-metadata/v1";

const DEFAULT_ASSET_ROOT = new URL("../assets/", import.meta.url);
const DEMO_PACK_ROOT = new URL("../assets/demo-pack/", import.meta.url);

let activeAssetRoot = DEFAULT_ASSET_ROOT;
let activePackMeta = null;
let usingDemoPack = false;

function normalizeRootUrl(raw) {
  if (raw instanceof URL) {
    const href = raw.href;
    return new URL(href.endsWith("/") ? href : `${href}/`);
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return DEFAULT_ASSET_ROOT;
  }
  const trimmed = raw.trim();
  const base = (typeof globalThis !== "undefined" && globalThis.location && globalThis.location.href)
    ? globalThis.location.href
    : import.meta.url;
  const resolved = new URL(trimmed, base);
  if (!/^(https?:|file:)$/i.test(resolved.protocol)) {
    throw new Error(`Unsupported asset pack protocol: ${resolved.protocol}`);
  }
  const href = resolved.href;
  return new URL(href.endsWith("/") ? href : `${href}/`);
}

/**
 * Inspect `?assetPack=<url>` if running in a browser context; returns null
 * if absent or invalid.
 */
export function resolveUrlParamAssetPack(search = null) {
  let rawSearch = search;
  if (rawSearch === null && typeof globalThis !== "undefined" && globalThis.location) {
    rawSearch = globalThis.location.search || "";
  }
  if (!rawSearch) return null;
  try {
    const params = rawSearch instanceof URLSearchParams
      ? rawSearch
      : new URLSearchParams(String(rawSearch));
    const val = params.get("assetPack");
    if (!val || !val.trim()) return null;
    if (val.trim().toLowerCase() === "demo") {
      return DEMO_PACK_ROOT;
    }
    return normalizeRootUrl(val);
  } catch {
    return null;
  }
}

export function getDefaultAssetRoot() {
  return DEFAULT_ASSET_ROOT;
}

export function getDemoPackRoot() {
  return DEMO_PACK_ROOT;
}

export function getAssetPackRoot() {
  return activeAssetRoot;
}

export function setAssetPackRoot(urlOrNull, { demo = false, manifest = null } = {}) {
  if (demo) {
    activeAssetRoot = DEMO_PACK_ROOT;
    usingDemoPack = true;
    activePackMeta = manifest;
    return activeAssetRoot;
  }
  activeAssetRoot = urlOrNull ? normalizeRootUrl(urlOrNull) : DEFAULT_ASSET_ROOT;
  usingDemoPack = activeAssetRoot.href === DEMO_PACK_ROOT.href;
  activePackMeta = manifest;
  return activeAssetRoot;
}

export function activateDemoPack(manifest = null) {
  return setAssetPackRoot(DEMO_PACK_ROOT, { demo: true, manifest });
}

export function isUsingDemoPack() {
  return usingDemoPack;
}

export function getActivePackManifest() {
  return activePackMeta;
}

export function setActivePackManifest(manifest) {
  activePackMeta = manifest && typeof manifest === "object" ? manifest : null;
}

/**
 * Resolve a relative asset path against the active asset pack root (or an
 * explicit override root).
 */
export function resolvePackUrl(path, rootOverride = null) {
  if (!path) return path;
  if (/^(https?:|data:|blob:)/i.test(path)) return path;
  let rel = String(path);
  if (rel.startsWith("./assets/demo-pack/")) rel = rel.slice("./assets/demo-pack/".length);
  else if (rel.startsWith("assets/demo-pack/")) rel = rel.slice("assets/demo-pack/".length);
  else if (rel.startsWith("./assets/")) rel = rel.slice("./assets/".length);
  else if (rel.startsWith("assets/")) rel = rel.slice("assets/".length);
  else if (rel.startsWith("./")) rel = rel.slice(2);
  const root = rootOverride ? normalizeRootUrl(rootOverride) : activeAssetRoot;
  return new URL(rel, root).href;
}

// Auto-apply `?assetPack=...` query parameter on browser startup when present.
const bootOverride = resolveUrlParamAssetPack();
if (bootOverride) {
  setAssetPackRoot(bootOverride, { demo: bootOverride.href === DEMO_PACK_ROOT.href });
}
