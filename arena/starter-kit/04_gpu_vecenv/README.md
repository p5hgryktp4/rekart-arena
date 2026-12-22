# ReKart Arena — 04 GPU Vectorized Environment (Metal & CUDA)

High-throughput 0-ULP GPU training environment bound strictly to the official
`rekart_phys.wasm` SHA-256 (`arena/portal/gpu-releases.json`).

- **Same Arena Contract**: `16 ms` (`62.5 Hz`) physics step, 7-bit control mask (`0x7F`),
  canonical `PublicFrameState` (`rekart-arena-public-frame/v2`), and all 4 GPU batch
  geometry queries (`rays`, `heightfield`, `nearest_point`, `course_nearest`).
- **Three Backends (Single-Source 0-ULP)**:
  - Apple Silicon Metal (`darwin-arm64-metal`)
  - NVIDIA CUDA Linux x86_64 (`linux-x86_64-cuda`, cubin-only multi-arch `sm_75..sm_120`: Turing, Ampere, Ada, Hopper, Blackwell / Blackwell Ultra & RTX 50 series; CUDA 13.0 / Driver R580+, Ubuntu 22.04+ / `glibc 2.35+`)
  - Official Multithreaded Native CPU (`--backend cpu --threads <N>`, bundled in `librekart_phys_rl.so` on both platforms — full 7-bit `EXCEED_X` mask, `PublicFrameState`, and all 4 batch geometry queries with zero GPU dependency)
- **BYOA Compatible**: Converts your local BYOA pack (or built-in CC0 Demo track)
  into `.rkpack` locally with zero keys.

## Quickstart

```bash
# 1. Install prebuilt GPU accelerator binaries (SHA-256 verified against rekart_phys.wasm)
node arena/cli/rekart-arena.mjs gpu-install

# 2. Export Demo track (or your local BYOA pack) to .rkpack
node arena/cli/rekart-arena.mjs export-rkpack --demo --out ./rkpacks
# Or with your local BYOA pack:
# node arena/cli/rekart-arena.mjs export-rkpack --pack ./.rekart-arena-cache --all --out ./rkpacks

# 3. Train GPU PPO baseline (exact 36D lidar_1d observation matching 03_rl_vecenv/sampler.mjs)
python3 arena/starter-kit/04_gpu_vecenv/train_ppo_gpu.py \
  --rkpack ./rkpacks/arena_verify_track.rkpack \
  --envs 256 --updates 10 --save-ckpt ./gpu_ppo.pt

# 4. Export to Arena ONNX submission & verify against official rekart_phys.wasm
python3 arena/starter-kit/03_rl_vecenv/export_onnx.py \
  --ckpt ./gpu_ppo.pt --out ./my_gpu_bot --team my-team
node arena/cli/rekart-arena.mjs verify ./my_gpu_bot
```

## Control Mask Note

On GPU, asserting both `LEFT` (`bit 2`) and `RIGHT` (`bit 3`) simultaneously (`0x0C`)
resolves to neutral steering (`0.0`). Policies should avoid pressing `LEFT | RIGHT`
simultaneously so training trajectories match `rekart_phys.wasm` at `0 ULP`.

## Offline Installation

```bash
node arena/cli/rekart-arena.mjs gpu-install \
  --from-archive ./rekart-arena-gpu-v2026.12.1-1-darwin-arm64-metal.tar.gz \
  --expected-sha256 <64-hex-sha256>
```

You can also point `ArenaGpuEnv` directly at a directory containing the binaries via
`REKART_ARENA_GPU_DIR=/path/to/gpu-runtime`.
