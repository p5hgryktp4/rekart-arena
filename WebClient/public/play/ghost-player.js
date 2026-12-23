/*
 * Shadow (ghost) player playback helpers.
 *
 * Pure data/geometry layer: no Three.js and no DOM.  `GhostPlayback` decodes a
 * validated ghost record once and provides O(1)-amortised interpolated frames
 * plus a nearest-position lookup for the live delta HUD.  The race page owns
 * the actual kart/driver rig and passes the returned snapshot into the same
 * `applyKartSnapshot` / `updateKartVisual` / `updateDriver` functions used by
 * the player kart.
 *
 * Original 10 Hz `.ksv` records (`physicsBackend === "ksv-original"` or
 * `ksvMeta` present) automatically use discontinuity-safe C1 Cubic Hermite
 * position interpolation (vector Catmull-Rom XY with stationary/wall-bounce/
 * overshoot guards + airborne parabolic / PCHIP monotone Z), analytic velocity
 * derivative, and C1 SQUAD quaternion splines so playback renders smoothly at
 * 60/120/144 Hz and slow-motion without mutating or bloating the raw 10 Hz
 * keyframes. Non-KSV records (e.g. `.ksvx`) stay on pure linear `lerp` +
 * `slerpQuat` interpolation in `"auto"` mode.
 */

import {
  COORDINATE_FRAME_NATIVE,
  COORDINATE_FRAME_WEB_MIRRORED,
} from "../engine/coord-frame.js";
import {
  extractVerifiedKsvxExceedColumns,
  frameCount,
  flagsToSnapshot,
  GHOST_FRAME_STRIDE,
  GHOST_FLAGS,
  GHOST_VISUAL_STATE_BITS,
  readFrame,
  unpackHudTelemetry,
  unpackVisualState,
  validateGhostRecord,
} from "./ghost-schema.js";
import {
  DRAFT_NATIVE_CLOCK_ORIGIN_MS,
  DRAFT_STATIC_CONFIG,
  computeDraftChargeFrac,
} from "../engine/rekart-phys-multiplayer.js";

const TELEPORT_SPEED_THRESHOLD_MPS = 140.0; // Matches ksv-codec.js (504 km/h)
const MAX_CONTINUOUS_SPAN_SEC = 0.5;
const STATIONARY_SPEED_MPS = 0.25;
const SHARP_CORNER_COS_DAMP = 0.35;
const OVERSHOOT_SPEED_RATIO = 2.8;
const MAX_SQUAD_OFFSET_RAD = Math.PI * 0.25;
const KSV_STEER_YAW_GAIN = 0.12;
const KSV_STEER_MAX_RAD = (10.0 * Math.PI) / 180;

function clamp01(value) {
  return value < 0 ? 0 : (value > 1 ? 1 : value);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function quatMultiply(a, b) {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

function quatConjugate(q) {
  return [q[0], -q[1], -q[2], -q[3]];
}

function quatNormalize(q) {
  const len = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

function quatLog(q) {
  const w = Math.max(-1, Math.min(1, q[0]));
  const vLen = Math.hypot(q[1], q[2], q[3]);
  if (vLen < 1e-8) return [0, 0, 0];
  const s = Math.atan2(vLen, w) / vLen;
  return [q[1] * s, q[2] * s, q[3] * s];
}

function quatExp(v) {
  const theta = Math.hypot(v[0], v[1], v[2]);
  if (theta < 1e-8) return [1, 0, 0, 0];
  const s = Math.sin(theta) / theta;
  return [Math.cos(theta), v[0] * s, v[1] * s, v[2] * s];
}

function clampVec3Norm(v, maxNorm) {
  const norm = Math.hypot(v[0], v[1], v[2]);
  if (norm > maxNorm && norm > 1e-8) {
    const scale = maxNorm / norm;
    return [v[0] * scale, v[1] * scale, v[2] * scale];
  }
  return v;
}

/** Shortest-arc quaternion slerp (w,x,y,z), safe for q / -q. */
export function slerpQuat(a, b, t) {
  let bw = b[0];
  let bx = b[1];
  let by = b[2];
  let bz = b[3];
  let cos = a[0] * bw + a[1] * bx + a[2] * by + a[3] * bz;
  if (cos < 0) {
    cos = -cos;
    bw = -bw;
    bx = -bx;
    by = -by;
    bz = -bz;
  }
  let scale0;
  let scale1;
  if (cos > 0.9995) {
    scale0 = 1 - t;
    scale1 = t;
  } else {
    const theta = Math.acos(Math.min(1, cos));
    const sinTheta = Math.sin(theta);
    scale0 = Math.sin((1 - t) * theta) / sinTheta;
    scale1 = Math.sin(t * theta) / sinTheta;
  }
  const w = a[0] * scale0 + bw * scale1;
  const x = a[1] * scale0 + bx * scale1;
  const y = a[2] * scale0 + by * scale1;
  const z = a[3] * scale0 + bz * scale1;
  const length = Math.hypot(w, x, y, z) || 1;
  return [w / length, x / length, y / length, z / length];
}

/**
 * Shoemake spherical quadrangle (SQUAD) cubic interpolation on unit
 * quaternions `[w, x, y, z]` between `q0` and `q1` with inner control
 * quaternions `a` and `b`.
 */
export function squadQuat(q0, q1, a, b, t) {
  const slerpQ = slerpQuat(q0, q1, t);
  const slerpS = slerpQuat(a, b, t);
  return slerpQuat(slerpQ, slerpS, 2 * t * (1 - t));
}

/** Proximity fade: 0.42 far, 0.14 when nose-to-tail. */
export function ghostOpacity(distanceM, options = {}) {
  const far = Number.isFinite(options.far) ? options.far : 3.0;
  const near = Number.isFinite(options.near) ? options.near : 1.0;
  const farOpacity = Number.isFinite(options.farOpacity) ? options.farOpacity : 0.42;
  const nearOpacity = Number.isFinite(options.nearOpacity) ? options.nearOpacity : 0.14;
  if (!Number.isFinite(distanceM)) return farOpacity;
  if (distanceM >= far) return farOpacity;
  if (distanceM <= near) return nearOpacity;
  const t = (distanceM - near) / (far - near);
  return lerp(nearOpacity, farOpacity, t);
}

export function smoothDelta(previousMs, nextMs, dtMs, tauMs = 140) {
  if (!Number.isFinite(nextMs)) return Number.isFinite(previousMs) ? previousMs : null;
  if (!Number.isFinite(previousMs)) return nextMs;
  const alpha = 1 - Math.exp(-Math.max(0, dtMs) / tauMs);
  return previousMs + (nextMs - previousMs) * alpha;
}

export class GhostPlayback {
  constructor(record, options = {}) {
    const check = validateGhostRecord(record);
    if (!check.ok) {
      throw new Error(`GhostPlayback: invalid record (${check.reason})`);
    }
    this.record = record;
    this.trackId = record.trackId;
    this.physicsBackend = record.physicsBackend;
    this.lapTimeMs = record.lapTimeMs;
    this.coordinateFrame = typeof record.coordinateFrame === "string" && record.coordinateFrame
      ? record.coordinateFrame
      : COORDINATE_FRAME_WEB_MIRRORED;
    const count = frameCount(record.frameBuffer);
    this.count = count;
    this.times = new Uint32Array(count);
    this.positions = new Float32Array(count * 3);
    this.quaternions = new Float32Array(count * 4);
    this.velocities = new Float32Array(count * 3);
    this.speeds = new Float32Array(count);
    this.steerAngles = new Float32Array(count);
    this.flags = new Uint16Array(count);
    this.reserved = new Uint16Array(count);
    this.hudValidFlags = new Uint8Array(count);
    this.gaugeCommittedRatios = new Float32Array(count);
    this.gaugePendingRatios = new Float32Array(count);
    const buffer = record.frameBuffer;
    let runningCommitted = 0;
    let prevHudItems = null;
    let prevTotalRatio = 0;
    for (let i = 0; i < count; i += 1) {
      const frame = readFrame(buffer, i);
      this.times[i] = frame.tMs;
      this.positions.set(frame.position, i * 3);
      this.quaternions.set(frame.orientation, i * 4);
      this.velocities.set(frame.velocity, i * 3);
      this.speeds[i] = frame.speed;
      this.steerAngles[i] = frame.steerAngle;
      this.flags[i] = frame.flags;
      const resWord = frame.reserved || 0;
      this.reserved[i] = resWord;
      const hud = unpackHudTelemetry(resWord);
      if (hud.hasHudTelemetry) {
        this.hudValidFlags[i] = 1;
        const totalRatio = clamp01(hud.gaugeRatio);
        const items = hud.nitroItems;
        const spentFullUnit =
          (prevHudItems !== null && items > prevHudItems) ||
          totalRatio < runningCommitted - 0.002 ||
          ((runningCommitted >= 0.95 || prevTotalRatio >= 0.95) &&
            (prevTotalRatio - totalRatio) >= 0.5);
        if (!hud.pendingGauge) {
          runningCommitted = totalRatio;
          this.gaugeCommittedRatios[i] = runningCommitted;
          this.gaugePendingRatios[i] = 0;
        } else {
          if (spentFullUnit) {
            runningCommitted = 0;
          } else if (totalRatio < runningCommitted) {
            runningCommitted = totalRatio;
          }
          this.gaugeCommittedRatios[i] = runningCommitted;
          this.gaugePendingRatios[i] = Math.max(0, totalRatio - runningCommitted);
        }
        prevHudItems = items;
        prevTotalRatio = totalRatio;
      }
    }
    this.exceedFlags = null;
    if (record.exceedFlags && record.exceedFlags.length >= count) {
      this.exceedFlags = record.exceedFlags instanceof Uint8Array
        ? record.exceedFlags
        : Uint8Array.from(record.exceedFlags.slice(0, count), (v) => (v ? 1 : 0));
    } else if (Array.isArray(record.ksvxExtra) && record.ksvxExtra.length === count) {
      const arr = new Uint8Array(count);
      let any = false;
      for (let i = 0; i < count; i += 1) {
        const ex = record.ksvxExtra[i];
        if (Array.isArray(ex) && ex[7]) {
          arr[i] = 1;
          any = true;
        }
      }
      if (any) this.exceedFlags = arr;
    } else if (Array.isArray(record.ksvxFrames) && record.ksvxFrames.length === count) {
      const columns = extractVerifiedKsvxExceedColumns(record);
      if (columns.exceedFlags) this.exceedFlags = columns.exceedFlags;
    }
    this.exceedGauges = null;
    if (
      (record.exceedGauges instanceof Float32Array || Array.isArray(record.exceedGauges)) &&
      record.exceedGauges.length >= count
    ) {
      this.exceedGauges = record.exceedGauges instanceof Float32Array
        ? record.exceedGauges.subarray(0, count)
        : Float32Array.from(record.exceedGauges.slice(0, count), (v) => {
            const n = Number(v);
            return Number.isFinite(n) && n > 0 ? n : 0;
          });
    } else if (Array.isArray(record.ksvxExtra) && record.ksvxExtra.length === count) {
      const arr = new Float32Array(count);
      let hasColumn = false;
      for (let i = 0; i < count; i += 1) {
        const ex = record.ksvxExtra[i];
        if (Array.isArray(ex) && ex.length > 6 && Number.isFinite(Number(ex[6]))) {
          hasColumn = true;
          const v = Number(ex[6]);
          arr[i] = v > 0 ? v : 0;
        }
      }
      if (hasColumn) this.exceedGauges = arr;
    } else if (Array.isArray(record.ksvxFrames) && record.ksvxFrames.length === count) {
      const columns = extractVerifiedKsvxExceedColumns(record);
      if (columns.exceedGauges) this.exceedGauges = columns.exceedGauges;
    }
    this.visualStates = null;
    if (Array.isArray(record.webVisualStates) && record.webVisualStates.length === count) {
      this.visualStates = Uint16Array.from(
        record.webVisualStates,
        (w) => (Number(w) >>> 0) & 0xffff,
      );
    } else if (record.webVisualStates instanceof Uint16Array && record.webVisualStates.length === count) {
      this.visualStates = record.webVisualStates;
    }
    this.fallbackChargerFlags = null;
    this._cursor = 0;
    this._cursorTime = 0;

    const interpOpt = options && typeof options.interpolation === "string"
      ? options.interpolation : "auto";
    this._isKsvRecord = record.physicsBackend === "ksv-original" || Boolean(record.ksvMeta);
    const useCubic = count >= 3 &&
      (interpOpt === "cubic" || (interpOpt === "auto" && this._isKsvRecord));
    this.interpolationMode = useCubic ? "cubic" : "linear";

    this._spanBreak = null;
    this._spanTeleport = null;
    this._canonQuats = null;
    this._posTangents = null;
    this._squadA = null;
    this._squadB = null;
    this._smoothSteer = null;
    if (useCubic) {
      this._buildCubicSplines();
    }
  }

  _buildCubicSplines() {
    const n = this.count;
    const pos = this.positions;
    const times = this.times;
    const spanCount = n - 1;

    const spanBreak = new Uint8Array(spanCount);
    const spanTeleport = new Uint8Array(spanCount);
    for (let i = 0; i < spanCount; i += 1) {
      const dt = (times[i + 1] - times[i]) / 1000;
      const i3 = i * 3;
      const j3 = (i + 1) * 3;
      const dist = Math.hypot(
        pos[j3] - pos[i3],
        pos[j3 + 1] - pos[i3 + 1],
        pos[j3 + 2] - pos[i3 + 2],
      );
      if (!(dt > 0) || dt > MAX_CONTINUOUS_SPAN_SEC) {
        spanBreak[i] = 1;
      }
      if (dt > 0 && dist / dt > TELEPORT_SPEED_THRESHOLD_MPS) {
        spanBreak[i] = 1;
        spanTeleport[i] = 1;
      }
    }

    // Normalize and canonicalize quaternion hemispheres within each continuous segment.
    const canonQuats = new Float32Array(n * 4);
    for (let i = 0; i < n; i += 1) {
      const i4 = i * 4;
      const q = quatNormalize([
        this.quaternions[i4], this.quaternions[i4 + 1],
        this.quaternions[i4 + 2], this.quaternions[i4 + 3],
      ]);
      if (i > 0 && !spanBreak[i - 1]) {
        const p4 = (i - 1) * 4;
        const dot =
          canonQuats[p4] * q[0] + canonQuats[p4 + 1] * q[1] +
          canonQuats[p4 + 2] * q[2] + canonQuats[p4 + 3] * q[3];
        if (dot < 0) {
          q[0] = -q[0];
          q[1] = -q[1];
          q[2] = -q[2];
          q[3] = -q[3];
        }
      }
      canonQuats[i4] = q[0];
      canonQuats[i4 + 1] = q[1];
      canonQuats[i4 + 2] = q[2];
      canonQuats[i4 + 3] = q[3];
    }

    const posTangents = new Float32Array(n * 3);
    const squadA = new Float32Array(spanCount * 4);
    const squadB = new Float32Array(spanCount * 4);
    const angVel = new Float32Array(n * 3);
    const hasRecordedKsvSteer = Boolean(this.record && this.record.ksvMeta && this.record.ksvMeta.hasStatusSteer);
    const smoothSteer = (this._isKsvRecord && !hasRecordedKsvSteer) ? new Float32Array(n) : null;
    const ksvTf = this.record && this.record.ksvMeta && this.record.ksvMeta.trackTransform;
    const steerYawSign = this.coordinateFrame === COORDINATE_FRAME_NATIVE
      ? -1
      : ((ksvTf && ksvTf.mirrorX !== false) ? 1 : -1);

    let segStart = 0;
    while (segStart < n) {
      let segEnd = segStart;
      while (segEnd < spanCount && !spanBreak[segEnd]) {
        segEnd += 1;
      }
      const segLen = segEnd - segStart + 1;
      if (segLen >= 2) {
        for (let i = segStart; i <= segEnd; i += 1) {
          const i3 = i * 3;
          const i4 = i * 4;
          const hasPrev = i > segStart;
          const hasNext = i < segEnd;
          const qi = [
            canonQuats[i4], canonQuats[i4 + 1],
            canonQuats[i4 + 2], canonQuats[i4 + 3],
          ];

          if (!hasPrev) {
            const dt = (times[i + 1] - times[i]) / 1000;
            const n3 = (i + 1) * 3;
            const n4 = (i + 1) * 4;
            posTangents[i3] = (pos[n3] - pos[i3]) / dt;
            posTangents[i3 + 1] = (pos[n3 + 1] - pos[i3 + 1]) / dt;
            posTangents[i3 + 2] = (pos[n3 + 2] - pos[i3 + 2]) / dt;
            const qn = [
              canonQuats[n4], canonQuats[n4 + 1],
              canonQuats[n4 + 2], canonQuats[n4 + 3],
            ];
            const logNext = quatLog(quatMultiply(quatConjugate(qi), qn));
            angVel[i3] = logNext[0] / dt;
            angVel[i3 + 1] = logNext[1] / dt;
            angVel[i3 + 2] = logNext[2] / dt;
          } else if (!hasNext) {
            const dt = (times[i] - times[i - 1]) / 1000;
            const p3 = (i - 1) * 3;
            const p4 = (i - 1) * 4;
            posTangents[i3] = (pos[i3] - pos[p3]) / dt;
            posTangents[i3 + 1] = (pos[i3 + 1] - pos[p3 + 1]) / dt;
            posTangents[i3 + 2] = (pos[i3 + 2] - pos[p3 + 2]) / dt;
            const qp = [
              canonQuats[p4], canonQuats[p4 + 1],
              canonQuats[p4 + 2], canonQuats[p4 + 3],
            ];
            const logPrev = quatLog(quatMultiply(quatConjugate(qp), qi));
            angVel[i3] = logPrev[0] / dt;
            angVel[i3 + 1] = logPrev[1] / dt;
            angVel[i3 + 2] = logPrev[2] / dt;
          } else {
            const p3 = (i - 1) * 3;
            const n3 = (i + 1) * 3;
            const dt0 = (times[i] - times[i - 1]) / 1000;
            const dt1 = (times[i + 1] - times[i]) / 1000;
            const sx0 = (pos[i3] - pos[p3]) / dt0;
            const sy0 = (pos[i3 + 1] - pos[p3 + 1]) / dt0;
            const sz0 = (pos[i3 + 2] - pos[p3 + 2]) / dt0;
            const sx1 = (pos[n3] - pos[i3]) / dt1;
            const sy1 = (pos[n3 + 1] - pos[i3 + 1]) / dt1;
            const sz1 = (pos[n3 + 2] - pos[i3 + 2]) / dt1;

            // XY: time-weighted Lagrange tangent with stationary, reversal, and overshoot guards.
            const sp0 = Math.hypot(sx0, sy0);
            const sp1 = Math.hypot(sx1, sy1);
            if (sp0 < STATIONARY_SPEED_MPS || sp1 < STATIONARY_SPEED_MPS) {
              posTangents[i3] = 0;
              posTangents[i3 + 1] = 0;
            } else {
              const cosA = (sx0 * sx1 + sy0 * sy1) / (sp0 * sp1);
              if (cosA <= 0) {
                posTangents[i3] = 0;
                posTangents[i3 + 1] = 0;
              } else {
                const invDtSum = 1 / (dt0 + dt1);
                let mx = (dt1 * sx0 + dt0 * sx1) * invDtSum;
                let my = (dt1 * sy0 + dt0 * sy1) * invDtSum;
                if (cosA < SHARP_CORNER_COS_DAMP) {
                  const damp = cosA / SHARP_CORNER_COS_DAMP;
                  mx *= damp;
                  my *= damp;
                }
                const mMag = Math.hypot(mx, my);
                const maxMag = OVERSHOOT_SPEED_RATIO * Math.min(sp0, sp1);
                if (mMag > maxMag && mMag > 1e-6) {
                  const scale = maxMag / mMag;
                  mx *= scale;
                  my *= scale;
                }
                posTangents[i3] = mx;
                posTangents[i3 + 1] = my;
              }
            }

            // Z: exact parabolic Lagrange tangent on monotonic airborne arcs so
            // ballistic free-fall & landing impact speeds stay accurate; otherwise
            // Fritsch-Carlson PCHIP monotone cubic Hermite (no ramp dip/overshoot).
            const isAirborneNode = (this.flags[i] & GHOST_FLAGS.grounded) === 0;
            if (sz0 * sz1 <= 0) {
              posTangents[i3 + 2] = 0;
            } else if (isAirborneNode) {
              const rawAirZ = (dt1 * sz0 + dt0 * sz1) / (dt0 + dt1);
              const maxAirZ = 1.6 * Math.min(Math.abs(sz0), Math.abs(sz1));
              posTangents[i3 + 2] = Math.sign(rawAirZ) * Math.min(Math.abs(rawAirZ), maxAirZ);
            } else {
              const w0 = 2 * dt1 + dt0;
              const w1 = dt1 + 2 * dt0;
              posTangents[i3 + 2] = (w0 + w1) / (w0 / sz0 + w1 / sz1);
            }

            // Orientation: time-weighted C1 angular tangent in quaternion log space.
            const p4 = (i - 1) * 4;
            const n4 = (i + 1) * 4;
            const qp = [
              canonQuats[p4], canonQuats[p4 + 1],
              canonQuats[p4 + 2], canonQuats[p4 + 3],
            ];
            const qn = [
              canonQuats[n4], canonQuats[n4 + 1],
              canonQuats[n4 + 2], canonQuats[n4 + 3],
            ];
            const qiConj = quatConjugate(qi);
            const logPrev = quatLog(quatMultiply(qiConj, qp)); // -v0 * dt0
            const logNext = quatLog(quatMultiply(qiConj, qn)); // +v1 * dt1
            const invDtSum = 1 / (dt0 + dt1);
            for (let k = 0; k < 3; k += 1) {
              const v0 = -logPrev[k] / dt0;
              const v1 = logNext[k] / dt1;
              angVel[i3 + k] = (dt1 * v0 + dt0 * v1) * invDtSum;
            }
          }

          if (smoothSteer) {
            const yawRate = 2 * angVel[i3 + 2];
            smoothSteer[i] = Math.max(
              -KSV_STEER_MAX_RAD,
              Math.min(KSV_STEER_MAX_RAD, steerYawSign * yawRate * KSV_STEER_YAW_GAIN),
            );
          }
        }

        // Precompute Hermite-matched SQUAD inner control quaternions per span `[i, i+1]`.
        for (let i = segStart; i < segEnd; i += 1) {
          const dt = (times[i + 1] - times[i]) / 1000;
          const i3 = i * 3;
          const n3 = (i + 1) * 3;
          const i4 = i * 4;
          const n4 = (i + 1) * 4;
          const qi = [
            canonQuats[i4], canonQuats[i4 + 1],
            canonQuats[i4 + 2], canonQuats[i4 + 3],
          ];
          const qn = [
            canonQuats[n4], canonQuats[n4 + 1],
            canonQuats[n4 + 2], canonQuats[n4 + 3],
          ];
          const d = quatLog(quatMultiply(quatConjugate(qi), qn));
          const offA = clampVec3Norm([
            (angVel[i3] * dt - d[0]) * 0.5,
            (angVel[i3 + 1] * dt - d[1]) * 0.5,
            (angVel[i3 + 2] * dt - d[2]) * 0.5,
          ], MAX_SQUAD_OFFSET_RAD);
          const offB = clampVec3Norm([
            (d[0] - angVel[n3] * dt) * 0.5,
            (d[1] - angVel[n3 + 1] * dt) * 0.5,
            (d[2] - angVel[n3 + 2] * dt) * 0.5,
          ], MAX_SQUAD_OFFSET_RAD);
          const a = quatNormalize(quatMultiply(qi, quatExp(offA)));
          const b = quatNormalize(quatMultiply(qn, quatExp(offB)));
          squadA.set(a, i4);
          squadB.set(b, i4);
        }
      }
      segStart = segEnd + 1;
    }

    this._spanBreak = spanBreak;
    this._spanTeleport = spanTeleport;
    this._canonQuats = canonQuats;
    this._posTangents = posTangents;
    this._squadA = squadA;
    this._squadB = squadB;
    this._smoothSteer = smoothSteer;
  }

  _findSpan(tMs) {
    const times = this.times;
    let low = 0;
    let high = times.length - 1;
    if (tMs <= times[0]) return 0;
    if (tMs >= times[high]) return high;
    // Monotonic hint: the playback clock only moves forward during a lap.
    let hint = this._cursor;
    if (hint > 0 && hint < high && times[hint] <= tMs && times[hint + 1] >= tMs) {
      return hint;
    }
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (times[mid] <= tMs) low = mid + 1;
      else high = mid - 1;
    }
    return Math.max(0, Math.min(high, this.count - 2));
  }

  sample(tMs) {
    const clamped = Math.max(0, Math.min(this.lapTimeMs, tMs));
    const index = this._findSpan(clamped);
    const t0 = this.times[index];
    const t1 = this.times[index + 1] !== undefined
      ? this.times[index + 1] : t0;
    this._cursor = index;
    this._cursorTime = clamped;
    const alpha = t1 > t0 ? clamp01((clamped - t0) / (t1 - t0)) : 0;
    const nextIdx = Math.min(this.count - 1, index + 1);
    const i3 = index * 3;
    const j3 = nextIdx * 3;
    const i4 = index * 4;
    const j4 = nextIdx * 4;
    const baseFlags = alpha < 0.5 ? this.flags[index] : this.flags[nextIdx];
    const hud0 = unpackHudTelemetry(this.reserved[index]);
    const hud1 = unpackHudTelemetry(this.reserved[nextIdx]);
    const hudBase = alpha < 0.5 ? hud0 : hud1;
    const baseIdx = alpha < 0.5 ? index : nextIdx;
    let gaugeCommittedRatio = this.gaugeCommittedRatios[baseIdx];
    let gaugePendingRatio = this.gaugePendingRatios[baseIdx];
    if (hud0.hasHudTelemetry && hud1.hasHudTelemetry) {
      const c0 = this.gaugeCommittedRatios[index];
      const p0 = this.gaugePendingRatios[index];
      const c1 = this.gaugeCommittedRatios[nextIdx];
      const p1 = this.gaugePendingRatios[nextIdx];
      const tot0 = c0 + p0;
      const tot1 = c1 + p1;
      const spent =
        hud1.nitroItems > hud0.nitroItems ||
        (tot0 >= 0.95 && (tot0 - tot1) >= 0.5) ||
        (c0 - c1) >= 0.5;
      if (spent) {
        gaugeCommittedRatio = this.gaugeCommittedRatios[baseIdx];
        gaugePendingRatio = this.gaugePendingRatios[baseIdx];
      } else if (p0 > 0 && p1 === 0 && c1 >= c0) {
        if (tot1 >= tot0) {
          const tot = clamp01(lerp(tot0, tot1, alpha));
          if (alpha < 0.5) {
            gaugeCommittedRatio = c0;
            gaugePendingRatio = Math.max(0, tot - c0);
          } else {
            gaugeCommittedRatio = tot;
            gaugePendingRatio = 0;
          }
        } else if (alpha < 0.5) {
          gaugeCommittedRatio = c0;
          gaugePendingRatio = p0;
        } else {
          gaugeCommittedRatio = c1;
          gaugePendingRatio = 0;
        }
      } else if (p1 < p0) {
        gaugeCommittedRatio = clamp01(lerp(c0, c1, alpha));
        gaugePendingRatio = this.gaugePendingRatios[baseIdx];
      } else {
        gaugeCommittedRatio = clamp01(lerp(c0, c1, alpha));
        gaugePendingRatio = Math.max(0, Math.min(1 - gaugeCommittedRatio, lerp(p0, p1, alpha)));
      }
    }
    const smoothGauge = hudBase.hasHudTelemetry
      ? clamp01(gaugeCommittedRatio + gaugePendingRatio)
      : 0;

    let position;
    let orientation;
    let velocity;
    let speed;
    let steerAngle;

    if (this.interpolationMode === "cubic") {
      const steerSrc = this._smoothSteer || this.steerAngles;
      const tangents = this._posTangents;
      const quats = this._canonQuats;
      if (index >= this.count - 1 || t1 <= t0) {
        const vx = tangents[i3];
        const vy = tangents[i3 + 1];
        const vz = tangents[i3 + 2];
        position = [this.positions[i3], this.positions[i3 + 1], this.positions[i3 + 2]];
        orientation = [quats[i4], quats[i4 + 1], quats[i4 + 2], quats[i4 + 3]];
        velocity = [vx, vy, vz];
        speed = Math.hypot(vx, vy, vz);
        steerAngle = steerSrc[index];
      } else if (this._spanTeleport[index]) {
        const snapIdx = alpha < 0.5 ? index : nextIdx;
        const s3 = snapIdx * 3;
        const s4 = snapIdx * 4;
        const vx = tangents[s3];
        const vy = tangents[s3 + 1];
        const vz = tangents[s3 + 2];
        position = [this.positions[s3], this.positions[s3 + 1], this.positions[s3 + 2]];
        orientation = [quats[s4], quats[s4 + 1], quats[s4 + 2], quats[s4 + 3]];
        velocity = [vx, vy, vz];
        speed = Math.hypot(vx, vy, vz);
        steerAngle = steerSrc[snapIdx];
      } else if (this._spanBreak[index]) {
        const qa = [quats[i4], quats[i4 + 1], quats[i4 + 2], quats[i4 + 3]];
        const qb = [quats[j4], quats[j4 + 1], quats[j4 + 2], quats[j4 + 3]];
        const vx = lerp(tangents[i3], tangents[j3], alpha);
        const vy = lerp(tangents[i3 + 1], tangents[j3 + 1], alpha);
        const vz = lerp(tangents[i3 + 2], tangents[j3 + 2], alpha);
        position = [
          lerp(this.positions[i3], this.positions[j3], alpha),
          lerp(this.positions[i3 + 1], this.positions[j3 + 1], alpha),
          lerp(this.positions[i3 + 2], this.positions[j3 + 2], alpha),
        ];
        orientation = slerpQuat(qa, qb, alpha);
        velocity = [vx, vy, vz];
        speed = Math.hypot(vx, vy, vz);
        steerAngle = lerp(steerSrc[index], steerSrc[nextIdx], alpha);
      } else {
        const h = (t1 - t0) / 1000;
        const u = alpha;
        const u2 = u * u;
        const u3 = u2 * u;
        const h00 = 2 * u3 - 3 * u2 + 1;
        const h10 = (u3 - 2 * u2 + u) * h;
        const h01 = -2 * u3 + 3 * u2;
        const h11 = (u3 - u2) * h;
        const dh00 = (6 * u2 - 6 * u) / h;
        const dh10 = 3 * u2 - 4 * u + 1;
        const dh11 = 3 * u2 - 2 * u;

        const p0x = this.positions[i3];
        const p0y = this.positions[i3 + 1];
        const p0z = this.positions[i3 + 2];
        const p1x = this.positions[j3];
        const p1y = this.positions[j3 + 1];
        const p1z = this.positions[j3 + 2];
        const m0x = tangents[i3];
        const m0y = tangents[i3 + 1];
        const m0z = tangents[i3 + 2];
        const m1x = tangents[j3];
        const m1y = tangents[j3 + 1];
        const m1z = tangents[j3 + 2];

        const vx = dh00 * (p0x - p1x) + dh10 * m0x + dh11 * m1x;
        const vy = dh00 * (p0y - p1y) + dh10 * m0y + dh11 * m1y;
        const vz = dh00 * (p0z - p1z) + dh10 * m0z + dh11 * m1z;

        position = [
          h00 * p0x + h10 * m0x + h01 * p1x + h11 * m1x,
          h00 * p0y + h10 * m0y + h01 * p1y + h11 * m1y,
          h00 * p0z + h10 * m0z + h01 * p1z + h11 * m1z,
        ];
        velocity = [vx, vy, vz];
        speed = Math.hypot(vx, vy, vz);

        const q0 = [quats[i4], quats[i4 + 1], quats[i4 + 2], quats[i4 + 3]];
        const q1 = [quats[j4], quats[j4 + 1], quats[j4 + 2], quats[j4 + 3]];
        const qa = [this._squadA[i4], this._squadA[i4 + 1], this._squadA[i4 + 2], this._squadA[i4 + 3]];
        const qb = [this._squadB[i4], this._squadB[i4 + 1], this._squadB[i4 + 2], this._squadB[i4 + 3]];
        orientation = squadQuat(q0, q1, qa, qb, u);
        steerAngle = lerp(steerSrc[index], steerSrc[nextIdx], u);
      }
    } else {
      const qa = [
        this.quaternions[i4], this.quaternions[i4 + 1],
        this.quaternions[i4 + 2], this.quaternions[i4 + 3],
      ];
      const qb = [
        this.quaternions[j4], this.quaternions[j4 + 1],
        this.quaternions[j4 + 2], this.quaternions[j4 + 3],
      ];
      position = [
        lerp(this.positions[i3], this.positions[j3], alpha),
        lerp(this.positions[i3 + 1], this.positions[j3 + 1], alpha),
        lerp(this.positions[i3 + 2], this.positions[j3 + 2], alpha),
      ];
      orientation = slerpQuat(qa, qb, alpha);
      velocity = [
        lerp(this.velocities[i3], this.velocities[j3], alpha),
        lerp(this.velocities[i3 + 1], this.velocities[j3 + 1], alpha),
        lerp(this.velocities[i3 + 2], this.velocities[j3 + 2], alpha),
      ];
      speed = lerp(this.speeds[index], this.speeds[nextIdx], alpha);
      steerAngle = lerp(this.steerAngles[index], this.steerAngles[nextIdx], alpha);
    }

    const exceedActive = this.exceedFlags
      ? Boolean(this.exceedFlags[baseIdx])
      : false;
    let hasExceedGauge = false;
    let exceedGauge = 0;
    if (this.exceedGauges) {
      hasExceedGauge = true;
      const g0 = this.exceedGauges[index];
      const g1 = this.exceedGauges[nextIdx];
      exceedGauge = Math.abs(g1 - g0) < 600
        ? lerp(g0, g1, alpha)
        : this.exceedGauges[baseIdx];
    }
    const visualState = this.visualStates
      ? unpackVisualState(this.visualStates[baseIdx])
      : null;
    const visualOverrides = visualState && visualState.valid
      ? (visualState.draftOnly
        ? {
            ...(this.fallbackChargerFlags
              ? { chargerActive: Boolean(this.fallbackChargerFlags[baseIdx]) }
              : {}),
            draftActive: visualState.draftActive,
            draftCharging: visualState.draftCharging,
            draftRecorded: visualState.draftRecorded,
          }
        : {
            actionState: visualState.actionState,
            transformState: visualState.transformState,
            chargerActive: visualState.chargerActive,
            ...(visualState.dualBoosterReady > 0
              ? { dualBoosterReady: visualState.dualBoosterReady }
              : {}),
            draftActive: visualState.draftActive,
            draftCharging: visualState.draftCharging,
            draftRecorded: visualState.draftRecorded,
          })
      : (this.fallbackChargerFlags
        ? { chargerActive: Boolean(this.fallbackChargerFlags[baseIdx]) }
        : null);

    return {
      tMs: clamped,
      coordinateFrame: this.coordinateFrame,
      position,
      orientation,
      velocity,
      speed,
      steerAngle,
      ...flagsToSnapshot(baseFlags),
      ...(visualOverrides || {}),
      exceedActive,
      ...(hasExceedGauge ? { hasExceedGauge: true, exceedGauge } : {}),
      hasHudTelemetry: hudBase.hasHudTelemetry,
      gaugeRatio: smoothGauge,
      gaugeCommittedRatio: hudBase.hasHudTelemetry ? gaugeCommittedRatio : 0,
      gaugePendingRatio: hudBase.hasHudTelemetry ? gaugePendingRatio : 0,
      nitroItems: hudBase.nitroItems,
      instantBoostOpportunity: hudBase.instantBoostOpportunity,
      pendingGauge: hudBase.hasHudTelemetry ? gaugePendingRatio > 0.0005 : false,
      released: true,
      lapCompleted: false,
      finished: false,
      wrongWay: !!(baseFlags & GHOST_FLAGS.wrongWay),
    };
  }

  /**
   * Attach official REKART_PHYS `ChargerSystem` fallback flags for legacy non-hydrated
   * Xun replays that predate `webVisualStates` recording. Ignored whenever
   * recorded `visualStates` are already present.
   */
  setFallbackChargerFlags(flags) {
    if (this.visualStates) return false;
    if (flags && flags.length === this.count) {
      this.fallbackChargerFlags = flags instanceof Uint8Array
        ? flags
        : Uint8Array.from(flags, (v) => (v ? 1 : 0));
      return true;
    }
    this.fallbackChargerFlags = null;
    return false;
  }

  /**
   * Nearest recorded frame to a world position.  A bounded nearest-neighbour
   * scan (stride 4 + refine) is cheap for a 30 Hz lap and avoids the hairpin
   * ambiguity of a pure arc-length cursor.
   */
  nearestIndex(position, hint = -1) {
    if (!Array.isArray(position) || position.length !== 3) return -1;
    const px = position[0];
    const py = position[1];
    const pz = position[2];
    let best = -1;
    let bestD = Infinity;
    const test = (i) => {
      const i3 = i * 3;
      const dx = this.positions[i3] - px;
      const dy = this.positions[i3 + 1] - py;
      const dz = this.positions[i3 + 2] - pz;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    };
    if (Number.isInteger(hint) && hint >= 0 && hint < this.count) {
      const lo = Math.max(0, hint - 90);
      const hi = Math.min(this.count - 1, hint + 90);
      for (let i = lo; i <= hi; i += 1) test(i);
      if (bestD <= 60 * 60) {
        for (let i = Math.max(0, best - 6); i <= Math.min(this.count - 1, best + 6); i += 1) {
          test(i);
        }
        return best;
      }
    }
    for (let i = 0; i < this.count; i += 4) test(i);
    for (let i = Math.max(0, best - 4); i <= Math.min(this.count - 1, best + 4); i += 1) {
      test(i);
    }
    return best;
  }

  /**
   * Live delta: `playerLapElapsed - ghostTime(playerPosition)`.
   * Negative = player ahead (green), positive = player behind (red).
   */
  deltaAt(position, lapElapsedMs, hint = -1) {
    const effectiveHint = hint < 0 &&
      Number.isFinite(lapElapsedMs) &&
      this.count > 180 &&
      lapElapsedMs < this.lapTimeMs * 0.25
      ? 0 : hint;
    const index = this.nearestIndex(position, effectiveHint);
    if (index < 0) return { deltaMs: null, index: -1 };
    return {
      deltaMs: lapElapsedMs - this.times[index],
      index,
      ghostTimeMs: this.times[index],
    };
  }
}

/**
 * Derive official REKART_PHYS `ChargerSystem` active flags (`speed_modes.c:550-594`)
 * for legacy non-hydrated Xun replays that lack recorded `webVisualStates`.
 *
 * Strictly gated on proven kart spec parameters (`chargerEligible === true` or
 * `engineGrade === 9`, `chargerSystemboosterUseCount > 0`, `chargerSystemUseTime > 0`):
 * counts each nitro booster activation (nitro slot consumption or non-pad/non-dual
 * `boostActive` rising edge) and activates `chargerActive` for `useTimeMs` when
 * `fc4 === useCount`. Returns `null` for non-Xun karts or tapes with recorded
 * `visualStates`.
 */
function resolveOfficialChargerReplayConfig(playback, kartSpec = null) {
  if (!playback || !(playback.count > 0)) return null;
  const rt = kartSpec && typeof kartSpec === "object"
    ? (kartSpec.runtime && typeof kartSpec.runtime === "object" ? kartSpec.runtime : kartSpec)
    : null;
  if (!rt) return null;
  const useCount = Math.trunc(Number(rt.chargerSystemboosterUseCount) || 0);
  const useTimeMs = Math.round(Number(rt.chargerSystemUseTime) || 0);
  if (!(useCount > 0) || !(useTimeMs > 0)) return null;
  const explicitEligible = rt.chargerEligible !== undefined
    ? Boolean(rt.chargerEligible)
    : (kartSpec && Number.isInteger(kartSpec.engineGrade) ? kartSpec.engineGrade === 9 : true);
  if (!explicitEligible) return null;
  return {
    useCount,
    useTimeMs,
    normalBoosterTimeMs: Math.max(0, Math.round(Number(rt.normalBoosterTimeMs) || 0)),
    teamBoosterTimeMs: Math.max(0, Math.round(Number(rt.teamBoosterTimeMs) || 0)),
  };
}

function simulateOfficialChargerReplay(playback, kartSpec = null) {
  const config = resolveOfficialChargerReplayConfig(playback, kartSpec);
  if (!config) return null;
  const { useCount, useTimeMs, normalBoosterTimeMs, teamBoosterTimeMs } = config;
  const n = playback.count;
  const times = playback.times;
  const activeFlags = new Uint8Array(n);
  const fc4Frames = new Float32Array(n);
  const fractions = new Float32Array(n);
  const expireAt = new Float64Array(n);
  let e60 = 0;
  let fc0 = 0;
  let fc4 = 0;
  let active = false;
  let expireMs = 0;
  let prevBoost = false;
  let prevItems = null;
  let prevActionState = 0;
  let anyActive = false;
  const visualStates = playback.visualStates;
  const hasVisualStates =
    (visualStates instanceof Uint16Array || Array.isArray(visualStates)) &&
    visualStates.length >= n;

  // Recorded `webVisualStates.CHARGER_ACTIVE` bits are the authoritative active
  // window when present (H1): multi-car/catch-up replays (fc8 1.2/1.4/1.8) and
  // 10 -> 3/4 dual downgrades may not match the single-car simplified timer.
  // Derive contiguous half-open segments [segStartMs, segEndMs) and never let a
  // static useTimeMs guess overwrite the recorded active flag.
  const recordedFlags = hasVisualStates ? new Int8Array(n) : null;
  if (recordedFlags) recordedFlags.fill(-1);
  let hasRecordedValidVisualState = false;
  if (hasVisualStates) {
    for (let i = 0; i < n; i += 1) {
      const vs = unpackVisualState(visualStates[i] || 0);
      if (!vs.valid || vs.draftOnly) continue;
      recordedFlags[i] = vs.chargerActive ? 1 : 0;
      hasRecordedValidVisualState = true;
    }
  }
  const recordedSegments = [];
  const timeSpacings = [];
  for (let k = 1; k < n; k += 1) {
    const dt = (Number(times[k]) || 0) - (Number(times[k - 1]) || 0);
    if (dt > 0) timeSpacings.push(dt);
  }
  timeSpacings.sort((a, b) => a - b);
  const medianSpacingMs = timeSpacings.length > 0
    ? Math.max(1, Math.round(timeSpacings[Math.floor(timeSpacings.length / 2)]))
    : Math.max(1, Math.round(Number(playback.sampleIntervalMs) || 33));
  const firstTimeMs = n > 0 ? Number(times[0]) || 0 : 0;
  const lastTimeMs = n > 0 ? Number(times[n - 1]) || 0 : 0;
  const record = playback.record && typeof playback.record === "object" ? playback.record : null;
  const recordedIntervalMs = record ? Number(record.sampleIntervalMs) : NaN;
  const sampleSpacingMs = Number.isFinite(recordedIntervalMs) && recordedIntervalMs > 0
    ? Math.max(1, Math.round(recordedIntervalMs))
    : medianSpacingMs;
  const tailStepMs = n > 1
    ? Math.max(1, Math.round((Number(times[n - 1]) || 0) - (Number(times[n - 2]) || 0)))
    : sampleSpacingMs;
  const rawFinishTimeMs = record ? Number(record.raceFinishTimeMs) : NaN;
  const finishBoundaryMs = record &&
    record.raceDriverStatus === "finished" &&
    Number.isFinite(rawFinishTimeMs) &&
    rawFinishTimeMs > 0
    ? Math.max(0, Math.round(rawFinishTimeMs))
    : null;
  if (hasRecordedValidVisualState) {
    let i = 0;
    while (i < n) {
      if (recordedFlags[i] !== 1) {
        i += 1;
        continue;
      }
      const startIdx = i;
      while (i < n && recordedFlags[i] === 1) i += 1;
      const endIdx = i;
      const startMs = Number(times[startIdx]) || 0;
      let closed = endIdx < n;
      let endMs = endIdx < n
        ? (Number(times[endIdx]) || 0)
        : lastTimeMs + Math.max(1, tailStepMs || sampleSpacingMs);
      // A synthetic duration freeze frame after a long stationary tail
      // (retired/dnf or early-finish padding without finish metadata) is not a
      // natural CHARGER_ACTIVE falling edge: cap one nominal sample after the
      // last pre-freeze frame and treat the tail as unclosed.
      if (endIdx === n - 1 && n >= 2) {
        const preFreezeMs = Number(times[n - 2]) || 0;
        if (lastTimeMs - preFreezeMs > sampleSpacingMs * 2) {
          endMs = preFreezeMs + sampleSpacingMs;
          closed = false;
        }
      }
      // A finished driver stops recording at its finish edge; touching the
      // finish boundary (including 1-2ms rounding padding) is finish
      // truncation rather than natural useTime exhaustion, so the synthetic
      // duration freeze frame must not stretch a finish-line activation to
      // the end of the whole race or compress it to the truncated span.
      if (finishBoundaryMs !== null && endMs >= finishBoundaryMs) {
        endMs = finishBoundaryMs;
        closed = false;
      }
      if (finishBoundaryMs !== null && startMs >= finishBoundaryMs) {
        continue;
      }
      if (!(endMs > startMs)) {
        if (finishBoundaryMs !== null && endMs <= startMs) continue;
        endMs = startMs + sampleSpacingMs;
        closed = false;
      }
      const visibleSpanMs = endMs - startMs;
      const grantedUseTimeMs = closed
        ? visibleSpanMs
        : Math.max(visibleSpanMs, useTimeMs);
      recordedSegments.push({
        startIdx,
        endIdxExclusive: endIdx,
        startMs,
        endMs,
        visibleEndMs: endMs,
        useTimeMs: grantedUseTimeMs,
        closed,
      });
    }
    // Rebuild activeFlags from the authoritative (possibly finish-capped)
    // segments so a synthetic freeze-frame bit never reports active after
    // the driver's visible window.
    activeFlags.fill(0);
    anyActive = recordedSegments.length > 0;
    if (anyActive) {
      for (let i = 0; i < n; i += 1) {
        const t = Number(times[i]) || 0;
        if (recordedSegments.some((seg) => t >= seg.startMs && t < seg.endMs)) {
          activeFlags[i] = 1;
        }
      }
    }
  }
  const sampleToleranceMs = sampleSpacingMs;

  let state34StartMs = 0;
  let state34Active = false;
  let preDualState = 0;
  let preDualStartMs = 0;
  let preDualItems = null;
  let prevRecordedActive = false;

  for (let i = 0; i < n; i += 1) {
    const tMs = Number(times[i]) || 0;
    if (!hasRecordedValidVisualState && active && expireMs > 0 && tMs > expireMs) {
      active = false;
      expireMs = 0;
      fc4 = 0;
    }
    const fl = playback.flags[i] || 0;
    const isBoost = (fl & GHOST_FLAGS.boostActive) !== 0;
    const isPad = (fl & GHOST_FLAGS.padBoost) !== 0;
    const hud = unpackHudTelemetry(playback.reserved[i] || 0);
    const curItems = hud.hasHudTelemetry ? hud.nitroItems : null;
    const vs = hasVisualStates ? unpackVisualState(visualStates[i] || 0) : null;
    const validVisual = Boolean(vs && vs.valid && !vs.draftOnly);
    const recordedActive = hasRecordedValidVisualState
      ? (validVisual ? vs.chargerActive === true : null)
      : null;
    const actionState = validVisual ? vs.actionState : null;

    let boosterGrant = false;
    if (actionState !== null) {
      // REKART_PHYS `charger_on_booster` / action grant (`step_core.c`
      // state-3/4 side effects, `speed_modes.c`): e60 and (while FBA && !FBB)
      // fc4 increment only for an applied action state 3 or 4 grant. Drift
      // boosts (actionState 2), dual boosters (10), pads (13..16), and
      // ordinary boostActive flags do not advance ChargerSystem charge.
      // A recorded grant is a non-refresh entry into the 3/4 state set;
      // a held state 3/4 window spans many samples and is one grant.
      const isState34 = actionState === 3 || actionState === 4;
      const prevState34 = prevActionState === 3 || prevActionState === 4;
      if (actionState === 10 && prevState34) {
        preDualState = prevActionState;
        preDualStartMs = state34Active ? state34StartMs : tMs;
        preDualItems = curItems;
      }
      if (isState34) {
        if (!prevState34) {
          // C `step_apply_dual_booster` low-speed downgrade restores the saved
          // prior action state 3/4 directly without apply_grant (no e60/fc4
          // increment, no nitro item spend). Do not count 3/4 -> 10 -> 3/4
          // inside the original booster window as a second booster grant.
          let downgradeEdge = false;
          if (prevActionState === 10 && preDualState === actionState) {
            const windowMs = preDualState === 4
              ? (teamBoosterTimeMs > 0 ? teamBoosterTimeMs : normalBoosterTimeMs)
              : normalBoosterTimeMs;
            const itemsIntact =
              (preDualItems === null || curItems === null || curItems >= preDualItems) &&
              !(prevItems !== null && curItems !== null && curItems < prevItems);
            const insideWindow = windowMs > 0 &&
              tMs >= preDualStartMs &&
              tMs - preDualStartMs <= windowMs + sampleToleranceMs;
            if (itemsIntact && insideWindow) downgradeEdge = true;
          }
          boosterGrant = !downgradeEdge;
          if (boosterGrant) {
            state34StartMs = tMs;
            state34Active = true;
          }
        }
      } else if (actionState !== 10) {
        state34Active = false;
        preDualState = 0;
        preDualItems = null;
      }
      if (actionState !== 10 && prevActionState === 10) {
        preDualState = 0;
        preDualItems = null;
      }
      prevActionState = actionState;
    } else {
      // Legacy tape without recorded visual states: no actionState exists,
      // so fall back to the recorded booster flag edges (historical path).
      state34Active = false;
      preDualState = 0;
      preDualItems = null;
      prevActionState = 0;
      const itemConsumed =
        prevItems !== null &&
        curItems !== null &&
        curItems < prevItems &&
        isBoost &&
        !isPad;
      const boostRising = isBoost && !prevBoost && !isPad;
      boosterGrant = itemConsumed || boostRising;
    }

    if (hasRecordedValidVisualState) {
      const recActive = recordedActive === true;
      // Synchronize fc4 on both CHARGER_ACTIVE edges so one counting drift
      // cannot pollute the rest of the recording; falling edge corresponds to
      // C release() clearing fc4 before this frame's grant.
      if (prevRecordedActive && !recActive) fc4 = 0;
      if (recActive) {
        if (!prevRecordedActive) fc4 = 0;
        fc4 = 0;
        activeFlags[i] = 1;
        fc4Frames[i] = 0;
        fractions[i] = 0;
        expireAt[i] = 0;
        anyActive = true;
      } else {
        if (boosterGrant) {
          e60 += 1;
          fc4 += 1;
        }
        activeFlags[i] = 0;
        fc4Frames[i] = fc4;
        fractions[i] = Math.min(1, fc4 / useCount);
        expireAt[i] = 0;
      }
      prevRecordedActive = recActive;
    } else {
      if (boosterGrant) {
        e60 += 1;
        if (!active) fc4 += 1;
        if (
          !active &&
          useCount > 0 &&
          e60 > 0 &&
          Math.floor(e60 / useCount) > fc0 &&
          expireMs <= tMs &&
          fc4 === useCount
        ) {
          active = true;
          fc0 += 1;
          expireMs = tMs + useTimeMs;
          fc4 = 0;
        }
      }
      activeFlags[i] = active ? 1 : 0;
      expireAt[i] = expireMs;
      fc4Frames[i] = fc4;
      fractions[i] = Math.min(1, fc4 / useCount);
      if (active) anyActive = true;
    }
    prevBoost = isBoost;
    if (curItems !== null) prevItems = curItems;
  }

  function locate(tMs) {
    if (!(n > 0)) return -1;
    if (tMs <= Number(times[0])) return 0;
    if (tMs >= Number(times[n - 1])) return n - 1;
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (Number(times[mid]) <= tMs) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  function findRecordedSegment(tMs) {
    for (let i = 0; i < recordedSegments.length; i += 1) {
      const seg = recordedSegments[i];
      if (tMs >= seg.startMs && tMs < seg.endMs) return seg;
    }
    return null;
  }

  const timeline = {
    visible: true,
    useCount,
    useTimeMs,
    count: n,
    activeFlags,
    anyActive,
    recordedSegments,
    usesRecordedVisualStates: hasRecordedValidVisualState,
    sampleAt(tMs) {
      const t = Number.isFinite(Number(tMs)) ? Number(tMs) : 0;
      if (hasRecordedValidVisualState) {
        const seg = findRecordedSegment(t);
        if (seg) {
          const elapsedMs = Math.max(0, t - seg.startMs);
          const remainingMs = Math.max(0, seg.useTimeMs - elapsedMs);
          return {
            active: remainingMs > 0,
            fraction: 0,
            fc4: 0,
            useCount,
            remainingMs,
            elapsedMs,
            useTimeMs: seg.useTimeMs,
          };
        }
        const idx = locate(t);
        if (idx < 0) {
          return { active: false, fraction: 0, fc4: 0, useCount, remainingMs: 0, elapsedMs: 0, useTimeMs };
        }
        const fc4Now = Math.max(0, Math.trunc(fc4Frames[idx] || 0));
        return {
          active: false,
          fraction: Math.max(0, Math.min(1, fractions[idx] || 0)),
          fc4: fc4Now,
          useCount,
          remainingMs: 0,
          elapsedMs: 0,
          useTimeMs,
        };
      }
      const idx = locate(t);
      if (idx < 0) {
        return { active: false, fraction: 0, fc4: 0, useCount, remainingMs: 0, elapsedMs: 0, useTimeMs };
      }
      let activeNow = activeFlags[idx] !== 0;
      const exp = expireAt[idx] || 0;
      // Consistent half-open active window [start, expire): never report
      // active=true with remainingMs=0 (which would light a zero-width bar).
      if (activeNow && exp > 0 && t >= exp) {
        activeNow = false;
      }
      const fc4Now = activeNow ? 0 : Math.trunc(fc4Frames[idx] || 0);
      const fraction = activeNow ? 0 : Math.max(0, Math.min(1, fractions[idx] || 0));
      const remainingMs = activeNow && exp > 0 ? Math.max(0, exp - t) : 0;
      return {
        active: activeNow,
        fraction,
        fc4: fc4Now,
        useCount,
        remainingMs,
        elapsedMs: activeNow ? Math.max(0, useTimeMs - remainingMs) : 0,
        useTimeMs,
      };
    },
  };
  return { timeline, activeFlags, anyActive };
}

/**
 * Official REKART_PHYS `ChargerSystem` gauge timeline for replay telemetry:
 * exposes per-frame charge progress (`fc4 / useCount`) and active window
 * derived from the recorded booster events + proven kart spec parameters.
 * Returns null for non-Xun / dormant karts (fail-closed, no fabricated gauge).
 */
export function createOfficialChargerTimeline(playback, kartSpec = null) {
  const sim = simulateOfficialChargerReplay(playback, kartSpec);
  return sim ? sim.timeline : null;
}

/**
 * Apply one `createOfficialChargerTimeline` sample to a replay frame. Shared by
 * hub-live-replay and Exhibit Replay so timeline -> frame telemetry mapping has
 * a single implementation (H7).
 */
export function applyOfficialChargerTimelineToFrame(frame, timeline, tMs) {
  if (!frame || typeof frame !== "object" || !timeline || typeof timeline.sampleAt !== "function") {
    return frame;
  }
  const sample = timeline.sampleAt(tMs);
  const useTimeMs = Math.max(0, Number(sample.useTimeMs ?? timeline.useTimeMs) || 0);
  const useCount = Math.max(0, Math.trunc(Number(sample.useCount ?? timeline.useCount) || 0));
  const remainingMs = Math.max(0, Number(sample.remainingMs) || 0);
  const active = Boolean(sample.active) && remainingMs > 0 && useTimeMs > 0;
  const elapsedMs = active
    ? Math.max(0, Number.isFinite(Number(sample.elapsedMs))
      ? Number(sample.elapsedMs)
      : useTimeMs - remainingMs)
    : 0;
  const fc4 = active ? 0 : Math.max(0, Math.trunc(Number(sample.fc4) || 0));
  const fraction = active || !(useCount > 0)
    ? 0
    : Math.max(0, Math.min(1, Number(sample.fraction) || 0));
  const nextRemainingMs = active ? remainingMs : 0;
  if (
    Boolean(frame.chargerActive) === active &&
    Number(frame.chargerRemainingMs) === nextRemainingMs &&
    Number(frame.chargerUseTimeMs) === useTimeMs &&
    Number(frame.chargerUseCount) === useCount &&
    Number(frame.chargerElapsedMs) === elapsedMs &&
    Number(frame.chargerFc4) === fc4 &&
    Number(frame.chargerFraction) === fraction
  ) {
    return frame;
  }
  return {
    ...frame,
    chargerActive: active,
    chargerRemainingMs: nextRemainingMs,
    chargerUseTimeMs: useTimeMs,
    chargerUseCount: useCount,
    chargerElapsedMs: elapsedMs,
    chargerFc4: fc4,
    chargerFraction: fraction,
  };
}

export function deriveOfficialChargerFlagsForReplay(playback, kartSpec = null) {
  if (!playback || !(playback.count > 0) || playback.visualStates) return null;
  const sim = simulateOfficialChargerReplay(playback, kartSpec);
  if (!sim || !sim.anyActive) return null;
  return sim.activeFlags;
}

/** Official REKART_PHYS continuous draft charge window (`slipStream` static default). */
export const REPLAY_DRAFT_CHARGE_MS = DRAFT_STATIC_CONFIG.slipstreamMs;

/**
 * Build a per-actor replay Draft timeline from recorded `webVisualStates`
 * (`DRAFT_ACTIVE` / `DRAFT_CHARGING` / `DRAFT_TELEMETRY` bits).
 *
 * Minimal no-format-change scheme: charging progress is derived from the
 * recorded charging-state span against the proven 2500 ms `slipStream` window
 * (33 ms sample quantization). Runs are half-open `[start, end)` spans capped
 * at the driver finish boundary (`raceFinishTimeMs`), after one nominal sample
 * across a long synthetic freeze gap, and at the last recorded timestamp for
 * open-ended tails, so finished/padded karts never hold active/charging FX.
 * Active-only tapes without `DRAFT_TELEMETRY` (e.g. online remote peers) emit
 * `recorded: false` / `visible: false` so the study meter stays fail-closed
 * (`—`) while the 3D slipstream wave still receives finish/freeze/tail bounds.
 * Returns null when the tape carries neither draft telemetry nor active-only
 * draft bits (legacy/`.ksv`/single-car Time Attack) so callers fail closed.
 */
export function createReplayDraftTimeline(playback) {
  if (!playback || !(playback.count > 0)) return null;
  const n = playback.count;
  const visualStates = playback.visualStates;
  if (
    !(visualStates instanceof Uint16Array || Array.isArray(visualStates)) ||
    visualStates.length < n
  ) {
    return null;
  }
  const times = playback.times;
  if (!times || times.length < n) return null;
  const activeFlags = new Uint8Array(n);
  const chargingFlags = new Uint8Array(n);
  let anyTelemetryRecorded = false;
  let anyActiveOnly = false;
  for (let i = 0; i < n; i += 1) {
    const vs = unpackVisualState(visualStates[i] || 0);
    if (!vs.valid) continue;
    if (vs.draftRecorded) {
      anyTelemetryRecorded = true;
      const active = vs.draftActive === true;
      activeFlags[i] = active ? 1 : 0;
      chargingFlags[i] = !active && vs.draftCharging === true ? 1 : 0;
    } else if (vs.draftActive === true) {
      anyActiveOnly = true;
      activeFlags[i] = 1;
    }
  }
  if (!anyTelemetryRecorded && !anyActiveOnly) return null;

  const timeSpacings = [];
  for (let i = 1; i < n; i += 1) {
    const dt = (Number(times[i]) || 0) - (Number(times[i - 1]) || 0);
    if (dt > 0) timeSpacings.push(dt);
  }
  timeSpacings.sort((a, b) => a - b);
  const medianSpacingMs = timeSpacings.length > 0
    ? Math.max(1, Math.round(timeSpacings[Math.floor(timeSpacings.length / 2)]))
    : 33;
  const record = playback.record && typeof playback.record === "object" ? playback.record : null;
  const recordedIntervalMs = record ? Number(record.sampleIntervalMs) : NaN;
  const sampleSpacingMs = Number.isFinite(recordedIntervalMs) && recordedIntervalMs > 0
    ? Math.max(1, Math.round(recordedIntervalMs))
    : medianSpacingMs;
  const rawFinishTimeMs = record ? Number(record.raceFinishTimeMs) : NaN;
  const finishBoundaryMs = record &&
    record.raceDriverStatus === "finished" &&
    Number.isFinite(rawFinishTimeMs) &&
    rawFinishTimeMs > 0
    ? Math.max(0, Math.round(rawFinishTimeMs))
    : null;
  const lastTimeMs = Number(times[n - 1]) || 0;

  const buildRuns = (flags) => {
    const runs = [];
    let i = 0;
    while (i < n) {
      if (!flags[i]) {
        i += 1;
        continue;
      }
      const startIdx = i;
      while (i < n && flags[i]) i += 1;
      const endIdxExclusive = i;
      const startMs = Number(times[startIdx]) || 0;
      let endMs;
      let closed = endIdxExclusive < n;
      if (closed) {
        const nextMs = Number(times[endIdxExclusive]) || startMs;
        const lastRunMs = Number(times[endIdxExclusive - 1]) || startMs;
        endMs = nextMs;
        // A long synthetic freeze gap before the final appended frame is not a
        // natural falling edge: cap one nominal sample after the last state frame.
        if (endIdxExclusive === n - 1 && nextMs - lastRunMs > sampleSpacingMs * 2) {
          endMs = lastRunMs + sampleSpacingMs;
          closed = false;
        }
      } else {
        // Open-ended final sample: never persist past the last recorded sample.
        endMs = lastTimeMs;
        closed = false;
      }
      if (finishBoundaryMs !== null) {
        if (startMs >= finishBoundaryMs) continue;
        if (endMs > finishBoundaryMs) endMs = finishBoundaryMs;
      }
      if (endMs > startMs) {
        runs.push({ startMs, endMs, startIdx, endIdxExclusive, closed });
      }
    }
    return runs;
  };
  const activeRuns = buildRuns(activeFlags);
  const chargingRuns = anyTelemetryRecorded ? buildRuns(chargingFlags) : [];
  const locateRun = (runs, tMs) => {
    let lo = 0;
    let hi = runs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const run = runs[mid];
      if (tMs < run.startMs) hi = mid - 1;
      else if (tMs >= run.endMs) lo = mid + 1;
      else return run;
    }
    return null;
  };
  if (!anyTelemetryRecorded) {
    return {
      count: n,
      recorded: false,
      activeFlags,
      chargingFlags,
      activeRuns,
      chargingRuns,
      sampleAt(tMs) {
        const t = Math.max(0, Number(tMs) || 0);
        const activeRun = locateRun(activeRuns, t);
        return {
          visible: false,
          active: Boolean(activeRun),
          charging: false,
          chargeFrac: 0,
          activeRemainFrac: 0,
        };
      },
    };
  }
  return {
    count: n,
    recorded: true,
    activeFlags,
    chargingFlags,
    activeRuns,
    chargingRuns,
    sampleAt(tMs) {
      const t = Math.max(0, Number(tMs) || 0);
      const activeRun = locateRun(activeRuns, t);
      if (activeRun) {
        const spanMs = activeRun.endMs - activeRun.startMs;
        const activeRemainFrac = spanMs > 0
          ? Math.max(0, Math.min(1, (activeRun.endMs - t) / spanMs))
          : 0;
        return {
          visible: true,
          active: true,
          charging: false,
          chargeFrac: 0,
          activeRemainFrac,
        };
      }
      const chargingRun = locateRun(chargingRuns, t);
      if (chargingRun) {
        const startMs = Number(times[chargingRun.startIdx]) || 0;
        // Reuse the cross-stack official charge-progress helper (same 2500ms
        // slipStream window/float32 semantics as live sessions and RL) instead
        // of a second formula.
        const chargeFrac = computeDraftChargeFrac(
          {
            chargingVisual: true,
            chargeStartMs: ((DRAFT_NATIVE_CLOCK_ORIGIN_MS + startMs) >>> 0),
          },
          ((DRAFT_NATIVE_CLOCK_ORIGIN_MS + t) >>> 0),
          REPLAY_DRAFT_CHARGE_MS,
        );
        return {
          visible: true,
          active: false,
          charging: true,
          chargeFrac,
          activeRemainFrac: 0,
        };
      }
      return {
        visible: true,
        active: false,
        charging: false,
        chargeFrac: 0,
        activeRemainFrac: 0,
      };
    },
  };
}

/**
 * Apply the recorded Draft timeline onto a replay frame (single source for
 * hub-live-replay / ReplayStudyPlayer telemetry). Legacy frames without the
 * marker stay `draftVisible=false` (`—`) while preserving any recorded
 * active-only bit for the 3D slipstream wave.
 */
export function applyReplayDraftTimelineToFrame(frame, timeline, tMs) {
  if (!frame || typeof frame !== "object") return frame;
  if (!timeline || typeof timeline.sampleAt !== "function") {
    if (
      frame.draftVisible === false &&
      frame.draftCharging === false &&
      frame.draftChargeFrac === 0 &&
      frame.draftActiveRemainFrac === 0
    ) {
      return frame;
    }
    return {
      ...frame,
      draftVisible: false,
      draftCharging: false,
      draftChargeFrac: 0,
      draftActiveRemainFrac: 0,
    };
  }
  const sample = timeline.sampleAt(tMs);
  return {
    ...frame,
    draftVisible: sample.visible === true,
    draftActive: sample.active === true,
    draftCharging: sample.charging === true,
    draftChargeFrac: Math.max(0, Math.min(1, Number(sample.chargeFrac) || 0)),
    draftActiveRemainFrac: sample.active === true
      ? Math.max(0, Math.min(1, Number(sample.activeRemainFrac) || 0))
      : 0,
  };
}

/**
 * Resolve follow-cam HUD Exceed bar telemetry for any replay frame (hydrated
 * `RichReplayTimeline` or non-hydrated `GhostPlayback` carrying recorded
 * `exceedGauge` from `.ksvx` / `rekart-race-replay`).
 *
 * Strictly H1-compliant: non-hydrated frames without recorded `exceedGauge`
 * (e.g. `.ksv` imports or legacy records lacking `ksvxExtra`/`ksvxFrames`) keep
 * `exceedVisible = false` rather than fabricating a fake gauge.
 */
export function resolveReplayExceedTelemetry(frame, kartSpec = null) {
  if (!frame || typeof frame !== "object") {
    return {
      exceedVisible: false,
      exceedFraction: 0,
      exceedMinRatio: 0.35,
      exceedUsable: false,
      exceedActive: false,
    };
  }
  if (frame.hasRichPhysics) {
    const exceedVisible = Boolean(frame.exceedVisible);
    return {
      exceedVisible,
      exceedFraction: exceedVisible ? clamp01(Number(frame.exceedFraction) || 0) : 0,
      exceedMinRatio: exceedVisible ? clamp01(Number(frame.exceedMinRatio) || 0.35) : 0.35,
      exceedUsable: exceedVisible && Boolean(frame.exceedUsable),
      exceedActive: exceedVisible && Boolean(frame.exceedActive),
    };
  }
  if (!frame.hasExceedGauge) {
    return {
      exceedVisible: false,
      exceedFraction: 0,
      exceedMinRatio: 0.35,
      exceedUsable: false,
      exceedActive: false,
    };
  }
  const rt = kartSpec && typeof kartSpec === "object"
    ? (kartSpec.runtime && typeof kartSpec.runtime === "object" ? kartSpec.runtime : kartSpec)
    : null;
  const rawCap = Number(rt?.instAccelGaugeLength);
  if (!Number.isFinite(rawCap) || rawCap <= 0) {
    return {
      exceedVisible: false,
      exceedFraction: 0,
      exceedMinRatio: 0.35,
      exceedUsable: false,
      exceedActive: false,
    };
  }
  const exceedGauge = Math.max(0, Math.min(rawCap, Number(frame.exceedGauge) || 0));
  const rawMinUsable = Number(rt?.instAccelGaugeMinUsable);
  const exceedMinUsable = Number.isFinite(rawMinUsable) && rawMinUsable > 0
    ? Math.min(rawCap, rawMinUsable)
    : rawCap * 0.3;
  const exceedFraction = clamp01(exceedGauge / rawCap);
  const exceedMinRatio = clamp01(exceedMinUsable / rawCap);
  const exceedActive = Boolean(frame.exceedActive);
  const exceedUsable = exceedActive || exceedGauge >= exceedMinUsable - 1e-3;
  return {
    exceedVisible: true,
    exceedFraction,
    exceedMinRatio,
    exceedUsable,
    exceedActive,
  };
}

export function createGhostPlayback(record, options) {
  return new GhostPlayback(record, options);
}

export { GHOST_FRAME_STRIDE };
