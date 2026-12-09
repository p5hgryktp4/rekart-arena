# ReKart Arena Starter Kit

Build, verify, package, and encrypt a compliant ReKart Arena v2 AI submission in under 10 minutes.

## Competition Runtime & Hard Limits

| Parameter | Official Requirement |
|---|---|
| Physics step & controls | `32 ms` (`31.25 Hz`), 7-bit mask (`0x7F`: `UP`, `DOWN`, `LEFT`, `RIGHT`, `SHIFT`, `CTRL`, `EXCEED_X`), official default speed tier |
| Supported engines | `"rekart_phys"` (primary), `"kartsim"` (secondary BYOE, strictly separate `kartsim:*` leaderboard — see [KARTSIM-BYOE.md](./KARTSIM-BYOE.md)) |
| Submission format | `submission.zip` with `manifest.json` (`rekart-arena-submission/v2`), `sampler` (`.mjs` or `.wasm` WASI), and `model.onnx` (Opset `17..21`, standard official ops only, concrete static shapes, no local `FunctionProto`, no `Einsum`, no `.pt`/`.pth`/`.pkl`, no inline kart physics overrides) |
| Package size | `<= 32 MB` (`33_554_432` bytes) |
| Sampler budget | Precompute `<= 2000 ms`, static cache `<= 64 MB`, step P99 `<= 0.5 ms` (hard kill `3.0 ms`), obs output `<= 64 KB` |
| Model budget | `<= 36_000_000 MACs/step`, total auxiliary/recurrent state `<= 16 KB` (`16_384` bytes), single-core P99 `<= 2.0 ms`, end-to-end P99 `<= 2.5 ms` (hard kill `8.0 ms`) |

## Starter Templates & Reference Guides

1. **`01_rule_bot/`** — Zero-training deterministic rule-following bot (`sampler.mjs` + valid 112-MAC `model.onnx`). Passes `rekart-arena verify` out of the box.
2. **`02_bc_colab/`** — Behavioral cloning pipeline (`sampler.mjs` + `bc_train_and_export.py` + `colab_quickstart.ipynb` + `requirements.txt`) ready for free Colab T4, exporting ONNX Opset 17 + optional INT8 quantization.
3. **`03_rl_vecenv/`** — Parallel Node.js `vec_env.mjs` driving `N` concurrent live `rekart_phys.wasm` (or BYOE `kartsim`) instances at `32 ms`, clean PPO baseline `train_ppo.py`, `export_onnx.py`, `requirements.txt`, vector `sampler.mjs` (36D), and **2D CNN local heightfield + ray obstacle grid rasterizer** `sampler_2d_grid.mjs` (`3x16x16 = 768` floats, `3,072 B`, zero RGB textures!).
4. **[KARTSIM-BYOE.md](./KARTSIM-BYOE.md)** — Copyable external KartSim secondary engine wrapper contract & `kartsim:*` separate leaderboard guide.
5. **[../byoa/BYOA-SCHEMA.md](../byoa/BYOA-SCHEMA.md)** — Complete intermediate BYOA AssetPack schema, canonical SHA-256 verification algorithm, and `--extractor` hook contract.
6. **[../SUBMISSION-GUIDE.md](../SUBMISSION-GUIDE.md)** — Complete sampler + ONNX model submission contract, one-command `prepare` / `upload` CLI workflow, board keys & error codes.

## 10-Minute End-to-End Flow (Unified CLI)

```sh
# 1. Initialize offline CC0 Demo Pack cache (defaults to ./.rekart-arena-cache)
node arena/cli/rekart-arena.mjs init --demo

# 2. Verify the ready-to-run starter bot against live rekart_phys.wasm
#    (auto-enforces BYOA banned-karts.json + official-hashes.json + child-process sampler isolation)
node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot

# 3. Pack submission.zip and verify the archive
node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out /tmp/submission.zip
node arena/cli/rekart-arena.mjs verify /tmp/submission.zip

# 4. Verify remote TEE attestation (SHA-256 or AMD SEV-SNP SHA-384) & encrypt client-side
node arena/cli/rekart-arena.mjs submit /tmp/submission.zip \
  --attestation /path/to/tee-attestation.json \
  --expected-measurement <reproducible-judge-measurement-hex> \
  --out /tmp/encrypted-bundle.json
```

For RL training throughput & BYOA pack checks:

```sh
# Benchmark 4 parallel live rekart_phys.wasm environments (zero Python deps)
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 64

# Drive a verified local BYOA pack with a specific track and kart
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --pack ./.rekart-arena-cache --track village_R01 --kart-id demo_kart
```
