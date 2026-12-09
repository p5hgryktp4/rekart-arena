#!/usr/bin/env node
"use strict";
/*
 * Pluggable AssetPack contract & zero-copyright Demo Pack verification (`C-021`).
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const WEBCLIENT = path.resolve(__dirname, "..", "..");
const DEMO_DIR = path.join(WEBCLIENT, "public", "assets", "demo-pack");

async function main() {
  const packMod = await import(pathToFileURL(path.join(WEBCLIENT, "public", "engine", "asset-pack.js")).href);
  const catMod = await import(pathToFileURL(path.join(WEBCLIENT, "public", "engine", "catalog-metadata.js")).href);

  // 1. Built-in demo pack files exist, are valid JSON, and contain zero commercial trademarks
  const requiredFiles = [
    "pack.manifest.json",
    "karts-index.json",
    "karts/demo_kart.json",
    "characters.json",
    "tracks.json",
    "catalog-metadata.json",
  ];
  const { execFileSync } = require("child_process");
  for (const rel of requiredFiles) {
    const full = path.join(DEMO_DIR, rel);
    assert.ok(fs.existsSync(full), `demo-pack missing ${rel}`);
    JSON.parse(fs.readFileSync(full, "utf8"));
  }
  // Verify demo-pack passes the strict desensitization scanner when present (dev repo)
  const checkScript = path.join(WEBCLIENT, "scripts", "check-desensitize.mjs");
  if (fs.existsSync(checkScript)) {
    execFileSync(process.execPath, [
      checkScript,
      "--root", DEMO_DIR,
      "--strict",
      "--skip-git",
    ], { stdio: "pipe" });
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, "pack.manifest.json"), "utf8"));
  assert.strictEqual(manifest.schema, packMod.ASSET_PACK_MANIFEST_SCHEMA);
  assert.strictEqual(manifest.license, "CC0-1.0");
  assert.strictEqual(manifest.procedural, true);

  // 2. Pluggable root switching & URL resolution
  const origRoot = packMod.getAssetPackRoot();
  const demoUrl = packMod.resolveUrlParamAssetPack("?assetPack=demo");
  assert.strictEqual(demoUrl.href, packMod.getDemoPackRoot().href);

  packMod.activateDemoPack(manifest);
  assert.strictEqual(packMod.isUsingDemoPack(), true);
  assert.ok(packMod.resolvePackUrl("./assets/karts-index.json").endsWith("/assets/demo-pack/karts-index.json"));

  packMod.setAssetPackRoot("https://cdn.example.invalid/my-pack/");
  assert.strictEqual(packMod.isUsingDemoPack(), false);
  assert.strictEqual(packMod.resolvePackUrl("tracks.json"), "https://cdn.example.invalid/my-pack/tracks.json");
  packMod.setAssetPackRoot(origRoot);

  // 3. Catalog metadata re-hydration from demo-pack works cleanly with zero commercial entries
  const demoCatalog = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, "catalog-metadata.json"), "utf8"));
  const demoKarts = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, "karts-index.json"), "utf8")).karts;
  const demoTracks = JSON.parse(fs.readFileSync(path.join(DEMO_DIR, "tracks.json"), "utf8")).tracks;
  catMod.registerCatalogMetadata(demoCatalog);
  assert.strictEqual(catMod.getActiveCatalogPackId(), "rekart-demo-pack");
  assert.strictEqual(catMod.getOfficialColorNameCn(1), "红色");
  assert.strictEqual(catMod.getDriverDisplayNameCn("demo_driver"), "测试车手");
  const kInfo = catMod.getKartCatalogInfo("demo_kart", demoKarts.demo_kart);
  assert.strictEqual(kInfo.kartType, "speed");
  assert.strictEqual(kInfo.seriesLabel, "原型车");
  const tGroups = catMod.collectTrackGroups(demoTracks);
  assert.strictEqual(tGroups.total, 1);
  assert.strictEqual(tGroups.groups[0].label, "演示环道");

  console.log("PASS test-asset-pack-demo (AssetPack contract, CC0 Demo Pack, data-driven catalog hydration)");
}

main().catch((err) => {
  console.error("FAIL test-asset-pack-demo", err);
  process.exit(1);
});
