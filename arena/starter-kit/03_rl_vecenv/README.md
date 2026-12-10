# Template 03: Parallel RL VecEnv + Clean PPO Baseline + 2D CNN Grid Sampler (`03_rl_vecenv`)

High-throughput local reinforcement learning template driving `N` concurrent live `rekart_phys.wasm` (or BYOE `kartsim`) instances at `16 ms` (`62.5 Hz`) with the 7-bit V1 Exceed control mask (`0x7F`).

## Contents

- `requirements.txt` — Python dependencies (`torch>=2.2`, `numpy>=1.26`, `onnx>=1.16`, `onnxruntime>=1.18`).
- `sampler.mjs` — Shared single-source-of-truth 36-float (`144 B`) vector feature extractor (11-ray lidar fan, 4 heightfield probes, course-nearest projection, kinematics, drift/nitro/mini-boost/Exceed state).
- `sampler_2d_grid.mjs` — Real 2D ego-centric heightfield + ray obstacle + course centerline grid rasterizer (`3x16x16 = 768` floats = `3,072 B <= 256 KB`) using strictly the official read-only geometry primitives — zero commercial RGB textures required for 2D CNN policies.
- `vec_env.mjs` — Zero-dependency Node.js parallel `ArenaVecEnv` supporting `--pack <byoa-dir>`, `--track <trackId>`, `--kart-id <id>`, `--engine kartsim --kartsim-path <path>`, CLI throughput benchmark, and `--stdio` JSONL IPC mode.
- `train_ppo.py` — Clean clipped-PPO actor-critic baseline bridging to `node vec_env.mjs --stdio`.
- `export_onnx.py` — Strips critic head, exports ONNX Opset 17 (with optional INT8 dynamic quantization), enforces `<= 100M MACs`, `h_state <= 64 KB`, `<= 64 MB`, and bundles `manifest.json` + `sampler.mjs`.

## 16 ms (62.5 Hz) RL Tuning Notes

- **Discount factor (`--gamma`)**: At `16 ms`, effective horizon is `16 ms / (1 - γ)`. Default `γ = 0.995` yields ~3.2 s horizon (whereas `0.99` halves horizon to ~1.6 s).
- **Exploration persistence**: Per-step independent random sampling switches keys every 16 ms, making 200–500 ms drift/charge maneuvers harder to stumble onto. Consider sticky actions or brief action-repeat during early training exploration (without changing the `16 ms` evaluation loop).
- **Recurrent horizon**: GRU/LSTM policies need ~2× BPTT sequence length to span the same corner duration as 32 ms (`rollout-steps` default raised to `128`, `max-steps` to `1024`).
- **Reward scaling**: Scale per-step dense penalties by `dtSec = 0.016` (as `vec_env.mjs` does for progress & stall) so shaping stays rate-invariant.

## Quick Run

```sh
# 1. Benchmark 4 parallel live rekart_phys.wasm environments (zero Python deps)
node arena/starter-kit/03_rl_vecenv/vec_env.mjs --envs 4 --steps 128

# 2. Train clean PPO baseline against live Node VecEnv (requires requirements.txt)
pip install -r arena/starter-kit/03_rl_vecenv/requirements.txt
python3 arena/starter-kit/03_rl_vecenv/train_ppo.py --envs 4 --updates 10 --save-ckpt /tmp/rl_ckpt.pt

# 3. Export compliant ONNX Opset 17 submission & run pre-flight verifier
python3 arena/starter-kit/03_rl_vecenv/export_onnx.py --ckpt /tmp/rl_ckpt.pt --out /tmp/submission_rl
node arena/cli/rekart-arena.mjs verify /tmp/submission_rl
```
