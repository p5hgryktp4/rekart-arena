#!/usr/bin/env node
/**
 * ReKart Arena — Native Real-Client Replay Video & Verification Publisher CLI.
 *
 * Uploads a verified lockstep MP4 recording to `ARENA_MEDIA_R2` (`video_native`, using single POST
 * for <= 20 MiB or chunked R2 multipart upload for > 20 MiB) and records the verification verdict
 * on `POST /v1/replays/:id/native-verify` (triggering an instant operator Discord DM if `passed=false`).
 *
 * Zero external npm dependencies (Node 20+ built-in `fs`, `crypto`, `fetch`).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MULTIPART_THRESHOLD_BYTES = 20 * 1024 * 1024;
const DEFAULT_PART_BYTES = 8 * 1024 * 1024;

function parseArgs(argv) {
  const opts = {
    endpoint: process.env.REKART_ARENA_ENDPOINT || "https://api.arena.rekart.racing",
    token:
      process.env.REPLAY_PUBLISHER_SECRET ||
      process.env.JUDGE_RUNNER_SECRET ||
      process.env.API_ADMIN_TOKEN ||
      "",
    replayId: "",
    mp4Path: "",
    reportJsonPath: "",
    passed: null,
    reason: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--endpoint" && argv[i + 1]) opts.endpoint = argv[++i];
    else if (a === "--token" && argv[i + 1]) opts.token = argv[++i];
    else if (a === "--replay-id" && argv[i + 1]) opts.replayId = argv[++i];
    else if (a === "--mp4" && argv[i + 1]) opts.mp4Path = argv[++i];
    else if (a === "--report-json" && argv[i + 1]) opts.reportJsonPath = argv[++i];
    else if (a === "--passed" && argv[i + 1]) {
      const v = String(argv[++i]).trim().toLowerCase();
      opts.passed = v === "true" || v === "1";
    } else if (a === "--reason" && argv[i + 1]) opts.reason = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node arena/replays/publish-native-video-cli.mjs --replay-id <id> [--mp4 <file.mp4>] [--report-json <report.json>] [--passed true|false] [--reason <msg>]"
      );
      process.exit(0);
    }
  }
  return opts;
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      h.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

async function uploadNativeMp4({ baseUrl, token, replayId, mp4Path }) {
  const resolved = path.resolve(mp4Path);
  const st = fs.statSync(resolved);
  if (!st.isFile() || st.size < 1024) {
    throw new Error(`Invalid MP4 file (${resolved}, size=${st.size})`);
  }
  const totalBytes = st.size;
  const fullSha = sha256File(resolved);
  const authHeaders = { Authorization: `Bearer ${token}` };

  if (totalBytes <= MULTIPART_THRESHOLD_BYTES) {
    const body = fs.readFileSync(resolved);
    const res = await fetch(
      `${baseUrl}/v1/replays/${encodeURIComponent(replayId)}/media/video_native`,
      {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "video/mp4",
          "X-Content-Sha256": fullSha,
        },
        body,
      }
    );
    const doc = await res.json().catch(() => null);
    if (!res.ok || !doc || !doc.ok) {
      throw new Error(`Single upload failed (HTTP ${res.status}): ${JSON.stringify(doc)}`);
    }
    return doc;
  }

  const initRes = await fetch(
    `${baseUrl}/v1/replays/${encodeURIComponent(replayId)}/media/video_native/multipart/init`,
    {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        totalBytes,
        sha256: fullSha,
        partSize: DEFAULT_PART_BYTES,
      }),
    }
  );
  const initDoc = await initRes.json().catch(() => null);
  if (!initRes.ok || !initDoc || !initDoc.ok) {
    throw new Error(`Multipart init failed (HTTP ${initRes.status}): ${JSON.stringify(initDoc)}`);
  }

  const { uploadId, partSize, partCount } = initDoc;
  const parts = [];
  const fd = fs.openSync(resolved, "r");
  try {
    for (let pn = 1; pn <= partCount; pn += 1) {
      const offset = (pn - 1) * partSize;
      const len = Math.min(partSize, totalBytes - offset);
      const buf = Buffer.allocUnsafe(len);
      const read = fs.readSync(fd, buf, 0, len, offset);
      const slice = buf.subarray(0, read);
      const partSha = sha256Buffer(slice);
      const partRes = await fetch(
        `${baseUrl}/v1/replays/${encodeURIComponent(replayId)}/media/video_native/multipart/${encodeURIComponent(uploadId)}/part/${pn}`,
        {
          method: "PUT",
          headers: {
            ...authHeaders,
            "Content-Type": "application/octet-stream",
            "X-Content-Sha256": partSha,
          },
          body: slice,
        }
      );
      const partDoc = await partRes.json().catch(() => null);
      if (!partRes.ok || !partDoc || !partDoc.ok) {
        throw new Error(`Multipart part ${pn}/${partCount} failed (HTTP ${partRes.status}): ${JSON.stringify(partDoc)}`);
      }
      parts.push({ partNumber: pn, etag: partDoc.etag });
    }
  } catch (err) {
    await fetch(
      `${baseUrl}/v1/replays/${encodeURIComponent(replayId)}/media/video_native/multipart/${encodeURIComponent(uploadId)}/abort`,
      {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId }),
      }
    ).catch(() => null);
    throw err;
  } finally {
    fs.closeSync(fd);
  }

  const compRes = await fetch(
    `${baseUrl}/v1/replays/${encodeURIComponent(replayId)}/media/video_native/multipart/${encodeURIComponent(uploadId)}/complete`,
    {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ parts }),
    }
  );
  const compDoc = await compRes.json().catch(() => null);
  if (!compRes.ok || !compDoc || !compDoc.ok) {
    throw new Error(`Multipart complete failed (HTTP ${compRes.status}): ${JSON.stringify(compDoc)}`);
  }
  return compDoc;
}

function extractReportVerdict(reportPath) {
  if (!reportPath || !fs.existsSync(reportPath)) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    const passed =
      typeof doc.ok === "boolean"
        ? doc.ok
        : typeof doc.passed === "boolean"
          ? doc.passed
          : Boolean(doc.live && doc.live.ok !== false && doc.static && doc.static.ok !== false);
    const racers = (doc.static && Array.isArray(doc.static.racers) && doc.static.racers) || [];
    const maxDur = racers.reduce((m, r) => Math.max(m, Number(r && r.durationMs) || 0), 0);
    return {
      passed,
      reason: doc.error || (doc.live && doc.live.error) || (doc.static && doc.static.error) || "",
      summary: {
        ...(maxDur > 0 ? { durationMs: Math.round(maxDur) } : {}),
        ...(racers.length > 0 ? { racerCount: racers.length } : {}),
        ...(doc.live && Number(doc.live.recordFps) > 0 ? { fps: Number(doc.live.recordFps) } : {}),
        ...(doc.live && Number(doc.live.writtenFrames) > 0
          ? { writtenFrames: Math.trunc(Number(doc.live.writtenFrames)) }
          : {}),
      },
    };
  } catch {
    return null;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const baseUrl = String(opts.endpoint || "").trim().replace(/\/+$/, "");
  const token = String(opts.token || "").trim();
  const replayId = String(opts.replayId || "").trim();
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    throw new Error("Valid --endpoint is required");
  }
  if (!token) {
    throw new Error("Missing auth token (set REPLAY_PUBLISHER_SECRET or pass --token)");
  }
  if (!replayId) {
    throw new Error("--replay-id is required");
  }

  let uploadSummary = null;
  if (opts.mp4Path) {
    uploadSummary = await uploadNativeMp4({
      baseUrl,
      token,
      replayId,
      mp4Path: opts.mp4Path,
    });
  }

  const reportInfo = extractReportVerdict(opts.reportJsonPath);
  const passed =
    typeof opts.passed === "boolean"
      ? opts.passed
      : reportInfo
        ? reportInfo.passed
        : Boolean(uploadSummary);
  const reason = opts.reason || (reportInfo && reportInfo.reason) || "";
  const summary = (reportInfo && reportInfo.summary) || null;

  const verRes = await fetch(
    `${baseUrl}/v1/replays/${encodeURIComponent(replayId)}/native-verify`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        passed,
        ...(reason ? { reason } : {}),
        ...(summary ? { summary } : {}),
      }),
    }
  );
  const verDoc = await verRes.json().catch(() => null);
  if (!verRes.ok || !verDoc || !verDoc.ok) {
    throw new Error(`POST /native-verify failed (HTTP ${verRes.status}): ${JSON.stringify(verDoc)}`);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        replayId,
        nativeVerified: verDoc.nativeVerified,
        videoUploaded: Boolean(uploadSummary),
        videoNativeUrl: (verDoc.replay && verDoc.replay.videoNativeUrl) || (uploadSummary && uploadSummary.url) || null,
        bytes: (uploadSummary && uploadSummary.bytes) || 0,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("[publish-native-video] ERROR:", err && err.message ? err.message : err);
  process.exit(1);
});
