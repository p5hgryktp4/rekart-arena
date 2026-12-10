/*
 * ReKart Arena — Shared Local Workspace Config & Path Resolver (`.rekart-arena.local.json`)
 *
 * Single source of truth for local BYOA pack, unpacked art, runs/replays folders,
 * and default training parameters shared across `dashboard`, `train`, `replay`,
 * `init`, and `convert`.
 *
 * Strict resolution precedence:
 *   1. CLI flags        (`cli`)   --pack, --art-dir, --runs-dir, --replays-dir, etc.
 *   2. Environment vars (`env`)   REKART_ARENA_PACK_DIR, REKART_ARENA_ART_DIR
 *   3. Local config     (`config`) ./.rekart-arena.local.json (repo root / cwd, gitignored)
 *   4. Auto-detect      (`auto`)  ./.rekart-arena-cache, <packDir>/.local-art-source.json,
 *                                 ./.rekart-arena-runs, ./.rekart-arena-replays, built-in defaults
 *
 * Zero external npm dependencies; Node.js built-ins only.
 */

import fs from "node:fs";
import path from "node:path";

export const LOCAL_CONFIG_FILENAME = ".rekart-arena.local.json";
export const ART_HINT_FILENAME = ".local-art-source.json";
export const ENV_PACK_DIR = "REKART_ARENA_PACK_DIR";
export const ENV_ART_DIR = "REKART_ARENA_ART_DIR";

export const DEFAULT_RUNS_DIR_NAME = ".rekart-arena-runs";
export const DEFAULT_REPLAYS_DIR_NAME = ".rekart-arena-replays";
export const DEFAULT_CACHE_DIR_NAME = ".rekart-arena-cache";

export const DEFAULT_TRAINING_DEFAULTS = Object.freeze({
  team: "starter-team",
  trackId: "",
  kartId: "demo_kart",
  sampler: "minimal_state",
  envs: 4,
  steps: 4096,
});

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function trimNonEmpty(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function resolveMaybePath(raw, baseDir) {
  const s = trimNonEmpty(raw);
  if (!s) return null;
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(baseDir, s);
}

/**
 * Compute default local config file path for a working directory.
 */
export function getLocalConfigPath(cwd = process.cwd()) {
  return path.resolve(cwd, LOCAL_CONFIG_FILENAME);
}

/**
 * Normalize the optional `defaults` object inside `.rekart-arena.local.json`.
 */
export function normalizeTrainingDefaults(raw = null) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const team = trimNonEmpty(src.team) || DEFAULT_TRAINING_DEFAULTS.team;
  const trackId = trimNonEmpty(src.trackId);
  const kartId = trimNonEmpty(src.kartId) || DEFAULT_TRAINING_DEFAULTS.kartId;
  const sampler = trimNonEmpty(src.sampler) || DEFAULT_TRAINING_DEFAULTS.sampler;

  const rawEnvs = Number(src.envs);
  const envs = Number.isFinite(rawEnvs)
    ? Math.max(2, Math.min(32, Math.trunc(rawEnvs)))
    : DEFAULT_TRAINING_DEFAULTS.envs;

  const rawSteps = Number(src.steps);
  const steps = Number.isFinite(rawSteps)
    ? Math.max(64, Math.min(2_000_000, Math.trunc(rawSteps)))
    : DEFAULT_TRAINING_DEFAULTS.steps;

  return { team, trackId, kartId, sampler, envs, steps };
}

/**
 * Read `.rekart-arena.local.json` safely without throwing on missing/corrupt files.
 */
export function readLocalConfig({ cwd = process.cwd(), configPath = null } = {}) {
  const resolvedPath = configPath ? path.resolve(configPath) : getLocalConfigPath(cwd);
  const baseDir = path.dirname(resolvedPath);
  const st = safeStat(resolvedPath);
  if (!st || !st.isFile()) {
    return {
      exists: false,
      path: resolvedPath,
      config: null,
      error: null,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {
        exists: true,
        path: resolvedPath,
        config: null,
        error: `Local config must be a JSON object: ${resolvedPath}`,
      };
    }
    const rawDefaults = raw.defaults && typeof raw.defaults === "object" && !Array.isArray(raw.defaults)
      ? raw.defaults
      : null;
    return {
      exists: true,
      path: resolvedPath,
      config: {
        packDir: resolveMaybePath(raw.packDir, baseDir),
        artDir: resolveMaybePath(raw.artDir, baseDir),
        runsDir: resolveMaybePath(raw.runsDir, baseDir),
        replaysDir: resolveMaybePath(raw.replaysDir, baseDir),
        defaults: rawDefaults ? normalizeTrainingDefaults(rawDefaults) : null,
        rawDefaults: rawDefaults ? { ...rawDefaults } : null,
      },
      error: null,
    };
  } catch (err) {
    return {
      exists: true,
      path: resolvedPath,
      config: null,
      error: `Failed to parse ${resolvedPath}: ${err && err.message ? err.message : err}`,
    };
  }
}

/**
 * Persist `.rekart-arena.local.json` atomically.
 * When `merge` is true (default), preserves existing keys not present in `patch`.
 * Passing `null` or `""` for a path field explicitly clears it.
 */
export function writeLocalConfig(patch = {}, { cwd = process.cwd(), configPath = null, merge = true } = {}) {
  const resolvedPath = configPath ? path.resolve(configPath) : getLocalConfigPath(cwd);
  const baseDir = path.dirname(resolvedPath);
  const existing = merge ? readLocalConfig({ cwd, configPath: resolvedPath }).config : null;

  const out = {};

  const applyPathField = (key) => {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const val = patch[key];
      if (val === null || val === undefined || String(val).trim() === "") {
        out[key] = null;
      } else {
        out[key] = resolveMaybePath(String(val), baseDir);
      }
    } else if (existing && existing[key]) {
      out[key] = existing[key];
    } else {
      out[key] = null;
    }
  };

  applyPathField("packDir");
  applyPathField("artDir");
  applyPathField("runsDir");
  applyPathField("replaysDir");

  const mergedDefaults = {
    ...(existing && existing.defaults ? existing.defaults : DEFAULT_TRAINING_DEFAULTS),
    ...(patch.defaults && typeof patch.defaults === "object" && !Array.isArray(patch.defaults)
      ? patch.defaults
      : {}),
  };
  out.defaults = normalizeTrainingDefaults(mergedDefaults);

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  const tmpPath = `${resolvedPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(out, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, resolvedPath);

  return {
    path: resolvedPath,
    config: out,
  };
}

/**
 * Write `<packOutDir>/.local-art-source.json` pointing to a locally unpacked art directory.
 * Non-hashed hint file ignored by BYOA SHA-256 verification.
 */
export function writePackArtSourceHint(packOutDir, unpackedArtDir) {
  const resolvedPack = path.resolve(packOutDir);
  const resolvedArt = path.resolve(unpackedArtDir);
  const hintPath = path.join(resolvedPack, ART_HINT_FILENAME);
  fs.mkdirSync(resolvedPack, { recursive: true });
  const payload = {
    unpackedDir: resolvedArt,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(hintPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return { path: hintPath, payload };
}

/**
 * Read `<packDir>/.local-art-source.json` if present and valid.
 */
export function readPackArtSourceHint(packDir) {
  if (!packDir) return null;
  const resolvedPack = path.resolve(packDir);
  const hintPath = path.join(resolvedPack, ART_HINT_FILENAME);
  const st = safeStat(hintPath);
  if (!st || !st.isFile()) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(hintPath, "utf8"));
    if (doc && typeof doc.unpackedDir === "string" && doc.unpackedDir.trim()) {
      return {
        hintPath,
        unpackedDir: path.resolve(doc.unpackedDir.trim()),
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Inspect resolved `packDir` / `artDir` for missing directories or incomplete files.
 */
export function inspectLocalPathWarnings({ packDir, packSource, artDir, artSource }) {
  const warnings = [];

  if (packDir) {
    const st = safeStat(packDir);
    if (!st || !st.isDirectory()) {
      warnings.push(`packDir (${packSource}) does not exist: ${packDir}`);
    } else {
      const hasTracksJson = Boolean(safeStat(path.join(packDir, "tracks.json"))?.isFile());
      const hasKartsDir = Boolean(safeStat(path.join(packDir, "karts"))?.isDirectory());
      if (!hasTracksJson) {
        warnings.push(`packDir (${packSource}) is missing tracks.json: ${packDir}`);
      }
      if (!hasKartsDir) {
        warnings.push(`packDir (${packSource}) is missing karts/ directory: ${packDir}`);
      }
    }
  }

  if (artDir) {
    const st = safeStat(artDir);
    if (!st || !st.isDirectory()) {
      warnings.push(`artDir (${artSource}) does not exist: ${artDir}`);
    } else {
      const expectedSubs = ["track", "track_", "theme", "kart_", "kart"];
      const hasAnyArtSub = expectedSubs.some((sub) => Boolean(safeStat(path.join(artDir, sub))?.isDirectory()));
      if (!hasAnyArtSub) {
        warnings.push(
          `artDir (${artSource}) does not contain track/, theme/, or kart_/ subdirectories: ${artDir}`
        );
      }
    }
  }

  return warnings;
}

/**
 * Resolve all effective local paths, training defaults, attribution sources, and warnings
 * using strict precedence:
 *   CLI > Environment (`REKART_ARENA_PACK_DIR` / `REKART_ARENA_ART_DIR`) > `.rekart-arena.local.json` > Auto-detect
 */
export function resolveLocalEnvironment({
  cli = {},
  env = process.env,
  cwd = process.cwd(),
  configPath = null,
} = {}) {
  const resolvedCwd = path.resolve(cwd);
  const loaded = readLocalConfig({ cwd: resolvedCwd, configPath });
  const cfg = loaded.config;
  const warnings = [];
  if (loaded.error) {
    warnings.push(loaded.error);
  }

  // 1. packDir: cli > env > config > auto (./.rekart-arena-cache/tracks.json)
  let packDir = null;
  let packSource = "none";
  const cliPack = resolveMaybePath(cli.packDir ?? cli.pack, resolvedCwd);
  const envPack = resolveMaybePath(env ? env[ENV_PACK_DIR] : null, resolvedCwd);
  if (cliPack) {
    packDir = cliPack;
    packSource = "cli";
  } else if (envPack) {
    packDir = envPack;
    packSource = "env";
  } else if (cfg && cfg.packDir) {
    packDir = cfg.packDir;
    packSource = "config";
  } else {
    const autoCache = path.join(resolvedCwd, DEFAULT_CACHE_DIR_NAME);
    if (safeStat(path.join(autoCache, "tracks.json"))?.isFile()) {
      packDir = autoCache;
      packSource = "auto";
    }
  }

  // 2. artDir: cli > env > config > auto (<packDir>/.local-art-source.json)
  let artDir = null;
  let artSource = "none";
  const cliArt = resolveMaybePath(cli.artDir, resolvedCwd);
  const envArt = resolveMaybePath(env ? env[ENV_ART_DIR] : null, resolvedCwd);
  if (cliArt) {
    artDir = cliArt;
    artSource = "cli";
  } else if (envArt) {
    artDir = envArt;
    artSource = "env";
  } else if (cfg && cfg.artDir) {
    artDir = cfg.artDir;
    artSource = "config";
  } else if (packDir) {
    const hint = readPackArtSourceHint(packDir);
    if (hint && hint.unpackedDir) {
      artDir = hint.unpackedDir;
      artSource = "auto";
    }
  }

  // 3. runsDir: cli > config > auto (./.rekart-arena-runs)
  let runsDir;
  let runsSource;
  const cliRuns = resolveMaybePath(cli.runsDir, resolvedCwd);
  if (cliRuns) {
    runsDir = cliRuns;
    runsSource = "cli";
  } else if (cfg && cfg.runsDir) {
    runsDir = cfg.runsDir;
    runsSource = "config";
  } else {
    runsDir = path.join(resolvedCwd, DEFAULT_RUNS_DIR_NAME);
    runsSource = "auto";
  }

  // 4. replaysDir: cli > config > auto (./.rekart-arena-replays)
  let replaysDir;
  let replaysSource;
  const cliReplays = resolveMaybePath(cli.replaysDir, resolvedCwd);
  if (cliReplays) {
    replaysDir = cliReplays;
    replaysSource = "cli";
  } else if (cfg && cfg.replaysDir) {
    replaysDir = cfg.replaysDir;
    replaysSource = "config";
  } else {
    replaysDir = path.join(resolvedCwd, DEFAULT_REPLAYS_DIR_NAME);
    replaysSource = "auto";
  }

  // 5. Training defaults: config.defaults merged over DEFAULT_TRAINING_DEFAULTS
  const hasConfigDefaults = Boolean(cfg && cfg.defaults);
  const defaults = normalizeTrainingDefaults(cfg ? cfg.defaults : null);

  warnings.push(
    ...inspectLocalPathWarnings({
      packDir,
      packSource,
      artDir,
      artSource,
    })
  );

  return {
    configPath: loaded.path,
    configExists: loaded.exists,
    packDir,
    artDir,
    runsDir,
    replaysDir,
    defaults,
    sources: {
      packDir: packSource,
      artDir: artSource,
      runsDir: runsSource,
      replaysDir: replaysSource,
      defaults: hasConfigDefaults ? "config" : "auto",
    },
    warnings,
  };
}

/**
 * Format effective resolved paths & their sources for startup CLI logging.
 */
export function formatResolvedPathsLog(resolved) {
  const s = (resolved && resolved.sources) || {};
  const parts = [
    `packDir=${resolved.packDir || "(built-in demo)"} (${s.packDir || "none"})`,
    `artDir=${resolved.artDir || "(procedural)"} (${s.artDir || "none"})`,
    `runsDir=${resolved.runsDir} (${s.runsDir || "auto"})`,
    `replaysDir=${resolved.replaysDir} (${s.replaysDir || "auto"})`,
  ];
  return parts.join("  ");
}
