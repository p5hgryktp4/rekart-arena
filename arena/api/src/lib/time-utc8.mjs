import { CONFIDENTIAL_BATCH_HOURS_UTC8 } from "../config/constants.mjs";

export function getUtc8DateKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Compute the next scheduled 24-hour confidential SEV-SNP batch timestamp in UTC+8
 * (once daily at `20:00` UTC+8; strict `>` so an exact `20:00` boundary timestamp
 * advances to the next day's `20:00` window).
 */
export function computeNextConfidentialBatchUtc8(nowMs = Date.now()) {
  const baseMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const offsetMs = 8 * 3600 * 1000;
  const shiftedMs = baseMs + offsetMs;
  const shifted = new Date(shiftedMs);
  const y = shifted.getUTCFullYear();
  const mo = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  let targetShiftedMs = null;
  for (const hr of CONFIDENTIAL_BATCH_HOURS_UTC8) {
    const cand = Date.UTC(y, mo, d, hr, 0, 0, 0);
    if (cand > shiftedMs) {
      targetShiftedMs = cand;
      break;
    }
  }
  if (targetShiftedMs === null) {
    targetShiftedMs = Date.UTC(y, mo, d + 1, CONFIDENTIAL_BATCH_HOURS_UTC8[0], 0, 0, 0);
  }
  const t = new Date(targetShiftedMs);
  const ty = t.getUTCFullYear();
  const tm = String(t.getUTCMonth() + 1).padStart(2, "0");
  const td = String(t.getUTCDate()).padStart(2, "0");
  const th = String(t.getUTCHours()).padStart(2, "0");
  return `${ty}-${tm}-${td}T${th}:00:00+08:00`;
}
