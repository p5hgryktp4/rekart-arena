# ReKart Arena — Local Training Control Panel & 3D Replay Studio (`arena/dashboard`)

Zero-dependency local web dashboard, starter policy trainer, and integrated **Local 3D Replay Workbench** (Phase 1 + Phase 2) for human competitors and AI coding assistants.

## Quick Start

```sh
# 1. Start the Local Training Control Panel & 3D Replay Studio (http://127.0.0.1:4180/)
node arena/cli/rekart-arena.mjs dashboard
# Reads paths in strict priority: CLI > Env > .rekart-arena.local.json > Auto-detect.
# Or point explicitly to a BYOA pack and your locally unpacked art directory:
# node arena/cli/rekart-arena.mjs dashboard --pack ./.rekart-arena-cache --art-dir ./my-unpacked-dir
```

## Persistent Local Config (`.rekart-arena.local.json`) & Environment Variables

`dashboard`, `train`, and `replay` share a single gitignored workspace configuration file at repo root: **`.rekart-arena.local.json`**:

```json
{
  "packDir": "/path/to/official-cache",
  "artDir": "/path/to/unpacked-art",
  "runsDir": "/path/to/.rekart-arena-runs",
  "replaysDir": "/path/to/.rekart-arena-replays",
  "defaults": {
    "team": "starter-team",
    "trackId": "village_R01",
    "kartId": "demo_kart",
    "sampler": "minimal_state",
    "envs": 4,
    "steps": 4096
  }
}
```

**Resolution priority** (identical across `dashboard`, `train`, and `replay`):
1. **CLI flags (`cli`)**: `--pack`, `--art-dir`, `--runs-dir`, `--replays-dir`, `--team`, `--track`, `--kart-id`, `--sampler`, `--envs`, `--steps`
2. **Environment variables (`env`)**:
   - `REKART_ARENA_PACK_DIR` — default local BYOA physics pack directory
   - `REKART_ARENA_ART_DIR` — default local already-unpacked official art directory
3. **Local config file (`config`)**: `./.rekart-arena.local.json`
4. **Auto-detect (`auto`)**: `./.rekart-arena-cache` (if `tracks.json` exists), `<packDir>/.local-art-source.json`, `./.rekart-arena-runs`, `./.rekart-arena-replays`, and built-in defaults

**Three ways to persist your local paths once** (so `node arena/cli/rekart-arena.mjs dashboard` needs zero flags afterwards):
- Pass `--save-config` to `convert --in <unpacked> --out <pack> --save-config` or `init --pack <src> --out <cache> [--art-dir <unpacked>] --save-config` (both also write `<out>/.local-art-source.json` automatically).
- In the **3D Replay** tab's **Local Official Art & Pack** card, fill in your paths and click **Save as Default** (`POST /api/config` with `persist: true`).
- Edit `.rekart-arena.local.json` directly.

On startup, `dashboard`, `train`, and `replay` log every effective path alongside its resolved source (`cli` / `env` / `config` / `auto`) and emit explicit `WARN:` lines if a configured directory does not exist or is missing required files.

```sh

# 2. Run starter training directly from CLI with any sampler preset (or custom .mjs path)
node arena/cli/rekart-arena.mjs train --team my-team --sampler minimal_state --steps 4096 --envs 4
# Sampler presets: minimal_state (16D) | lidar_1d (36D) | waypoints_ego (32D) | grid_2d (242D) | ./my_sampler.mjs

# 3. Record a 3D AI replay (TT / 2–8 AI battle / multi-checkpoint ghost) or import an existing .ksvx / .ksv
node arena/cli/rekart-arena.mjs replay --submission arena/starter-kit/01_rule_bot --steps 400
node arena/cli/rekart-arena.mjs replay --mode battle --submission ./bot_a --submission ./bot_b --pack ./.rekart-arena-cache --track village_R01
node arena/cli/rekart-arena.mjs replay --ksvx ./comparison_ghost.ksvx --pack ./.rekart-arena-cache
node arena/cli/rekart-arena.mjs replay --ksv ./daily_best.ksv --pack ./.rekart-arena-cache
```

## Features

### Training Control Panel Tab
1. **Start / Stop Training** on built-in demo tracks or a local BYOA track pack (`--pack` / `--track`) with selectable starter samplers (`minimal_state`, `lidar_1d`, `waypoints_ego`, `grid_2d`). Note that built-in `rekart-arena train` (default `--eval-steps 64`) is a deliberately minimal workflow scaffold for verifying training, dashboard telemetry, replay recording, and ONNX export—not a strong competitive racing baseline.
2. **Monitor Real-Time Progress**: live percentage progress bar (`currentStep / targetSteps`), reward & best-reward curves, average/max speed (`km/h`) curves, and throughput (`steps/s`).
3. **Auto-Saved `.ksvx` Replays + One-Click 3D Watch**: starter training automatically saves `replays/best.{ksvx,ksv}` and `replays/latest.{ksvx,ksv}` per run so you can inspect driving behavior immediately in 3D or export open `.ksvx` (`ksvx/v1.0`, see [`arena/KSVX-SPEC.md`](../KSVX-SPEC.md)).
4. **One-Click Pre-Flight Verify**: runs `rekart-arena verify` directly on `<runDir>/submission` and displays PASS/FAIL, MACs, P99 latency, and determinism status.

### 3D Replay Studio Tab (On-Demand Local Official Art)
- **Zero Commercial Assets in Repo**: when you configure your own locally unpacked directory (either automatically via `<packDir>/.local-art-source.json`, `--art-dir`, `REKART_ARENA_ART_DIR`, or the UI form), the local server streams track `.dds`/`.png`/`.tga` textures, `skydome.1s`, and kart `model.1s` + PNG textures on demand in memory—strictly refusing encrypted archive directories. Without local art, it falls back cleanly per layer to procedural white-box geometry and surfaces exact fallback status in the UI.
- **Modes**: 1-car Time Trial (`tt`), 2–8 AI real-collision/draft Battle (`battle`), 2–8 AI synchronized Ghost comparison (`ghost`), and drag-and-drop **`.ksvx` import / export** (`schema: "ksvx/v1.0"`, arbitrary fixed or variable sampling frequency, see [`arena/KSVX-SPEC.md`](../KSVX-SPEC.md)) plus auxiliary `.ksv` viewer import/export.
- **3D Playback & Inspection**:
  - Cameras: **Chase** (`1`), **Top-Down** (`2`), **Free Orbit** (`3` + drag/scroll/pan), Reset (`R`), Cycle Car (`C`).
  - Transport: Play/Pause (`Space`), exact ±16 ms single-frame stepping (`←` / `→`), timeline scrubber, `0.25×`–`4×` speed.
  - Live HUD: speedometer, lap progress, drift/nitro/exceed gauges, `MINI`/`DUAL` boost window lights, live 7-key input matrix (`↑↓←→ SHIFT CTRL X`), and standings / ghost time delta.
  - Overlays: Official Art toggle, Skydome, live animated dynamic obstacles (`obs_*.obsz`), speed-colored 3D trajectory ribbon, centerline & checkpoint gates (`graph_*.json`), collision wireframe, and **sampler-agnostic `debugPrimitives`**.
  - **Normal / Winding / Lighting Diagnostics**:
    - URL query switches: `?debug=normals` (`MeshNormalMaterial` across track, obstacles & karts; `+Z` upward roads appear blue/violet), `?debug=frontside` (`side: THREE.FrontSide` culling so any inverted winding vanishes immediately), `?debug=litwhite` (white matte diffuse + sun light only to isolate directional shading), or combined (`?debug=normals,frontside`).
    - Diagnostic bar in UI: **Standard / Normals / Brightness Diag** mode selector, **FrontSide** culling toggle, **Exposure** slider (`0.40–2.20`, default `1.00`, `NoToneMapping` at `1.00` / `LinearToneMapping` when adjusted), and **Hemisphere Light** intensity slider (`0.00–3.00`, default `1.60`).
    - All geometry pipelines (track KTRK, skydome, obstacles, and kart `model.1s` via shared `geometry-normals.js`) normalize triangles to canonical right-handed CCW winding (synchronizing index swaps with `mirrorX` and light X alignment) before computing smooth vertex normals.

## Local Unpacked Art Directory Layout (`--art-dir`)

Point `--art-dir` (or `REKART_ARENA_ART_DIR`, `<packDir>/.local-art-source.json`, or the Replay tab form) to the root of your **already-unpacked** local asset directory (containing zero encrypted archive files):

```text
<art-dir>/
├── track/<trackId>/                 # (also searched under track_/<trackId>/)
│   ├── track.1s                     # Track scene (physics geometry + per-mesh UV transforms)
│   ├── skydome.1s                   # Optional: official 3D sky dome scene
│   └── *.dds / *.png / *.tga / *.jpg  # Track-specific textures
├── track/
│   └── track@zz.{xml,bml}           # Optional: folder-alias & common track metadata
├── theme/
│   ├── <theme>/texture/             # Shared theme textures (<theme> = prefix before `_`, e.g. village, beach)
│   │   └── *.dds / *.png / *.tga
│   └── common/texture/              # Shared banners/signs/start-gate textures (e.g. ad_start, arrows)
│       └── *.dds / *.png / *.tga
└── kart_/<kartId>/                  # (also searched under kart/<kartId>/)
    ├── model.1s                     # Official 3D kart mesh hierarchy
    ├── 0.png                        # Layer 0: paint / highlight / shading mask
    ├── 1.png                        # Layer 1: surface detail decals + #FF00FF cutout chroma-key
    ├── 2.png                        # Optional Layer 2: secondary paint zone (keyed by #00FFFF in 1.png)
    └── shadow.png                   # Optional: ground contact shadow quad
```

| Use Case | Required Subdirectories & Files |
|---|---|
| **Physics-only training (`convert` → `init --pack`)** | `track/<id>/track.1s` (or `track_/<id>/track.1s`), optional `track/track@zz.{xml,bml}`, and `kart_/<id>/param*.{xml,kml,bml,eml}` + `model.1s` (collision bounds). Textures & `theme/` are not needed for headless physics. |
| **Full Official 3D Replay (`dashboard` / `replay`)** | Everything above **plus**: track textures in `track/<id>/`, `theme/<theme>/texture/`, and `theme/common/texture/`; `track/<id>/skydome.1s`; and kart visuals in `kart_/<id>/{model.1s, 0.png, 1.png, 2.png?, shadow.png?}`. |

**Track texture search order** (case-insensitive, supports `@xx` locale-suffix fallback):
`track/<id>/` → `track_/<id>/` → optional `folder=` alias → `theme/<theme>/texture/` → `theme/<theme>/` → `theme/common/texture/` → `theme/common/`.

## Partial-Asset Fallback Matrix & UI Indicators

Fallbacks are strictly **per layer**—missing one file never breaks unrelated layers. Whenever any layer falls back, the Replay Studio header badge (`#replayArtStageBadge`) switches from green (`Official Art`) to amber (`Partial White-Box`) or neutral (`White-Box`), and the warning bar (`#replayFallbackNotice`) right above the 3D canvas lists the exact missing layer(s) and sample missing names:

| Missing Local Asset | What Falls Back to White-Box | Remaining Official Layers | UI Indicator |
|---|---|---|---|
| No `.ktkz` for track (e.g. Demo Pack) | Entire track uses procedural grid floor + synthesized asphalt road ribbon | Official kart models (if `artDir` has `kart_/<id>/`) | Badge: `White-Box · <trackId>`; Notice: `Track geometry missing (.ktkz)` |
| No `--art-dir` configured (only `.ktkz` pack) | All track meshes render untextured gray; gradient sky; placeholder karts | Exact official `.ktkz` 3D track geometry, dynamic obstacles, centerline & gates | Badge: `Partial White-Box · 0/N tex · 0/M karts`; Notice: `Unpacked local art dir not configured` |
| Missing `theme/<theme>/texture/` or `theme/common/texture/` | Only meshes referencing the missing textures render untextured gray | All found track textures, skydome, obstacles, and kart models | Badge: `Partial White-Box · found/total tex`; Notice lists missing count + first 3 missing texture names |
| Missing `track/<id>/track.1s` (`.ktkz` present, textures present) | Track renders textured, but per-mesh `.1s` 5-slot UV transforms (`meshUvTransforms`) cannot be read | Track `.ktkz` geometry, textures, skydome, karts | `bundle.hasTrack1s === false` in `/api/art/track-bundle` |
| Missing `track/<id>/skydome.1s` | Procedural zenith-to-horizon gradient sky dome | Official textured track, obstacles, and kart models | Badge omits `Sky`; Notice: `skydome.1s missing → gradient sky` |
| Missing `kart_/<id>/model.1s` (e.g. `demo_kart`, or ~10% of unpacked classic karts that ship `param` physics only without a dedicated `model.1s`) | That car renders as a stylized 3D placeholder kart with wheels, spoiler & driver (still 100% valid for physics training & official verification) | Official track, skydome, obstacles, and any other car whose `model.1s` exists | Replay selector tags missing-model karts `(white-box)` when local art is configured; Badge: `loaded/total karts`; Notice lists missing kart ID(s) |
| Missing `kart_/<id>/0.png` (only `1.png` exists) | Kart still renders its official 3D mesh with `1.png` decals and `#FF00FF` cutouts removed (no base paint tint layer) | Official kart 3D mesh & cutout transparency | Seamless degradation (no magenta blocks) |

## Original Assets ↔ Browser WebGL Orientation & Compatibility

When integrating unpacked classic-client assets into a browser WebGL / Three.js renderer (whether using the built-in Replay Studio or writing your own viewer), five coordinate/texture rules govern visual correctness:

1. **Right-Handed Z-Up & Un-Mirrored Display Frame (`WebClient/public/engine/coord-frame.js`)**
   - Native physics, `.1s` track meshes, and kart `model.1s` meshes are **right-handed Z-up** (`camera.up.set(0, 0, 1)`): kart nose points along `-Y`, driver's **left** is `+X`, driver's **right** is `-X`, and up is `+Z`. Native steering polarity is `LEFT = +1`, `RIGHT = -1`.
   - Older BYOA packs set `mirrorX: true` (`wx = centerX - x`) in `tracks.json` / `track-start.json` for legacy WebGL pipelines that compensated by flipping `camera.projectionMatrix.elements[0] *= -1`. Rendering a `mirrorX: true` mesh *without* a mirrored camera projection flips every turn, billboard, and license plate left-to-right.
   - The Replay Studio always renders in **centered, un-mirrored native Z-up space** (`displayTransform = { centerX, centerY, groundZ, mirrorX: false }`) with a standard right-handed WebGL projection (no negative projection scale, no inverted triangle winding, normals, or orbit controls).
   - Incoming replays are adapted automatically:
     - `coordinateFrame === "web-mirrored"` (or `replay.transform.mirrorX === true`): positions negate `x -> -x`, velocities negate `vx -> -vx`, and orientation quaternions reflect via `mirrorOrientationQuat([qw, qx, qy, qz], true) = [qw, qx, -qy, -qz]`. `debugPrimitives` are adapted identically.
     - `coordinateFrame === "native"` / raw `.ksv` coordinates: translated by `(-centerX, -centerY, -groundZ)` with zero X-flip.
2. **Direct3D Top-Down Texture UVs (`flipY = false`)**
   - All `.1s` / KTRK track meshes, skydomes, dynamic obstacles, and kart `model.1s` meshes store Direct3D top-left UVs (`v = 0` at image top).
   - Both `/api/art/kart-model` (`uvFlipY: false`) and `/api/art/track-ktrk` emit raw top-left UVs, and `replay-viewer.js` uploads every `.dds`, `.tga`, `.png`, `.jpg`, and composited `<canvas>` texture with `tex.flipY = false`.
3. **Per-Mesh `.1s` Static UV Transforms (`meshUvTransforms` & `skydomeUvTransforms`)**
   - Many vertical track signs, banners, and start arches carry 5 float-channel UV transform slots `(uOff, vOff, uScale, vScale, rot)` on their `.1s` texture record. For identity `(0, 0, 1, 1, 0)` this flips `v' = 1 - v`; otherwise it applies the 2×3 affine matrix `[m00, m01, m10, m11, m20, m21]` (`u' = u*m00 + v*m10 + m20`, `v' = u*m01 + v*m11 + m21`).
   - `art-bridge.mjs` extracts `meshUvTransforms` from `<artDir>/track/<id>/track.1s` (and `skydomeUvTransforms` from `skydome.1s`) **without modifying `.ktkz` physics bytes**, and `replay-viewer.js` applies them to mesh UV buffers before rendering.
4. **Kart Multi-Layer Compositing & `#FF00FF` Chroma-Key**
   - Official kart textures split body paint/shading (`0.png`), decals + `#FF00FF` cutout mask (`1.png`), and optional secondary paint (`2.png`, keyed where `1.png == #00FFFF`). Rendering `1.png` raw produces solid bright-magenta patches and ignores paint shading.
   - `replay-viewer.js` composites `0.png` + `1.png` (+ optional `2.png`) onto an offscreen `<canvas>`, clears near-magenta chroma-key pixels (`r >= 235, b >= 235, |r - b| <= 8, g <= 8, a > 0`) to `alpha = 0`, and sets `alphaTest = 127 / 255` when cutout pixels exist.
5. **Dynamic Obstacles (`obs_*.obsz`) Y-Up → Z-Up Alignment**
   - `WebClient/public/engine/rekart-phys-obstacles.js` evaluates each obstacle's `threeMatrix` in Three.js Y-up space using `buildAssetToThreeMatrix(displayTransform)` (`mirrorX = false`). Rotating the obstacle group by `rotation.x = +Math.PI / 2` maps `(tx, ty, tz)` back to centered Z-up `(asset.x - cx, asset.y - cy, asset.z - gz)` 1:1, and static KTRK duplicates listed in `obs.staticMeshIndices` are hidden while live obstacles are active.

### Sampler-Agnostic 3D Debug Overlay (`debugPrimitives`)

The replay workbench never assumes any fixed observation layout. Any custom `sampler.mjs` may optionally return `{ obs, debugPrimitives }` during local replay recording (or attach `obs.debugPrimitives`) using generic world-space primitives:

```js
return {
  obs, // Float32Array
  debugPrimitives: [
    { kind: "ray", origin: [x, y, z], dir: [dx, dy, dz], distance: 18, hit: true, color: "#ef4444" },
    { kind: "point", pos: [wx, wy, wz], radius: 0.35, color: "#facc15" },
    { kind: "polyline", points: [[x0, y0, z0], [x1, y1, z1]], color: "#a855f7" },
    { kind: "box", center: [cx, cy, cz], size: [1.5, 2.2, 0.8], color: "#22c55e" },
  ],
};
```

> Note: Official competition submissions (`rekart-arena verify` / Judge) expect a plain `Float32Array` (or `Uint8Array`); guard debug emission behind a local flag or strip it before `pack`.

## Visualizing Custom Python / PyTorch Training Runs

Any external training script (PyTorch PPO, behavioral cloning, evolutionary search, etc.) is automatically discovered as long as it appends JSON lines to `.rekart-arena-runs/<run_id>/metrics.jsonl`:

```json
{"ts":"2026-12-09T08:00:00Z","iteration":1,"step":512,"targetSteps":10000,"progressPct":5.1,"reward":8.4,"bestReward":9.2,"avgSpeedKmh":132.5,"maxSpeedKmh":188.0,"stepsPerSec":2400}
```

## HTTP API (Programmatic / AI Agent Access)

| Endpoint | Method | Description |
|---|---|---|
| `/` | `GET` | Browser Training Control Panel & 3D Replay Studio UI (supports `?tab=replay&replay=<id>`) |
| `/api/health` | `GET` | Server health, configured directories, art readiness & active process count |
| `/api/config` | `GET` / `POST` | Inspect or update local `packDir` / `artDir` / `defaults` (pass `persist: true` to save `.rekart-arena.local.json`; returns effective `sources`, `defaults` & `warnings`; refuses encrypted archive dirs) |
| `/api/runs` | `GET` | List all training runs with live status & progress % |
| `/api/runs/start` | `POST` | Launch starter training (`team`, `sampler`, `steps`, `envs`, `evalSteps`, `packDir`, `trackId`, `kartId`) |
| `/api/runs/:id` | `GET` | Full run status, `metrics.jsonl` history, replay IDs & cached verify result |
| `/api/runs/:id/stop` | `POST` | Gracefully stop an active managed training run |
| `/api/runs/:id/verify` | `POST` | Run real `rekart-arena verify` pre-flight check on `<runDir>/submission` |
| `/api/replays` | `GET` | List all recorded, training auto-saved, and imported `.ksvx` / `.ksv` replays |
| `/api/replays/record` | `POST` | Record a deterministic 16 ms `tt` / `battle` / `ghost` `.ksvx` replay from 1–8 submissions |
| `/api/replays/import-ksvx` | `POST` | Validate and import an open `.ksvx` (`ksvx/v1.0` or legacy `.replay.json`) file into the studio |
| `/api/replays/import-ksv` | `POST` | Import raw binary or base64 JSON auxiliary `.ksv` replay into the studio |
| `/api/replays/:id` | `GET` | Full `.ksvx` (`ksvx/v1.0`) JSON frame payload |
| `/api/replays/:id/ksvx` | `GET` | Download canonical `.ksvx` (`ksvx/v1.0`) replay file |
| `/api/replays/:id/ksv` | `GET` | Download optional auxiliary `.ksv` replay file for classic client viewing |
| `/api/art/*` | `GET` | On-demand local art bridge endpoints (detailed query parameter reference below) |

### `/api/art/*` Endpoint & Query Parameter Reference

All `/api/art/*` routes are `GET`-only, enforce strict ID & path containment validation (`400` on invalid/traversal parameters, `404` when an optional local asset is absent), and accept optional `?pack=<packDir>` and `?artDir=<artDir>` query overrides (defaulting to the active dashboard config):

| Endpoint | Required Query Params | Optional Params | Response (`200 OK`) |
|---|---|---|---|
| `/api/art/track-bundle` | `track` (`<trackId>`) | `pack`, `artDir` | `application/json` — `{ trackId, procedural, hasKtkz, hasArtDir, hasTrack1s, artSource, transform, entry, textures, meshUvTransforms, textureStats: { total, found, missing }, missingTextures, hasSkydome, skydomeTextures, skydomeUvTransforms, skydomeMissingTextures, hasGraph, hasObs }` |
| `/api/art/track-ktrk` | `track` (`<trackId>`) | `pack` | `application/octet-stream` — uncompressed canonical `KTRK v2` track geometry bytes |
| `/api/art/skydome` | `track` (`<trackId>`) | `artDir` | `application/octet-stream` — uncompressed `KTRK v2` geometry converted on demand from `<artDir>/track/<trackId>/skydome.1s` |
| `/api/art/texture` | `track` (`<trackId>`), `name` (`<textureName>`) | `artDir` | Raw texture bytes (`image/png`, `image/jpeg`, or `application/octet-stream` for `.dds`/`.tga`) + header `X-ReKart-Texture-Format: dds\|png\|tga\|jpeg` |
| `/api/art/track-sidecars` | `track` (`<trackId>`) | `pack` | `application/json` — `{ startPose, graph, obs, properties, entry }` (with `obs_<trackId>.obsz` inflated to JSON) |
| `/api/art/kart-model` | `kart` (`<kartId>`) | `artDir` | `application/json` — `{ kartId, uvFlipY: false, normalsFrame: "local-zup-ccw", winding: "ccw", meshes: [{ name, matSlot, positions, normals, uvs, indices }], availableTextures: [0, 1, ...], hasShadow, bbox: { min, max } }` |
| `/api/art/kart-texture` | `kart` (`<kartId>`), `slot` (`0` \| `1` \| `2` \| `shadow`) | `artDir` | `image/png` — raw PNG bytes for `<artDir>/kart_/<kartId>/<slot>.png` |
