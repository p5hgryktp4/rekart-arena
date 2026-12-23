#!/usr/bin/env python3
"""
ReKart Arena Starter Template 03 — Clean PPO Baseline Training Loop

Drives N concurrent `rekart_phys.wasm` (or external BYOE `kartsim`) environments
via `node vec_env.mjs --stdio` (16 ms / 62.5 Hz step, 7-bit V1 Exceed mask, pluggable
`--sampler <preset|path>` defaulting to 36D pure 1D lidar), trains a compact
clipped-PPO actor-critic baseline (<= 100M MACs, h_state <= 64 KB), and saves a
checkpoint compatible with `export_onnx.py`.

Usage:
  python3 train_ppo.py --envs 4 --updates 10 --rollout-steps 128 --sampler lidar_1d --save-ckpt ./ppo_ckpt.pt
  python3 train_ppo.py --pack ./.rekart-arena-cache --track village_R01 --kart-id demo_kart --sampler minimal_state
  python3 train_ppo.py --engine kartsim --kartsim-path ./my-kartsim.mjs --envs 2 --updates 5
  python3 train_ppo.py --mock-env --updates 5 --save-ckpt ./ppo_ckpt.pt
"""

from __future__ import annotations

import argparse
import json
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn
from torch.distributions import Bernoulli

OBS_DIM = 36
ACTION_BITS = 7


class ActorCriticPolicy(nn.Module):
    """Compact PPO actor-critic baseline for 7-bit multi-binary control with optional h_state."""

    def __init__(
        self,
        obs_dim: int = OBS_DIM,
        hidden_dim: int = 128,
        state_dim: int = 0,
    ):
        super().__init__()
        self.obs_dim = obs_dim
        self.hidden_dim = hidden_dim
        self.state_dim = state_dim

        in_dim = obs_dim + state_dim
        self.trunk = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.ReLU(),
            nn.Linear(hidden_dim, hidden_dim),
            nn.ReLU(),
        )
        self.state_proj = nn.Sequential(nn.Linear(hidden_dim, state_dim), nn.Tanh()) if state_dim > 0 else None
        self.actor_head = nn.Linear(hidden_dim, ACTION_BITS)
        self.critic_head = nn.Linear(hidden_dim, 1)

    def forward_actor(
        self, obs: torch.Tensor, h_in: torch.Tensor | None = None
    ) -> tuple[torch.Tensor, torch.Tensor | None]:
        x = torch.cat([obs, h_in], dim=-1) if (self.state_dim > 0 and h_in is not None) else obs
        feat = self.trunk(x)
        h_out = self.state_proj(feat) if self.state_proj is not None else None
        logits = self.actor_head(feat)
        return logits, h_out

    def forward(
        self, obs: torch.Tensor, h_in: torch.Tensor | None = None
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor | None]:
        x = torch.cat([obs, h_in], dim=-1) if (self.state_dim > 0 and h_in is not None) else obs
        feat = self.trunk(x)
        h_out = self.state_proj(feat) if self.state_proj is not None else None
        logits = self.actor_head(feat)
        values = self.critic_head(feat)
        return logits, values, h_out

    def actor_static_macs(self) -> int:
        in_dim = self.obs_dim + self.state_dim
        macs = in_dim * self.hidden_dim + self.hidden_dim * self.hidden_dim + self.hidden_dim * ACTION_BITS
        if self.state_dim > 0:
            macs += self.hidden_dim * self.state_dim
        return macs


class NodeVecEnvClient:
    """Zero-dependency JSONL IPC bridge to `node vec_env.mjs --stdio`."""

    def __init__(
        self,
        num_envs: int,
        engine_id: str,
        kart_id: str,
        max_steps: int,
        pack_dir: str | None = None,
        track_id: str | None = None,
        kartsim_path: str | None = None,
        sampler: str | None = None,
    ):
        script = Path(__file__).resolve().parent / "vec_env.mjs"
        cmd = [
            "node",
            str(script),
            "--stdio",
            "--envs",
            str(num_envs),
            "--engine",
            engine_id,
            "--kart-id",
            kart_id,
            "--max-steps",
            str(max_steps),
        ]
        if pack_dir:
            cmd.extend(["--pack", str(pack_dir)])
        if track_id:
            cmd.extend(["--track", str(track_id)])
        if kartsim_path:
            cmd.extend(["--kartsim-path", str(kartsim_path)])
        if sampler:
            cmd.extend(["--sampler", str(sampler)])
        self.proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        assert self.proc.stdout is not None and self.proc.stdin is not None
        banner = json.loads(self.proc.stdout.readline())
        if not banner.get("ready"):
            raise RuntimeError(f"vec_env.mjs failed to start: {banner}")
        self.num_envs = int(banner["numEnvs"])
        self.obs_dim = int(banner["obsDim"])
        self.sampler_preset = banner.get("samplerPreset") or "lidar_1d"
        self.sampler_path = banner.get("samplerPath")
        self.kart_id = banner.get("kartId") or kart_id

    def _rpc(self, payload: dict[str, Any]) -> dict[str, Any]:
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self.proc.stdin.write(json.dumps(payload) + "\n")
        self.proc.stdin.flush()
        resp = json.loads(self.proc.stdout.readline())
        if not resp.get("ok"):
            raise RuntimeError(f"vec_env RPC error: {resp}")
        return resp

    def reset(self) -> np.ndarray:
        resp = self._rpc({"cmd": "reset"})
        return np.asarray(resp["obs"], dtype=np.float32)

    def step(self, masks: list[int]) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[dict[str, Any]]]:
        resp = self._rpc({"cmd": "step", "actions": masks})
        return (
            np.asarray(resp["obs"], dtype=np.float32),
            np.asarray(resp["rewards"], dtype=np.float32),
            np.asarray(resp["dones"], dtype=np.float32),
            resp["infos"],
        )

    def close(self) -> None:
        try:
            self._rpc({"cmd": "close"})
        except Exception:
            pass
        self.proc.terminate()
        self.proc.wait(timeout=5)


class MockVecEnv:
    """Fast synthetic fallback for testing the training loop without Node."""

    def __init__(self, num_envs: int, seed: int = 7, kart_id: str = "demo_kart", sampler: str | None = None):
        self.num_envs = num_envs
        self.obs_dim = OBS_DIM
        self.kart_id = kart_id
        self.sampler_preset = sampler or "lidar_1d"
        self.sampler_path = None
        self.rng = np.random.default_rng(seed)

    def reset(self) -> np.ndarray:
        return self.rng.normal(0.0, 0.2, size=(self.num_envs, OBS_DIM)).astype(np.float32)

    def step(self, masks: list[int]) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[dict[str, Any]]]:
        obs = self.rng.normal(0.0, 0.2, size=(self.num_envs, OBS_DIM)).astype(np.float32)
        rewards = np.array([0.2 if (m & 1) else -0.1 for m in masks], dtype=np.float32)
        dones = np.zeros((self.num_envs,), dtype=np.float32)
        infos = [{"speedKmh": 120.0 if (m & 1) else 20.0} for m in masks]
        return obs, rewards, dones, infos

    def close(self) -> None:
        pass


def bits_to_masks(action_bits: np.ndarray) -> list[int]:
    masks: list[int] = []
    for row in action_bits:
        m = 0
        for b in range(ACTION_BITS):
            if row[b] > 0.5:
                m |= 1 << b
        masks.append(m & 0x7F)
    return masks


def compute_gae(
    rewards: torch.Tensor,
    dones: torch.Tensor,
    values: torch.Tensor,
    last_value: torch.Tensor,
    gamma: float = 0.995,
    gae_lambda: float = 0.95,
) -> tuple[torch.Tensor, torch.Tensor]:
    steps, num_envs = rewards.shape
    advantages = torch.zeros_like(rewards)
    last_gae = torch.zeros(num_envs, dtype=rewards.dtype, device=rewards.device)
    for t in reversed(range(steps)):
        next_non_terminal = 1.0 - dones[t]
        next_val = last_value if t == steps - 1 else values[t + 1]
        delta = rewards[t] + gamma * next_val * next_non_terminal - values[t]
        last_gae = delta + gamma * gae_lambda * next_non_terminal * last_gae
        advantages[t] = last_gae
    returns = advantages + values
    return advantages, returns


def main() -> None:
    parser = argparse.ArgumentParser(description="ReKart Arena clean PPO baseline trainer on Node ArenaVecEnv")
    parser.add_argument("--envs", type=int, default=4)
    parser.add_argument("--updates", type=int, default=10)
    parser.add_argument("--rollout-steps", type=int, default=128)
    parser.add_argument("--ppo-epochs", type=int, default=4)
    parser.add_argument("--gamma", type=float, default=0.995, help="Discount factor (0.995 ≈ 3.2s horizon @ 16 ms)")
    parser.add_argument("--hidden-dim", type=int, default=128)
    parser.add_argument("--state-dim", type=int, default=0, help="Recurrent h_state dims (<= 4096 floats)")
    parser.add_argument("--lr", type=float, default=3e-4)
    parser.add_argument("--engine", type=str, default="rekart_phys", choices=("rekart_phys", "kartsim"))
    parser.add_argument("--kartsim-path", type=str, default=None, help="External BYOE KartSim module path (--engine kartsim)")
    parser.add_argument("--pack", type=str, default=None, help="Optional verified BYOA cache dir (for real kart/track physics)")
    parser.add_argument("--track", type=str, default=None, help="Optional trackId inside --pack")
    parser.add_argument("--kart-id", type=str, default="demo_kart")
    parser.add_argument(
        "--sampler",
        type=str,
        default=None,
        help="Sampler preset (lidar_1d, minimal_state, grid_2d, waypoints_ego) or custom .mjs path",
    )
    parser.add_argument("--max-steps", type=int, default=1024)
    parser.add_argument("--mock-env", action="store_true")
    parser.add_argument("--save-ckpt", type=Path, default=Path("./rl_policy_ckpt.pt"))
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    env: NodeVecEnvClient | MockVecEnv = (
        MockVecEnv(args.envs, seed=args.seed, kart_id=args.kart_id, sampler=args.sampler)
        if args.mock_env
        else NodeVecEnvClient(
            args.envs,
            args.engine,
            args.kart_id,
            args.max_steps,
            pack_dir=args.pack,
            track_id=args.track,
            kartsim_path=args.kartsim_path,
            sampler=args.sampler,
        )
    )

    try:
        obs_dim = int(env.obs_dim)
        policy = ActorCriticPolicy(
            obs_dim=obs_dim,
            hidden_dim=args.hidden_dim,
            state_dim=args.state_dim,
        ).to(device)
        optimizer = torch.optim.Adam(policy.parameters(), lr=args.lr)

        obs_np = env.reset()
        h_state = (
            torch.zeros((args.envs, args.state_dim), dtype=torch.float32, device=device)
            if args.state_dim > 0
            else None
        )

        print(
            f"[PPO] device={device} engine={args.engine} envs={args.envs} obs_dim={obs_dim} "
            f"actor_macs={policy.actor_static_macs():,} state_bytes={args.state_dim * 4}"
        )

        for upd in range(1, args.updates + 1):
            buf_obs = torch.zeros((args.rollout_steps, args.envs, obs_dim), device=device)
            buf_h = (
                torch.zeros((args.rollout_steps, args.envs, args.state_dim), device=device)
                if args.state_dim > 0
                else None
            )
            buf_act = torch.zeros((args.rollout_steps, args.envs, ACTION_BITS), device=device)
            buf_logp = torch.zeros((args.rollout_steps, args.envs), device=device)
            buf_rew = torch.zeros((args.rollout_steps, args.envs), device=device)
            buf_done = torch.zeros((args.rollout_steps, args.envs), device=device)
            buf_val = torch.zeros((args.rollout_steps, args.envs), device=device)

            speeds: list[float] = []
            with torch.no_grad():
                for t in range(args.rollout_steps):
                    obs_t = torch.from_numpy(obs_np).to(device)
                    buf_obs[t] = obs_t
                    if buf_h is not None and h_state is not None:
                        buf_h[t] = h_state
                    logits, vals, next_h = policy(obs_t, h_state)
                    dist = Bernoulli(logits=logits)
                    act = dist.sample()
                    logp = dist.log_prob(act).sum(dim=-1)

                    masks = bits_to_masks(act.cpu().numpy())
                    next_obs_np, rew_np, done_np, infos = env.step(masks)
                    speeds.extend(float(inf.get("speedKmh", 0.0)) for inf in infos)

                    buf_act[t] = act
                    buf_logp[t] = logp
                    buf_rew[t] = torch.from_numpy(rew_np).to(device)
                    buf_done[t] = torch.from_numpy(done_np).to(device)
                    buf_val[t] = vals.mean(dim=-1)

                    obs_np = next_obs_np
                    if next_h is not None:
                        reset_mask = (1.0 - buf_done[t]).unsqueeze(-1)
                        h_state = next_h * reset_mask

                _, last_vals, _ = policy(torch.from_numpy(obs_np).to(device), h_state)
                last_value = last_vals.mean(dim=-1)

            adv, ret = compute_gae(buf_rew, buf_done, buf_val, last_value, gamma=args.gamma)
            b_obs = buf_obs.reshape(-1, obs_dim)
            b_h = buf_h.reshape(-1, args.state_dim) if buf_h is not None else None
            b_act = buf_act.reshape(-1, ACTION_BITS)
            b_logp = buf_logp.reshape(-1)
            b_adv = (adv.reshape(-1) - adv.mean()) / (adv.std() + 1e-8)
            b_ret = ret.reshape(-1)

            for _ in range(args.ppo_epochs):
                logits, vals, _ = policy(b_obs, b_h)
                dist = Bernoulli(logits=logits)
                new_logp = dist.log_prob(b_act).sum(dim=-1)
                ratio = torch.exp(new_logp - b_logp)
                surr1 = ratio * b_adv
                surr2 = torch.clamp(ratio, 0.8, 1.2) * b_adv
                actor_loss = -torch.min(surr1, surr2).mean()
                critic_loss = 0.5 * ((vals.mean(dim=-1) - b_ret) ** 2).mean()
                entropy = dist.entropy().sum(dim=-1).mean()
                loss = actor_loss + 0.5 * critic_loss - 0.01 * entropy

                optimizer.zero_grad(set_to_none=True)
                loss.backward()
                nn.utils.clip_grad_norm_(policy.parameters(), 0.5)
                optimizer.step()

            mean_rew = float(buf_rew.mean().item())
            mean_spd = float(np.mean(speeds)) if speeds else 0.0
            print(
                f"[RL] update {upd:03d}/{args.updates:03d}  mean_step_reward={mean_rew:+.4f}  "
                f"mean_speed={mean_spd:.1f} km/h  loss={float(loss.item()):.4f}"
            )

        args.save_ckpt.parent.mkdir(parents=True, exist_ok=True)
        torch.save(
            {
                "obs_dim": obs_dim,
                "hidden_dim": args.hidden_dim,
                "state_dim": args.state_dim,
                "sampler_preset": env.sampler_preset,
                "sampler_path": env.sampler_path,
                "kart_id": env.kart_id,
                "state_dict": policy.state_dict(),
            },
            args.save_ckpt,
        )
        print(f"[RL] Saved checkpoint to {args.save_ckpt} (note: NEVER submit .pt directly; run export_onnx.py)")
    finally:
        env.close()


if __name__ == "__main__":
    main()
