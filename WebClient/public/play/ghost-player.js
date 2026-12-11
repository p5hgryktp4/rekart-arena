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
 * Low-rate tapes (e.g. 10 Hz REKART_PHYS `.ksv` imports, `sampleIntervalMs >= 50`)
 * automatically use discontinuity-safe C1 Cubic Hermite position interpolation
 * (vector Catmull-Rom XY with stationary/wall-bounce/overshoot guards + PCHIP
 * monotone Z), analytic velocity derivative, and C1 SQUAD quaternion splines
 * so playback renders smoothly at 60/120/144 Hz and slow-motion without
 * mutating or bloating the raw 10 Hz keyframes.
 */

import {
  COORDINATE_FRAME_NATIVE,
  COORDINATE_FRAME_WEB_MIRRORED,
} from "../engine/coord-frame.js";
import {
  frameCount,
  flagsToSnapshot,
  GHOST_FRAME_STRIDE,
  GHOST_FLAGS,
  readFrame,
  unpackHudTelemetry,
  validateGhostRecord,
} from "./ghost-schema.js";

const CUBIC_AUTO_INTERVAL_MS = 50;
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
    const buffer = record.frameBuffer;
    for (let i = 0; i < count; i += 1) {
      const frame = readFrame(buffer, i);
      this.times[i] = frame.tMs;
      this.positions.set(frame.position, i * 3);
      this.quaternions.set(frame.orientation, i * 4);
      this.velocities.set(frame.velocity, i * 3);
      this.speeds[i] = frame.speed;
      this.steerAngles[i] = frame.steerAngle;
      this.flags[i] = frame.flags;
      this.reserved[i] = frame.reserved || 0;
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
      const arr = new Uint8Array(count);
      let any = false;
      for (let i = 0; i < count; i += 1) {
        const kf = record.ksvxFrames[i];
        if (Array.isArray(kf) && kf[19]) {
          arr[i] = 1;
          any = true;
        }
      }
      if (any) this.exceedFlags = arr;
    }
    this._cursor = 0;
    this._cursorTime = 0;

    const interpOpt = options && typeof options.interpolation === "string"
      ? options.interpolation : "auto";
    this._isKsvRecord = record.physicsBackend === "ksv-original" || Boolean(record.ksvMeta);
    const autoCubic = this._isKsvRecord ||
      (Number(record.sampleIntervalMs) >= CUBIC_AUTO_INTERVAL_MS);
    const useCubic = count >= 3 &&
      (interpOpt === "cubic" || (interpOpt === "auto" && autoCubic));
    this.interpolationMode = useCubic ? "cubic" : "linear";
    this._useLinearHermiteZ = !useCubic && interpOpt !== "linear" && !this._isKsvRecord;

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
    const smoothGauge = (hud0.hasHudTelemetry && hud1.hasHudTelemetry && Math.abs(hud1.gaugeRatio - hud0.gaugeRatio) < 0.5)
      ? lerp(hud0.gaugeRatio, hud1.gaugeRatio, alpha)
      : hudBase.gaugeRatio;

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
      const x0 = this.positions[i3];
      const y0 = this.positions[i3 + 1];
      const z0 = this.positions[i3 + 2];
      const x1 = this.positions[j3];
      const y1 = this.positions[j3 + 1];
      const z1 = this.positions[j3 + 2];
      const vz0 = this.velocities[i3 + 2];
      const vz1 = this.velocities[j3 + 2];
      let pz = lerp(z0, z1, alpha);
      let vz = lerp(vz0, vz1, alpha);
      // Bounded velocity-Hermite Z on sharp high-rate landing/jump spans so
      // 30 Hz `.ksvx` tapes preserve suspension compression valleys without
      // clipping or overshoot.
      const h = (t1 - t0) / 1000;
      if (
        this._useLinearHermiteZ &&
        index < this.count - 1 &&
        h >= 0.005 &&
        h <= 0.08 &&
        Math.abs(vz1 - vz0) > 2.0 &&
        Math.hypot(x1 - x0, y1 - y0, z1 - z0) < h * TELEPORT_SPEED_THRESHOLD_MPS
      ) {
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
        const rawZ = h00 * z0 + h10 * vz0 + h01 * z1 + h11 * vz1;
        const loZ = Math.min(z0, z1) - 0.45;
        const hiZ = Math.max(z0, z1) + 0.45;
        pz = rawZ < loZ ? loZ : (rawZ > hiZ ? hiZ : rawZ);
        const rawVz = dh00 * (z0 - z1) + dh10 * vz0 + dh11 * vz1;
        const loVz = Math.min(vz0, vz1) - 8.0;
        const hiVz = Math.max(vz0, vz1) + 8.0;
        vz = rawVz < loVz ? loVz : (rawVz > hiVz ? hiVz : rawVz);
      }
      position = [
        lerp(x0, x1, alpha),
        lerp(y0, y1, alpha),
        pz,
      ];
      orientation = slerpQuat(qa, qb, alpha);
      velocity = [
        lerp(this.velocities[i3], this.velocities[j3], alpha),
        lerp(this.velocities[i3 + 1], this.velocities[j3 + 1], alpha),
        vz,
      ];
      speed = lerp(this.speeds[index], this.speeds[nextIdx], alpha);
      steerAngle = lerp(this.steerAngles[index], this.steerAngles[nextIdx], alpha);
    }

    const exceedActive = this.exceedFlags
      ? Boolean(this.exceedFlags[alpha < 0.5 ? index : nextIdx])
      : false;

    return {
      tMs: clamped,
      coordinateFrame: this.coordinateFrame,
      position,
      orientation,
      velocity,
      speed,
      steerAngle,
      ...flagsToSnapshot(baseFlags),
      exceedActive,
      hasHudTelemetry: hudBase.hasHudTelemetry,
      gaugeRatio: smoothGauge,
      nitroItems: hudBase.nitroItems,
      instantBoostOpportunity: hudBase.instantBoostOpportunity,
      pendingGauge: hudBase.pendingGauge,
      released: true,
      lapCompleted: false,
      finished: false,
      wrongWay: !!(baseFlags & GHOST_FLAGS.wrongWay),
    };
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

export function createGhostPlayback(record, options) {
  return new GhostPlayback(record, options);
}

export { GHOST_FRAME_STRIDE };
