# Template 02: Behavioral Cloning from Verified `.ksvx` Replays (`02_bc_imitation`)

Imitation-learning starter template that trains a compact 7-bit control policy directly from verified `.ksvx` replays (including the 10 built-in golden replays under [`arena/verify-physics/golden/`](../../verify-physics/golden/manifest.json), starting with `village_R01.ksvx` `50.432 s`) and exports a verified `submission.zip`. Runs locally on any standard Windows / macOS / Linux machine (no cloud platform required).

## Contents

- `sampler.mjs` — Deterministic 32-float (`128 B`) feature extractor (6 ego-frame lookahead waypoints at `[5, 12, 20, 30, 45, 65] m`, kinematics, drift/nitro/mini-boost/Exceed state).
- `extract-ksvx-dataset.mjs` — **Zero-dependency Node.js** `.ksvx` -> `.npz` extractor (works with ANY custom `--sampler` and optional `--pack` for 0-skew exact `rekart_phys.wasm` rollout features) **plus** a built-in zero-PyTorch JS BC trainer & ONNX Opset 17 exporter (`rekart-arena bc`).
- `bc_train_and_export.py` — Standalone local PyTorch trainer (reads `--ksvx`, `--data .npz`, or `--synthetic-demo`, runs on CPU or GPU) + ONNX Opset 17 exporter + optional INT8 dynamic quantization + static cap checks (`<= 100M MACs`, `<= 64 MB`, `h_state <= 64 KB`) + `manifest.json` emitter.
- `requirements.txt` — Optional Python dependencies (`torch>=2.2`, `numpy>=1.26`, `onnx>=1.16`, `onnxruntime>=1.18`).

## Path A: Zero-PyTorch Instant Closed Loop (Node.js 22+ Only)

Run straight after cloning — no Python, no PyTorch, no npm installs required:

```sh
# 1. Train directly on golden village_R01.ksvx (50.432 s) and export submission + .npz
node arena/cli/rekart-arena.mjs bc \
  --ksvx arena/verify-physics/golden/village_R01.ksvx \
  --out ./village_bc.npz \
  --train-out ./submission_bc \
  --team my-bc-team \
  --kart-id demo_kart \
  --epochs 40

# (Optional) Train on all 10 golden verified .ksvx replays using exact local BYOA features:
# node arena/cli/rekart-arena.mjs bc \
#   --ksvx arena/verify-physics/golden \
#   --pack ./.rekart-arena-cache \
#   --sampler arena/starter-kit/02_bc_imitation/sampler.mjs \
#   --out ./golden10_bc.npz \
#   --train-out ./submission_bc_10

# 2. Pre-flight compliance verify & 3D replay
node arena/cli/rekart-arena.mjs verify ./submission_bc
node arena/cli/rekart-arena.mjs replay --submission ./submission_bc --pack ./.rekart-arena-cache --track village_R01 --steps 4000 --no-serve --json
```

## Path B: Local PyTorch Training (CPU or GPU)

```sh
pip install -r arena/starter-kit/02_bc_imitation/requirements.txt

# Train directly from verified golden .ksvx (works on any local CPU/GPU):
python3 arena/starter-kit/02_bc_imitation/bc_train_and_export.py \
  --ksvx arena/verify-physics/golden/village_R01.ksvx \
  --out ./submission_bc \
  --kart-id demo_kart \
  --engine rekart_phys

# Or train on all 10 golden .ksvx replays with exact local BYOA + custom sampler extraction:
python3 arena/starter-kit/02_bc_imitation/bc_train_and_export.py \
  --ksvx arena/verify-physics/golden \
  --pack ./.rekart-arena-cache \
  --out ./submission_bc \
  --kart-id demo_kart \
  --engine rekart_phys

node arena/cli/rekart-arena.mjs verify ./submission_bc
```
