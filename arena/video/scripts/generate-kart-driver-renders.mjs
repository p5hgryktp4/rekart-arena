#!/usr/bin/env node
/**
 * Authoritative 3D Seated-Character + Painted-Kart Studio Portrait Generator
 * (`arena/video/scripts/generate-kart-driver-renders.mjs`).
 *
 * Single-Source-of-Truth (`H4` / `H7`):
 *   - Uses WebClient's real `RaceStage.buildPlayerRigBundle` (`WebClient/public/engine/race-stage.js`),
 *     `updateKartVisual`, `updateDriver`, Studio PMREM lighting, official kart/character dyes
 *     (`kart-colors.json` & `character-colors.json`), HD character textures, and `kart-links.json`.
 *   - Resolves deterministic per-entrant `(driverId, officialColorId)` via
 *     `applyArenaAppearancesToKsvxDoc` (`WebClient/public/play/arena-appearance.js`) so the
 *     rendered lineup cards match the recorded WebClient Replay Theater cars 1:1.
 *   - Renders transparent-background showroom PNG portraits (`600x600`) with tight alpha-bbox
 *     auto-framing so both the seated character and full kart body fill portrait & square poster cards cleanly.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { createAssetResolver } = require("../../../WebClient/scripts/lib/assets-resolver.js");

import { resolveCharacterColor } from "../../../WebClient/public/engine/character-color.js";
import {
  applyArenaAppearancesToKsvxDoc,
  lookupLockedKartLinkedDriverId,
} from "../../../WebClient/public/play/arena-appearance.js";
import { loadLocalArenaAppearanceCatalog } from "../../../WebClient/scripts/record-replay-video.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VIDEO_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(VIDEO_ROOT, "..", "..");
const WEBCLIENT_DIR = path.join(REPO_ROOT, "WebClient");
const DEFAULT_RENDERS_DIR = path.join(VIDEO_ROOT, "public", "renders", "rigs");

export const RIG_RENDER_WIDTH = 600;
export const RIG_RENDER_HEIGHT = 600;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sanitizeToken(raw, fallback = "default") {
  const clean = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "_");
  return clean || fallback;
}

export function buildRigRenderKey({ kartId, driverId, officialColorId }) {
  const k = sanitizeToken(kartId || "demo_kart", "demo_kart");
  const d = sanitizeToken(driverId || "dao", "dao");
  const c =
    Number.isInteger(Number(officialColorId)) && Number(officialColorId) > 0
      ? Math.trunc(Number(officialColorId))
      : 0;
  return `${k}__${d}__c${c}`;
}

export function rigRenderRelPath(spec) {
  return `renders/rigs/${buildRigRenderKey(spec)}.png`;
}

function resolveAssetStoreEnv() {
  if (process.env.REKART_ASSET_STORE && process.env.REKART_ASSET_STORE.trim()) {
    return process.env.REKART_ASSET_STORE.trim();
  }
  const defaultStore = path.join(os.homedir(), ".cache", "rekart-assets");
  if (fs.existsSync(path.join(defaultStore, "packs"))) {
    return defaultStore;
  }
  const ownerMatch = WEBCLIENT_DIR.match(/^(\/(?:Users|home)\/[^/]+)\//);
  if (ownerMatch) {
    const candidate = path.join(ownerMatch[1], ".cache", "rekart-assets");
    if (fs.existsSync(path.join(candidate, "packs"))) {
      return candidate;
    }
  }
  return "";
}

let cachedCharacterNames = null;
export function loadCharacterDisplayCatalog() {
  if (cachedCharacterNames) return cachedCharacterNames;
  const byId = new Map();
  const candidates = [];
  const store = resolveAssetStoreEnv();
  const resolver = createAssetResolver({
    webClientDir: WEBCLIENT_DIR,
    repoRoot: REPO_ROOT,
    ...(store ? { storeDir: store } : {}),
  });
  const resolvedCharJson = resolver.resolveAssetPath("characters.json");
  if (resolvedCharJson) {
    candidates.push(resolvedCharJson);
  }
  candidates.push(path.join(WEBCLIENT_DIR, "public", "assets", "characters.json"));

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      const table = raw?.characters || raw;
      if (Array.isArray(table)) {
        for (const row of table) {
          if (row && typeof row.id === "string") {
            byId.set(row.id.trim().toLowerCase(), {
              id: row.id.trim(),
              zh: String(row.nameCn || row.nameZh || row.name || row.id).trim(),
              en: String(row.name || row.id).trim(),
            });
          }
        }
      } else if (table && typeof table === "object") {
        for (const [k, row] of Object.entries(table)) {
          if (row && typeof row === "object") {
            byId.set(k.trim().toLowerCase(), {
              id: k.trim(),
              zh: String(row.nameCn || row.nameZh || row.name || k).trim(),
              en: String(row.name || k).trim(),
            });
          }
        }
      }
      if (byId.size > 0) break;
    } catch {
      // ignore
    }
  }
  cachedCharacterNames = byId;
  return byId;
}

export function formatCharacterDisplayName(driverId, locale = "zh") {
  const clean = String(driverId || "").trim();
  if (!clean) return "";
  const catalog = loadCharacterDisplayCatalog();
  const entry = catalog.get(clean.toLowerCase());
  if (!entry) return clean;
  return locale === "en" ? entry.en : entry.zh || entry.en;
}

let cachedKartLinksDoc = undefined;
function loadCasOrLocalKartLinksDoc() {
  if (cachedKartLinksDoc !== undefined) return cachedKartLinksDoc;
  const candidates = [
    path.join(WEBCLIENT_DIR, "public", "assets", "kart-links.json"),
  ];
  const store = resolveAssetStoreEnv();
  if (store) {
    const packRoot = path.join(store, "packs", "assets-data-json");
    if (fs.existsSync(packRoot)) {
      for (const sub of fs.readdirSync(packRoot)) {
        const p = path.join(packRoot, sub, "kart-links.json");
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      cachedKartLinksDoc = JSON.parse(fs.readFileSync(file, "utf8"));
      return cachedKartLinksDoc;
    } catch {
      // ignore
    }
  }
  cachedKartLinksDoc = null;
  return null;
}

let cachedCharacterColorsTable = undefined;
function loadCasOrLocalCharacterColorsTable() {
  if (cachedCharacterColorsTable !== undefined) return cachedCharacterColorsTable;
  const candidates = [
    path.join(WEBCLIENT_DIR, "public", "assets", "character-colors.json"),
  ];
  const store = resolveAssetStoreEnv();
  if (store) {
    const packRoot = path.join(store, "packs", "assets-data-json");
    if (fs.existsSync(packRoot)) {
      for (const sub of fs.readdirSync(packRoot)) {
        const p = path.join(packRoot, sub, "character-colors.json");
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      cachedCharacterColorsTable = JSON.parse(fs.readFileSync(file, "utf8"));
      return cachedCharacterColorsTable;
    } catch {
      // ignore
    }
  }
  cachedCharacterColorsTable = null;
  return null;
}

function srgbToLinear(c) {
  const n = Math.max(0, Math.min(255, Math.round(Number(c) || 0))) / 255;
  return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
}

function wcagCr(a, b) {
  const la = 0.2126 * srgbToLinear(a[0]) + 0.7152 * srgbToLinear(a[1]) + 0.0722 * srgbToLinear(a[2]);
  const lb = 0.2126 * srgbToLinear(b[0]) + 0.7152 * srgbToLinear(b[1]) + 0.0722 * srgbToLinear(b[2]);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function resolveArenaNameplateColors({ driverId, officialColorId }) {
  const table = loadCasOrLocalCharacterColorsTable();
  const entry = table ? resolveCharacterColor(driverId || "dao", table, officialColorId) : null;
  const rawRgb = entry?.base ?? entry?.baseRgb ?? entry?.rank;
  const rgb = Array.isArray(rawRgb) && rawRgb.length >= 3
    ? rawRgb.map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))))
    : null;
  if (!rgb) return { nameColorHex: "", nameStrokeHex: "" };
  const hex = `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  const darkStrokeRgb = [11, 18, 32];
  const strokeHex = wcagCr(rgb, darkStrokeRgb) >= 2.0 ? "#0b1220" : "#ffffff";
  return { nameColorHex: hex, nameStrokeHex: strokeHex };
}

let cachedClassicDriverIds = undefined;
function loadCasOrLocalClassicDriverIds() {
  if (cachedClassicDriverIds !== undefined) return cachedClassicDriverIds;
  const candidates = [
    path.join(WEBCLIENT_DIR, "public", "assets", "catalog-metadata.json"),
  ];
  const store = resolveAssetStoreEnv();
  if (store) {
    const packRoot = path.join(store, "packs", "assets-data-json");
    if (fs.existsSync(packRoot)) {
      for (const sub of fs.readdirSync(packRoot)) {
        const p = path.join(packRoot, sub, "catalog-metadata.json");
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(raw?.classicDriverIds) && raw.classicDriverIds.length > 0) {
        const clean = [...new Set(raw.classicDriverIds.map((id) => String(id || "").trim()).filter(Boolean))];
        if (clean.length > 0) {
          cachedClassicDriverIds = clean;
          return cachedClassicDriverIds;
        }
      }
    } catch {
      // ignore
    }
  }
  cachedClassicDriverIds = null;
  return null;
}

/**
 * Stamp authoritative `(driverId, officialColorId)` onto a real parsed `.ksvx` doc
 * using the exact same `applyArenaAppearancesToKsvxDoc` + local catalog path as
 * `WebClient/scripts/record-replay-video.mjs` (`H7 Single truth`).
 */
export function resolveKsvxDocAppearances(doc) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.cars) || doc.cars.length === 0) {
    return doc;
  }
  const catalog = loadLocalArenaAppearanceCatalog();
  let resolveLinkedDriver = catalog.resolveLinkedDriver;
  if (!resolveLinkedDriver) {
    const linksDoc = loadCasOrLocalKartLinksDoc();
    if (linksDoc) {
      resolveLinkedDriver = (kartId) => lookupLockedKartLinkedDriverId(linksDoc, kartId);
    }
  }
  const driverPool = catalog.mainDriverPool || loadCasOrLocalClassicDriverIds();
  return applyArenaAppearancesToKsvxDoc(doc, {
    seed: String(doc.replayId || ""),
    driverPool,
    resolveLinkedDriver,
    allowedDriverIds: catalog.allowedDriverIds,
    allowedColorIds: catalog.allowedColorIds,
  });
}

/**
 * Deterministically assign `(driverId, driverName, officialColorId, rigImageSrc)`
 * across an array of racers/entrants using WebClient's authoritative
 * `applyArenaAppearancesToKsvxDoc` (`H7` — matches recorded Replay Theater cars 1:1).
 */
export function enrichRacersWithArenaAppearances(
  racers = [],
  { locale = "zh", seed = "", trackId = "village_R01", replayId = "" } = {}
) {
  if (!Array.isArray(racers) || racers.length === 0) return [];
  const catalog = loadLocalArenaAppearanceCatalog();
  let resolveLinkedDriver = catalog.resolveLinkedDriver;
  if (!resolveLinkedDriver) {
    const linksDoc = loadCasOrLocalKartLinksDoc();
    if (linksDoc) {
      resolveLinkedDriver = (kartId) => lookupLockedKartLinkedDriverId(linksDoc, kartId);
    }
  }
  const driverPool = catalog.mainDriverPool || loadCasOrLocalClassicDriverIds();

  const syntheticDoc = {
    trackId: trackId || "village_R01",
    ...(replayId ? { replayId } : {}),
    mode: racers.length >= 2 ? "battle" : "tt",
    cars: racers.map((r) => ({
      team: r.name,
      kartId: r.kartId || "demo_kart",
      ...(r.driverId ? { driverId: r.driverId } : {}),
      ...(Number.isInteger(r.officialColorId) && r.officialColorId > 0
        ? { officialColorId: r.officialColorId }
        : {}),
    })),
  };

  const stampedDoc = applyArenaAppearancesToKsvxDoc(syntheticDoc, {
    ...(seed ? { seed } : {}),
    driverPool,
    resolveLinkedDriver,
    allowedDriverIds: catalog.allowedDriverIds,
    allowedColorIds: catalog.allowedColorIds,
  });

  return racers.map((r, idx) => {
    const app = stampedDoc.cars[idx] || {};
    const kartId = r.kartId || "demo_kart";
    const driverId = r.driverId || app.driverId || "dao";
    const officialColorId =
      Number.isInteger(r.officialColorId) && r.officialColorId > 0
        ? r.officialColorId
        : Number(app.officialColorId) || 1;
    const driverName =
      r.driverName || formatCharacterDisplayName(driverId, locale);
    const rigImageSrc =
      r.rigImageSrc ||
      rigRenderRelPath({ kartId, driverId, officialColorId });
    const npColors =
      r.nameColorHex
        ? { nameColorHex: r.nameColorHex, nameStrokeHex: r.nameStrokeHex || "#0b1220" }
        : resolveArenaNameplateColors({ driverId, officialColorId });

    return {
      ...r,
      driverId,
      ...(driverName ? { driverName } : {}),
      officialColorId,
      rigImageSrc,
      ...(npColors.nameColorHex ? { nameColorHex: npColors.nameColorHex } : {}),
      ...(npColors.nameStrokeHex ? { nameStrokeHex: npColors.nameStrokeHex } : {}),
    };
  });
}

function readPngDimensions(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(24);
    const bytesRead = fs.readSync(fd, buf, 0, 24, 0);
    fs.closeSync(fd);
    if (bytesRead < 24) return null;
    if (
      buf[0] !== 0x89 ||
      buf[1] !== 0x50 ||
      buf[2] !== 0x4e ||
      buf[3] !== 0x47
    ) {
      return null;
    }
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  } catch {
    return null;
  }
}

function isValidCachedRender(absPath) {
  if (!fs.existsSync(absPath)) return false;
  const st = fs.statSync(absPath);
  if (st.size < 8000) return false;
  const dims = readPngDimensions(absPath);
  return Boolean(
    dims &&
      dims.width === RIG_RENDER_WIDTH &&
      dims.height === RIG_RENDER_HEIGHT
  );
}

function discoverChromeCandidates() {
  const remotionRoot = path.join(VIDEO_ROOT, "node_modules", ".remotion");
  const found = [];
  if (fs.existsSync(remotionRoot)) {
    const chsRoot = path.join(remotionRoot, "chrome-headless-shell");
    if (fs.existsSync(chsRoot)) {
      for (const ver of fs.readdirSync(chsRoot)) {
        for (const sub of [
          ["mac-arm64", "chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
          ["mac-x64", "chrome-headless-shell-mac-x64", "chrome-headless-shell"],
          ["linux64", "chrome-headless-shell-linux64", "chrome-headless-shell"],
        ]) {
          const cand = path.join(chsRoot, ver, ...sub);
          if (fs.existsSync(cand)) found.push(cand);
        }
      }
    }
    const cftRoot = path.join(remotionRoot, "chrome-for-testing");
    if (fs.existsSync(cftRoot)) {
      for (const ver of fs.readdirSync(cftRoot)) {
        const macArm = path.join(
          cftRoot,
          ver,
          "mac-arm64",
          "chrome-mac-arm64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing"
        );
        if (fs.existsSync(macArm)) found.push(macArm);
      }
    }
  }
  const sys =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium"];
  return [...found, ...sys.filter((p) => fs.existsSync(p))];
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function fetchJson(url, timeoutMs = 1500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ac.signal });
    const txt = await res.text();
    try {
      return { ok: res.ok, status: res.status, data: JSON.parse(txt) };
    } catch {
      return { ok: res.ok, status: res.status, data: txt };
    }
  } finally {
    clearTimeout(t);
  }
}

async function waitForHttp(url, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetchJson(url, 1000);
      if (r.status >= 200 && r.status < 500) return r;
    } catch {
      // retry
    }
    await sleep(120);
  }
  throw new Error(`HTTP timeout waiting for ${url}`);
}

function startWebClientServer(port) {
  const assetStore = resolveAssetStoreEnv();
  const proc = spawn(process.execPath, ["server.js"], {
    cwd: WEBCLIENT_DIR,
    env: {
      ...process.env,
      ...(assetStore ? { REKART_ASSET_STORE: assetStore } : {}),
      PORT: String(port),
      HOST: "127.0.0.1",
      NODE_ENV: "production",
      REKART_PROD: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", () => {});
  proc.stderr.on("data", () => {});
  return proc;
}

async function launchHeadlessWebGlBrowser() {
  const candidates = discoverChromeCandidates();
  if (candidates.length === 0) {
    throw new Error("No Chrome / chrome-headless-shell binary found for 3D rig rendering");
  }
  const errors = [];
  for (const execPath of candidates) {
    for (const singleProcess of [false, true]) {
      const cdpPort = await getFreePort();
      const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-rig-studio-"));
      const isHeadlessShell = path.basename(execPath).includes("chrome-headless-shell");
      const args = [
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        "--window-size=1024,1024",
        "--force-device-scale-factor=1",
        "--hide-scrollbars",
      ];
      if (!isHeadlessShell) {
        args.push("--headless=new");
      }
      if (singleProcess) {
        args.push("--no-sandbox", "--single-process");
      }
      if (isHeadlessShell || singleProcess) {
        args.push(
          "--disable-gpu-compositing",
          "--ignore-gpu-blocklist",
          "--use-gl=angle",
          "--use-angle=swiftshader",
          "--enable-unsafe-swiftshader",
          "--enable-webgl"
        );
      }
      args.push("about:blank");

      let proc = null;
      let exited = false;
      try {
        proc = spawn(execPath, args, { stdio: "ignore" });
        proc.once("exit", () => {
          exited = true;
        });
        const end = Date.now() + (singleProcess ? 18000 : 8000);
        let target = null;
        while (Date.now() < end && !exited) {
          try {
            const list = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`, 1000);
            if (list.ok && Array.isArray(list.data)) {
              target = list.data.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
              if (target) break;
            }
          } catch {
            // retry
          }
          await sleep(120);
        }
        if (target) {
          return {
            target,
            cleanup() {
              try {
                proc.kill("SIGTERM");
              } catch {}
              try {
                fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
              } catch {}
            },
          };
        }
        try {
          proc.kill("SIGTERM");
        } catch {}
      } catch (err) {
        errors.push(`${path.basename(execPath)}(sp=${singleProcess}): ${err.message}`);
        if (err.code === "EPERM" || err.code === "EACCES" || err.code === "ENOENT") {
          try {
            fs.rmSync(userDataDir, { recursive: true, force: true });
          } catch {}
          break;
        }
      }
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
  }
  throw new Error(`Unable to launch headless WebGL browser (${errors.join(" | ")})`);
}

function connectCDP(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const listeners = [];
    ws.addEventListener("open", () => {
      resolve({
        send(method, params = {}, timeoutMs = 120000) {
          return new Promise((res, rej) => {
            const id = nextId++;
            const timer = setTimeout(() => {
              if (pending.has(id)) {
                pending.delete(id);
                rej(new Error(`${method} timed out`));
              }
            }, timeoutMs);
            pending.set(id, { res, rej, timer, method });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        onEvent(fn) {
          listeners.push(fn);
        },
        close() {
          for (const p of pending.values()) clearTimeout(p.timer);
          pending.clear();
          try {
            ws.close();
          } catch {}
        },
      });
    });
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(
        typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")
      );
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.rej(new Error(`${p.method}: ${msg.error.message}`));
        else p.res(msg.result);
      } else if (msg.method) {
        for (const fn of listeners) fn(msg.method, msg.params);
      }
    });
    ws.addEventListener("error", reject);
  });
}

const STUDIO_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>ReKart Rig Studio</title>
  <script type="importmap">
    {
      "imports": {
        "three": "./vendor/three.module.js",
        "three/addons/": "./vendor/addons/"
      }
    }
  </script>
</head>
<body style="margin:0;background:transparent;overflow:hidden;">
  <div id="stageHost" style="width:900px;height:900px;"></div>
  <script type="module">
    import * as THREE from "three";
    import * as assetsMod from "./engine/assets.js";
    import * as stageMod from "./engine/race-stage.js";

    window.__rigStudioInitPromise = (async () => {
      await assetsMod.ensureManifestsTolerant();
      const host = document.getElementById("stageHost");
      const stage = new stageMod.RaceStage({
        visualQuality: "modern",
        subdivMode: "auto",
        mirrorProjection: true,
      });
      stage.mount(host, {
        width: 900,
        height: 900,
        pixelRatio: 1,
        antialias: true,
      });
      stage.setPaddockEnvironment({
        active: true,
        backgroundHex: null,
        clearColor: 0x000000,
        useStudioPmrem: true,
      });
      if (stage.shadow) stage.shadow.visible = false;

      const shCanvas = document.createElement("canvas");
      shCanvas.width = 256;
      shCanvas.height = 256;
      const shCtx = shCanvas.getContext("2d");
      const grad = shCtx.createRadialGradient(128, 128, 8, 128, 128, 120);
      grad.addColorStop(0, "rgba(5, 9, 20, 0.34)");
      grad.addColorStop(0.52, "rgba(5, 9, 20, 0.16)");
      grad.addColorStop(1, "rgba(5, 9, 20, 0)");
      shCtx.fillStyle = grad;
      shCtx.fillRect(0, 0, 256, 256);
      const shTex = new THREE.CanvasTexture(shCanvas);
      const contactShadow = new THREE.Mesh(
        new THREE.PlaneGeometry(2.6, 3.3),
        new THREE.MeshBasicMaterial({
          map: shTex,
          transparent: true,
          opacity: 0.9,
          depthWrite: false,
        })
      );
      contactShadow.rotation.x = -Math.PI / 2;
      contactShadow.position.set(0, 0.006, 0);
      contactShadow.renderOrder = -1;
      stage.scene.add(contactShadow);

      window.__rigStudio = {
        THREE,
        assetsMod,
        stageMod,
        stage,
        contactShadow,
      };
      return true;
    })();
  </script>
</body>
</html>`;

/**
 * Collect all unique `{ kartId, driverId, officialColorId }` specs from a list of racers
 * (or tournament chapters) and ensure their transparent 3D Character+Kart PNGs exist in
 * `arena/video/public/renders/rigs/`.
 */
export async function ensureKartDriverRenders(
  rigSpecs = [],
  { outDir = DEFAULT_RENDERS_DIR, force = false } = {}
) {
  fs.mkdirSync(outDir, { recursive: true });

  const uniqueByKey = new Map();
  for (const raw of rigSpecs) {
    if (!raw) continue;
    const spec = {
      kartId: String(raw.kartId || "demo_kart").trim() || "demo_kart",
      driverId: String(raw.driverId || "dao").trim() || "dao",
      officialColorId:
        Number.isInteger(Number(raw.officialColorId)) && Number(raw.officialColorId) > 0
          ? Math.trunc(Number(raw.officialColorId))
          : 1,
    };
    const key = buildRigRenderKey(spec);
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, {
        ...spec,
        key,
        absPath: path.join(outDir, `${key}.png`),
        relPath: `renders/rigs/${key}.png`,
      });
    }
  }

  const allItems = Array.from(uniqueByKey.values());
  const pending = force
    ? allItems
    : allItems.filter((item) => !isValidCachedRender(item.absPath));

  if (pending.length === 0) {
    return allItems.map((item) => ({
      key: item.key,
      relPath: item.relPath,
      absPath: item.absPath,
      cached: true,
    }));
  }

  console.log(
    `[RIG STUDIO] Rendering ${pending.length} 3D seated-character + kart portrait(s) via WebClient RaceStage...`
  );

  const webPort = await getFreePort();
  const webProc = startWebClientServer(webPort);
  const baseUrl = `http://127.0.0.1:${webPort}`;
  let browser = null;
  let cdp = null;

  try {
    await waitForHttp(`${baseUrl}/`);
    browser = await launchHeadlessWebGlBrowser();
    cdp = await connectCDP(browser.target.webSocketDebuggerUrl);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "*__rig_studio__.html*" }],
    });

    cdp.onEvent((method, params) => {
      if (method === "Fetch.requestPaused") {
        cdp
          .send("Fetch.fulfillRequest", {
            requestId: params.requestId,
            responseCode: 200,
            responseHeaders: [
              { name: "Content-Type", value: "text/html; charset=utf-8" },
              { name: "Cache-Control", value: "no-store" },
            ],
            body: Buffer.from(STUDIO_HTML, "utf8").toString("base64"),
          })
          .catch(() => {});
      }
    });

    await cdp.send("Page.navigate", { url: `${baseUrl}/__rig_studio__.html` });

    const evaluate = async (expression, timeoutMs = 180000) => {
      const r = await cdp.send(
        "Runtime.evaluate",
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
        },
        timeoutMs
      );
      if (r.exceptionDetails) {
        throw new Error(
          r.exceptionDetails.exception?.description ||
            r.exceptionDetails.text ||
            "Rig studio eval error"
        );
      }
      return r.result?.value;
    };

    // Wait for __rig_studio__.html module script & importmap to finish initializing RaceStage
    const readyDeadline = Date.now() + 30000;
    let bootReady = false;
    while (Date.now() < readyDeadline) {
      const hasPromise = await evaluate(`typeof window.__rigStudioInitPromise !== "undefined"`);
      if (hasPromise) {
        await evaluate(`window.__rigStudioInitPromise`);
        bootReady = true;
        break;
      }
      await sleep(80);
    }
    if (!bootReady) {
      throw new Error("Timed out waiting for __rigStudioInitPromise in headless browser");
    }

    for (const item of pending) {
      const rendered = await evaluate(`(async () => {
        const { THREE, assetsMod, stageMod, stage, contactShadow } = window.__rigStudio;
        const spec = ${JSON.stringify({
          kartId: item.kartId,
          driverId: item.driverId,
          officialColorId: item.officialColorId,
          outW: RIG_RENDER_WIDTH,
          outH: RIG_RENDER_HEIGHT,
        })};

        const kartsTable = assetsMod.getAssets().karts || {};
        const lowerMap = new Map(Object.keys(kartsTable).map((k) => [k.toLowerCase(), k]));
        const resolvedKartId =
          lowerMap.get(spec.kartId.toLowerCase()) ||
          (kartsTable[spec.kartId] ? spec.kartId : Object.keys(kartsTable)[0] || "demo_kart");

        const bundle = await stage.buildPlayerRigBundle({
          kartId: resolvedKartId,
          driverId: spec.driverId,
          officialColorId: spec.officialColorId,
          awaitEffects: false,
          loadSharedStageTextures: false,
          attachToScene: true,
          visible: true,
        });

        try {
          const kartRoot = bundle.kartRoot || bundle.kart;
          const kartModel = bundle.kartModel || kartRoot?.userData?.model || null;
          kartRoot.position.set(0, 0, 0);
          kartRoot.rotation.set(0, 0, 0);
          kartRoot.scale.set(1, 1, 1);

          // Step seated driving pose + subtle showroom front-wheel turn
          const poseSnap = {
            speed: 0,
            steerAngle: -0.055,
            grounded: true,
            released: false,
            actionState: 0,
            boostActive: false,
          };
          if (kartModel) {
            stageMod.updateKartVisual(kartModel, poseSnap, 16, false);
          }
          stageMod.updateDriver(
            kartRoot,
            16,
            poseSnap,
            bundle.driverAssets?.faceTextures || null
          );
          kartRoot.updateMatrixWorld(true);

          // Measure exact bare kart + seated character 3D bounds (excluding booster FX)
          const bareKartBox = new THREE.Box3();
          const fullRigBox = new THREE.Box3();
          const tmpBox = new THREE.Box3();
          const invRoot = kartRoot.matrixWorld.clone().invert();
          const relMat = new THREE.Matrix4();
          const flameNode = kartModel?.userData?.flame || null;

          const visit = (obj, targetBox) => {
            if (!obj || obj === flameNode || obj.visible === false) return;
            const ud = obj.userData;
            if (ud && (ud.isBoosterFx || ud.isBoosterPortMount || ud.isBoosterBatch)) return;
            if (obj.isMesh && obj.geometry) {
              if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
              if (obj.geometry.boundingBox) {
                obj.updateMatrixWorld(true);
                relMat.multiplyMatrices(invRoot, obj.matrixWorld);
                tmpBox.copy(obj.geometry.boundingBox).applyMatrix4(relMat);
                targetBox.union(tmpBox);
              }
            }
            for (const ch of obj.children || []) visit(ch, targetBox);
          };
          if (kartModel) visit(kartModel, bareKartBox);
          visit(kartRoot, fullRigBox);

          const groundOffsetY = bareKartBox.isEmpty() ? 0 : Math.max(0, -bareKartBox.min.y);
          kartRoot.position.set(0, groundOffsetY, 0);
          kartRoot.updateMatrixWorld(true);

          const worldBox = fullRigBox.clone();
          worldBox.min.y += groundOffsetY;
          worldBox.max.y += groundOffsetY;
          const center = worldBox.getCenter(new THREE.Vector3());
          const size = worldBox.getSize(new THREE.Vector3());
          const sphere = worldBox.getBoundingSphere(new THREE.Sphere());

          contactShadow.position.set(center.x, 0.005, center.z);
          contactShadow.scale.set(
            Math.max(1.2, size.x * 1.18) / 2.6,
            Math.max(1.6, size.z * 1.18) / 3.3,
            1
          );
          contactShadow.visible = true;

          // Classic 3/4 front-quarter studio portrait angle (shows kart body/wheels + seated character face)
          const cam = stage.camera;
          const W = 900;
          const H = 900;
          const fovDeg = 29;
          const yaw = 0.56;
          const pitch = 0.22;
          const aspect = W / H;
          const halfV = ((fovDeg * Math.PI) / 180) * 0.5;
          const minHalfFov = Math.min(halfV, Math.atan(Math.tan(halfV) * aspect));
          const radius = Math.max(0.9, sphere.radius || 1.35);
          const dist = Math.max(2.4, radius / (Math.sin(minHalfFov) * 0.76));

          cam.fov = fovDeg;
          cam.aspect = aspect;
          cam.near = 0.1;
          cam.far = 200;
          const cp = Math.cos(pitch);
          cam.position.set(
            center.x + dist * Math.sin(yaw) * cp,
            center.y + dist * Math.sin(pitch),
            center.z + dist * Math.cos(yaw) * cp
          );
          cam.up.set(0, 1, 0);
          cam.lookAt(center.x, center.y, center.z);
          cam.updateMatrixWorld(true);
          stageMod.applyMirroredProjection(cam);

          stage.scene.background = null;
          stage.renderer.setRenderTarget(null);
          stage.renderer.setViewport(0, 0, W, H);
          stage.renderer.setScissorTest(false);
          stage.renderer.setClearColor(0x000000, 0);
          stage.renderer.clear(true, true, true);
          stage.renderer.render(stage.scene, cam);

          // Extract exact non-transparent pixel bbox & normalize onto tight 600x600 output PNG
          const rawCanvas = document.createElement("canvas");
          rawCanvas.width = W;
          rawCanvas.height = H;
          const rawCtx = rawCanvas.getContext("2d");
          rawCtx.drawImage(stage.renderer.domElement, 0, 0, W, H);
          const img = rawCtx.getImageData(0, 0, W, H).data;

          let minX = W, minY = H, maxX = -1, maxY = -1;
          let solidPixels = 0;
          // Use alpha >= 28 for framing bbox so ultra-faint shadow fringe never shrinks the subject
          for (let y = 0; y < H; y += 1) {
            for (let x = 0; x < W; x += 1) {
              const a = img[(y * W + x) * 4 + 3];
              if (a >= 28) {
                solidPixels += 1;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
                if (y < minY) minY = y;
                if (y > maxY) maxY = y;
              }
            }
          }

          if (maxX <= minX || maxY <= minY || solidPixels < 1500) {
            throw new Error("Rendered rig had insufficient opaque pixels: " + solidPixels);
          }
          if (img[3] !== 0 || img[(W - 1) * 4 + 3] !== 0) {
            throw new Error("Expected transparent corners (alpha=0), got " + img[3]);
          }

          // Keep tight 4px anti-aliasing bleed margin around solid subject bbox (eliminates horizontal void)
          const cropX0 = Math.max(0, minX - 4);
          const cropY0 = Math.max(0, minY - 4);
          const cropX1 = Math.min(W - 1, maxX + 4);
          const cropY1 = Math.min(H - 1, maxY + 4);
          const cropW = cropX1 - cropX0 + 1;
          const cropH = cropY1 - cropY0 + 1;

          const outCanvas = document.createElement("canvas");
          outCanvas.width = spec.outW;
          outCanvas.height = spec.outH;
          const outCtx = outCanvas.getContext("2d");
          outCtx.imageSmoothingEnabled = true;
          outCtx.imageSmoothingQuality = "high";

          const padX = Math.round(spec.outW * 0.015);
          const padTop = Math.round(spec.outH * 0.015);
          const padBottom = Math.round(spec.outH * 0.02);
          const availW = spec.outW - padX * 2;
          const availH = spec.outH - padTop - padBottom;
          const scale = Math.min(availW / cropW, availH / cropH);
          const drawW = Math.round(cropW * scale);
          const drawH = Math.round(cropH * scale);
          const dstX = Math.round((spec.outW - drawW) * 0.5);
          const dstY = Math.round(spec.outH - padBottom - drawH);

          outCtx.drawImage(
            rawCanvas,
            cropX0,
            cropY0,
            cropW,
            cropH,
            dstX,
            dstY,
            drawW,
            drawH
          );

          return {
            dataUrl: outCanvas.toDataURL("image/png"),
            solidPixels,
            cropW,
            cropH,
            drawW,
            drawH,
            hasDriver: Boolean(kartRoot.userData?.driver),
            resolvedKartId: bundle.kartId || resolvedKartId,
            resolvedDriverId: bundle.driverId || spec.driverId,
          };
        } finally {
          stage.disposePlayerRigBundle(bundle);
        }
      })()`);

      const b64 = String(rendered.dataUrl || "").replace(
        /^data:image\/png;base64,/,
        ""
      );
      const pngBuf = Buffer.from(b64, "base64");
      if (pngBuf.length < 8000) {
        throw new Error(
          `Rendered PNG too small for ${item.key} (${pngBuf.length} bytes)`
        );
      }
      fs.writeFileSync(item.absPath, pngBuf);
      console.log(
        `  [RIG] ${item.key}.png (${(pngBuf.length / 1024).toFixed(1)} KB, ${rendered.drawW}x${rendered.drawH}px, hasDriver=${rendered.hasDriver})`
      );
    }
  } finally {
    if (cdp) cdp.close();
    if (browser) browser.cleanup();
    try {
      webProc.kill("SIGTERM");
    } catch {}
  }

  return allItems.map((item) => ({
    key: item.key,
    relPath: item.relPath,
    absPath: item.absPath,
    cached: false,
  }));
}

function pushRigCandidate(out, item) {
  if (!item || typeof item !== "object") return;
  if (item.kartId || item.driverId || item.rigImageSrc) {
    out.push(item);
  }
}

/**
 * Collect every 3D rig specification referenced by single-match opener / poster props
 * (`racers` + optional `tournamentGroups[].members`).
 */
export function collectRigSpecsFromOpenerProps(openerProps) {
  const out = [];
  if (!openerProps || typeof openerProps !== "object") return out;
  if (openerProps.racer && typeof openerProps.racer === "object") {
    pushRigCandidate(out, openerProps.racer);
  }
  if (Array.isArray(openerProps.racers)) {
    for (const r of openerProps.racers) pushRigCandidate(out, r);
  }
  if (Array.isArray(openerProps.tournamentGroups)) {
    for (const grp of openerProps.tournamentGroups) {
      if (Array.isArray(grp?.members)) {
        for (const m of grp.members) pushRigCandidate(out, m);
      }
    }
  }
  return out;
}

/**
 * Collect every 3D rig specification referenced anywhere in a tournament plan
 * (`posterProps` + every chapter's `racers`, `standings`, `topSeeds`, `groups[].members`, `finalistSlots`).
 */
export function collectRigSpecsFromTournamentPlan(plan) {
  const out = [];
  if (!plan || typeof plan !== "object") return out;
  out.push(...collectRigSpecsFromOpenerProps(plan.posterProps));
  if (Array.isArray(plan.chapters)) {
    for (const ch of plan.chapters) {
      const p = ch?.props;
      if (!p || typeof p !== "object") continue;
      if (Array.isArray(p.racers)) {
        for (const r of p.racers) pushRigCandidate(out, r);
      }
      if (Array.isArray(p.standings)) {
        for (const s of p.standings) pushRigCandidate(out, s);
      }
      if (Array.isArray(p.topSeeds)) {
        for (const s of p.topSeeds) pushRigCandidate(out, s);
      }
      if (Array.isArray(p.groups)) {
        for (const grp of p.groups) {
          if (Array.isArray(grp?.members)) {
            for (const m of grp.members) pushRigCandidate(out, m);
          }
        }
      }
      if (Array.isArray(p.finalistSlots)) {
        for (const slot of p.finalistSlots) {
          if (slot?.locked) pushRigCandidate(out, slot);
        }
      }
    }
  }
  return out;
}

/**
 * Pre-bundle fail-closed verification gate: asserts every item's `rigImageSrc`
 * resolves to a valid `600x600` PNG (`>= 8000` bytes) inside `arena/video/public/`.
 */
export function assertRigRenderAssetsReady(
  rigItems = [],
  { publicDir = path.join(VIDEO_ROOT, "public"), requireNonEmpty = true } = {}
) {
  const items = Array.isArray(rigItems) ? rigItems.filter(Boolean) : [];
  if (requireNonEmpty && items.length === 0) {
    throw new Error("assertRigRenderAssetsReady: expected at least 1 3D rig item, got 0");
  }
  const verified = new Set();
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const rel = String(item.rigImageSrc || "").trim().replace(/^\/+/, "");
    if (!rel) {
      const fallbackRel = rigRenderRelPath({
        kartId: item.kartId || "demo_kart",
        driverId: item.driverId || "dao",
        officialColorId: item.officialColorId || 1,
      });
      throw new Error(
        `assertRigRenderAssetsReady: item[${idx}] (${item.name || item.kartId || "unknown"}) is missing rigImageSrc (expected e.g. ${fallbackRel})`
      );
    }
    if (verified.has(rel)) continue;
    const absPath = path.join(publicDir, rel);
    if (!fs.existsSync(absPath)) {
      throw new Error(`assertRigRenderAssetsReady: missing 3D rig PNG on disk: ${absPath}`);
    }
    if (!isValidCachedRender(absPath)) {
      const dims = readPngDimensions(absPath);
      const sz = fs.statSync(absPath).size;
      throw new Error(
        `assertRigRenderAssetsReady: invalid 3D rig PNG ${absPath} (size=${sz}B, dims=${dims ? `${dims.width}x${dims.height}` : "invalid"}, expected ${RIG_RENDER_WIDTH}x${RIG_RENDER_HEIGHT} >= 8000B)`
      );
    }
    verified.add(rel);
  }
  return Array.from(verified);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const includeTournament32 = args.includes("--all-presets");

  const preset8 = JSON.parse(
    fs.readFileSync(path.join(VIDEO_ROOT, "presets", "p5-battle-8car.zh.json"), "utf8")
  );
  const specs = [
    ...enrichRacersWithArenaAppearances(preset8.racers, {
      locale: "zh",
      trackId: preset8.track?.id || "village_R01",
      replayId: preset8.replayId || "",
    }),
  ];

  if (includeTournament32) {
    import("./p5-tournament-data.mjs").then(({ buildP5TournamentPlan }) => {
      const preset32 = JSON.parse(
        fs.readFileSync(
          path.join(VIDEO_ROOT, "presets", "p5-tournament-32car.zh.json"),
          "utf8"
        )
      );
      const plan = buildP5TournamentPlan(preset32, { style: "arena" });
      specs.push(...collectRigSpecsFromTournamentPlan(plan));
      return ensureKartDriverRenders(specs, { force });
    }).then((res) => {
      console.log(`[RIG STUDIO DONE] ${res.length} portrait(s) ready.`);
    }).catch((err) => {
      console.error("[RIG STUDIO ERROR]", err);
      process.exit(1);
    });
  } else {
    ensureKartDriverRenders(specs, { force })
      .then((res) => {
        console.log(`[RIG STUDIO DONE] ${res.length} portrait(s) ready.`);
      })
      .catch((err) => {
        console.error("[RIG STUDIO ERROR]", err);
        process.exit(1);
      });
  }
}
