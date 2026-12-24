/**
 * ReKart Arena Portal — 100% Original Procedural 3D Clay-Contour Kart Driving Demo.
 *
 * Pure ES module with zero external dependencies and zero third-party/commercial assets.
 * Features:
 *   - True 3D curvilinear elevated highway spline (banked S-hairpins, 3D curbs,
 *     guardrails, corner chevrons, overhead sector arches, distant skyline)
 *   - True 3D spring-damped chase camera with drift slip lag & nitro FOV surge
 *   - 100% original procedural 3D open-wheel kart & leaning helmeted driver
 *     rendered with directional cel-shading + crisp dark architectural ink contours
 *   - Authentic kart-racing maneuver loop (straight -> drift & charge -> counter-steer
 *     -> double mini-boost -> full nitro + Exceed -> smooth seamless handover)
 *   - 3D world-space tire skid marks, smoke puffs, sparks, twin exhaust flames,
 *     and clipped 3D spatial AI perception overlay (lookahead racing ribbon + 9 wall rays)
 */

const smoothstep = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const lerp = (a, b, t) => a + (b - a) * t;

const LOOP_LENGTH_M = 840; // Full 2-corner closed S-circuit length in meters
const HALF_LOOP_M = LOOP_LENGTH_M / 2;

/**
 * Spatial track curvature (rad/m) & gentle elevation slope at track distance `worldS`.
 * Two symmetric sweeping elevated hairpins separated by fast overpass straights:
 *   [0, 420m)   : Right sweeping hairpin (+curve)
 *   [420, 840m) : Left sweeping hairpin  (-curve)
 */
function sampleTrackSpline(worldS) {
  const sLoop = ((worldS % LOOP_LENGTH_M) + LOOP_LENGTH_M) % LOOP_LENGTH_M;
  const halfIdx = sLoop < HALF_LOOP_M ? 0 : 1;
  const dir = halfIdx === 0 ? 1 : -1;
  const lu = (sLoop % HALF_LOOP_M) / HALF_LOOP_M; // [0, 1)

  // Sweeping hairpin peaks cleanly during lu in [0.14, 0.56]
  let curvMag = 0;
  if (lu >= 0.10 && lu <= 0.62) {
    const enter = smoothstep(0.10, 0.25, lu);
    const exit = 1 - smoothstep(0.45, 0.62, lu);
    curvMag = enter * exit * 0.0245;
  }

  // Subtle elevated highway crest & dip for genuine 3D depth
  const slope = Math.sin((lu * Math.PI * 2) - 0.5) * 0.036;
  return {
    curvature: curvMag * dir,
    slope,
    halfIdx,
    dir,
    lu,
  };
}

/**
 * Pure deterministic driving maneuver & key state evaluator for normalized loop `u` in [0, 1).
 * Exported for unit verification and browser rendering.
 */
export function evaluateDrivingDemoFrame(uRaw) {
  const u = ((Number(uRaw) % 1) + 1) % 1;
  const halfIdx = u < 0.5 ? 0 : 1;
  const dir = halfIdx === 0 ? 1 : -1; // +1 right corner (Human), -1 left corner (AI)
  const autoDriver = halfIdx === 0 ? "human" : "ai";
  const lu = (u * 2) % 1;

  // Map normalized phase smoothly onto the 420m half-circuit so drift peaks right at the 3D hairpin
  const worldS = halfIdx * HALF_LOOP_M + lu * HALF_LOOP_M;
  const sp = sampleTrackSpline(worldS);

  let phase = "straight";
  let slipMag = 0;       // drift body yaw magnitude (radians)
  let steerMag = 0;      // front wheel steer angle (-1..+1 relative to turnDir)
  let drift = 0;
  let speedKmh = 212;
  let gauge = 0.22;
  let miniBoost = 0;
  let miniPulseIdx = 0;
  let nitro = 0;
  let exceed = 0;
  let kartLatMag = 0;    // lateral offset in meters (-5..+5)
  const keys = {
    up: true,
    down: false,
    left: false,
    right: false,
    shift: false,
    ctrl: false,
    exceed: false,
  };

  if (lu < 0.14) {
    // Approach straight: swing slightly wide to set up outside-inside apex entry
    const p = lu / 0.14;
    phase = "straight";
    speedKmh = lerp(212, 234, smoothstep(0, 1, p));
    kartLatMag = lerp(0, -1.6, smoothstep(0.25, 1.0, p));
    steerMag = smoothstep(0.65, 1.0, p) * 0.35;
    gauge = 0.22;
  } else if (lu < 0.42) {
    // Deep sweeping hairpin drift & nitro charge
    const p = (lu - 0.14) / 0.28;
    phase = "drift";
    if (dir > 0) keys.right = true;
    else keys.left = true;
    keys.shift = true;
    drift = smoothstep(0, 0.16, p);
    slipMag = lerp(0, 0.58, smoothstep(0, 0.24, p)) * (1 - 0.08 * smoothstep(0.75, 1.0, p));
    steerMag = p < 0.25 ? lerp(0.35, 1.0, p / 0.25) : lerp(1.0, -0.35, smoothstep(0.3, 0.9, p));
    speedKmh = lerp(234, 210, smoothstep(0, 0.85, p));
    gauge = lerp(0.22, 1.0, smoothstep(0.04, 0.94, p));
    kartLatMag = lerp(-1.6, 2.35, smoothstep(0, 0.88, p));
  } else if (lu < 0.52) {
    // Snappy counter-steer straightening out of apex
    const p = (lu - 0.42) / 0.10;
    phase = "counter";
    if (dir > 0) keys.left = true;
    else keys.right = true;
    drift = lerp(1.0, 0.0, smoothstep(0, 0.65, p));
    slipMag = lerp(0.53, 0.05, smoothstep(0, 1, p));
    steerMag = lerp(-0.35, -0.95, smoothstep(0, 0.55, p)) * (1 - smoothstep(0.75, 1, p) * 0.6);
    speedKmh = lerp(210, 219, smoothstep(0, 1, p));
    gauge = 1.0;
    kartLatMag = lerp(2.35, 1.05, smoothstep(0, 1, p));
  } else if (lu < 0.67) {
    // Iconic rhythmic double mini-boost (双喷 / 小喷出弯)
    const p = (lu - 0.52) / 0.15;
    phase = "mini";
    const pulse1 = p < 0.48 ? Math.sin((p / 0.48) * Math.PI) : 0;
    const pulse2 = p >= 0.46 ? Math.sin(((p - 0.46) / 0.54) * Math.PI) : 0;
    miniBoost = Math.max(pulse1 * 0.92, pulse2);
    miniPulseIdx = p < 0.48 ? 1 : 2;
    slipMag = lerp(0.05, 0, smoothstep(0, 0.35, p));
    steerMag = lerp(-0.35, 0, smoothstep(0, 0.4, p));
    speedKmh = lerp(219, 260, smoothstep(0, 0.92, p));
    gauge = 1.0;
    kartLatMag = lerp(1.05, 0, smoothstep(0, 0.72, p));
  } else if (lu < 0.89) {
    // Full Nitro blast + Exceed peak surge
    const p = (lu - 0.67) / 0.22;
    phase = "nitro";
    keys.ctrl = true;
    const isExceed = p >= 0.42 && p <= 0.84;
    keys.exceed = isExceed;
    exceed = isExceed ? Math.sin(((p - 0.42) / 0.42) * Math.PI) : 0;
    nitro = p < 0.12
      ? smoothstep(0, 0.12, p)
      : p > 0.86
        ? 1 - smoothstep(0.86, 1.0, p)
        : 1.0;
    speedKmh = lerp(260, 296, smoothstep(0, 0.68, p));
    gauge = lerp(1.0, 0.22, smoothstep(0.03, 0.95, p));
    kartLatMag = 0;
  } else {
    // Smooth aerodynamic settle into next hairpin straight
    const p = (lu - 0.89) / 0.11;
    phase = "straight";
    speedKmh = lerp(296, 212, smoothstep(0, 1, p));
    gauge = 0.22;
    kartLatMag = 0;
  }

  return {
    u,
    lu,
    worldS,
    autoDriver,
    turnDir: dir,
    phase,
    curve: sp.curvature / 0.0245, // normalized [-1, +1] for unit test compatibility
    curvature: sp.curvature,
    yaw: slipMag * dir,
    steer: steerMag * dir,
    drift,
    speedKmh,
    gauge,
    miniBoost,
    miniPulseIdx,
    nitro,
    exceed,
    kartLat: kartLatMag * dir,
    keys,
  };
}

/* =========================================================================
   LIGHTWEIGHT TRUE-3D ENGINE (MATRICES, PROJECTION, CEL-CONTOUR POLYGONS)
   ========================================================================= */

function vec3Sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vec3Cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vec3Dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vec3Norm(v) {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function rotY(p, rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [p[0] * c + p[2] * s, p[1], -p[0] * s + p[2] * c];
}

function rotX(p, rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c];
}

function rotZ(p, rad) {
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [p[0] * c - p[1] * s, p[0] * s + p[1] * c, p[2]];
}

function shadeHex(litRgb, darkRgb, shade01) {
  const k = Math.max(0, Math.min(1, shade01));
  // Crisp 2.5-tone architectural cel ramp
  const cel = k > 0.62 ? 1.0 : k > 0.34 ? 0.62 : 0.16;
  const r = Math.round(lerp(darkRgb[0], litRgb[0], cel));
  const g = Math.round(lerp(darkRgb[1], litRgb[1], cel));
  const b = Math.round(lerp(darkRgb[2], litRgb[2], cel));
  return `rgb(${r},${g},${b})`;
}

/**
 * Build a convex 3D box mesh (8 vertices, 6 outward-facing quads) centered at `(cx, cy, cz)`.
 */
function makeBoxFaces(cx, cy, cz, sx, sy, sz, litRgb, darkRgb, taperFront = 1.0) {
  const hx = sx * 0.5;
  const hy = sy * 0.5;
  const hz = sz * 0.5;
  const fx = hx * taperFront;
  const v = [
    [cx - hx, cy - hy, cz - hz], // 0 back-bottom-left
    [cx + hx, cy - hy, cz - hz], // 1 back-bottom-right
    [cx + hx, cy + hy, cz - hz], // 2 back-top-right
    [cx - hx, cy + hy, cz - hz], // 3 back-top-left
    [cx - fx, cy - hy, cz + hz], // 4 front-bottom-left
    [cx + fx, cy - hy, cz + hz], // 5 front-bottom-right
    [cx + fx, cy + hy, cz + hz], // 6 front-top-right
    [cx - fx, cy + hy, cz + hz], // 7 front-top-left
  ];
  // Outward normals in left-handed (X=right, Y=up, Z=forward) world using right-hand cross(e1, e2)
  const idx = [
    [3, 7, 6, 2], // top (+Y)
    [0, 4, 7, 3], // left (-X)
    [1, 2, 6, 5], // right (+X)
    [3, 2, 1, 0], // back (-Z, facing chase camera)
    [4, 5, 6, 7], // front (+Z)
  ];
  return idx.map((q) => ({
    pts: q.map((i) => v[i]),
    litRgb,
    darkRgb,
  }));
}

/**
 * Build a 3D racing wheel (octagonal cylinder along X axis) centered at `(cx, cy, cz)`,
 * optionally steered around Y by `steerRad` and spun around X by `spinRad`.
 */
function makeWheelFaces(cx, cy, cz, radius, width, steerRad, spinRad) {
  const hw = width * 0.5;
  const sides = 8;
  const outerRing = [];
  const innerRing = [];
  const hubPosX = [];
  const hubNegX = [];
  for (let i = 0; i < sides; i += 1) {
    const a = (i / sides) * Math.PI * 2 + spinRad;
    const py = Math.sin(a) * radius;
    const pz = Math.cos(a) * radius;
    const hy = Math.sin(a) * radius * 0.54;
    const hz = Math.cos(a) * radius * 0.54;
    const toW = (pt) => {
      const r = steerRad ? rotY(pt, steerRad) : pt;
      return [r[0] + cx, r[1] + cy, r[2] + cz];
    };
    outerRing.push(toW([hw, py, pz]));
    innerRing.push(toW([-hw, py, pz]));
    hubPosX.push(toW([hw + 0.015, hy, hz]));
    hubNegX.push(toW([-hw - 0.015, hy, hz]));
  }
  const faces = [];
  const tireLit = [48, 59, 80];
  const tireDark = [17, 24, 39];
  for (let i = 0; i < sides; i += 1) {
    const j = (i + 1) % sides;
    faces.push({
      pts: [innerRing[i], outerRing[i], outerRing[j], innerRing[j]],
      litRgb: tireLit,
      darkRgb: tireDark,
      stroke: "#090d16",
    });
  }
  // +X sidewall (outward normal = +X) and -X sidewall (outward normal = -X)
  faces.push({
    pts: [...outerRing].reverse(),
    litRgb: [30, 41, 59],
    darkRgb: [15, 23, 42],
    stroke: "#090d16",
  });
  faces.push({
    pts: [...innerRing],
    litRgb: [30, 41, 59],
    darkRgb: [15, 23, 42],
    stroke: "#090d16",
  });
  // Alloy rim hubcap on outward-facing side of the wheel
  faces.push({
    pts: cx >= 0 ? [...hubPosX].reverse() : [...hubNegX],
    litRgb: [236, 242, 250],
    darkRgb: [148, 163, 184],
    stroke: "#0f172a",
  });
  return faces;
}

/**
 * Create a stateful 3D clay-contour renderer instance bound to a Canvas 2D context.
 */
export function createDrivingDemo3DRenderer() {
  const ROAD_HALF_W = 5.4;
  const KERB_W = 0.72;
  const SUN_DIR = vec3Norm([0.42, 0.84, -0.34]);

  // Persistent world-space skid ribbons and 3D particles
  const skidPoints = [];
  const particles = [];
  let prevWorldS = null;
  let totalTravelM = 0;

  // Smooth spring state for chase camera
  let camLatSmooth = 0;
  let camYawSmooth = 0;
  let fovSmooth = 58;

  const HIGHWAY_STEP = 2.0; // 2-meter spatial precision
  const HIGHWAY_MIN_IDX = -6;
  const HIGHWAY_MAX_IDX = 66;
  const highwayPool = Array.from({ length: HIGHWAY_MAX_IDX - HIGHWAY_MIN_IDX + 1 }, (_, k) => ({
    s: (k + HIGHWAY_MIN_IDX) * HIGHWAY_STEP,
    worldS: 0,
    pos: [0, 0, 0],
    heading: 0,
    right: [1, 0, 0],
    fwd: [0, 0, 1],
    curvature: 0,
  }));
  const highwayFramesAccessor = {
    get(i) {
      return highwayPool[i - HIGHWAY_MIN_IDX];
    },
  };
  const highwayHandle = {
    frames: highwayFramesAccessor,
    step: HIGHWAY_STEP,
    minIdx: HIGHWAY_MIN_IDX,
    maxIdx: HIGHWAY_MAX_IDX,
  };

  function writeHighwaySlot(i, worldS, px, py, pz, heading, rx, rz, fx, fz, curvature) {
    const slot = highwayPool[i - HIGHWAY_MIN_IDX];
    slot.worldS = worldS;
    slot.pos[0] = px;
    slot.pos[1] = py;
    slot.pos[2] = pz;
    slot.heading = heading;
    slot.right[0] = rx;
    slot.right[1] = 0;
    slot.right[2] = rz;
    slot.fwd[0] = fx;
    slot.fwd[1] = 0;
    slot.fwd[2] = fz;
    slot.curvature = curvature;
  }

  /**
   * Integrate the true 3D elevated highway frame around `baseWorldS`
   * from `s = -12m` behind the kart to `s = +130m` ahead (zero per-frame allocations).
   */
  function buildHighwayFrames(baseWorldS) {
    // Anchor s = 0 at world origin (0, 0, 0) facing +Z
    writeHighwaySlot(0, baseWorldS, 0, 0, 0, 0, 1, 0, 0, 1, sampleTrackSpline(baseWorldS).curvature);

    // Integrate forward (s > 0)
    let x = 0;
    let y = 0;
    let z = 0;
    let heading = 0;
    for (let i = 1; i <= HIGHWAY_MAX_IDX; i += 1) {
      const ws = baseWorldS + (i - 0.5) * HIGHWAY_STEP;
      const sp = sampleTrackSpline(ws);
      heading += sp.curvature * HIGHWAY_STEP;
      const fx = Math.sin(heading);
      const fz = Math.cos(heading);
      x += fx * HIGHWAY_STEP;
      y += sp.slope * HIGHWAY_STEP;
      z += fz * HIGHWAY_STEP;
      writeHighwaySlot(i, baseWorldS + i * HIGHWAY_STEP, x, y, z, heading, Math.cos(heading), -Math.sin(heading), fx, fz, sp.curvature);
    }

    // Integrate backward (s < 0)
    x = 0;
    y = 0;
    z = 0;
    heading = 0;
    for (let i = -1; i >= HIGHWAY_MIN_IDX; i -= 1) {
      const ws = baseWorldS + (i + 0.5) * HIGHWAY_STEP;
      const sp = sampleTrackSpline(ws);
      heading -= sp.curvature * HIGHWAY_STEP;
      const fx = Math.sin(heading);
      const fz = Math.cos(heading);
      x -= fx * HIGHWAY_STEP;
      y -= sp.slope * HIGHWAY_STEP;
      z -= fz * HIGHWAY_STEP;
      writeHighwaySlot(i, baseWorldS + i * HIGHWAY_STEP, x, y, z, heading, Math.cos(heading), -Math.sin(heading), fx, fz, sp.curvature);
    }

    return highwayHandle;
  }

  function sampleRelativeRoad(highway, sRel) {
    const fIdx = sRel / highway.step;
    const i0 = Math.max(highway.minIdx, Math.min(highway.maxIdx - 1, Math.floor(fIdx)));
    const i1 = i0 + 1;
    const t = Math.max(0, Math.min(1, fIdx - i0));
    const a = highway.frames.get(i0);
    const b = highway.frames.get(i1);
    const heading = lerp(a.heading, b.heading, t);
    return {
      pos: [lerp(a.pos[0], b.pos[0], t), lerp(a.pos[1], b.pos[1], t), lerp(a.pos[2], b.pos[2], t)],
      heading,
      right: [Math.cos(heading), 0, -Math.sin(heading)],
      fwd: [Math.sin(heading), 0, Math.cos(heading)],
    };
  }

  function roadPoint(roadFrame, lat, lift = 0) {
    return [
      roadFrame.pos[0] + roadFrame.right[0] * lat,
      roadFrame.pos[1] + lift,
      roadFrame.pos[2] + roadFrame.right[2] * lat,
    ];
  }

  /**
   * Build 3D perspective camera projection with near-plane polygon clipping.
   */
  function makeCamera(camPos, lookTarget, fovDeg, width, height) {
    const fwd = vec3Norm(vec3Sub(lookTarget, camPos));
    const worldUp = [0, 1, 0];
    const right = vec3Norm(vec3Cross(worldUp, fwd));
    const up = vec3Cross(fwd, right);
    const focal = (height * 0.5) / Math.tan((fovDeg * Math.PI) / 360);
    const cx = width * 0.5;
    const cy = height * 0.52;
    const nearZ = 0.45;

    function toCam(p) {
      const dx = p[0] - camPos[0];
      const dy = p[1] - camPos[1];
      const dz = p[2] - camPos[2];
      return [
        dx * right[0] + dy * right[1] + dz * right[2],
        dx * up[0] + dy * up[1] + dz * up[2],
        dx * fwd[0] + dy * fwd[1] + dz * fwd[2],
      ];
    }

    function projectPoint(p) {
      const c = toCam(p);
      if (c[2] < nearZ) return null;
      const scale = focal / c[2];
      return {
        x: cx + c[0] * scale,
        y: cy - c[1] * scale,
        z: c[2],
        scale,
      };
    }

    function clipAndProjectPoly(worldPts) {
      const camPts = worldPts.map(toCam);
      const clipped = [];
      for (let i = 0; i < camPts.length; i += 1) {
        const a = camPts[i];
        const b = camPts[(i + 1) % camPts.length];
        const aIn = a[2] >= nearZ;
        const bIn = b[2] >= nearZ;
        if (aIn) clipped.push(a);
        if (aIn !== bIn) {
          const t = (nearZ - a[2]) / (b[2] - a[2]);
          clipped.push([
            lerp(a[0], b[0], t),
            lerp(a[1], b[1], t),
            nearZ,
          ]);
        }
      }
      if (clipped.length < 3) return null;
      let zSum = 0;
      const screen = clipped.map((c) => {
        zSum += c[2];
        const sc = focal / c[2];
        return [cx + c[0] * sc, cy - c[1] * sc];
      });
      return { screen, avgZ: zSum / clipped.length };
    }

    return { camPos, fwd, right, up, projectPoint, clipAndProjectPoly };
  }

  function drawProjectedPoly(ctx, proj, fillStyle, strokeStyle = null, lineWidth = 1) {
    if (!proj || proj.screen.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(proj.screen[0][0], proj.screen[0][1]);
    for (let i = 1; i < proj.screen.length; i += 1) {
      ctx.lineTo(proj.screen[i][0], proj.screen[i][1]);
    }
    ctx.closePath();
    if (fillStyle) {
      ctx.fillStyle = fillStyle;
      ctx.fill();
    }
    if (strokeStyle) {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.lineJoin = "round";
      ctx.stroke();
    }
  }

  // Pre-built static local-space kart & driver meshes (built once per renderer, zero per-frame mesh allocation)
  const KART_PALETTE = {
    clayLit: [252, 254, 255],
    clayDark: [208, 220, 238],
    cobaltLit: [20, 96, 255],
    cobaltDark: [0, 48, 178],
    vermilLit: [255, 58, 36],
    vermilDark: [196, 24, 12],
    darkTrimLit: [51, 65, 85],
    darkTrimDark: [18, 26, 42],
    exceedLit: [0, 214, 134],
    exceedDark: [0, 140, 88],
  };
  const SHADOW_LOCAL_RING = Array.from({ length: 12 }, (_, i) => {
    const a = (i / 12) * Math.PI * 2;
    return [Math.cos(a) * 1.18, 0.03, Math.sin(a) * 1.62];
  });
  const STATIC_CHASSIS_FACES = [
    ...makeBoxFaces(0, 0.32, 0.02, 1.48, 0.24, 2.38, KART_PALETTE.darkTrimLit, KART_PALETTE.darkTrimDark, 0.78),
    ...makeBoxFaces(-0.74, 0.46, 0.0, 0.42, 0.30, 1.42, KART_PALETTE.clayLit, KART_PALETTE.clayDark, 0.85),
    ...makeBoxFaces(0.74, 0.46, 0.0, 0.42, 0.30, 1.42, KART_PALETTE.clayLit, KART_PALETTE.clayDark, 0.85),
    ...makeBoxFaces(-0.76, 0.52, -0.04, 0.44, 0.14, 1.12, KART_PALETTE.cobaltLit, KART_PALETTE.cobaltDark, 0.9),
    ...makeBoxFaces(0.76, 0.52, -0.04, 0.44, 0.14, 1.12, KART_PALETTE.cobaltLit, KART_PALETTE.cobaltDark, 0.9),
    ...makeBoxFaces(0, 0.48, 0.92, 0.72, 0.28, 1.10, KART_PALETTE.clayLit, KART_PALETTE.clayDark, 0.52),
    ...makeBoxFaces(0, 0.63, 0.86, 0.22, 0.05, 0.98, KART_PALETTE.vermilLit, KART_PALETTE.vermilDark, 0.58),
    ...makeBoxFaces(0, 0.28, 1.48, 1.46, 0.10, 0.22, KART_PALETTE.cobaltLit, KART_PALETTE.cobaltDark, 0.92),
    ...makeBoxFaces(0, 0.62, -0.84, 1.06, 0.44, 0.88, KART_PALETTE.clayLit, KART_PALETTE.clayDark, 0.86),
    ...makeBoxFaces(0, 0.86, -0.84, 0.36, 0.08, 0.78, KART_PALETTE.vermilLit, KART_PALETTE.vermilDark, 0.82),
  ];
  const FLAP_FACES_COBALT = makeBoxFaces(0, 0, 0, 0.16, 0.28, 0.56, KART_PALETTE.cobaltLit, KART_PALETTE.cobaltDark, 0.9);
  const FLAP_FACES_EXCEED = makeBoxFaces(0, 0, 0, 0.16, 0.28, 0.56, KART_PALETTE.exceedLit, KART_PALETTE.exceedDark, 0.9);
  const STATIC_REAR_MOUNT_FACES = [
    ...makeBoxFaces(-0.34, 0.56, -1.32, 0.24, 0.22, 0.34, KART_PALETTE.darkTrimLit, KART_PALETTE.darkTrimDark, 1.0),
    ...makeBoxFaces(0.34, 0.56, -1.32, 0.24, 0.22, 0.34, KART_PALETTE.darkTrimLit, KART_PALETTE.darkTrimDark, 1.0),
    ...makeBoxFaces(-0.46, 0.94, -1.04, 0.08, 0.32, 0.24, KART_PALETTE.darkTrimLit, KART_PALETTE.darkTrimDark, 1.0),
    ...makeBoxFaces(0.46, 0.94, -1.04, 0.08, 0.32, 0.24, KART_PALETTE.darkTrimLit, KART_PALETTE.darkTrimDark, 1.0),
  ];
  const WING_DECK_CLAY = makeBoxFaces(0, 1.10, -1.08, 1.52, 0.09, 0.34, KART_PALETTE.clayLit, KART_PALETTE.clayDark, 1.0);
  const WING_DECK_EXCEED = makeBoxFaces(0, 1.10, -1.08, 1.52, 0.09, 0.34, KART_PALETTE.exceedLit, KART_PALETTE.exceedDark, 1.0);
  const WING_ENDPLATES_HUMAN = [
    ...makeBoxFaces(-0.78, 1.10, -1.08, 0.06, 0.22, 0.42, KART_PALETTE.vermilLit, KART_PALETTE.vermilDark, 1.0),
    ...makeBoxFaces(0.78, 1.10, -1.08, 0.06, 0.22, 0.42, KART_PALETTE.vermilLit, KART_PALETTE.vermilDark, 1.0),
  ];
  const WING_ENDPLATES_AI = [
    ...makeBoxFaces(-0.78, 1.10, -1.08, 0.06, 0.22, 0.42, KART_PALETTE.cobaltLit, KART_PALETTE.cobaltDark, 1.0),
    ...makeBoxFaces(0.78, 1.10, -1.08, 0.06, 0.22, 0.42, KART_PALETTE.cobaltLit, KART_PALETTE.cobaltDark, 1.0),
  ];
  const DRIVER_BASE_FACES = [
    ...makeBoxFaces(0, 0.86, -0.10, 0.56, 0.50, 0.40, KART_PALETTE.cobaltLit, KART_PALETTE.cobaltDark, 0.88),
    ...makeBoxFaces(0, 1.32, -0.06, 0.46, 0.44, 0.48, KART_PALETTE.clayLit, KART_PALETTE.clayDark, 0.92),
  ];
  const DRIVER_CREST_HUMAN = makeBoxFaces(0, 1.56, -0.08, 0.12, 0.05, 0.42, KART_PALETTE.vermilLit, KART_PALETTE.vermilDark, 0.9);
  const DRIVER_CREST_AI = makeBoxFaces(0, 1.56, -0.08, 0.12, 0.05, 0.42, KART_PALETTE.exceedLit, KART_PALETTE.exceedDark, 0.9);
  const DRIVER_VISOR_FACES = makeBoxFaces(0, 1.33, 0.16, 0.48, 0.16, 0.12, KART_PALETTE.darkTrimLit, KART_PALETTE.darkTrimDark, 0.95);

  let cachedGradCtx = null;
  let cachedGradH = -1;
  let cachedHorizonKey = -1;
  let cachedSkyGrad = null;
  let cachedGroundGrad = null;

  /**
   * Build and render the 100% original procedural 3D Clay-Contour Racing Kart & Driver.
   */
  function renderKart3D(ctx, cam, kartPos, kartYaw, kartRoll, steerRad, wheelSpin, boostOpen, isAi, frame) {
    const kartFaces = [];

    // Helper: transform kart-local point into world space
    const toWorld = (pt) => {
      let p = rotZ(pt, kartRoll);
      p = rotY(p, kartYaw);
      return [p[0] + kartPos[0], p[1] + kartPos[1], p[2] + kartPos[2]];
    };

    const addGroup = (faces, extraTransform = null) => {
      for (const f of faces) {
        const wPts = f.pts.map((pt) => toWorld(extraTransform ? extraTransform(pt) : pt));
        // Compute world face normal for backface culling + directional cel lighting
        const e1 = vec3Sub(wPts[1], wPts[0]);
        const e2 = vec3Sub(wPts[2], wPts[0]);
        const normal = vec3Norm(vec3Cross(e1, e2));
        const toCamera = vec3Sub(cam.camPos, wPts[0]);
        if (vec3Dot(normal, toCamera) <= 0) continue;
        const proj = cam.clipAndProjectPoly(wPts);
        if (!proj) continue;
        const ndl = vec3Dot(normal, SUN_DIR) * 0.5 + 0.5;
        kartFaces.push({
          proj,
          avgZ: proj.avgZ,
          fill: shadeHex(f.litRgb, f.darkRgb, ndl),
          stroke: f.stroke || "#0f172a",
          lineWidth: f.lineWidth || 1.25,
        });
      }
    };

    // Soft 3D ground contact shadow projected directly onto highway deck
    const shadowPts = SHADOW_LOCAL_RING.map(toWorld);
    drawProjectedPoly(ctx, cam.clipAndProjectPoly(shadowPts), "rgba(15, 23, 42, 0.34)");

    // 1. Four Chunky Open-Wheel 3D Racing Tires (front visibly steer!)
    addGroup(makeWheelFaces(-0.98, 0.34, 0.92, 0.34, 0.28, steerRad * 0.52, wheelSpin));
    addGroup(makeWheelFaces(0.98, 0.34, 0.92, 0.34, 0.28, steerRad * 0.52, wheelSpin));
    addGroup(makeWheelFaces(-1.05, 0.40, -0.92, 0.40, 0.36, 0, wheelSpin));
    addGroup(makeWheelFaces(1.05, 0.40, -0.92, 0.40, 0.36, 0, wheelSpin));

    // 2. Sculpted Open-Wheel Racing Kart Bodywork (pre-built local geometry)
    addGroup(STATIC_CHASSIS_FACES);

    // Articulated Nitro Booster Flaps (visibly pop outward when boosting!)
    const flapShift = boostOpen * 0.16;
    const flapTilt = boostOpen * 0.38;
    const isExceed = frame.exceed > 0.05;
    const flapFaces = isExceed ? FLAP_FACES_EXCEED : FLAP_FACES_COBALT;
    addGroup(
      flapFaces,
      (pt) => {
        const p = rotZ(pt, flapTilt);
        return [p[0] - 0.58 - flapShift, p[1] + 0.70 + flapShift * 0.4, p[2] - 0.92];
      }
    );
    addGroup(
      flapFaces,
      (pt) => {
        const p = rotZ(pt, -flapTilt);
        return [p[0] + 0.58 + flapShift, p[1] + 0.70 + flapShift * 0.4, p[2] - 0.92];
      }
    );

    addGroup(STATIC_REAR_MOUNT_FACES);
    addGroup(isExceed ? WING_DECK_EXCEED : WING_DECK_CLAY);
    addGroup(isAi ? WING_ENDPLATES_AI : WING_ENDPLATES_HUMAN);

    // 3. Generic Minimalist Seated Helmeted Driver (leans dynamically into turns & tucks on nitro!)
    const driverLean = -frame.steer * 0.14 - frame.yaw * 0.22;
    const driverTuck = frame.nitro * 0.14;
    const driverXform = (pt) => {
      let p = [pt[0], pt[1] - 0.62, pt[2] + 0.08];
      p = rotX(p, driverTuck);
      p = rotZ(p, driverLean);
      return [p[0], p[1] + 0.62, p[2] - 0.08];
    };
    addGroup(DRIVER_BASE_FACES, driverXform);
    addGroup(isAi ? DRIVER_CREST_AI : DRIVER_CREST_HUMAN, driverXform);
    addGroup(DRIVER_VISOR_FACES, driverXform);

    // Depth-sort all kart polygons far-to-near (Painter's algorithm)
    kartFaces.sort((a, b) => b.avgZ - a.avgZ);
    for (const f of kartFaces) {
      drawProjectedPoly(ctx, f.proj, f.fill, f.stroke, f.lineWidth);
    }

    // 4. Twin 3D Volumetric Exhaust Boost Plumes (projected cleanly from rear exhaust nozzles!)
    if (frame.miniBoost > 0.04 || frame.nitro > 0.04) {
      const isNitro = frame.nitro >= frame.miniBoost;
      const flicker = 0.86 + 0.24 * Math.sin(totalTravelM * 18);
      const lengthM = (isNitro ? 2.5 * frame.nitro : 1.55 * frame.miniBoost) * flicker;
      const outerCol = isNitro ? "rgba(255, 58, 24, 0.84)" : "rgba(14, 165, 233, 0.86)";
      const midCol = isNitro ? "rgba(251, 191, 36, 0.92)" : "rgba(125, 211, 252, 0.94)";
      const coreCol = "rgba(255, 255, 255, 0.96)";

      for (const ex of [-0.34, 0.34]) {
        const baseL = cam.projectPoint(toWorld([ex - 0.14, 0.56, -1.48]));
        const baseR = cam.projectPoint(toWorld([ex + 0.14, 0.56, -1.48]));
        const baseT = cam.projectPoint(toWorld([ex, 0.69, -1.48]));
        const baseB = cam.projectPoint(toWorld([ex, 0.43, -1.48]));
        const tipOuter = cam.projectPoint(toWorld([ex, 0.56, -1.48 - lengthM]));
        const tipMid = cam.projectPoint(toWorld([ex, 0.56, -1.48 - lengthM * 0.66]));
        const tipCore = cam.projectPoint(toWorld([ex, 0.56, -1.48 - lengthM * 0.38]));
        if (!baseL || !baseR || !baseT || !baseB || !tipOuter || !tipMid || !tipCore) continue;

        ctx.save();
        ctx.fillStyle = outerCol;
        ctx.beginPath();
        ctx.moveTo(baseL.x, baseL.y);
        ctx.lineTo(baseT.x, baseT.y);
        ctx.lineTo(baseR.x, baseR.y);
        ctx.lineTo(tipOuter.x, tipOuter.y);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = midCol;
        ctx.beginPath();
        ctx.moveTo(lerp(baseL.x, baseR.x, 0.2), baseL.y);
        ctx.lineTo(lerp(baseL.x, baseR.x, 0.8), baseR.y);
        ctx.lineTo(tipMid.x, tipMid.y);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = coreCol;
        ctx.beginPath();
        ctx.moveTo(lerp(baseL.x, baseR.x, 0.34), baseL.y);
        ctx.lineTo(lerp(baseL.x, baseR.x, 0.66), baseR.y);
        ctx.lineTo(tipCore.x, tipCore.y);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }

      // Exceed emerald shockwave ring around rear spoiler
      if (frame.exceed > 0.05) {
        const cPt = cam.projectPoint(toWorld([0, 0.62, -1.42]));
        if (cPt) {
          ctx.save();
          ctx.strokeStyle = `rgba(0, 196, 122, ${(frame.exceed * 0.92).toFixed(2)})`;
          ctx.lineWidth = 2.6;
          ctx.beginPath();
          ctx.ellipse(cPt.x, cPt.y, cPt.scale * 0.95, cPt.scale * 0.55, 0, 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }
    }
  }

  /**
   * Render one full 3D frame into `ctx`.
   */
  function render(ctx, w, h, frame, dt, wipe, demoCopy) {
    // Track monotonic distance delta for world-pinned skid marks & particles
    if (prevWorldS === null) {
      prevWorldS = frame.worldS;
    } else {
      let ds = frame.worldS - prevWorldS;
      if (ds < -HALF_LOOP_M) ds += LOOP_LENGTH_M;
      if (ds > 0 && ds < 60) totalTravelM += ds;
      prevWorldS = frame.worldS;
    }

    const highway = buildHighwayFrames(frame.worldS);
    const kartRoad = highway.frames.get(0);
    const kartPos = roadPoint(kartRoad, frame.kartLat, 0);
    const kartYaw = frame.yaw;
    const kartRoll = -frame.curvature * 5.0 - frame.yaw * 0.12;
    const boostOpen = Math.max(frame.miniBoost * 0.65, frame.nitro);

    // Smooth authentic DriveCam spring lag + FOV zoom pull on Nitro
    const camLerp = dt > 0 ? 1 - Math.exp(-dt * 5.8) : 1;
    camLatSmooth = lerp(camLatSmooth, frame.kartLat * 0.72 - frame.yaw * 1.45, camLerp);
    camYawSmooth = lerp(camYawSmooth, frame.yaw * 0.28, camLerp);
    const targetFov = 58 + frame.miniBoost * 4.5 + frame.nitro * 13.5 + frame.exceed * 3.0;
    fovSmooth = lerp(fovSmooth, targetFov, dt > 0 ? 1 - Math.exp(-dt * 6.5) : 1);

    const camRoad = sampleRelativeRoad(highway, -5.4 - frame.nitro * 0.45);
    const camPos = roadPoint(camRoad, camLatSmooth, 2.28 - frame.nitro * 0.14);
    const lookRoad = sampleRelativeRoad(highway, 14.5);
    const lookTarget = roadPoint(lookRoad, frame.kartLat * 0.42 + frame.curve * 1.1, 1.05);
    const cam = makeCamera(camPos, lookTarget, fovSmooth, w, h);

    // Record persistent world-space 3D tire skid marks & particles while drifting
    if (dt > 0 && frame.drift > 0.15) {
      const rOffL = rotY([-0.98, 0.03, -0.92], kartYaw);
      const rOffR = rotY([0.98, 0.03, -0.92], kartYaw);
      skidPoints.push({
        worldS: totalTravelM,
        latL: frame.kartLat + rOffL[0],
        latR: frame.kartLat + rOffR[0],
        sOffL: rOffL[2],
        sOffR: rOffR[2],
        alpha: frame.drift,
      });
      if (skidPoints.length > 56) skidPoints.shift();

      // Emit 3D sparks & white smoke puffs from outer rear tire
      if (particles.length < 38) {
        const side = frame.turnDir >= 0 ? 1 : -1;
        particles.push({
          sWorld: totalTravelM - 0.9,
          lat: frame.kartLat + side * 1.02,
          y: 0.18,
          vLat: -side * (2.6 + (particles.length % 4) * 0.7),
          vY: 1.5 + (particles.length % 3) * 0.65,
          life: 1.0,
          kind: particles.length % 3 === 0 ? "smoke" : "spark",
          isBlue: particles.length % 5 === 0,
        });
      }
    } else if (dt > 0 && skidPoints.length > 0 && skidPoints[skidPoints.length - 1] !== null) {
      skidPoints.push(null); // Break continuous ribbon between separate drifts
    }

    // Step 3D particles
    if (dt > 0) {
      for (let i = particles.length - 1; i >= 0; i -= 1) {
        const pt = particles[i];
        pt.lat += pt.vLat * dt;
        pt.y = Math.max(0.05, pt.y + pt.vY * dt);
        pt.vY -= (pt.kind === "smoke" ? 0.5 : 5.2) * dt;
        pt.life -= dt * (pt.kind === "smoke" ? 2.1 : 2.8);
        if (pt.life <= 0) particles.splice(i, 1);
      }
    }

    // 1. SUNLIT CERAMIC DAYTIME SKY + ARCHITECTURAL HORIZON
    const horizonPt = cam.projectPoint(roadPoint(highway.frames.get(highway.maxIdx), 0, 0));
    const horizonY = Math.max(h * 0.24, Math.min(h * 0.44, horizonPt ? horizonPt.y : h * 0.34));
    const horizonKey = Math.round(horizonY * 8);
    if (ctx !== cachedGradCtx || h !== cachedGradH || horizonKey !== cachedHorizonKey) {
      const qHorizonY = horizonKey * 0.125;
      cachedSkyGrad = ctx.createLinearGradient(0, 0, 0, qHorizonY + 12);
      cachedSkyGrad.addColorStop(0, "#bcd8fb");
      cachedSkyGrad.addColorStop(0.52, "#e0eeff");
      cachedSkyGrad.addColorStop(1, "#f7faff");
      cachedGroundGrad = ctx.createLinearGradient(0, qHorizonY, 0, h);
      cachedGroundGrad.addColorStop(0, "#dbe7f7");
      cachedGroundGrad.addColorStop(0.45, "#e8eff9");
      cachedGroundGrad.addColorStop(1, "#cbd8ea");
      cachedGradCtx = ctx;
      cachedGradH = h;
      cachedHorizonKey = horizonKey;
    }

    ctx.fillStyle = cachedSkyGrad;
    ctx.fillRect(0, 0, w, horizonY + 14);

    // Soft sunlit clouds & distant architectural city silhouette (parallax-coupled to track curve)
    const skyShift = ((-frame.curve * 72 - totalTravelM * 0.45) % 140 + 140) % 140;
    ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
    for (let cx = -140 + skyShift * 0.5; cx < w + 140; cx += 140) {
      ctx.beginPath();
      ctx.ellipse(cx + 42, horizonY * 0.42, 46, 11, 0, 0, Math.PI * 2);
      ctx.ellipse(cx + 68, horizonY * 0.38, 32, 9, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = "rgba(184, 203, 232, 0.55)";
    for (let bx = -140 + skyShift; bx < w + 140; bx += 140) {
      ctx.fillRect(bx + 8, horizonY - 22, 26, 24);
      ctx.fillRect(bx + 38, horizonY - 34, 18, 36);
      ctx.fillRect(bx + 62, horizonY - 16, 30, 18);
      ctx.fillRect(bx + 98, horizonY - 28, 22, 30);
    }

    // Crisp sunlit valley backdrop below elevated highway
    ctx.fillStyle = cachedGroundGrad;
    ctx.fillRect(0, horizonY, w, h - horizonY);

    // 2. TRUE 3D ELEVATED HIGHWAY TRACK (Drawn Back-to-Front!)
    const wallH = 0.74;
    for (let i = highway.maxIdx - 1; i >= highway.minIdx; i -= 1) {
      const fA = highway.frames.get(i);
      const fB = highway.frames.get(i + 1);
      const stripeIdx = Math.floor(fA.worldS / 4.0) & 1;

      // Elevated concrete viaduct outer lip / drop shadow skirt
      const skirtL = cam.clipAndProjectPoly([
        roadPoint(fA, -(ROAD_HALF_W + KERB_W + 0.35), 0),
        roadPoint(fB, -(ROAD_HALF_W + KERB_W + 0.35), 0),
        roadPoint(fB, -(ROAD_HALF_W + KERB_W + 0.35), -1.1),
        roadPoint(fA, -(ROAD_HALF_W + KERB_W + 0.35), -1.1),
      ]);
      drawProjectedPoly(ctx, skirtL, "#9fb1cc", "rgba(30,41,59,0.22)", 0.8);

      const skirtR = cam.clipAndProjectPoly([
        roadPoint(fA, ROAD_HALF_W + KERB_W + 0.35, 0),
        roadPoint(fB, ROAD_HALF_W + KERB_W + 0.35, 0),
        roadPoint(fB, ROAD_HALF_W + KERB_W + 0.35, -1.1),
        roadPoint(fA, ROAD_HALF_W + KERB_W + 0.35, -1.1),
      ]);
      drawProjectedPoly(ctx, skirtR, "#8fa4c4", "rgba(30,41,59,0.22)", 0.8);

      // Asphalt highway deck (clean modern architectural slate-grey)
      const roadPoly = cam.clipAndProjectPoly([
        roadPoint(fA, -ROAD_HALF_W, 0),
        roadPoint(fA, ROAD_HALF_W, 0),
        roadPoint(fB, ROAD_HALF_W, 0),
        roadPoint(fB, -ROAD_HALF_W, 0),
      ]);
      drawProjectedPoly(ctx, roadPoly, stripeIdx ? "#4d5970" : "#56637c");

      // Crisp bright lane markings (subtle edge lines + center dashed line)
      if (stripeIdx) {
        const dashPoly = cam.clipAndProjectPoly([
          roadPoint(fA, -0.14, 0.015),
          roadPoint(fA, 0.14, 0.015),
          roadPoint(fB, 0.14, 0.015),
          roadPoint(fB, -0.14, 0.015),
        ]);
        drawProjectedPoly(ctx, dashPoly, "rgba(255, 255, 255, 0.72)");
      }

      // Red & ceramic white racing apex kerbs with crisp dark architectural outline
      const kerbColor = stripeIdx ? "#ff2612" : "#ffffff";
      const kerbL = cam.clipAndProjectPoly([
        roadPoint(fA, -(ROAD_HALF_W + KERB_W), 0.04),
        roadPoint(fA, -ROAD_HALF_W, 0.01),
        roadPoint(fB, -ROAD_HALF_W, 0.01),
        roadPoint(fB, -(ROAD_HALF_W + KERB_W), 0.04),
      ]);
      drawProjectedPoly(ctx, kerbL, kerbColor, "rgba(15, 23, 42, 0.35)", 0.85);

      const kerbR = cam.clipAndProjectPoly([
        roadPoint(fA, ROAD_HALF_W, 0.01),
        roadPoint(fA, ROAD_HALF_W + KERB_W, 0.04),
        roadPoint(fB, ROAD_HALF_W + KERB_W, 0.04),
        roadPoint(fB, ROAD_HALF_W, 0.01),
      ]);
      drawProjectedPoly(ctx, kerbR, kerbColor, "rgba(15, 23, 42, 0.35)", 0.85);

      // 3D Architectural Ceramic Guardrail Walls (clean white-slate parapet with crisp ink contour!)
      const wallOffset = ROAD_HALF_W + KERB_W + 0.2;
      const wallL = cam.clipAndProjectPoly([
        roadPoint(fA, -wallOffset, 0),
        roadPoint(fB, -wallOffset, 0),
        roadPoint(fB, -wallOffset, wallH),
        roadPoint(fA, -wallOffset, wallH),
      ]);
      drawProjectedPoly(ctx, wallL, stripeIdx ? "#eef3fa" : "#e1e9f5", "#1e293b", 0.9);

      const wallR = cam.clipAndProjectPoly([
        roadPoint(fA, wallOffset, 0),
        roadPoint(fB, wallOffset, 0),
        roadPoint(fB, wallOffset, wallH),
        roadPoint(fA, wallOffset, wallH),
      ]);
      drawProjectedPoly(ctx, wallR, stripeIdx ? "#e6eef8" : "#d9e3f2", "#1e293b", 0.9);

      // Outer Hairpin Corner Chevron Boards (3D anchored to worldS!)
      const segAbsCurv = Math.abs(fA.curvature);
      if (segAbsCurv > 0.008 && Math.floor(fA.worldS / 2.0) % 4 === 0 && i >= 2) {
        const cSign = fA.curvature >= 0 ? 1 : -1;
        const outerLat = -cSign * (wallOffset + 0.18);
        const signPoly = cam.clipAndProjectPoly([
          roadPoint(fA, outerLat, wallH + 0.05),
          roadPoint(fB, outerLat, wallH + 0.05),
          roadPoint(fB, outerLat, wallH + 1.05),
          roadPoint(fA, outerLat, wallH + 1.05),
        ]);
        drawProjectedPoly(ctx, signPoly, "#0f172a", "#0f172a", 1.0);
        // Bright cobalt/vermilion chevron flash stripe on board
        const stripPoly = cam.clipAndProjectPoly([
          roadPoint(fA, outerLat, wallH + 0.38),
          roadPoint(fB, outerLat, wallH + 0.38),
          roadPoint(fB, outerLat, wallH + 0.72),
          roadPoint(fA, outerLat, wallH + 0.72),
        ]);
        drawProjectedPoly(ctx, stripPoly, "#0044ff");
      }

      // Sleek Architectural Overhead Sector Arch Gantry every 56 meters
      const gantryBucket = ((fA.worldS % 56) + 56) % 56;
      if (gantryBucket < 2.0 && i >= 1 && i <= 54) {
        const archX = wallOffset + 0.35;
        const archH = 5.4;
        const pL0 = cam.projectPoint(roadPoint(fA, -archX, 0));
        const pL1 = cam.projectPoint(roadPoint(fA, -archX, archH));
        const pR0 = cam.projectPoint(roadPoint(fA, archX, 0));
        const pR1 = cam.projectPoint(roadPoint(fA, archX, archH));
        if (pL0 && pL1 && pR0 && pR1) {
          const pillarW = Math.max(2, pL0.scale * 0.34);
          ctx.save();
          ctx.strokeStyle = "#1e293b";
          ctx.lineWidth = pillarW;
          ctx.lineCap = "square";
          ctx.beginPath();
          ctx.moveTo(pL0.x, pL0.y);
          ctx.lineTo(pL1.x, pL1.y);
          ctx.lineTo(pR1.x, pR1.y);
          ctx.lineTo(pR0.x, pR0.y);
          ctx.stroke();

          ctx.strokeStyle = "#f8fafc";
          ctx.lineWidth = Math.max(1.2, pillarW * 0.56);
          ctx.beginPath();
          ctx.moveTo(pL0.x, pL0.y);
          ctx.lineTo(pL1.x, pL1.y);
          ctx.lineTo(pR1.x, pR1.y);
          ctx.lineTo(pR0.x, pR0.y);
          ctx.stroke();

          // Accent overhead strip
          ctx.strokeStyle = wipe > 0.5 ? "#0044ff" : "#ff2612";
          ctx.lineWidth = Math.max(1.2, pL1.scale * 0.16);
          ctx.beginPath();
          ctx.moveTo(lerp(pL1.x, pR1.x, 0.15), lerp(pL1.y, pR1.y, 0.15) + pillarW * 0.38);
          ctx.lineTo(lerp(pL1.x, pR1.x, 0.85), lerp(pL1.y, pR1.y, 0.85) + pillarW * 0.38);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 3. PERSISTENT 3D WORLD-SPACE TIRE SKID RIBBONS ON HIGHWAY DECK
    if (skidPoints.length >= 2) {
      ctx.save();
      ctx.lineCap = "round";
      for (let i = 1; i < skidPoints.length; i += 1) {
        const a = skidPoints[i - 1];
        const b = skidPoints[i];
        if (!a || !b) continue;
        const sRelA = a.worldS - totalTravelM;
        const sRelB = b.worldS - totalTravelM;
        if (sRelB < -10 || sRelA > 12) continue;
        const rA = sampleRelativeRoad(highway, sRelA);
        const rB = sampleRelativeRoad(highway, sRelB);
        const alpha = Math.min(0.55, b.alpha * 0.52 * Math.max(0, 1 + sRelA / 11));
        ctx.strokeStyle = `rgba(15, 23, 42, ${alpha.toFixed(2)})`;
        for (const isRight of [false, true]) {
          const p0 = cam.projectPoint(roadPoint(rA, isRight ? a.latR : a.latL, 0.03));
          const p1 = cam.projectPoint(roadPoint(rB, isRight ? b.latR : b.latL, 0.03));
          if (!p0 || !p1) continue;
          ctx.lineWidth = Math.max(1.5, p1.scale * 0.28);
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 4. TRUE 3D SPATIAL AI PERCEPTION LAYER (Unveiled smoothly by Luminous Scanline Wipe!)
    if (wipe > 0.005) {
      const clipW = w * Math.min(1, wipe);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, clipW, h);
      ctx.clip();

      // Subtle architectural blueprint cobalt veil
      ctx.fillStyle = "rgba(0, 68, 255, 0.07)";
      ctx.fillRect(0, 0, clipW, h);

      // 3D Glowing Lookahead Racing Ribbon hugging the curved highway surface
      for (let i = 28; i >= 1; i -= 1) {
        const fA = highway.frames.get(i);
        const fB = highway.frames.get(i + 1);
        const fade = Math.max(0.15, 1 - i / 30);
        const ribbonPoly = cam.clipAndProjectPoly([
          roadPoint(fA, -0.58, 0.06),
          roadPoint(fA, 0.58, 0.06),
          roadPoint(fB, 0.58, 0.06),
          roadPoint(fB, -0.58, 0.06),
        ]);
        drawProjectedPoly(ctx, ribbonPoly, `rgba(0, 118, 255, ${(fade * 0.34).toFixed(2)})`);
      }

      // Crisp 3D Center Lookahead Spline & Floating Waypoint Diamonds
      ctx.beginPath();
      let startedLine = false;
      const wpIndices = [3, 8, 14, 21, 29, 38];
      for (let i = 1; i <= 40; i += 2) {
        const pt = cam.projectPoint(roadPoint(highway.frames.get(i), 0, 0.14));
        if (!pt) continue;
        if (!startedLine) {
          ctx.moveTo(pt.x, pt.y);
          startedLine = true;
        } else {
          ctx.lineTo(pt.x, pt.y);
        }
      }
      ctx.strokeStyle = "#0044ff";
      ctx.lineWidth = 2.6;
      ctx.stroke();

      for (const idx of wpIndices) {
        const pt = cam.projectPoint(roadPoint(highway.frames.get(idx), 0, 0.22));
        if (!pt) continue;
        const r = Math.max(2.6, pt.scale * 0.24);
        ctx.fillStyle = "#38bdf8";
        ctx.strokeStyle = "#0044ff";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y - r);
        ctx.lineTo(pt.x + r, pt.y);
        ctx.lineTo(pt.x, pt.y + r);
        ctx.lineTo(pt.x - r, pt.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      // 9 True 3D Distance-Sensor Raycasts from Kart Nose to 3D Guardrail Walls
      const noseWorld = [
        kartPos[0] + Math.sin(kartYaw) * 1.15,
        kartPos[1] + 0.52,
        kartPos[2] + Math.cos(kartYaw) * 1.15,
      ];
      const noseProj = cam.projectPoint(noseWorld);
      const rayTargets = [
        { idx: 4, side: -1 },
        { idx: 8, side: -1 },
        { idx: 14, side: -1 },
        { idx: 22, side: -1 },
        { idx: 30, side: 0 },
        { idx: 22, side: 1 },
        { idx: 14, side: 1 },
        { idx: 8, side: 1 },
        { idx: 4, side: 1 },
      ];
      if (noseProj) {
        const wallX = ROAD_HALF_W + KERB_W + 0.16;
        for (const r of rayTargets) {
          const rf = highway.frames.get(r.idx);
          const hitWorld = roadPoint(rf, r.side * wallX, r.side === 0 ? 0.35 : 0.48);
          const hitProj = cam.projectPoint(hitWorld);
          if (!hitProj) continue;
          ctx.strokeStyle = r.side === 0 ? "rgba(0, 196, 122, 0.72)" : "rgba(0, 102, 255, 0.56)";
          ctx.lineWidth = r.side === 0 ? 1.8 : 1.35;
          ctx.beginPath();
          ctx.moveTo(noseProj.x, noseProj.y);
          ctx.lineTo(hitProj.x, hitProj.y);
          ctx.stroke();

          ctx.fillStyle = r.side === 0 ? "#00c47a" : "#38bdf8";
          ctx.strokeStyle = "#0033cc";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(hitProj.x, hitProj.y, Math.max(2.4, hitProj.scale * 0.16), 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }

      // Crisp technical sensor framing corners
      ctx.strokeStyle = "rgba(0, 68, 255, 0.55)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(w - 26, 12);
      ctx.lineTo(w - 12, 12);
      ctx.lineTo(w - 12, 26);
      ctx.stroke();

      ctx.restore();

      // Luminous scanning light-curtain beam during Human <-> AI handover
      if (wipe > 0.01 && wipe < 0.99) {
        const sx = w * wipe;
        const beam = ctx.createLinearGradient(sx - 34, 0, sx + 12, 0);
        beam.addColorStop(0, "rgba(0, 102, 255, 0)");
        beam.addColorStop(0.76, "rgba(56, 189, 248, 0.36)");
        beam.addColorStop(1, "rgba(0, 68, 255, 0.95)");
        ctx.fillStyle = beam;
        ctx.fillRect(sx - 34, 0, 46, h);
        ctx.fillStyle = "#e0f2fe";
        ctx.fillRect(sx - 1.2, 0, 2.4, h);
      }
    }

    // 5. RENDER 100% ORIGINAL 3D CLAY-CONTOUR KART + DRIVER
    const wheelSpin = totalTravelM / 0.36;
    renderKart3D(
      ctx,
      cam,
      kartPos,
      kartYaw,
      kartRoll,
      frame.steer,
      wheelSpin,
      boostOpen,
      wipe > 0.5,
      frame
    );

    // 6. 3D DRIFT SMOKE PUFFS & SPARKS
    for (const pt of particles) {
      const sRel = pt.sWorld - totalTravelM;
      if (sRel < -8 || sRel > 8) continue;
      const rf = sampleRelativeRoad(highway, sRel);
      const p3 = cam.projectPoint(roadPoint(rf, pt.lat, pt.y));
      if (!p3) continue;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, pt.life));
      if (pt.kind === "smoke") {
        const r = Math.max(3, p3.scale * (0.28 + (1 - pt.life) * 0.34));
        ctx.fillStyle = "rgba(255, 255, 255, 0.72)";
        ctx.beginPath();
        ctx.arc(p3.x, p3.y, r, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.strokeStyle = pt.isBlue ? "#0284c7" : "#f59e0b";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(p3.x, p3.y);
        ctx.lineTo(p3.x - frame.turnDir * 10, p3.y + 4);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 7. ANIME RADIAL SPEED LINES ON MINI-BOOST & NITRO SURGE
    const boostIntensity = Math.max(frame.miniBoost * 0.65, frame.nitro);
    if (boostIntensity > 0.08) {
      ctx.save();
      ctx.strokeStyle =
        frame.nitro > 0.1
          ? `rgba(255, 58, 24, ${(boostIntensity * 0.42).toFixed(2)})`
          : `rgba(2, 132, 199, ${(boostIntensity * 0.44).toFixed(2)})`;
      ctx.lineWidth = 1.8;
      const cx = w * 0.5;
      const cy = h * 0.46;
      for (let k = 0; k < 18; k += 1) {
        const ang = (k / 18) * Math.PI * 2 + (totalTravelM * 0.04);
        const rIn = Math.min(w, h) * (0.44 + ((k * 0.17 + totalTravelM * 0.25) % 0.16));
        const rOut = rIn + 24 + boostIntensity * 34;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(ang) * rIn, cy + Math.sin(ang) * rIn * 0.72);
        ctx.lineTo(cx + Math.cos(ang) * rOut, cy + Math.sin(ang) * rOut * 0.72);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 8. CLEAN MOTORSPORT CORNER TELEMETRY HUD (Drift Gauge + Nitro Ready + Speedometer)
    // Bottom-left: Drift charge bar + crisp N2O ready chip
    const barW = 94;
    const barH = 7;
    const barX = 14;
    const barY = h - 20;
    ctx.fillStyle = "rgba(15, 23, 42, 0.84)";
    ctx.fillRect(barX - 4, barY - 4, barW + 8, barH + 8);
    ctx.fillStyle = "rgba(255, 255, 255, 0.16)";
    ctx.fillRect(barX, barY, barW, barH);
    ctx.fillStyle =
      frame.exceed > 0.05
        ? "#00c47a"
        : frame.nitro > 0.05
          ? "#ff2612"
          : frame.miniBoost > 0.05
            ? "#38bdf8"
            : "#f59e0b";
    ctx.fillRect(barX, barY, Math.round(barW * frame.gauge), barH);

    // Bottom-right: Crisp tabular digital speedometer
    const speedText = `${Math.round(frame.speedKmh)} ${demoCopy.speedUnit}`;
    ctx.font = "800 13px ui-monospace, SFMono-Regular, Menlo, monospace";
    const tw = ctx.measureText(speedText).width;
    ctx.fillStyle = "rgba(15, 23, 42, 0.86)";
    ctx.fillRect(w - tw - 26, h - 30, tw + 16, 22);
    ctx.fillStyle =
      frame.nitro > 0.1
        ? "#ff9b85"
        : frame.miniBoost > 0.1
          ? "#7dd3fc"
          : "#ffffff";
    ctx.fillText(speedText, w - tw - 18, h - 14.5);
  }

  return { render };
}
