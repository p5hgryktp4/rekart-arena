# KartSim Secondary Engine — BYOE Integration Guide (`kartsim:*`)

ReKart Arena supports **KartSim** as a secondary **Bring-Your-Own-Engine (BYOE)** backend alongside the primary `rekart_phys` engine. ReKart Arena ships zero upstream KartSim code; instead, `WebClient/public/engine/kartsim-adapter.js` dynamically loads your local headless KartSim ESM wrapper and bridges coordinates, quaternions, inputs, and geometry queries automatically.

---

## 1. Quick Commands

```sh
# 1. Verify a submission configured with `"engineId": "kartsim"`
node arena/cli/rekart-arena.mjs verify ./my_kartsim_bot \
  --engine kartsim \
  --kartsim-path ./my-kartsim.mjs

# 2. Benchmark parallel Node.js VecEnv against your headless KartSim wrapper
node arena/starter-kit/03_rl_vecenv/vec_env.mjs \
  --engine kartsim \
  --kartsim-path ./my-kartsim.mjs \
  --envs 4 --steps 64

# 3. Train the clean PPO baseline against KartSim
python3 arena/starter-kit/03_rl_vecenv/train_ppo.py \
  --engine kartsim \
  --kartsim-path ./my-kartsim.mjs \
  --envs 4 --updates 10 --save-ckpt /tmp/kartsim_ppo.pt
```

Set `"engineId": "kartsim"` in `manifest.json` (`rekart-arena-submission/v2`) and pass `--engine kartsim` when exporting via `bc_train_and_export.py` or `export_onnx.py`.

---

## 2. Minimal Copyable `my-kartsim.mjs` ESM Contract

Your external ESM module must export `createSession(opts)` (and optionally `quatOrder` and `engineSha256`):

```js
// my-kartsim.mjs — Minimal headless BYOE wrapper implementing createSession(opts)
export const quatOrder = "xyzw"; // Set "xyzw" if your KartSim build uses [x,y,z,w], or "wxyz" for [w,x,y,z]
export const engineSha256 = "";  // Optional 64-hex build digest for provenance stamping

export async function createSession(opts = {}) {
  const stepDtMs = Number(opts.stepDtMs) || 16;
  let track = null;
  let vehicle = null;
  let state = {
    timeMs: 0,
    position: [0, 0.25, 0],        // Y-up meters
    orientation: [0, 0, 0, 1],     // [x,y,z,w] because quatOrder === "xyzw"
    velocity: [0, 0, 0],           // Y-up m/s
    angularVelocity: [0, 0, 0],    // Y-up rad/s
    forward: [0, 0, -1],           // Y-up unit forward
    right: [1, 0, 0],              // Y-up unit right
    up: [0, 1, 0],                 // Y-up unit up
    forwardSpeed: 0,
    lateralSpeed: 0,
    speedKmh: 0,
    grounded: true,
    drifting: false,
    driftGauge: 0,
    nitroSlots: 0,
    boostActive: false,
    miniBoostReady: false,
    exceedGauge: 0,
    exceedActive: false,
    lap: 0,
    lapProgress: 0,
    finished: false,
  };

  return {
    async loadTrack(kartSimTrack) {
      // kartSimTrack has Y-up verticesYUp (Float32Array), indices (Uint32Array),
      // gravityYUp: [0, -58.8, 0], routeSections (pointsYUp), startPoseYUp, laps.
      track = kartSimTrack;
    },

    async loadKart(kartSimSpec) {
      // kartSimSpec is translated from BYOA karts/<id>.json via translateByoaKartToKartSim():
      // mass, forwardAccelForce, dragFactor, driftMaxGauge, boostAccelFactor, etc.
      vehicle = kartSimSpec;
    },

    reset(startPoseYUp) {
      state = {
        ...state,
        timeMs: 0,
        position: [...(startPoseYUp.position || [0, 0.25, 0])],
        orientation: [...(startPoseYUp.orientation || [0, 0, 0, 1])],
        velocity: [0, 0, 0],
        angularVelocity: [0, 0, 0],
        forwardSpeed: 0,
        lateralSpeed: 0,
        speedKmh: 0,
        lap: 0,
        lapProgress: 0,
        finished: false,
      };
      return state;
    },

    step(dtMs, controls) {
      // controls decoded from 7-bit mask 0x7F:
      // { up, down, left, right, steer (-1..+1), drift, item, exceed }
      const dt = (Number(dtMs) || stepDtMs) / 1000.0;
      const accel = controls.up ? (vehicle ? vehicle.forwardAccelForce / vehicle.mass : 23.0) : 0.0;
      const vz = state.velocity[2] - accel * dt; // moving along -Z in Y-up
      state = {
        ...state,
        timeMs: state.timeMs + (Number(dtMs) || stepDtMs),
        velocity: [0, 0, vz],
        position: [state.position[0], state.position[1], state.position[2] + vz * dt],
        forwardSpeed: -vz,
        speedKmh: Math.abs(vz) * 3.6,
        drifting: Boolean(controls.drift),
        boostActive: Boolean(controls.item),
        exceedActive: Boolean(controls.exceed),
      };
      return state;
    },

    snapshot() {
      return state;
    },

    queryRaysBatch(originsYUp, dirsYUp, maxDist) {
      return originsYUp.map(() => ({ hit: false, distance: maxDist, normal: null, point: null }));
    },

    queryHeightfieldBatch(pointsYUp) {
      return pointsYUp.map((pt) => ({
        hit: true,
        z: 0,
        distance: pt[1],
        normal: [0, 1, 0],
        point: [pt[0], 0, pt[2]],
      }));
    },

    queryCourseNearest(pointYUp) {
      return {
        sectionId: 0,
        segmentIndex: 0,
        segmentT: 0,
        point: [0, 0, pointYUp[2]],
        tangent: [0, 0, -1],
        distance: Math.abs(pointYUp[0]),
        surfaceTag: "normal",
      };
    },

    dispose() {
      track = null;
      vehicle = null;
    },
  };
}
```

---

## 3. Coordinate System & Quaternion Conventions

`WebClient/public/engine/kartsim-adapter.js` handles all coordinate and quaternion conversions automatically at the engine boundary so your `sampler.mjs` and `model.onnx` always operate in canonical ReKart Arena coordinates:

| Quantity | ReKart Arena Canonical (`PublicFrameState`) | KartSim Session Boundary | Adapter Transform |
|---|---|---|---|
| Handedness / Up Axis | Right-handed **Z-up** (`+X` right, `+Y` forward, `+Z` up) | Right-handed **Y-up** (`+X` right, `+Y` up, `-Z` forward) | `zUpToYUpVec3([x,y,z]) = [x, z, -y]`, inverse `yUpToZUpVec3([x,y,z]) = [x, -z, y]` |
| Gravity | `[0, 0, -58.8]` | `[0, -58.8, 0]` | Set in `translateByoaTrackToKartSim` |
| Quaternion Layout | `[w, x, y, z]` (identity `[1, 0, 0, 0]`) | `"wxyz"` (default) or `"xyzw"` (`export const quatOrder = "xyzw"`) | `wxyzToXyzw` / `xyzwToWxyz` + basis conjugation `zUpToYUpQuat` / `yUpToZUpQuat` |
| Control Mask | 7-bit `0x7F` (`UP, DOWN, LEFT, RIGHT, SHIFT, CTRL, EXCEED_X`) | `{ up, down, left, right, steer, drift, item, exceed }` | `decodeArenaInputMaskToKartSim` (`LEFT -> +1`, `RIGHT -> -1`) |
| Step Size | Unified `8 ms` (`125 Hz`) physics step; model decision interval `stepDtMs` is any positive multiple of `8 ms` (default `16 ms`) | `8 ms` passed to `step(dtMs, controls)` on every physics step | Exact 8 ms physics-step lockstep; keys are held between decision steps |

---

## 4. Strict Separate Leaderboard Guarantee (`kartsim:*`)

`rekart_phys` and `kartsim` **never** share leaderboards, ratings, or replay rankings:

- Every leaderboard key is partitioned by `resolveArenaLeaderboardId(engineId, boardKey)` into `rekart_phys:<boardKey>` vs `kartsim:<boardKey>`.
- `assertSameEngineLeaderboard(entryA, entryB)` throws on any cross-engine comparison attempt.
- Submissions declaring `"engineId": "kartsim"` are evaluated exclusively under `kartsim:*` boards and verified against `--engine kartsim`.

---

## 5. Low-Cost Migration from KartSim to ReKart (`rekart_phys`)

If you already have a policy trained on KartSim and want to enter the primary ReKart leaderboard, migration requires minimal effort:

1. **Same control & observation contract**: Both engines expose identical 7-bit control masks (`0x7F`), canonical `PublicFrameState` fields, and 4 geometry query primitives; raw KartSim coordinate features differ only by the fixed orthogonal axis bijection in Section 3 (`Y-up ↔ Z-up`), so your network architecture and sampler logic require little to no rewrite.
2. **Direct warm-start from existing weights**: Because both engines share the same classic kart-racing mechanics (launch, steering, drift gauge, mini-boost, nitro, and V1 Exceed), existing KartSim weights transfer directly as a strong warm-start initialization.
3. **~50× faster local fine-tuning**: Switch `"engineId"` to `"rekart_phys"` (or train directly against `03_rl_vecenv/vec_env.mjs`) and run a brief local fine-tuning pass — at ~50× headless throughput, minor physics feel differences converge rapidly on a regular desktop PC.
