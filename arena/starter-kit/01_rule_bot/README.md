# Template 01: Rule-Following Starter Bot (`01_rule_bot`)

Zero-training pipeline smoke test that verifies the ReKart Arena v2 contract (manifest, sampler isolation, ONNX audit, compute budget, and determinism) in under 2 minutes.

> **Smoke test only:** `rekart-arena verify` runs a short 128-decision-step (~2 s @ 16 ms) compliance and latency check — it does **not** prove full-lap completion. After building or training your own policy, validate full-race completion (`finished: true`) with `rekart-arena replay --steps 36000 --no-serve --json` (288 s @ 8 ms physics) across official tracks.

## Contents

- `manifest.json` — Arena v2 manifest (`rekart-arena-submission/v2`, `engineId: "rekart_phys"`, `kartId: "demo_kart"`, `16 ms`, `obsBytes: 64`, `hiddenStateBytes: 0`).
- `sampler.mjs` — Deterministic track-following & wall-avoidance feature extractor using `queryCourseNearest`, 3-ray `queryRaysBatch`, `miniBoostReady`, `nitroSlots`, and `exceedGauge`.
- `model.onnx` — Standard ONNX Opset 17 `Gemm` model (`[1, 16] -> [1, 7]`, 112 MACs) mapping the 16 sampled features to the 7-bit control logits (`UP, DOWN, LEFT, RIGHT, SHIFT, CTRL, EXCEED_X`).

## Verify, Full-Lap Test & Package

```sh
# 1. Pre-flight compliance, budget & determinism check (128-step / ~2s smoke test)
node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot

# 2. Full-race completion check on a local BYOA official track (check finished / lapsCompleted / finishTimeMs; 36000 x 8 ms physics = 288 s)
node arena/cli/rekart-arena.mjs replay --submission ./my_submission --pack ./.rekart-arena-cache --track village_R01 --steps 36000 --no-serve --json

# 3. Package submission.zip and verify archive
node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out /tmp/01_rule_bot.zip
node arena/cli/rekart-arena.mjs verify /tmp/01_rule_bot.zip
```
