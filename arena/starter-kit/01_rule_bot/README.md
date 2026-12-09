# Template 01: Rule-Following Starter Bot (`01_rule_bot`)

Zero-training reference submission that verifies the complete ReKart Arena v2 pipeline in under 2 minutes.

## Contents

- `manifest.json` — Arena v2 manifest (`rekart-arena-submission/v2`, `engineId: "rekart_phys"`, `kartId: "demo_kart"`, `32 ms`, `obsBytes: 64`, `hiddenStateBytes: 0`).
- `sampler.mjs` — Deterministic track-following & wall-avoidance feature extractor using `queryCourseNearest`, 3-ray `queryRaysBatch`, `miniBoostReady`, `nitroSlots`, and `exceedGauge`.
- `model.onnx` — Standard ONNX Opset 17 `Gemm` model (`[1, 16] -> [1, 7]`, 112 MACs) mapping the 16 sampled features to the 7-bit control logits (`UP, DOWN, LEFT, RIGHT, SHIFT, CTRL, EXCEED_X`).

## Verify & Package

```sh
# 1. Verify directory directly against live rekart_phys.wasm (isolated worker + default BYOA checks)
node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot

# 2. Package submission.zip and verify archive
node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out /tmp/01_rule_bot.zip
node arena/cli/rekart-arena.mjs verify /tmp/01_rule_bot.zip
```
