# ReKart Arena — Local Training Control Panel (`arena/dashboard`)

Zero-dependency local web dashboard and built-in starter policy trainer for beginners and AI coding assistants.

## Quick Start

```sh
# 1. Start the Local Training Control Panel (default: http://127.0.0.1:4180/)
node arena/cli/rekart-arena.mjs dashboard

# Or run starter training directly from CLI (writes telemetry to ./.rekart-arena-runs/)
node arena/cli/rekart-arena.mjs train --team my-team --steps 4096 --envs 4
```

Open `http://127.0.0.1:4180/` in your browser to:

1. **Start / Stop Training** on built-in demo tracks or a local BYOA track pack (`--pack` / `--track`).
2. **Monitor Real-Time Progress**: live percentage progress bar (`currentStep / targetSteps`), reward & best-reward curves, average/max speed (`km/h`) curves, and throughput (`steps/s`).
3. **One-Click Pre-Flight Verify**: runs `rekart-arena verify` directly on the exported `submission/` (`manifest.json`, `sampler.mjs`, `model.onnx`) and prints PASS/FAIL, MACs, P99 latency, and determinism status.

## Visualizing Custom Python / PyTorch Training Runs

Any external training script (PyTorch PPO, behavioral cloning, evolutionary search, etc.) is automatically discovered by the Control Panel as long as it appends JSON lines to `.rekart-arena-runs/<run_id>/metrics.jsonl`:

```json
{"ts":"2026-12-09T08:00:00Z","iteration":1,"step":512,"targetSteps":10000,"progressPct":5.1,"reward":8.4,"bestReward":9.2,"avgSpeedKmh":132.5,"maxSpeedKmh":188.0,"stepsPerSec":2400}
```

## HTTP API (Programmatic / AI Agent Access)

| Endpoint | Method | Description |
|---|---|---|
| `/` | `GET` | Browser Training Control Panel UI |
| `/api/health` | `GET` | Server health & active process count |
| `/api/runs` | `GET` | List all runs with live status & progress % |
| `/api/runs/start` | `POST` | Launch starter training job (`team`, `steps`, `envs`, `evalSteps`, `packDir`, `trackId`, `kartId`) |
| `/api/runs/:id` | `GET` | Full run status, `metrics.jsonl` history & cached verify result |
| `/api/runs/:id/stop` | `POST` | Gracefully stop an active managed training run |
| `/api/runs/:id/verify` | `POST` | Run real `rekart-arena verify` pre-flight check on `<runDir>/submission` |
