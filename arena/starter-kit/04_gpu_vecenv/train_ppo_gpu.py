#!/usr/bin/env python3
"""
ReKart Arena Starter Template 04 — High-Throughput GPU PPO Training.

Drives `B` concurrent environments (e.g. 256–4096) at 0-ULP parity with `rekart_phys.wasm`
using `ArenaGpuEnv` (Apple Metal or NVIDIA CUDA) + GPU batch 15-ray 1D lidar fan.

Observation layout matches `arena/starter-kit/03_rl_vecenv/sampler.mjs` (36 floats)
1:1, so trained checkpoints export directly to ONNX via `03_rl_vecenv/export_onnx.py`
and pass `rekart-arena verify` with zero train/eval skew!

Usage:
  # 1. Convert Demo or BYOA track to .rkpack:
  node arena/cli/rekart-arena.mjs export-rkpack --demo --out ./rkpacks

  # 2. Install GPU accelerator binaries (Metal or CUDA):
  node arena/cli/rekart-arena.mjs gpu-install

  # 3. Train on GPU & save checkpoint compatible with 03_rl_vecenv/export_onnx.py:
  python3 arena/starter-kit/04_gpu_vecenv/train_ppo_gpu.py \
      --rkpack ./rkpacks/arena_verify_track.rkpack --envs 256 --updates 10 --save-ckpt ./gpu_ppo.pt
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import math
import time
from pathlib import Path

import numpy as np

from arena_gpu_env import (
    ARENA_BIT_CTRL,
    ARENA_BIT_DOWN,
    ARENA_BIT_EXCEED_X,
    ARENA_BIT_LEFT,
    ARENA_BIT_RIGHT,
    ARENA_BIT_SHIFT,
    ARENA_BIT_UP,
    FRAME_FLAG_BOOST_ACTIVE,
    FRAME_FLAG_DRIFTING,
    FRAME_FLAG_DUAL_BOOST_ACTIVE,
    FRAME_FLAG_EXCEED_ACTIVE,
    FRAME_FLAG_FINISHED,
    FRAME_FLAG_GROUNDED,
    FRAME_FLAG_MINI_BOOST_READY,
    FRAME_FLAG_WALL_CONTACT,
    ArenaGpuEnv,
    load_byoa_exceed_config,
    load_byoa_kart_spec,
)

OBS_DIM = 36
ACTION_BITS = 7
FAN_ANGLES_DEG = np.array(
    [-84, -72, -60, -48, -36, -24, -12, 0, 12, 24, 36, 48, 60, 72, 84],
    dtype=np.float32,
)
FAN_COS = np.cos(np.deg2rad(FAN_ANGLES_DEG)).astype(np.float32)
FAN_SIN = np.sin(np.deg2rad(FAN_ANGLES_DEG)).astype(np.float32)
RAY_COUNT = int(FAN_ANGLES_DEG.shape[0])
MAX_RAY_DIST = 60.0

BIT_WEIGHTS = np.array(
    [
        ARENA_BIT_UP,
        ARENA_BIT_DOWN,
        ARENA_BIT_LEFT,
        ARENA_BIT_RIGHT,
        ARENA_BIT_SHIFT,
        ARENA_BIT_CTRL,
        ARENA_BIT_EXCEED_X,
    ],
    dtype=np.uint32,
)


def build_lidar_1d_obs(env: ArenaGpuEnv, frames: np.ndarray) -> np.ndarray:
    """
    Build the exact 36D observation matching `arena/starter-kit/03_rl_vecenv/sampler.mjs`
    for all `B` environments in a single batched GPU raycast call.
    """
    b = frames.shape[0]
    pos = frames["position"]  # (B, 3)
    vel = frames["velocity"]  # (B, 3)
    ang = frames["angular_velocity"]  # (B, 3)

    def _norm3(v: np.ndarray, fb: tuple[float, float, float]) -> np.ndarray:
        nrm = np.linalg.norm(v, axis=-1, keepdims=True)
        safe = np.where(nrm > 1e-8, nrm, 1.0)
        out = v / safe
        bad = (nrm[:, 0] <= 1e-8)
        if np.any(bad):
            out[bad] = fb
        return out

    fwd = _norm3(frames["forward"], (0.0, 1.0, 0.0))
    # Native basis: frames["right"] = up x forward points to the kart's LEFT (lateral_speed = dot(v, right) is +left).
    rgt = _norm3(frames["right"], (1.0, 0.0, 0.0))
    up = _norm3(frames["up"], (0.0, 0.0, 1.0))

    origins = np.repeat((pos + up * 0.6)[:, None, :], RAY_COUNT, axis=1).reshape(b * RAY_COUNT, 3)
    dirs = (
        fwd[:, None, :] * FAN_COS[None, :, None]
        + rgt[:, None, :] * FAN_SIN[None, :, None]
    )
    dir_len = np.linalg.norm(dirs, axis=-1, keepdims=True)
    dirs = (dirs / np.where(dir_len > 1e-8, dir_len, 1.0)).reshape(b * RAY_COUNT, 3)

    hits = env.query_rays_batch(origins, dirs, max_dist=MAX_RAY_DIST)
    dists = np.where(
        (hits["hit"] != 0) & np.isfinite(hits["distance"]),
        hits["distance"],
        MAX_RAY_DIST,
    ).reshape(b, RAY_COUNT)

    obs = np.zeros((b, OBS_DIM), dtype=np.float32)
    obs[:, 0:RAY_COUNT] = np.clip(dists / MAX_RAY_DIST, 0.0, 1.0)

    fl = frames["flags"]
    obs[:, 15] = np.clip(frames["speed_kmh"] / 300.0, 0.0, 2.0)
    obs[:, 16] = np.clip(frames["forward_speed"] / 85.0, -1.0, 2.0)
    obs[:, 17] = np.clip(frames["lateral_speed"] / 35.0, -2.0, 2.0)
    obs[:, 18] = np.clip(vel[:, 2] / 25.0, -2.0, 2.0)
    obs[:, 19] = np.clip(ang[:, 0] / 5.0, -2.0, 2.0)
    obs[:, 20] = np.clip(ang[:, 1] / 5.0, -2.0, 2.0)
    obs[:, 21] = np.clip(ang[:, 2] / 5.0, -2.0, 2.0)
    obs[:, 22] = ((fl & FRAME_FLAG_GROUNDED) != 0).astype(np.float32)
    obs[:, 23] = ((fl & FRAME_FLAG_DRIFTING) != 0).astype(np.float32)

    obs[:, 24] = np.clip(frames["drift_gauge"], 0.0, 1.0)
    obs[:, 25] = np.clip(frames["nitro_slots"].astype(np.float32) / 2.0, 0.0, 1.0)
    obs[:, 26] = ((fl & FRAME_FLAG_BOOST_ACTIVE) != 0).astype(np.float32)
    obs[:, 27] = ((fl & FRAME_FLAG_MINI_BOOST_READY) != 0).astype(np.float32)
    # Match 03_rl_vecenv/sampler.mjs:97 verbatim (reads non-v2 `dualBoostReady` -> always 0.0).
    obs[:, 28] = 0.0
    obs[:, 29] = np.clip(frames["exceed_gauge"], 0.0, 1.0)
    obs[:, 30] = ((fl & FRAME_FLAG_EXCEED_ACTIVE) != 0).astype(np.float32)
    obs[:, 31] = np.clip(frames["lap"].astype(np.float32) / 3.0, 0.0, 1.0)
    obs[:, 32] = np.clip(frames["lap_progress"] / 1000.0, 0.0, 2.0)
    obs[:, 33] = np.clip(fwd[:, 0], -1.0, 1.0)
    obs[:, 34] = np.clip(fwd[:, 1], -1.0, 1.0)
    obs[:, 35] = np.clip(fwd[:, 2], -1.0, 1.0)
    return obs


def compute_rewards_and_dones(
    env: ArenaGpuEnv,
    frames: np.ndarray,
    step_counts: np.ndarray,
    max_steps: int,
) -> tuple[np.ndarray, np.ndarray]:
    near = env.query_course_nearest_batch(frames["position"])
    fl = frames["flags"]
    fwd_speed = frames["forward_speed"]
    wall_hit = ((fl & FRAME_FLAG_WALL_CONTACT) != 0).astype(np.float32)
    finished = (fl & FRAME_FLAG_FINISHED) != 0
    off_track = (frames["position"][:, 2] < -5.0) | ((near["hit"] != 0) & (near["distance"] > 35.0))

    # Align forward velocity with course tangent for dense progress shaping.
    dot_tan = np.sum(frames["velocity"] * near["tangent"], axis=-1)
    course_bonus = np.where(near["hit"] != 0, dot_tan * 0.02 - near["distance"] * 0.005, fwd_speed * 0.02)
    rewards = (course_bonus - wall_hit * 0.1 - off_track.astype(np.float32) * 2.0 + finished.astype(np.float32) * 20.0).astype(np.float32)
    dones = finished | off_track | (step_counts >= max_steps)
    return rewards, dones


def _iso_now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _resolve_torch_device(device_arg: str, torch_mod):
    if device_arg == "cuda":
        return torch_mod.device("cuda")
    if device_arg == "mps":
        return torch_mod.device("mps")
    if device_arg == "cpu":
        return torch_mod.device("cpu")
    if torch_mod.cuda.is_available():
        return torch_mod.device("cuda")
    mps_backend = getattr(torch_mod.backends, "mps", None)
    if mps_backend is not None and mps_backend.is_available():
        return torch_mod.device("mps")
    return torch_mod.device("cpu")


def _infer_kart_id_from_json(kart_json_path: str) -> str:
    p = Path(kart_json_path)
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(doc, dict):
            for key in ("id", "kartId", "name"):
                val = doc.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    except Exception:
        pass
    return p.stem or "demo_kart"


def main() -> None:
    parser = argparse.ArgumentParser(description="ReKart Arena GPU/CPU PPO Starter (Metal, CUDA & Native CPU)")
    parser.add_argument("--rkpack", required=True, help="Path to .rkpack produced by `rekart-arena export-rkpack`")
    parser.add_argument("--kart-json", default=None, help="Optional BYOA karts/<id>.json override (loads both KartSpec and ExceedConfig)")
    parser.add_argument("--runtime-dir", default=None, help="Optional directory containing GPU runtime libraries")
    parser.add_argument("--backend", default="auto", choices=["auto", "metal", "cuda", "cpu"])
    parser.add_argument("--device", default="auto", choices=["auto", "cuda", "mps", "cpu"], help="PyTorch policy training device (auto picks cuda > mps > cpu)")
    parser.add_argument("--threads", type=int, default=0, help="Worker threads for --backend cpu (0 = auto)")
    parser.add_argument("--envs", type=int, default=256)
    parser.add_argument("--rollout-steps", type=int, default=128)
    parser.add_argument("--updates", type=int, default=10)
    parser.add_argument("--max-steps", type=int, default=1024)
    parser.add_argument("--hidden-dim", type=int, default=128)
    parser.add_argument("--lr", type=float, default=3e-4)
    parser.add_argument("--gamma", type=float, default=0.995, help="Discount factor (0.995 ≈ 3.2s horizon @ 16 ms)")
    parser.add_argument("--gae-lambda", type=float, default=0.95)
    parser.add_argument("--clip-eps", type=float, default=0.2)
    parser.add_argument("--epochs", type=int, default=4)
    parser.add_argument("--minibatches", type=int, default=4)
    parser.add_argument("--rolling-spawn", action="store_true")
    parser.add_argument("--runs-dir", default="./.rekart-arena-runs", help="Dashboard runs directory for status.json + metrics.jsonl")
    parser.add_argument("--run-id", default=None, help="Optional run ID under --runs-dir (auto-generated when omitted)")
    parser.add_argument("--no-dashboard-log", action="store_true", help="Disable writing Dashboard status.json / metrics.jsonl telemetry")
    parser.add_argument("--save-ckpt", default="./gpu_ppo_ckpt.pt")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    import torch
    import torch.nn as nn
    from torch.distributions import Bernoulli

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = _resolve_torch_device(args.device, torch)

    class ActorCriticPolicy(nn.Module):
        def __init__(self, obs_dim: int, hidden_dim: int):
            super().__init__()
            self.obs_dim = obs_dim
            self.hidden_dim = hidden_dim
            self.state_dim = 0
            self.trunk = nn.Sequential(
                nn.Linear(obs_dim, hidden_dim),
                nn.ReLU(),
                nn.Linear(hidden_dim, hidden_dim),
                nn.ReLU(),
            )
            self.actor_head = nn.Linear(hidden_dim, ACTION_BITS)
            self.critic_head = nn.Linear(hidden_dim, 1)

        def forward(self, obs: torch.Tensor):
            feat = self.trunk(obs)
            return self.actor_head(feat), self.critic_head(feat)

    kart_specs = None
    exceed_configs = None
    override_kart_id = None
    if args.kart_json:
        ks = load_byoa_kart_spec(args.kart_json)
        ec = load_byoa_exceed_config(args.kart_json)
        kart_specs = [ks] * args.envs
        exceed_configs = [ec] * args.envs
        override_kart_id = _infer_kart_id_from_json(args.kart_json)

    with ArenaGpuEnv(
        args.rkpack,
        args.envs,
        backend=args.backend,
        runtime_dir=args.runtime_dir,
        dt_ms=16,
        num_threads=args.threads,
        rolling_spawn=args.rolling_spawn,
        kart_specs=kart_specs,
        exceed_configs=exceed_configs,
    ) as env:
        track_id = env.track_info.track_id.decode("utf-8", errors="ignore").strip("\x00") or Path(args.rkpack).stem
        pack_kart_id = env.track_info.kart_id.decode("utf-8", errors="ignore").strip("\x00")
        resolved_kart_id = override_kart_id or pack_kart_id or "demo_kart"

        policy = ActorCriticPolicy(OBS_DIM, args.hidden_dim).to(device)
        opt = torch.optim.Adam(policy.parameters(), lr=args.lr)

        frames = env.get_public_frames()
        obs_np = build_lidar_1d_obs(env, frames)
        step_counts = np.zeros((args.envs,), dtype=np.int32)

        t_steps = args.rollout_steps
        b_envs = args.envs
        target_steps = int(args.updates) * int(t_steps) * int(b_envs)
        total_env_steps = 0
        best_reward = float("-inf")
        max_speed_kmh = 0.0
        t0 = time.perf_counter()
        started_at = _iso_now()

        run_dir = None
        metrics_path = None
        status_path = None
        run_id = args.run_id or f"gpu-ppo-{track_id}-{int(time.time())}"
        if not args.no_dashboard_log and args.runs_dir:
            run_dir = Path(args.runs_dir).resolve() / run_id
            run_dir.mkdir(parents=True, exist_ok=True)
            metrics_path = run_dir / "metrics.jsonl"
            status_path = run_dir / "status.json"
            status_path.write_text(
                json.dumps(
                    {
                        "schema": "rekart-arena-training-status/v1",
                        "runId": run_id,
                        "status": "running",
                        "startedAt": started_at,
                        "updatedAt": started_at,
                        "trackId": track_id,
                        "kartId": resolved_kart_id,
                        "samplerPreset": "lidar_1d",
                        "obsDim": OBS_DIM,
                        "backend": env.backend,
                        "device": str(device),
                        "envs": b_envs,
                        "currentStep": 0,
                        "targetSteps": target_steps,
                        "progressPct": 0.0,
                    },
                    indent=2,
                ) + "\n",
                encoding="utf-8",
            )

        for upd in range(1, args.updates + 1):
            buf_obs = np.zeros((t_steps, b_envs, OBS_DIM), dtype=np.float32)
            buf_act = np.zeros((t_steps, b_envs, ACTION_BITS), dtype=np.float32)
            buf_logp = np.zeros((t_steps, b_envs), dtype=np.float32)
            buf_val = np.zeros((t_steps, b_envs), dtype=np.float32)
            buf_rew = np.zeros((t_steps, b_envs), dtype=np.float32)
            buf_done = np.zeros((t_steps, b_envs), dtype=np.float32)

            for t in range(t_steps):
                buf_obs[t] = obs_np
                with torch.no_grad():
                    obs_t = torch.from_numpy(obs_np).to(device)
                    logits, vals = policy(obs_t)
                    dist = Bernoulli(logits=logits)
                    act_t = dist.sample()
                    logp_t = dist.log_prob(act_t).sum(dim=-1)
                act_np = act_t.cpu().numpy()
                buf_act[t] = act_np
                buf_logp[t] = logp_t.cpu().numpy()
                buf_val[t] = vals.squeeze(-1).cpu().numpy()

                # Avoid simultaneous LEFT|RIGHT (0x0C) so GPU training matches rekart_phys.wasm 100%.
                exec_act = act_np.copy()
                both_lr = (exec_act[:, 2] > 0.5) & (exec_act[:, 3] > 0.5)
                if np.any(both_lr):
                    logits_lr = logits[:, 2:4].cpu().numpy()
                    pick_left = logits_lr[both_lr, 0] >= logits_lr[both_lr, 1]
                    exec_act[both_lr, 2] = pick_left.astype(np.float32)
                    exec_act[both_lr, 3] = (~pick_left).astype(np.float32)
                masks = (exec_act.astype(np.uint32) * BIT_WEIGHTS[None, :]).sum(axis=-1, dtype=np.uint32)
                frames = env.step_masks(masks)
                step_counts += 1
                total_env_steps += b_envs

                rew_np, done_np = compute_rewards_and_dones(env, frames, step_counts, args.max_steps)
                buf_rew[t] = rew_np
                buf_done[t] = done_np.astype(np.float32)

                done_indices = np.nonzero(done_np)[0]
                if done_indices.size > 0:
                    frames = env.reset_indices(done_indices.tolist())
                    step_counts[done_indices] = 0
                obs_np = build_lidar_1d_obs(env, frames)

            with torch.no_grad():
                _, last_val_t = policy(torch.from_numpy(obs_np).to(device))
                last_val = last_val_t.squeeze(-1).cpu().numpy()

            adv = np.zeros((t_steps, b_envs), dtype=np.float32)
            last_gae = np.zeros((b_envs,), dtype=np.float32)
            for t in reversed(range(t_steps)):
                nonterm = 1.0 - buf_done[t]
                next_v = last_val if t == t_steps - 1 else buf_val[t + 1]
                delta = buf_rew[t] + args.gamma * next_v * nonterm - buf_val[t]
                last_gae = delta + args.gamma * args.gae_lambda * nonterm * last_gae
                adv[t] = last_gae
            ret = adv + buf_val

            flat_obs = torch.from_numpy(buf_obs.reshape(-1, OBS_DIM)).to(device)
            flat_act = torch.from_numpy(buf_act.reshape(-1, ACTION_BITS)).to(device)
            flat_logp = torch.from_numpy(buf_logp.reshape(-1)).to(device)
            flat_adv = torch.from_numpy(adv.reshape(-1)).to(device)
            flat_ret = torch.from_numpy(ret.reshape(-1)).to(device)
            flat_adv = (flat_adv - flat_adv.mean()) / (flat_adv.std() + 1e-8)

            n_samples = flat_obs.shape[0]
            mb_size = max(1, n_samples // args.minibatches)
            for _ in range(args.epochs):
                perm = torch.randperm(n_samples, device=device)
                for start in range(0, n_samples, mb_size):
                    idx = perm[start:start + mb_size]
                    logits, vals = policy(flat_obs[idx])
                    dist = Bernoulli(logits=logits)
                    new_logp = dist.log_prob(flat_act[idx]).sum(dim=-1)
                    ratio = torch.exp(new_logp - flat_logp[idx])
                    surr1 = ratio * flat_adv[idx]
                    surr2 = torch.clamp(ratio, 1.0 - args.clip_eps, 1.0 + args.clip_eps) * flat_adv[idx]
                    pg_loss = -torch.min(surr1, surr2).mean()
                    vf_loss = 0.5 * ((vals.squeeze(-1) - flat_ret[idx]) ** 2).mean()
                    ent = dist.entropy().sum(dim=-1).mean()
                    loss = pg_loss + 0.5 * vf_loss - 0.01 * ent
                    opt.zero_grad()
                    loss.backward()
                    nn.utils.clip_grad_norm_(policy.parameters(), 0.5)
                    opt.step()

            dt_wall = max(1e-6, time.perf_counter() - t0)
            sps = total_env_steps / dt_wall
            mean_rew = float(buf_rew.mean())
            mean_kmh = float(frames["speed_kmh"].mean())
            iter_max_kmh = float(frames["speed_kmh"].max())
            best_reward = max(best_reward, mean_rew)
            max_speed_kmh = max(max_speed_kmh, iter_max_kmh)
            progress_pct = min(100.0, (total_env_steps / max(1, target_steps)) * 100.0)
            print(
                f"[gpu-ppo] upd={upd:03d}/{args.updates} backend={env.backend} device={device} "
                f"kart={resolved_kart_id} envs={b_envs} steps={total_env_steps} "
                f"sps={sps:,.0f} mean_r={mean_rew:+.4f} mean_kmh={mean_kmh:.1f}"
            )
            if metrics_path is not None and status_path is not None:
                now_iso = _iso_now()
                row = {
                    "ts": now_iso,
                    "iteration": upd,
                    "totalIterations": args.updates,
                    "step": total_env_steps,
                    "targetSteps": target_steps,
                    "progressPct": round(progress_pct, 2),
                    "reward": round(mean_rew, 6),
                    "bestReward": round(best_reward, 6),
                    "avgSpeedKmh": round(mean_kmh, 3),
                    "maxSpeedKmh": round(max_speed_kmh, 3),
                    "stepsPerSec": round(sps, 1),
                }
                with metrics_path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(row) + "\n")
                status_path.write_text(
                    json.dumps(
                        {
                            "schema": "rekart-arena-training-status/v1",
                            "runId": run_id,
                            "status": "completed" if upd == args.updates else "running",
                            "startedAt": started_at,
                            "updatedAt": now_iso,
                            "trackId": track_id,
                            "kartId": resolved_kart_id,
                            "samplerPreset": "lidar_1d",
                            "obsDim": OBS_DIM,
                            "backend": env.backend,
                            "device": str(device),
                            "envs": b_envs,
                            "currentStep": total_env_steps,
                            "targetSteps": target_steps,
                            "progressPct": round(progress_pct, 2),
                            "bestReward": round(best_reward, 6),
                            "avgSpeedKmh": round(mean_kmh, 3),
                            "maxSpeedKmh": round(max_speed_kmh, 3),
                            "stepsPerSec": round(sps, 1),
                        },
                        indent=2,
                    ) + "\n",
                    encoding="utf-8",
                )

        out_path = Path(args.save_ckpt).resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
        torch.save(
            {
                "obs_dim": OBS_DIM,
                "hidden_dim": args.hidden_dim,
                "state_dim": 0,
                "sampler_preset": "lidar_1d",
                "kart_id": resolved_kart_id,
                "state_dict": policy.state_dict(),
            },
            out_path,
        )
        print(f"Saved Arena-compatible PPO checkpoint -> {out_path}")
        print(
            "Export to ONNX submission:\n"
            f"  python3 arena/starter-kit/03_rl_vecenv/export_onnx.py --ckpt {out_path} "
            f"--kart-id {resolved_kart_id} --out ./my_gpu_bot --team my-team\n"
            "  node arena/cli/rekart-arena.mjs verify ./my_gpu_bot"
        )


if __name__ == "__main__":
    main()
