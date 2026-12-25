/*
 * Zero-dependency Cloudflare D1 adapter backed by Node.js 22+ built-in `node:sqlite`.
 *
 * Strictly used by Node.js tests (`test-api.mjs`, `test-d1-phase1.mjs`) and local
 * CLI maintenance scripts — NEVER imported by `worker.mjs` so Cloudflare `workerd`
 * bundles remain 100% free of `node:*` imports.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATION_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "migrations",
  "0001_arena_core.sql"
);

export const DEFAULT_MIGRATION_PATHS = Object.freeze([
  DEFAULT_MIGRATION_PATH,
  path.resolve(__dirname, "..", "..", "migrations", "0002_replays_hls.sql"),
]);

function toPlainRow(row) {
  if (!row || typeof row !== "object") return null;
  const out = {};
  for (const k of Object.keys(row)) {
    out[k] = row[k];
  }
  return out;
}

function validateAndNormalizeBindParams(params) {
  return params.map((val, idx) => {
    if (val === undefined) {
      throw new TypeError(
        `D1_TYPE_ERROR: Type 'undefined' not supported for value at bind index ${idx + 1} (use null instead)`
      );
    }
    if (typeof val === "boolean") {
      return val ? 1 : 0;
    }
    return val;
  });
}

export async function createNodeSqliteD1Database({
  dbPath = ":memory:",
  applyMigrations = true,
  migrationPaths = DEFAULT_MIGRATION_PATHS,
} = {}) {
  const sqliteMod = await import("node:sqlite");
  const { DatabaseSync } = sqliteMod;
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const stats = {
    queryCalls: 0,
    batchCalls: 0,
    execCalls: 0,
    statementsExecuted: 0,
  };

  const metaProbeStmt = sqlite.prepare(
    "SELECT changes() AS changes, last_insert_rowid() AS last_row_id;"
  );

  function executeSinglePrepared(sql, boundValues, { countAsSubrequest = true } = {}) {
    const t0 = performance.now();
    if (countAsSubrequest) stats.queryCalls += 1;
    stats.statementsExecuted += 1;

    const stmt = sqlite.prepare(sql);
    const cols = typeof stmt.columns === "function" ? stmt.columns() : [];
    const hasResultColumns = Array.isArray(cols) && cols.length > 0;
    let rows = [];
    let changes = 0;
    let lastRowId = 0;

    if (hasResultColumns) {
      const rawRows = stmt.all(...boundValues);
      rows = rawRows.map(toPlainRow);
      const probe = metaProbeStmt.get();
      changes = Number(probe && probe.changes) || 0;
      lastRowId = Number(probe && probe.last_row_id) || 0;
    } else {
      const info = stmt.run(...boundValues);
      changes = Number(info && info.changes) || 0;
      lastRowId = Number(info && info.lastInsertRowid) || 0;
    }

    return {
      success: true,
      results: rows,
      meta: {
        duration: Math.round((performance.now() - t0) * 1000) / 1000,
        changes,
        last_row_id: lastRowId,
        changed_db: changes > 0,
        size_after: 0,
        rows_read: rows.length,
        rows_written: changes,
      },
    };
  }

  function makePreparedStatement(sql, boundValues = []) {
    return {
      _sql: sql,
      _boundValues: boundValues,
      bind(...values) {
        return makePreparedStatement(sql, validateAndNormalizeBindParams(values));
      },
      async first(colName = null) {
        const res = executeSinglePrepared(sql, boundValues);
        const firstRow = res.results[0] || null;
        if (!firstRow) return null;
        if (colName !== null && colName !== undefined) {
          return Object.prototype.hasOwnProperty.call(firstRow, colName)
            ? firstRow[colName]
            : null;
        }
        return firstRow;
      },
      async all() {
        return executeSinglePrepared(sql, boundValues);
      },
      async run() {
        return executeSinglePrepared(sql, boundValues);
      },
      async raw(options = {}) {
        const res = executeSinglePrepared(sql, boundValues);
        if (res.results.length === 0) return [];
        const keys = Object.keys(res.results[0]);
        const arrays = res.results.map((r) => keys.map((k) => r[k]));
        return options && options.columnNames ? [keys, ...arrays] : arrays;
      },
    };
  }

  const d1 = {
    stats,
    sqlite,
    prepare(sql) {
      if (typeof sql !== "string" || !sql.trim()) {
        throw new Error("D1_ERROR: SQL query string is required");
      }
      return makePreparedStatement(sql, []);
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) {
        return [];
      }
      // In Cloudflare D1, a single `db.batch([...])` executes atomically in 1 transaction
      // and counts as 1 Worker subrequest!
      stats.batchCalls += 1;
      sqlite.exec("BEGIN IMMEDIATE;");
      try {
        const out = [];
        for (const stmt of statements) {
          if (!stmt || typeof stmt._sql !== "string") {
            throw new Error("D1_ERROR: Invalid prepared statement passed to batch()");
          }
          out.push(
            executeSinglePrepared(stmt._sql, stmt._boundValues || [], {
              countAsSubrequest: false,
            })
          );
        }
        sqlite.exec("COMMIT;");
        return out;
      } catch (err) {
        try {
          sqlite.exec("ROLLBACK;");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    },
    async exec(sql) {
      const t0 = performance.now();
      stats.execCalls += 1;
      sqlite.exec(sql);
      return {
        count: 1,
        duration: Math.round((performance.now() - t0) * 1000) / 1000,
      };
    },
    close() {
      sqlite.close();
    },
  };

  if (applyMigrations) {
    for (const mp of migrationPaths) {
      const ddl = fs.readFileSync(mp, "utf8");
      await d1.exec(ddl);
    }
  }

  return d1;
}
