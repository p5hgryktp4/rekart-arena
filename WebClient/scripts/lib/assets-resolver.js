"use strict";

/**
 * Public-release asset resolver: resolves files directly under `WebClient/public/assets/`.
 * Returns `null` when an optional external asset pack file is not installed.
 */

const fs = require("fs");
const path = require("path");

const DEFAULT_WEBCLIENT_DIR = path.resolve(__dirname, "..", "..");

function createAssetResolver({ webClientDir = DEFAULT_WEBCLIENT_DIR } = {}) {
  const assetsRoot = path.join(webClientDir, "public", "assets");

  function resolveAsset(relPath) {
    const clean = String(relPath || "").replace(/^\/+/, "");
    if (!clean) return null;
    const candidate = path.resolve(assetsRoot, clean);
    if (!candidate.startsWith(assetsRoot + path.sep)) return null;
    try {
      if (fs.statSync(candidate).isFile()) {
        return { filePath: candidate, source: "public", sha256: null };
      }
    } catch {}
    return null;
  }

  return {
    assetsRoot,
    resolveAsset,
    resolveArchiveFile() {
      return null;
    },
    resolveSampleKsv() {
      return null;
    },
  };
}

const defaultResolver = createAssetResolver();

function resolveAssetPath(relPath) {
  const hit = defaultResolver.resolveAsset(relPath);
  return hit ? hit.filePath : null;
}

function resolveArchiveFile() {
  return null;
}

function resolveSampleKsv() {
  return null;
}

module.exports = {
  createAssetResolver,
  resolveAssetPath,
  resolveArchiveFile,
  resolveSampleKsv,
};
