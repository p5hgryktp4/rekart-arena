#!/usr/bin/env node
/*
 * ReKart Arena — Phase 3 Legacy KV -> R2 Migration & KV Legacy Key Cleanup Operator CLI
 *
 * Usage:
 *   # 1. Dry-run audit of all legacy KV keys by category (zero mutations)
 *   node arena/api/scripts/kv-cleanup-cli.mjs --endpoint <api-url> --admin-token <token>
 *
 *   # 2. Migrate any remaining legacy KV binary packages / ciphertexts / replay blobs to R2
 *   node arena/api/scripts/kv-cleanup-cli.mjs --endpoint <api-url> --admin-token <token> --migrate-r2
 *
 *   # 3. Purge legacy KV keys after cutting over `D1_MODE="d1_only"` (loops batches until 0 remain)
 *   node arena/api/scripts/kv-cleanup-cli.mjs --endpoint <api-url> --admin-token <token> \
 *     --apply --confirm PURGE_LEGACY_KV
 */

import { pathToFileURL } from "node:url";
import {
  KV_CLEANUP_CONFIRM_PHRASE,
  LEGACY_KV_CATEGORIES,
} from "../src/storage/kv-cleanup.mjs";

const DEFAULT_API_URL = ["https:", "", "api.arena.rekart.racing"].join("/");

export function parseKvCleanupCliArgs(argv = []) {
  const opts = {
    endpoint: "",
    adminToken: "",
    migrateR2: false,
    apply: false,
    confirm: "",
    force: false,
    categories: [...LEGACY_KV_CATEGORIES],
    batchSize: 200,
    maxBatches: 50,
    deleteKvSourceOnMigrate: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--endpoint" && argv[i + 1]) {
      opts.endpoint = String(argv[++i]).trim();
    } else if ((arg === "--admin-token" || arg === "--token") && argv[i + 1]) {
      opts.adminToken = String(argv[++i]).trim();
    } else if (arg === "--migrate-r2") {
      opts.migrateR2 = true;
    } else if (arg === "--delete-kv-source") {
      opts.deleteKvSourceOnMigrate = true;
    } else if (arg === "--apply") {
      opts.apply = true;
    } else if (arg === "--dry-run" || arg === "--audit") {
      opts.apply = false;
    } else if (arg === "--confirm" && argv[i + 1]) {
      opts.confirm = String(argv[++i]).trim();
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--categories" && argv[i + 1]) {
      opts.categories = String(argv[++i])
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    } else if (arg === "--batch-size" && argv[i + 1]) {
      opts.batchSize = Math.max(1, Math.min(1000, Math.trunc(Number(argv[++i]) || 200)));
    } else if (arg === "--max-batches" && argv[i + 1]) {
      opts.maxBatches = Math.max(1, Math.min(500, Math.trunc(Number(argv[++i]) || 50)));
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return opts;
}

function formatUsage() {
  return [
    "Usage: node arena/api/scripts/kv-cleanup-cli.mjs [options]",
    "",
    "Options:",
    "  --endpoint <url>            Gateway base URL (default: $ARENA_API_URL)",
    "  --admin-token <token>       Admin/Judge Bearer secret (default: $API_ADMIN_TOKEN / $ARENA_ADMIN_TOKEN)",
    "  --migrate-r2                Migrate legacy KV submission/replay blobs to R2 before KV audit/cleanup",
    "  --delete-kv-source          Delete source KV blob chunks immediately after R2 SHA-256 verification",
    "  --dry-run, --audit          Audit legacy KV keys without deleting anything (default)",
    `  --apply                     Execute destructive KV deletion (requires --confirm ${KV_CLEANUP_CONFIRM_PHRASE})`,
    `  --confirm <phrase>          Required safety phrase (${KV_CLEANUP_CONFIRM_PHRASE}) when --apply is set`,
    "  --categories <a,b,c>        Comma-separated categories: ephemeral,relational,binary_blobs,attestation",
    "  --batch-size <n>            Max keys/blobs processed per HTTP batch (default: 200)",
    "  --force                     Allow --apply even when gateway D1_MODE != d1_only",
    "  --json                      Output machine-readable JSON summary",
  ].join("\n");
}

export async function runKvCleanupCli(
  argv = [],
  {
    fetchImpl = fetch,
    env = process.env,
    stdout = (line) => console.log(line),
    stderr = (line) => console.error(line),
  } = {}
) {
  let opts;
  try {
    opts = parseKvCleanupCliArgs(argv);
  } catch (err) {
    stderr(`[kv-cleanup] ${err.message}`);
    return { exitCode: 2, result: null };
  }

  if (opts.help) {
    stdout(formatUsage());
    return { exitCode: 0, result: null };
  }

  const endpoint = (opts.endpoint || env.ARENA_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
  const token = String(
    opts.adminToken || env.API_ADMIN_TOKEN || env.ARENA_ADMIN_TOKEN || env.JUDGE_RUNNER_SECRET || ""
  ).trim();

  if (!token) {
    stderr("[kv-cleanup] Missing admin token: pass --admin-token <token> or set API_ADMIN_TOKEN");
    return { exitCode: 2, result: null };
  }

  if (opts.apply && opts.confirm !== KV_CLEANUP_CONFIRM_PHRASE) {
    stderr(
      `[kv-cleanup] Refusing destructive --apply without --confirm ${KV_CLEANUP_CONFIRM_PHRASE}`
    );
    return { exitCode: 2, result: null };
  }

  const postJson = async (pathname, payload) => {
    const res = await fetchImpl(`${endpoint}${pathname}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
    const doc = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok && Boolean(doc && doc.ok), doc };
  };

  const migrationBatches = [];
  if (opts.migrateR2) {
    for (let b = 0; b < opts.maxBatches; b += 1) {
      const migRes = await postJson("/v1/admin/r2/migrate-kv-blobs", {
        limit: Math.min(100, opts.batchSize),
        dryRun: !opts.apply && !opts.deleteKvSourceOnMigrate ? false : false,
        deleteKvSource: opts.deleteKvSourceOnMigrate,
        includeReplays: true,
      });
      if (!migRes.ok) {
        stderr(
          `[kv-cleanup] R2 migration failed (HTTP ${migRes.status}): ${
            (migRes.doc && migRes.doc.error) || JSON.stringify(migRes.doc)
          }`
        );
        return { exitCode: 1, result: { migrationBatches, error: migRes.doc } };
      }
      migrationBatches.push(migRes.doc);
      if (!migRes.doc.hasMore || (migRes.doc.migratedCount === 0 && migRes.doc.migratedReplayAssetCount === 0)) {
        break;
      }
    }
  }

  const cleanupBatches = [];
  let totalDeleted = 0;
  let lastCleanupDoc = null;

  for (let b = 0; b < (opts.apply ? opts.maxBatches : 1); b += 1) {
    const cleanRes = await postJson("/v1/admin/kv/cleanup", {
      categories: opts.categories,
      dryRun: !opts.apply,
      confirm: opts.confirm,
      force: opts.force,
      limit: opts.batchSize,
    });
    if (!cleanRes.ok) {
      stderr(
        `[kv-cleanup] Cleanup failed (HTTP ${cleanRes.status}): ${
          (cleanRes.doc && cleanRes.doc.error) || JSON.stringify(cleanRes.doc)
        }`
      );
      return { exitCode: 1, result: { migrationBatches, cleanupBatches, error: cleanRes.doc } };
    }
    cleanupBatches.push(cleanRes.doc);
    lastCleanupDoc = cleanRes.doc;
    totalDeleted += Number(cleanRes.doc.deletedCount) || 0;
    if (!opts.apply || !cleanRes.doc.hasMore || Number(cleanRes.doc.deletedCount) === 0) {
      break;
    }
  }

  const summary = {
    ok: true,
    endpoint,
    mode: opts.apply ? "apply" : "dry_run",
    migratedSubmissionBlobs: migrationBatches.reduce((acc, d) => acc + (Number(d.migratedCount) || 0), 0),
    migratedReplayAssets: migrationBatches.reduce((acc, d) => acc + (Number(d.migratedReplayAssetCount) || 0), 0),
    totalDeletedKvKeys: totalDeleted,
    audit: lastCleanupDoc,
  };

  if (opts.json) {
    stdout(JSON.stringify(summary, null, 2));
  } else {
    if (migrationBatches.length > 0) {
      stdout(
        `[kv-cleanup] R2 migration complete: submissionBlobs=${summary.migratedSubmissionBlobs}, replayAssets=${summary.migratedReplayAssets}`
      );
    }
    if (lastCleanupDoc) {
      stdout(
        `[kv-cleanup] mode=${summary.mode} d1Mode=${lastCleanupDoc.d1Mode} scanned=${lastCleanupDoc.totalScannedKeys} eligible=${lastCleanupDoc.eligibleCount} deleted=${totalDeleted} protected=${lastCleanupDoc.protectedCount} remaining=${lastCleanupDoc.remainingEligibleCount}`
      );
      stdout(
        `[kv-cleanup] categories: ${JSON.stringify(lastCleanupDoc.byCategory)}`
      );
    }
  }

  return { exitCode: 0, result: summary };
}

const isDirectEntry =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  const { exitCode } = await runKvCleanupCli(process.argv.slice(2));
  process.exit(exitCode);
}
