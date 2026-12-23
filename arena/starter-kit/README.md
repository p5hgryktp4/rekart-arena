# ReKart Arena Starter Kit

Build, verify, package, and encrypt a compliant ReKart Arena v2 AI submission in under 10 minutes.

> **Minimal Textbook Baselines Only:** Every starter template below is intentionally simple so you can verify your end-to-end training, replay, and submission loop quickly without locking you into a single representation. Competitors are completely free to design custom samplers, observation tensors, reward shaping, network architectures, and training algorithms within the competition budgets.

## Competition Runtime & Hard Limits

| Parameter | Official Requirement |
|---|---|
| Physics step, decision interval & controls | Unified `8 ms` (`125 Hz`) physics step for Time Trials and 8-Car Battles; each closed-loop model picks its own decision interval `stepDtMs` (any positive whole multiple of `8 ms`: `8 / 16 / 24 / 32 ... 496 ms`, default `16 ms` / `62.5 Hz`) and is called only on its own decision steps, keeping its previous keys in between; 7-bit mask (`0x7F`: `UP`, `DOWN`, `LEFT`, `RIGHT`, `SHIFT`, `CTRL`, `EXCEED_X`), official default speed tier |
| Supported engines | `"rekart_phys"` (primary), `"kartsim"` (secondary BYOE, strictly separate `kartsim:*` leaderboard — see [KARTSIM-BYOE.md](./KARTSIM-BYOE.md)) |
| Submission format | `submission.zip` with `manifest.json` (`rekart-arena-submission/v2`), `sampler` (`.mjs` or `.wasm` WASI), `model.onnx` (Opset `17..21`, standard official ops, concrete static shapes, multi-input & native dtypes), and optional `precompute.onnx` (no local `FunctionProto`, no `Einsum`, no `.pt`/`.pth`/`.pkl`, no inline kart physics overrides) |
| Package size | `<= 64 MB` (`67_108_864` bytes) |
| Precompute budget | `<= 5000 ms`, static cache `<= 128 MB` (includes optional one-shot `precompute.onnx` per track) |
| Observation & State | `obsBytes <= 256 KB` (native dtype bytes across all inputs: `float32`, `uint8`, `float16`, `int32`, `int64`, ...), total recurrent hidden state `<= 64 KB` (supports 3D GRU & multi-tensor LSTM `h+c`) |
| Unified Step Budget | Per model decision, identical at every `stepDtMs` (including `8 ms`): `<= 100_000_000 MACs/step`, unified `E2E P99 <= 5.0 ms` (single-step hard kill `15.0 ms`, no split sampler/model gates), sandbox RAM `1 GB` (1-core CPU ORT + WASM SIMD128 BVH) |

## Distinct Minimal Baseline Sampling Paradigms

All RL/training entrypoints (`03_rl_vecenv/vec_env.mjs`, `03_rl_vecenv/train_ppo.py`, and `rekart-arena train`) are **sampler-pluggable via `--sampler <preset-or-path>`** and auto-detect `obsDim` directly from your sampler's first output:

| Paradigm | Preset (`--sampler`) | File | Obs Shape / Bytes | Queries Used |
|---|---|---|---|---|
| Minimal rule smoke test | — | `01_rule_bot/sampler.mjs` | `16` floats (`64 B`) | Nearest course + 3-ray fan |
| **1. Ego-Frame Future Waypoints** | `waypoints_ego` | `02_bc_imitation/sampler.mjs` | `32` floats (`128 B`) | Cached `routeSections` only (zero rays, zero heightfield) |
| **2. Pure 1D Horizontal Lidar** | `lidar_1d` | `03_rl_vecenv/sampler.mjs` | `36` floats (`144 B`) | Single batched 15-ray `queryRaysBatch` (zero heightfield, zero course query) |
| **3. 2D Local BEV Grid (CNN)** | `grid_2d` | `03_rl_vecenv/sampler_2d_grid.mjs` | `3x16x16 = 768` floats (`3,072 B`) | Heightfield + rays + cached route ribbon (zero RGB textures) |
| **4. Minimal Kinematics + Tangent** | `minimal_state` | `03_rl_vecenv/sampler_minimal_state.mjs` | `16` floats (`64 B`) | Single `queryCourseNearest` only (zero rays, zero heightfield, zero grid) |
| **Custom Competitor Sampler** | `./my_sampler.mjs` / `.wasm` | Any standalone `.mjs` or WASI `.wasm` | Any `<= 256 KB` (single or named multi-input) | Any subset of read-only trackWorld, `vehicleSpec`, WASM-SIMD BVH queries, & optional `precompute.onnx` |

## Starter Templates & Reference Guides

1. **`01_rule_bot/`** — Minimal deterministic rule-following smoke test (`sampler.mjs` + valid 112-MAC `model.onnx`). Passes `rekart-arena verify` out of the box.
2. **`02_bc_imitation/`** — Platform-agnostic local behavioral cloning pipeline (`sampler.mjs` ego-frame future waypoints + zero-dependency Node.js `extract-ksvx-dataset.mjs` / `rekart-arena bc` + standalone PyTorch `bc_train_and_export.py --ksvx`) that trains directly from the 10 verified golden `.ksvx` replays (`arena/verify-physics/golden/village_R01.ksvx`, etc.) and exports ONNX Opset 17 + optional INT8 quantization.
3. **`03_rl_vecenv/`** — Sampler-pluggable parallel Node.js `vec_env.mjs` driving `N` concurrent live `rekart_phys.wasm` (or BYOE `kartsim`) instances at the default `16 ms` (`62.5 Hz`) decision interval (official physics step `8 ms`) with a minimal progress-only baseline reward, clean PPO baseline `train_ppo.py`, `export_onnx.py` (auto-reads `obs_dim`, `sampler`, and `kart_id` from checkpoints), plus `sampler.mjs` (`lidar_1d`), `sampler_2d_grid.mjs` (`grid_2d`), and `sampler_minimal_state.mjs` (`minimal_state`).
4. **`04_gpu_vecenv/` (Recommended for Competitive RL)** — High-throughput 0-ULP GPU & multithreaded Native CPU vectorized training (`train_ppo_gpu.py`, 256–4096 parallel envs on macOS 14+ Apple Silicon Metal, Linux x86_64 CUDA/CPU, or Windows via WSL2 Linux). Exports checkpoints directly compatible with `03_rl_vecenv/export_onnx.py` and logs live progress to the Local Training Dashboard (`./.rekart-arena-runs/`).
5. **[KARTSIM-BYOE.md](./KARTSIM-BYOE.md)** — Copyable external KartSim secondary engine wrapper contract & `kartsim:*` separate leaderboard guide.
6. **[../byoa/BYOA-SCHEMA.md](../byoa/BYOA-SCHEMA.md)** — Complete intermediate BYOA AssetPack schema, canonical SHA-256 verification algorithm, and `--extractor` hook contract. (Note: character models have zero physics impact and are not loaded or rendered.)
7. **[../SUBMISSION-GUIDE.md](../SUBMISSION-GUIDE.md)** — Complete sampler + ONNX model submission contract, one-command `prepare` / `upload` CLI workflow, board keys & error codes.

## 10-Minute End-to-End Flow (Unified CLI)

```sh
# 1. Initialize offline CC0 Demo Pack cache (defaults to ./.rekart-arena-cache)
node arena/cli/rekart-arena.mjs init --demo

# 2. Verify the ready-to-run starter smoke test against live rekart_phys.wasm
#    (128-step / ~2s compliance, budget & determinism check only — NOT a full-lap completion test)
node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot

# 2b. Validate full-lap completion (`finished: true`, `lapsCompleted`, `finishTimeMs`) on local BYOA tracks (36000 x 8 ms physics = 288 s)
node arena/cli/rekart-arena.mjs replay --submission ./my_submission --pack ./.rekart-arena-cache --track village_R01 --steps 36000 --no-serve --json

# 3. Pack submission.zip and verify the archive
node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out /tmp/submission.zip
node arena/cli/rekart-arena.mjs verify /tmp/submission.zip

# 4. Verify remote TEE attestation (SHA-256 or AMD SEV-SNP SHA-384) & encrypt client-side
node arena/cli/rekart-arena.mjs submit /tmp/submission.zip \
  --attestation /path/to/tee-attestation.json \
  --expected-measurement <reproducible-judge-measurement-hex> \
  --out /tmp/encrypted-bundle.json
```

For pluggable RL training, benchmarks, and BYOA packs:

```sh
# Benchmark 4 parallel live rekart_phys.wasm environments with any sampler preset or custom path
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 64 --sampler lidar_1d
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 64 --sampler minimal_state
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 64 --sampler waypoints_ego
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 64 --sampler ./path/to/my_sampler.mjs

# Run zero-dependency Behavioral Cloning directly from verified golden village_R01.ksvx (no PyTorch needed)
node arena/cli/rekart-arena.mjs bc --ksvx arena/verify-physics/golden/village_R01.ksvx --train-out ./my_bc_bot --team my-team
node arena/cli/rekart-arena.mjs verify ./my_bc_bot

# Run zero-dependency starter workflow trainer (default --eval-steps 64 is a minimal pipeline scaffold, not a competitive baseline)
node arena/cli/rekart-arena.mjs train --sampler minimal_state --steps 1024 --envs 4

# Drive a verified local BYOA pack with a specific track and kart
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --pack ./.rekart-arena-cache --track village_R01 --kart-id demo_kart --sampler lidar_1d
```
