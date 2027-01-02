import {
  API_TO_PORTAL_BOARD,
   getLocalizedBoardNames,
} from "../../record-events.mjs";
import { getPrimaryD1 } from "../storage/d1-repository.mjs";

const DISCORD_SNOWFLAKE_RX = /^\d{15,22}$/;
const DISCORD_API_BASE = "https://discord.com/api/v10";
const OPS_ALERT_TTL_MS = 7 * 24 * 3600 * 1000;
const OPS_DM_CHANNEL_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const MAX_OPS_ALERT_ATTEMPTS = 6;

function safeParseJson(raw, fallback = null) {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function getOpsDiscordDmConfigStatus(env) {
  const botToken = String((env && env.DISCORD_OPS_BOT_TOKEN) || "").trim();
  const userId = String((env && env.DISCORD_OPS_USER_ID) || "").trim();
  const hasBotToken = botToken.length >= 20;
  const hasValidUserId = DISCORD_SNOWFLAKE_RX.test(userId);
  const missing = [];
  if (!hasBotToken) missing.push("DISCORD_OPS_BOT_TOKEN");
  if (!hasValidUserId) missing.push("DISCORD_OPS_USER_ID");
  return {
    configured: hasBotToken && hasValidUserId,
    hasBotToken,
    hasValidUserId,
    userId: hasValidUserId ? userId : null,
    missing,
  };
}

export function isOpsDiscordDmConfigured(env) {
  return getOpsDiscordDmConfigStatus(env).configured;
}

function parseDiscordRetryAfterMs(res, parsedBody) {
  if (parsedBody && Number.isFinite(Number(parsedBody.retry_after)) && Number(parsedBody.retry_after) > 0) {
    return Math.min(300_000, Math.ceil(Number(parsedBody.retry_after) * 1000));
  }
  const hdr = res && res.headers && typeof res.headers.get === "function" ? res.headers.get("Retry-After") : null;
  if (hdr && Number.isFinite(Number(hdr)) && Number(hdr) > 0) {
    return Math.min(300_000, Math.ceil(Number(hdr) * 1000));
  }
  return 60_000;
}

async function readCachedDmChannelIdD1(db, userId, nowMs) {
  if (!db || !userId) return null;
  const row = await db
    .prepare("SELECT payload_json FROM ephemeral_locks WHERE lock_key = ?1 AND expires_at_ms > ?2;")
    .bind(`ops_dm_channel:${userId}`, Math.trunc(nowMs))
    .first();
  if (!row) return null;
  const doc = safeParseJson(row.payload_json, null);
  const cid = doc && typeof doc.channelId === "string" ? doc.channelId.trim() : "";
  return DISCORD_SNOWFLAKE_RX.test(cid) ? cid : null;
}

async function writeCachedDmChannelIdD1(db, userId, channelId, nowMs) {
  if (!db || !userId || !DISCORD_SNOWFLAKE_RX.test(channelId)) return;
  await db
    .prepare(
      `INSERT INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms)
       VALUES (?1, ?2, 0, ?3, ?4)
       ON CONFLICT(lock_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         expires_at_ms = excluded.expires_at_ms,
         updated_at_ms = excluded.updated_at_ms;`
    )
    .bind(
      `ops_dm_channel:${userId}`,
      JSON.stringify({ channelId, userId, cachedAtMs: Math.trunc(nowMs) }),
      Math.trunc(nowMs + OPS_DM_CHANNEL_CACHE_TTL_MS),
      Math.trunc(nowMs)
    )
    .run();
}

async function clearCachedDmChannelIdD1(db, userId) {
  if (!db || !userId) return;
  await db
    .prepare("DELETE FROM ephemeral_locks WHERE lock_key = ?1;")
    .bind(`ops_dm_channel:${userId}`)
    .run();
}

export async function sendDiscordOpsDirectMessage({
  env,
  db = null,
  fetchImpl = fetch,
  embed,
  content = "",
  nowMs = Date.now(),
}) {
  const cfg = getOpsDiscordDmConfigStatus(env);
  if (!cfg.configured) {
    return {
      ok: false,
      status: 0,
      permanent: false,
      error: `Missing Discord DM config: ${cfg.missing.join(", ")}`,
    };
  }
  const botToken = String(env.DISCORD_OPS_BOT_TOKEN).trim();
  const userId = cfg.userId;
  const primaryDb = db || getPrimaryD1(env);

  const openChannel = async () => {
    const chRes = await fetchImpl(`${DISCORD_API_BASE}/users/@me/channels`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${botToken}`,
        "Content-Type": "application/json",
        "User-Agent": "ReKartArenaBot (https://arena.rekart.racing, 1.0)",
      },
      body: JSON.stringify({ recipient_id: userId }),
    });
    const raw = await chRes.text().catch(() => "");
    const doc = safeParseJson(raw, null);
    if (!chRes.ok) {
      return {
        ok: false,
        status: chRes.status,
        retryAfterMs: chRes.status === 429 ? parseDiscordRetryAfterMs(chRes, doc) : 60_000,
        permanent: chRes.status === 400 || chRes.status === 401 || chRes.status === 403,
        error: `Discord DM channel create HTTP ${chRes.status}: ${raw.slice(0, 200)}`,
      };
    }
    const cid = doc && typeof doc.id === "string" ? doc.id.trim() : "";
    if (!DISCORD_SNOWFLAKE_RX.test(cid)) {
      return {
        ok: false,
        status: chRes.status,
        retryAfterMs: 60_000,
        permanent: true,
        error: "Discord DM channel response missing valid snowflake id",
      };
    }
    if (primaryDb) {
      await writeCachedDmChannelIdD1(primaryDb, userId, cid, nowMs);
    }
    return { ok: true, channelId: cid };
  };

  try {
    let channelId = primaryDb ? await readCachedDmChannelIdD1(primaryDb, userId, nowMs) : null;
    let usedCachedChannel = Boolean(channelId);
    if (!channelId) {
      const opened = await openChannel();
      if (!opened.ok) return opened;
      channelId = opened.channelId;
      usedCachedChannel = false;
    }

    for (let tryIdx = 0; tryIdx < 2; tryIdx += 1) {
      const msgRes = await fetchImpl(`${DISCORD_API_BASE}/channels/${channelId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bot ${botToken}`,
          "Content-Type": "application/json",
          "User-Agent": "ReKartArenaBot (https://arena.rekart.racing, 1.0)",
        },
        body: JSON.stringify({
          ...(content ? { content: String(content).slice(0, 1900) } : {}),
          ...(embed ? { embeds: [embed] } : {}),
          allowed_mentions: { parse: [] },
        }),
      });
      const raw = await msgRes.text().catch(() => "");
      const doc = safeParseJson(raw, null);
      if (msgRes.ok) {
        return {
          ok: true,
          status: msgRes.status,
          channelId,
          messageId: (doc && doc.id) || null,
        };
      }
      if (msgRes.status === 404 && usedCachedChannel && tryIdx === 0) {
        if (primaryDb) await clearCachedDmChannelIdD1(primaryDb, userId);
        const reopened = await openChannel();
        if (!reopened.ok) return reopened;
        channelId = reopened.channelId;
        usedCachedChannel = false;
        continue;
      }
      const parsedRetryMs = msgRes.status === 429 ? parseDiscordRetryAfterMs(msgRes, doc) : 60_000;
      if (msgRes.status === 429 && tryIdx === 0 && parsedRetryMs > 0 && parsedRetryMs <= 2_000) {
        await new Promise((resolve) => setTimeout(resolve, parsedRetryMs + 50));
        continue;
      }
      return {
        ok: false,
        status: msgRes.status,
        retryAfterMs: parsedRetryMs,
        permanent: msgRes.status === 400 || msgRes.status === 401 || msgRes.status === 403,
        error: `Discord DM send HTTP ${msgRes.status}: ${raw.slice(0, 200)}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      retryAfterMs: 60_000,
      permanent: false,
      error: err && err.message ? String(err.message).slice(0, 200) : "Network error sending Discord DM",
    };
  }
  return { ok: false, status: 0, retryAfterMs: 60_000, permanent: false, error: "Discord DM send exhausted" };
}

function truncateField(text, maxLen = 960) {
  const s = String(text || "").trim();
  if (!s) return "—";
  return s.length <= maxLen ? s : `${s.slice(0, maxLen - 1)}…`;
}

export function buildSubmissionEvalOpsAlert({ submissionId, meta, evaluation, env = null, nowMs = Date.now() }) {
  if (!submissionId || !meta || !evaluation) return null;
  const passed = evaluation.passed === true;
  const anom = evaluation.judgeAnomaly || null;
  if (passed && !anom) return null;

  const tasTag = String(evaluation.tasTag || (meta.submissionKind === "tas" ? "TAS" : "AI")).toUpperCase();
  const isTas = tasTag === "TAS" || meta.submissionKind === "tas";
  const board = String(meta.board || "single_tt");
  const trackId = meta.trackId ? String(meta.trackId) : null;
  const team = String(meta.teamDisplay || meta.team || "unknown");
  const kartId = meta.kartId ? String(meta.kartId) : "—";
  const privacyMode = String(meta.privacyMode || "standard");
  const portalBase = String((env && env.PORTAL_BASE_URL) || "https://arena.rekart.racing")
    .trim()
    .replace(/\/+$/, "");
  const portalBoard = API_TO_PORTAL_BOARD[board] || "tt_single";
  const boardNames = getLocalizedBoardNames(board);
  const boardLabel = trackId ? `${boardNames.zh} (${trackId})` : `${boardNames.zh} (${board})`;

  let severity = "warning";
  let code = String(evaluation.failureCode || (anom && anom.code) || "SUBMISSION_FAILED");
  let title = `🟠 选手提交未通过 · ${code}`;
  if (!passed && isTas) {
    severity = "critical";
    code = evaluation.failureCode ? `TAS_${evaluation.failureCode}` : "TAS_SUBMISSION_DNF";
    title = `🔴 TAS 提交异常/未完赛 · ${code}`;
  } else if (anom && anom.severity === "critical") {
    severity = "critical";
    code = String(anom.code || "JUDGE_CRITICAL_ANOMALY");
    title = `🔴 评测基础设施/争用异常 · ${code}`;
  } else if (passed && anom) {
    severity = "warning";
    code = String(anom.code || "JUDGE_WARNING");
    title = `🟡 评测抖动已自动恢复 · ${code}`;
  }

  const trackResults = Array.isArray(evaluation.trackResults) ? evaluation.trackResults : [];
  const failedTracks = trackResults.filter((tr) => tr && tr.finished !== true);
  const trackLines = failedTracks.slice(0, 6).map((tr) => {
    const t = tr.telemetry || {};
    const teleParts = [];
    if (t.timeoutStepIndex !== undefined) teleParts.push(`step=${t.timeoutStepIndex}`);
    if (t.workerMaxStepMs !== undefined) teleParts.push(`workerMax=${t.workerMaxStepMs}ms`);
    if (t.maxHostOverrunMs !== undefined && Number(t.maxHostOverrunMs) > 0) {
      teleParts.push(`hostOverrun=${t.maxHostOverrunMs}ms`);
    }
    const teleSuffix = teleParts.length > 0 ? ` (${teleParts.join(", ")})` : "";
    return `• \`${tr.trackId || "?"}\`: ${tr.reason || "DNF"}${teleSuffix}`;
  });
  if (failedTracks.length > 6) {
    trackLines.push(`… 另有 ${failedTracks.length - 6} 张赛道未完赛`);
  }

  const boardHref =
    portalBoard === "tt_single" && trackId
      ? `${portalBase}/#/replays?board=${encodeURIComponent(portalBoard)}&track=${encodeURIComponent(trackId)}`
      : `${portalBase}/#/replays?board=${encodeURIComponent(portalBoard)}`;

  const fields = [
    {
      name: "提交 / 战队",
      value: truncateField(`\`${submissionId}\`\n战队: \`${team}\` · 模式: \`${tasTag}\` / \`${privacyMode}\` · 赛车: \`${kartId}\``),
      inline: false,
    },
    {
      name: "赛项",
      value: truncateField(`[${boardLabel}](${boardHref})`),
      inline: true,
    },
    {
      name: "节点",
      value: truncateField(`\`${evaluation.runnerId || "judge"}\``),
      inline: true,
    },
  ];
  if (!passed) {
    fields.push({
      name: "失败原因",
      value: truncateField(`\`${evaluation.failureCode || "FAILED"}\`: ${evaluation.failureReason || "Did not finish"}`),
      inline: false,
    });
  }
  if (anom && anom.summary) {
    fields.push({
      name: "Judge 遥测诊断",
      value: truncateField(anom.summary),
      inline: false,
    });
  }
  if (trackLines.length > 0) {
    fields.push({
      name: `未完赛赛道 (${failedTracks.length}/${trackResults.length || failedTracks.length})`,
      value: truncateField(trackLines.join("\n")),
      inline: false,
    });
  }

  return {
    dedupKey: `sub:${submissionId}:${code}:${evaluation.evaluatedAt || nowMs}`,
    severity,
    code,
    embed: {
      title: title.slice(0, 240),
      color: severity === "critical" ? 0xff2612 : 0xf59e0b,
      fields,
      timestamp: evaluation.evaluatedAt || new Date(nowMs).toISOString(),
      footer: { text: "ReKart Arena Ops Monitor" },
    },
  };
}

export function buildReplayRenderFailureOpsAlert({
  replayId,
  rmeta,
  reason,
  pendingSiblingCount = 0,
  dedupKeyOverride = null,
  env = null,
  nowMs = Date.now(),
}) {
  if (!replayId) return null;
  const apiBase = String((env && env.API_PUBLIC_BASE_URL) || "https://api.arena.rekart.racing")
    .trim()
    .replace(/\/+$/, "");
  const board = (rmeta && rmeta.board) || "unknown";
  const trackId = (rmeta && rmeta.trackId) || "—";
  const team = (rmeta && rmeta.team) || "—";
  const subId = (rmeta && rmeta.submissionId) || null;
  const pendingCount = Math.max(0, Math.trunc(Number(pendingSiblingCount) || 0));
  const fields = [
    {
      name: "回放 / 战队",
      value: truncateField(
        `\`${replayId}\`${subId ? ` (\`${subId}\`)` : ""}\n战队: \`${team}\` · 赛项: \`${board}\` · 赛道: \`${trackId}\``
      ),
      inline: false,
    },
    {
      name: "错误详情",
      value: truncateField(reason || "Render worker reported permanent failure"),
      inline: false,
    },
    {
      name: "原始录像直链",
      value: `[.ksvx](${apiBase}/v1/replays/${encodeURIComponent(replayId)}/ksvx) · [.ksv](${apiBase}/v1/replays/${encodeURIComponent(replayId)}/ksv)`,
      inline: false,
    },
  ];
  if (pendingCount > 0 && subId) {
    fields.push({
      name: "批次聚合提示",
      value: `同提交其余 \`${pendingCount}\` 张赛道仍在渲染队列中，中间失败将自动静默合并，待队列收尾后推送批次汇总。`,
      inline: false,
    });
  }
  return {
    dedupKey: dedupKeyOverride ? String(dedupKeyOverride) : `render_fail:${replayId}`,
    severity: "critical",
    code: "REPLAY_RENDER_FAILED",
    embed: {
      title: "🔴 回放视频渲染失败 · REPLAY_RENDER_FAILED",
      color: 0xff2612,
      fields,
      timestamp: new Date(nowMs).toISOString(),
      footer: { text: "ReKart Arena Ops Monitor" },
    },
  };
}

export function buildReplayRenderBatchFailureOpsAlert({
  submissionId,
  board = "unknown",
  team = "—",
  failedItems = [],
  totalTrackCount = 0,
  env = null,
  nowMs = Date.now(),
}) {
  if (!submissionId || !Array.isArray(failedItems) || failedItems.length === 0) return null;
  const apiBase = String((env && env.API_PUBLIC_BASE_URL) || "https://api.arena.rekart.racing")
    .trim()
    .replace(/\/+$/, "");
  const totalCount = Math.max(failedItems.length, Math.trunc(Number(totalTrackCount) || 0));
  const lines = failedItems.slice(0, 10).map((it) => {
    const rid = String((it && it.replayId) || "");
    const tid = String((it && it.trackId) || "?");
    const err = String((it && it.reason) || "Render failed").slice(0, 90);
    const link = rid ? ` · [.ksvx](${apiBase}/v1/replays/${encodeURIComponent(rid)}/ksvx)` : "";
    return `• \`${tid}\`: ${err}${link}`;
  });
  if (failedItems.length > 10) {
    lines.push(`… 另有 ${failedItems.length - 10} 张赛道渲染失败`);
  }
  return {
    dedupKey: `render_fail_batch:${submissionId}:${failedItems.length}`,
    severity: "critical",
    code: "REPLAY_RENDER_BATCH_FAILED",
    embed: {
      title: `🔴 多图回放渲染批次失败汇总 (${failedItems.length}/${totalCount}) · REPLAY_RENDER_BATCH_FAILED`,
      color: 0xff2612,
      fields: [
        {
          name: "提交 / 战队",
          value: truncateField(`\`${submissionId}\`\n战队: \`${team}\` · 赛项: \`${board}\` · 失败赛道: \`${failedItems.length}/${totalCount}\``),
          inline: false,
        },
        {
          name: "失败赛道清单",
          value: truncateField(lines.join("\n")),
          inline: false,
        },
      ],
      timestamp: new Date(nowMs).toISOString(),
      footer: { text: "ReKart Arena Ops Monitor" },
    },
  };
}

export function buildNativeVerifyFailureOpsAlert({
  replayId,
  rmeta,
  reason,
  summary = null,
  dedupKeyOverride = null,
  env = null,
  nowMs = Date.now(),
}) {
  if (!replayId) return null;
  const apiBase = String((env && env.API_PUBLIC_BASE_URL) || "https://api.arena.rekart.racing")
    .trim()
    .replace(/\/+$/, "");
  const board = (rmeta && rmeta.board) || "unknown";
  const trackId = (rmeta && rmeta.trackId) || "—";
  const team = (rmeta && rmeta.team) || "—";
  const detailLines = [String(reason || "Native client playback verification failed")];
  if (summary && typeof summary === "object") {
    detailLines.push(`\`\`\`json\n${JSON.stringify(summary).slice(0, 500)}\n\`\`\``);
  }
  return {
    dedupKey: dedupKeyOverride ? String(dedupKeyOverride) : `native_verify_fail:${replayId}`,
    severity: "critical",
    code: "NATIVE_CLIENT_VERIFY_FAILED",
    embed: {
      title: "🔴 原版实机回放校验未通过 · NATIVE_CLIENT_VERIFY_FAILED",
      color: 0xff2612,
      fields: [
        {
          name: "回放 / 战队",
          value: truncateField(`\`${replayId}\`\n战队: \`${team}\` · 赛项: \`${board}\` · 赛道: \`${trackId}\``),
          inline: false,
        },
        {
          name: "校验报告",
          value: truncateField(detailLines.join("\n")),
          inline: false,
        },
        {
          name: "录像文件",
          value: `[.ksv](${apiBase}/v1/replays/${encodeURIComponent(replayId)}/ksv) · [.ksvx](${apiBase}/v1/replays/${encodeURIComponent(replayId)}/ksvx)`,
          inline: false,
        },
      ],
      timestamp: new Date(nowMs).toISOString(),
      footer: { text: "ReKart Arena Ops Monitor" },
    },
  };
}

export function buildNativeVerifyBatchFailureOpsAlert({
  batchId,
  totalChecked = 0,
  failedItems = [],
  env = null,
  nowMs = Date.now(),
}) {
  if (!batchId || !Array.isArray(failedItems) || failedItems.length === 0) return null;
  const apiBase = String((env && env.API_PUBLIC_BASE_URL) || "https://api.arena.rekart.racing")
    .trim()
    .replace(/\/+$/, "");
  const checkedCount = Math.max(failedItems.length, Math.trunc(Number(totalChecked) || 0));
  const teams = [...new Set(failedItems.map((it) => String((it && it.team) || "").trim()).filter(Boolean))];
  const boards = [...new Set(failedItems.map((it) => String((it && it.board) || "").trim()).filter(Boolean))];
  const lines = failedItems.slice(0, 10).map((it) => {
    const rid = String((it && it.replayId) || "");
    const tid = String((it && it.trackId) || "?");
    const tm = String((it && it.team) || "—");
    const maxD =
      it && it.summary && Number.isFinite(Number(it.summary.maxCheckpointDistM))
        ? `maxDist=${Number(it.summary.maxCheckpointDistM)}m`
        : String((it && it.reason) || "failed").slice(0, 64);
    const link = rid ? ` · [.ksvx](${apiBase}/v1/replays/${encodeURIComponent(rid)}/ksvx)` : "";
    return `• \`${tid}\` (\`${tm}\`): ${maxD}${link}`;
  });
  if (failedItems.length > 10) {
    lines.push(`… 另有 ${failedItems.length - 10} 条回放校验未通过`);
  }
  return {
    dedupKey: `native_verify_batch:${String(batchId).slice(0, 100)}`,
    severity: "critical",
    code: "NATIVE_CLIENT_VERIFY_BATCH_FAILED",
    embed: {
      title: `🔴 原版实机回放批次校验汇总 (${failedItems.length}/${checkedCount} 未通过) · NATIVE_CLIENT_VERIFY_BATCH_FAILED`,
      color: 0xff2612,
      fields: [
        {
          name: "批次概况",
          value: truncateField(
            `批次: \`${batchId}\`\n未通过: \`${failedItems.length}/${checkedCount}\` · 战队: \`${teams.join(", ") || "—"}\` · 赛项: \`${boards.join(", ") || "—"}\``
          ),
          inline: false,
        },
        {
          name: "未通过明细",
          value: truncateField(lines.join("\n")),
          inline: false,
        },
      ],
      timestamp: new Date(nowMs).toISOString(),
      footer: { text: "ReKart Arena Ops Monitor" },
    },
  };
}

async function deliverStoredOpsAlertRowD1({ db, env, fetchImpl, lockKey, doc, attempts, expiresAtMs, nowMs }) {
  const res = await sendDiscordOpsDirectMessage({
    env,
    db,
    fetchImpl,
    embed: doc.embed,
    content: doc.content || "",
    nowMs,
  });
  if (res.ok) {
    const sentDoc = {
      ...doc,
      status: "sent",
      sentAt: new Date(nowMs).toISOString(),
      channelId: res.channelId || null,
      messageId: res.messageId || null,
      lastError: null,
    };
    await db
      .prepare(
        "UPDATE ephemeral_locks SET payload_json = ?1, attempts = ?2, updated_at_ms = ?3 WHERE lock_key = ?4;"
      )
      .bind(JSON.stringify(sentDoc), attempts + 1, Math.trunc(nowMs), lockKey)
      .run();
    return { status: "sent", ...res };
  }

  const nextAttempts = attempts + 1;
  const terminal = res.permanent || nextAttempts >= MAX_OPS_ALERT_ATTEMPTS;
  const delayMs =
    Number.isFinite(Number(res.retryAfterMs)) && Number(res.retryAfterMs) > 0
      ? Number(res.retryAfterMs)
      : Math.min(3600_000, 60_000 * 2 ** Math.max(0, nextAttempts - 1));
  const nextDoc = {
    ...doc,
    status: terminal ? "failed" : "pending",
    nextAttemptAtMs: terminal ? expiresAtMs : Math.trunc(nowMs + delayMs),
    lastError: String(res.error || "Send failed").slice(0, 240),
  };
  await db
    .prepare(
      "UPDATE ephemeral_locks SET payload_json = ?1, attempts = ?2, updated_at_ms = ?3 WHERE lock_key = ?4;"
    )
    .bind(JSON.stringify(nextDoc), nextAttempts, Math.trunc(nowMs), lockKey)
    .run();
  return { status: terminal ? "failed" : "retried", error: nextDoc.lastError };
}

export async function enqueueOpsAlert({
  env,
  ctx = null,
  db = null,
  fetchImpl = fetch,
  nowMs = Date.now(),
  alert,
}) {
  if (!alert || !alert.embed || !alert.dedupKey) return { queued: false, sent: false };
  const primaryDb = db || getPrimaryD1(env);
  const lockKey = `ops_dm_alert:${String(alert.dedupKey).slice(0, 140)}`;
  const expiresAtMs = Math.trunc(nowMs + OPS_ALERT_TTL_MS);
  const doc = {
    code: alert.code || "OPS_ALERT",
    severity: alert.severity || "warning",
    status: "pending",
    nextAttemptAtMs: Math.trunc(nowMs),
    createdAt: new Date(nowMs).toISOString(),
    embed: alert.embed,
    ...(alert.content ? { content: String(alert.content) } : {}),
  };

  if (primaryDb) {
    const ins = await primaryDb
      .prepare(
        `INSERT OR IGNORE INTO ephemeral_locks (lock_key, payload_json, attempts, expires_at_ms, updated_at_ms)
         VALUES (?1, ?2, 0, ?3, ?4);`
      )
      .bind(lockKey, JSON.stringify(doc), expiresAtMs, Math.trunc(nowMs))
      .run();
    const inserted = Number((ins && ins.meta && ins.meta.changes) ?? (ins && ins.changes) ?? 1) > 0;
    if (!inserted) {
      return { queued: false, duplicate: true, sent: false };
    }
    if (!isOpsDiscordDmConfigured(env)) {
      return { queued: true, configured: false, sent: false };
    }
    const task = deliverStoredOpsAlertRowD1({
      db: primaryDb,
      env,
      fetchImpl,
      lockKey,
      doc,
      attempts: 0,
      expiresAtMs,
      nowMs,
    }).catch(() => null);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
      return { queued: true, configured: true, dispatchedAsync: true };
    }
    const res = await task;
    return { queued: true, configured: true, sent: Boolean(res && res.status === "sent") };
  }

  if (!isOpsDiscordDmConfigured(env)) {
    return { queued: false, configured: false, sent: false };
  }
  const task = sendDiscordOpsDirectMessage({
    env,
    db: null,
    fetchImpl,
    embed: alert.embed,
    content: alert.content || "",
    nowMs,
  }).catch(() => null);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(task);
    return { queued: true, configured: true, dispatchedAsync: true };
  }
  const res = await task;
  return { queued: true, configured: true, sent: Boolean(res && res.ok) };
}

export async function flushPendingOpsAlertsD1({
  db,
  env = {},
  fetchImpl = fetch,
  nowMs = Date.now(),
  maxPerRun = 5,
}) {
  const cfg = getOpsDiscordDmConfigStatus(env);
  if (!db || !cfg.configured) {
    return { configured: cfg.configured, processed: 0, sent: 0, retried: 0, failed: 0 };
  }
  const rowsRes = await db
    .prepare(
      `SELECT lock_key, payload_json, attempts, expires_at_ms
       FROM ephemeral_locks
       WHERE lock_key LIKE 'ops_dm_alert:%'
         AND expires_at_ms > ?1
       ORDER BY updated_at_ms ASC
       LIMIT 30;`
    )
    .bind(Math.trunc(nowMs))
    .all();

  let processed = 0;
  let sent = 0;
  let retried = 0;
  let failed = 0;
  for (const row of (rowsRes && rowsRes.results) || []) {
    if (processed >= maxPerRun) break;
    const doc = safeParseJson(row.payload_json, null);
    if (!doc || doc.status !== "pending") continue;
    if (Number(doc.nextAttemptAtMs || 0) > nowMs) continue;
    processed += 1;
    const out = await deliverStoredOpsAlertRowD1({
      db,
      env,
      fetchImpl,
      lockKey: String(row.lock_key),
      doc,
      attempts: Number(row.attempts) || 0,
      expiresAtMs: Number(row.expires_at_ms) || Math.trunc(nowMs + OPS_ALERT_TTL_MS),
      nowMs,
    });
    if (out.status === "sent") sent += 1;
    else if (out.status === "failed") failed += 1;
    else retried += 1;
  }
  return { configured: true, processed, sent, retried, failed };
}
