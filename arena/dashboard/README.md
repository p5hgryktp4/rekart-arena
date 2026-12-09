# ReKart Arena — Local Training Control Panel & 3D Replay Studio (`arena/dashboard`)

Zero-dependency local web dashboard, starter policy trainer, and integrated **Local 3D Replay Workbench** (Phase 1 + Phase 2) for human competitors and AI coding assistants.

## Quick Start

```sh
# 1. Start the Local Training Control Panel & 3D Replay Studio (http://127.0.0.1:4180/)
node arena/cli/rekart-arena.mjs dashboard
# Auto-detects ./.rekart-arena-cache and its local unpacked art hint if present.
# Or point explicitly to a BYOA pack and your locally unpacked art directory:
# node arena/cli/rekart-arena.mjs dashboard --pack ./.rekart-arena-cache --art-dir ./my-unpacked-dir

# 2. Run starter training directly from CLI with any sampler preset (or custom .mjs path)
node arena/cli/rekart-arena.mjs train --team my-team --sampler minimal_state --steps 4096 --envs 4
# Sampler presets: minimal_state (16D) | lidar_1d (36D) | waypoints_ego (32D) | grid_2d (242D) | ./my_sampler.mjs

# 3. Record a 3D AI replay (TT / 2–8 AI battle / multi-checkpoint ghost) or import an existing .ksv
node arena/cli/rekart-arena.mjs replay --submission arena/starter-kit/01_rule_bot --steps 400
node arena/cli/rekart-arena.mjs replay --mode battle --submission ./bot_a --submission ./bot_b --pack ./.rekart-arena-cache --track village_R01
node arena/cli/rekart-arena.mjs replay --ksv ./daily_best.ksv --pack ./.rekart-arena-cache
```

## Features

### Training Control Panel Tab
1. **Start / Stop Training** on built-in demo tracks or a local BYOA track pack (`--pack` / `--track`) with selectable starter samplers (`minimal_state`, `lidar_1d`, `waypoints_ego`, `grid_2d`).
2. **Monitor Real-Time Progress**: live percentage progress bar (`currentStep / targetSteps`), reward & best-reward curves, average/max speed (`km/h`) curves, and throughput (`steps/s`).
3. **Auto-Saved Replays + One-Click 3D Watch**: starter training automatically saves `replays/best.{replay.json,ksv}` and `replays/latest.{replay.json,ksv}` per run so you can inspect driving behavior immediately in 3D.
4. **One-Click Pre-Flight Verify**: runs `rekart-arena verify` directly on `<runDir>/submission` and displays PASS/FAIL, MACs, P99 latency, and determinism status.

### 3D Replay Studio Tab (On-Demand Local Official Art)
- **Zero Commercial Assets in Repo**: when you configure your own locally unpacked directory (either automatically via `<packDir>/.local-art-source.json`, `--art-dir`, `REKART_ARENA_ART_DIR`, or the UI form), the local server streams track `.dds`/`.png`/`.tga` textures, `skydome.1s`, and kart `model.1s` + PNG textures on demand in memory—strictly refusing encrypted archive directories. Without local art, it falls back cleanly to procedural white-box geometry.
- **Modes**: 1-car Time Trial (`tt`), 2–8 AI real-collision/draft Battle (`battle`), 2–8 AI synchronized Ghost comparison (`ghost`), and `.ksv` drag-and-drop import / `.ksv` export.
- **3D Playback & Inspection**:
  - Cameras: **Chase** (`1`), **Top-Down** (`2`), **Free Orbit** (`3` + drag/scroll/pan), Reset (`R`), Cycle Car (`C`).
  - Transport: Play/Pause (`Space`), exact ±32 ms single-frame stepping (`←` / `→`), timeline scrubber, `0.25×`–`4×` speed.
  - Live HUD: speedometer, lap progress, drift/nitro/exceed gauges, `MINI`/`DUAL` boost window lights, live 7-key input matrix (`↑↓←→ SHIFT CTRL X`), and standings / ghost time delta.
  - Overlays: Official Art toggle, Skydome, live animated dynamic obstacles (`obs_*.obsz`), speed-colored 3D trajectory ribbon, centerline & checkpoint gates (`graph_*.json`), collision wireframe, and **sampler-agnostic `debugPrimitives`**.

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
| `/api/config` | `GET` / `POST` | Inspect or update local `packDir` / `artDir` (refuses encrypted archive dirs) and list pack tracks/karts/submissions |
| `/api/runs` | `GET` | List all training runs with live status & progress % |
| `/api/runs/start` | `POST` | Launch starter training (`team`, `sampler`, `steps`, `envs`, `evalSteps`, `packDir`, `trackId`, `kartId`) |
| `/api/runs/:id` | `GET` | Full run status, `metrics.jsonl` history, replay IDs & cached verify result |
| `/api/runs/:id/stop` | `POST` | Gracefully stop an active managed training run |
| `/api/runs/:id/verify` | `POST` | Run real `rekart-arena verify` pre-flight check on `<runDir>/submission` |
| `/api/replays` | `GET` | List all recorded, training auto-saved, and imported `.ksv` replays |
| `/api/replays/record` | `POST` | Record a deterministic 32 ms `tt` / `battle` / `ghost` replay from 1–8 submissions |
| `/api/replays/import-ksv` | `POST` | Import raw binary or base64 JSON `.ksv` replay into the studio |
| `/api/replays/:id` | `GET` | Full `rekart-arena-replay/v1` JSON frame payload |
| `/api/replays/:id/ksv` | `GET` | Download official-client-compatible `.ksv` replay file |
| `/api/art/*` | `GET` | On-demand local art endpoints (`track-bundle`, `track-ktrk`, `skydome`, `texture`, `track-sidecars`, `kart-model`, `kart-texture`) |
