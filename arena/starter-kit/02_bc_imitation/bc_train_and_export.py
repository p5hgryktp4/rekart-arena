#!/usr/bin/env python3
"""
ReKart Arena Starter Template 02 — Behavioral Cloning Trainer & ONNX Exporter

Trains a compact 7-bit multi-label racing policy (UP, DOWN, LEFT, RIGHT, SHIFT,
CTRL, EXCEED_X) on 32-dim observations matching `02_bc_imitation/sampler.mjs`,
exports standard ONNX Opset 17 (optional INT8 dynamic quantization), verifies
Arena v2 Route A hard caps (<= 100M MACs, <= 64 MB package, h_state <= 64 KB), and emits
a complete `manifest.json` + `sampler.mjs` + `model.onnx` submission directory.

Usage:
  python3 bc_train_and_export.py --ksvx arena/verify-physics/golden/village_R01.ksvx --out ./out_bc_submission
  python3 bc_train_and_export.py --ksvx arena/verify-physics/golden --pack ./.rekart-arena-cache --out ./out_bc_submission
  python3 bc_train_and_export.py --synthetic-demo --out ./out_bc_submission
  python3 bc_train_and_export.py --data ./demos.npz --out ./out_bc_submission --quantize-int8
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, TensorDataset

OBS_DIM = 32
ACTION_BITS = 7
MAX_MACS = 100_000_000
MAX_PACKAGE_BYTES = 67_108_864
MAX_HIDDEN_STATE_BYTES = 65_536
MAX_OBS_BYTES = 262_144
SUPPORTED_ENGINES = ("rekart_phys", "kartsim")
WAYPOINT_LOOKAHEAD_M = (5.0, 12.0, 20.0, 30.0, 45.0, 65.0)


class BCPolicyMLP(nn.Module):
    """Feedforward MLP mapping 32D ego-frame waypoints + kinematics to 7 action logits."""

    def __init__(self, obs_dim: int = OBS_DIM, hidden_dim: int = 128, out_dim: int = ACTION_BITS):
        super().__init__()
        self.obs_dim = obs_dim
        self.hidden_dim = hidden_dim
        self.out_dim = out_dim
        self.net = nn.Sequential(
            nn.Linear(obs_dim, hidden_dim),
            nn.ReLU(),
            nn.Linear(hidden_dim, hidden_dim),
            nn.ReLU(),
            nn.Linear(hidden_dim, out_dim),
        )

    def forward(self, obs: torch.Tensor) -> torch.Tensor:
        return self.net(obs)

    def static_macs(self) -> int:
        return (
            self.obs_dim * self.hidden_dim
            + self.hidden_dim * self.hidden_dim
            + self.hidden_dim * self.out_dim
        )


class BCPolicyRecurrent(nn.Module):
    """Recurrent policy with explicit bounded hidden state (h_in -> h_out, <= 64 KB)."""

    def __init__(
        self,
        obs_dim: int = OBS_DIM,
        hidden_dim: int = 128,
        state_dim: int = 64,
        out_dim: int = ACTION_BITS,
    ):
        super().__init__()
        self.obs_dim = obs_dim
        self.hidden_dim = hidden_dim
        self.state_dim = state_dim
        self.out_dim = out_dim
        self.enc = nn.Sequential(nn.Linear(obs_dim + state_dim, hidden_dim), nn.ReLU())
        self.state_proj = nn.Sequential(nn.Linear(hidden_dim, state_dim), nn.Tanh())
        self.head = nn.Linear(hidden_dim, out_dim)

    def forward(self, obs: torch.Tensor, h_in: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        fused = torch.cat([obs, h_in], dim=-1)
        feat = self.enc(fused)
        h_out = self.state_proj(feat)
        logits = self.head(feat)
        return logits, h_out

    def static_macs(self) -> int:
        return (
            (self.obs_dim + self.state_dim) * self.hidden_dim
            + self.hidden_dim * self.state_dim
            + self.hidden_dim * self.out_dim
        )


def masks_to_multilabel(masks: np.ndarray) -> np.ndarray:
    """Convert uint8 7-bit control masks [N] to float32 binary targets [N, 7]."""
    masks_u8 = masks.astype(np.uint8) & 0x7F
    targets = np.zeros((masks_u8.shape[0], ACTION_BITS), dtype=np.float32)
    for bit in range(ACTION_BITS):
        targets[:, bit] = ((masks_u8 >> bit) & 1).astype(np.float32)
    return targets


def make_synthetic_demo_dataset(num_samples: int = 4096, seed: int = 42) -> tuple[np.ndarray, np.ndarray]:
    """Generate a deterministic synthetic demonstration set aligned with 02_bc_imitation/sampler.mjs.

    Observation layout (32 floats = 128 bytes):
      [0..17]  : 6 upcoming ego-frame waypoints at [5, 12, 20, 30, 45, 65] m as (fwd/65, lat/25, dz/10)
      [18..25] : kinematics (speedKmh/300, forwardSpeed/85, lateralSpeed/35, vz/25, wx/5, wy/5, wz/5, grounded)
      [26..31] : racing state (drifting, driftGauge, nitroSlots/2, boostActive, miniBoostReady, exceedGauge)
    """
    rng = np.random.default_rng(seed)
    obs = np.zeros((num_samples, OBS_DIM), dtype=np.float32)

    lookaheads = np.array([5.0, 12.0, 20.0, 30.0, 45.0, 65.0], dtype=np.float32)
    lat0 = rng.uniform(-12.0, 12.0, size=(num_samples, 1)).astype(np.float32)
    yaw0 = rng.uniform(-0.6, 0.6, size=(num_samples, 1)).astype(np.float32)
    curv = rng.uniform(-0.018, 0.018, size=(num_samples, 1)).astype(np.float32)
    slope = rng.uniform(-0.08, 0.08, size=(num_samples, 1)).astype(np.float32)

    for w, dist in enumerate(lookaheads):
        # Simple ego-frame arc approximation for synthetic training data
        heading = yaw0[:, 0] + curv[:, 0] * dist * 0.5
        ego_fwd = dist * np.cos(heading)
        ego_lat = -lat0[:, 0] + dist * np.sin(heading)
        ego_dz = slope[:, 0] * dist
        obs[:, w * 3 + 0] = np.clip(ego_fwd / 65.0, -2.0, 2.0)
        obs[:, w * 3 + 1] = np.clip(ego_lat / 25.0, -2.0, 2.0)
        obs[:, w * 3 + 2] = np.clip(ego_dz / 10.0, -2.0, 2.0)

    # [18..25] Basic kinematics
    speed_norm = rng.uniform(0.1, 0.85, size=num_samples).astype(np.float32)
    obs[:, 18] = speed_norm  # speedKmh / 300
    obs[:, 19] = speed_norm * (300.0 / 3.6 / 85.0)  # forwardSpeed / 85
    obs[:, 20] = rng.normal(0.0, 0.15, size=num_samples).astype(np.float32)  # lateralSpeed / 35
    obs[:, 21] = rng.normal(0.0, 0.05, size=num_samples).astype(np.float32)  # vz / 25
    obs[:, 22:25] = rng.normal(0.0, 0.1, size=(num_samples, 3)).astype(np.float32)  # wx, wy, wz / 5
    obs[:, 25] = 1.0  # grounded

    # [26..31] Basic racing state
    obs[:, 26] = (rng.random(num_samples) < 0.15).astype(np.float32)  # drifting
    obs[:, 27] = rng.uniform(0.0, 1.0, size=num_samples).astype(np.float32)  # driftGauge
    obs[:, 28] = rng.choice([0.0, 0.5, 1.0], size=num_samples).astype(np.float32)  # nitroSlots / 2
    obs[:, 29] = (rng.random(num_samples) < 0.2).astype(np.float32)  # boostActive
    obs[:, 30] = (rng.random(num_samples) < 0.15).astype(np.float32)  # miniBoostReady
    obs[:, 31] = rng.uniform(0.0, 1.0, size=num_samples).astype(np.float32)  # exceedGauge

    # Simple textbook waypoint-following targets (12 m & 20 m lateral offsets)
    # Native basis: right = up x forward points LEFT (+ego_lat is leftward).
    steer_cmd = obs[:, 4] * 1.4 + obs[:, 7] * 0.8
    targets = np.zeros((num_samples, ACTION_BITS), dtype=np.float32)
    targets[:, 0] = 1.0  # UP
    targets[:, 1] = (obs[:, 0] < -0.05).astype(np.float32)  # DOWN if waypoint behind
    targets[:, 2] = (steer_cmd > 0.08).astype(np.float32)  # LEFT (+ego_lat is leftward under native right = up x forward)
    targets[:, 3] = (steer_cmd < -0.08).astype(np.float32)  # RIGHT
    targets[:, 4] = ((np.abs(steer_cmd) > 0.45) & (obs[:, 18] > 0.25)).astype(np.float32)  # SHIFT
    targets[:, 5] = (
        (obs[:, 30] > 0.5) | ((obs[:, 28] >= 0.5) & (np.abs(steer_cmd) < 0.25))
    ).astype(np.float32)  # CTRL
    targets[:, 6] = ((obs[:, 31] >= 0.5) & (np.abs(steer_cmd) < 0.3)).astype(np.float32)  # EXCEED_X
    return obs, targets


def _resolve_contained_manifest_file(base_dir: Path, rel_path: object) -> Path:
    if not isinstance(rel_path, str) or not rel_path.strip():
        raise ValueError(f"Invalid manifest entry file path: {rel_path!r}")
    rel = Path(rel_path)
    if rel.is_absolute():
        raise ValueError(f"Path traversal rejected (absolute path in manifest): {rel_path}")
    root = base_dir.resolve()
    full = (root / rel).resolve()
    try:
        full.relative_to(root)
    except ValueError as exc:
        raise ValueError(f"Path traversal rejected in manifest: {rel_path}") from exc
    return full


def collect_ksvx_files(raw_paths: list[str]) -> list[Path]:
    """Expand .ksvx files, directories, or golden manifest.json paths deterministically."""
    out: list[Path] = []
    seen: set[Path] = set()

    def push(p: Path) -> None:
        rp = p.resolve()
        if rp not in seen:
            seen.add(rp)
            out.append(rp)

    for raw in raw_paths:
        for part in str(raw).split(","):
            part = part.strip()
            if not part:
                continue
            p = Path(part).resolve()
            if not p.exists():
                raise FileNotFoundError(f".ksvx input not found: {p}")
            if p.is_dir():
                manifest_path = p / "manifest.json"
                if manifest_path.is_file():
                    man = json.loads(manifest_path.read_text(encoding="utf-8"))
                    replays = man.get("replays")
                    if isinstance(replays, list) and replays:
                        for entry in replays:
                            file_ref = entry.get("file") if isinstance(entry, dict) else None
                            push(_resolve_contained_manifest_file(p, file_ref))
                        continue
                for child in sorted(p.glob("*.ksvx")):
                    push(child)
            elif p.suffix.lower() == ".json":
                man = json.loads(p.read_text(encoding="utf-8"))
                replays = man.get("replays")
                if isinstance(replays, list) and replays:
                    for entry in replays:
                        file_ref = entry.get("file") if isinstance(entry, dict) else None
                        push(_resolve_contained_manifest_file(p.parent, file_ref))
                else:
                    push(p)
            else:
                push(p)
    return out


def _normalize_quat_wxyz(q: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    w, x, y, z = q
    norm = math.sqrt(w * w + x * x + y * y + z * z)
    if norm > 1e-12:
        return (w / norm, x / norm, y / norm, z / norm)
    return (1.0, 0.0, 0.0, 0.0)


def _quat_wxyz_to_basis(q: tuple[float, float, float, float]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    w, x, y, z = _normalize_quat_wxyz(q)
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    rgt = np.array([1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)], dtype=np.float64)
    fwd = np.array([-(2.0 * (xy - wz)), -(1.0 - 2.0 * (xx + zz)), -(2.0 * (yz + wx))], dtype=np.float64)
    up = np.array([2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy)], dtype=np.float64)
    return rgt, fwd, up


def _estimate_body_angvel(
    q_prev: tuple[float, float, float, float],
    q_cur: tuple[float, float, float, float],
    dt_s: float,
) -> tuple[float, float, float]:
    """Estimate body-frame angular velocity (rad/s) matching rekart_phys snapshot.angularVelocity."""
    if dt_s <= 1e-6:
        return (0.0, 0.0, 0.0)
    w0, x0, y0, z0 = _normalize_quat_wxyz(q_prev)
    w1, x1, y1, z1 = _normalize_quat_wxyz(q_cur)
    if w0 * w1 + x0 * x1 + y0 * y1 + z0 * z1 < 0.0:
        w1, x1, y1, z1 = -w1, -x1, -y1, -z1
    # dq_body = conj(q_prev) * q_cur
    dw = w0 * w1 + x0 * x1 + y0 * y1 + z0 * z1
    dx = w0 * x1 - x0 * w1 - y0 * z1 + z0 * y1
    dy = w0 * y1 + x0 * z1 - y0 * w1 - z0 * x1
    dz = w0 * z1 - x0 * y1 + y0 * x1 - z0 * w1
    sin_half = math.sqrt(dx * dx + dy * dy + dz * dz)
    if sin_half < 1e-9:
        return (0.0, 0.0, 0.0)
    angle = 2.0 * math.atan2(sin_half, max(-1.0, min(1.0, dw)))
    scale = angle / (sin_half * dt_s)
    return (dx * scale, dy * scale, dz * scale)


def _load_ksvx_file(fpath: Path) -> dict:
    raw = fpath.read_bytes()
    if raw[:4] == b"KXB1":
        parents = Path(__file__).resolve().parents
        repo_ai_dir = (parents[3] / "ai") if len(parents) > 3 else None
        if repo_ai_dir is not None and repo_ai_dir.is_dir() and str(repo_ai_dir) not in sys.path:
            sys.path.insert(0, str(repo_ai_dir))
        try:
            import ksvx as _ksvx_mod  # type: ignore
            return _ksvx_mod.decode_ksvx_binary(raw)
        except ImportError as exc:
            raise RuntimeError(
                f"{fpath} is a KXB1 binary .ksvx file; unpack via `rekart-arena ksvx-pack --unpack` or run inside the ReKart repo with ai/ksvx.py available"
            ) from exc
    return json.loads(raw.decode("utf-8"))


def _extract_ksvx_python(ksvx_files: list[Path], car_index: int = 0) -> tuple[np.ndarray, np.ndarray]:
    """Pure-Python 32D feature extractor matching 02_bc_imitation/sampler.mjs (zero BYOA pack required)."""
    obs_list: list[np.ndarray] = []
    mask_list: list[np.ndarray] = []

    for fpath in ksvx_files:
        doc = _load_ksvx_file(fpath)
        cars = doc.get("cars") or []
        if car_index >= len(cars):
            raise ValueError(f"{fpath} has no car at index {car_index}")
        frames = cars[car_index].get("frames") or []
        if len(frames) < 2:
            continue

        # Build centerline polyline matching 02_bc_imitation/sampler.mjs & extract-ksvx-dataset.mjs
        pts_raw: list[list[float]] = []
        for fr in frames:
            p = [float(fr[1]), float(fr[2]), float(fr[3])]
            if not pts_raw or math.dist(p, pts_raw[-1]) >= 0.5:
                pts_raw.append(p)
        closed = False
        if len(pts_raw) >= 3:
            end_dist = math.dist(pts_raw[0], pts_raw[-1])
            if end_dist <= 1.0:
                closed = True
            elif end_dist <= 25.0:
                pts_raw.append(list(pts_raw[0]))
                closed = True
        route_pts = np.asarray(pts_raw, dtype=np.float64)
        seg_vecs = route_pts[1:] - route_pts[:-1] if len(route_pts) >= 2 else np.zeros((0, 3), dtype=np.float64)
        seg_lens = np.linalg.norm(seg_vecs, axis=1) if len(seg_vecs) else np.zeros((0,), dtype=np.float64)
        seg_lens2 = np.sum(seg_vecs * seg_vecs, axis=1) if len(seg_vecs) else np.zeros((0,), dtype=np.float64)
        route_arc = np.concatenate([[0.0], np.cumsum(seg_lens)]) if len(route_pts) >= 1 else np.zeros((0,), dtype=np.float64)
        total_len = float(route_arc[-1]) if len(route_arc) else 0.0
        is_closed = closed and total_len > 10.0

        def eval_route_at(target_arc: float) -> np.ndarray:
            s = target_arc
            if is_closed:
                s = s % total_len
            elif s <= 0.0:
                return route_pts[0]
            elif s >= total_len:
                delta = route_pts[-1] - route_pts[-2]
                seg_len = float(np.linalg.norm(delta))
                if seg_len > 1e-6:
                    return route_pts[-1] + delta * ((s - total_len) / seg_len)
                return route_pts[-1]
            idx = int(np.searchsorted(route_arc, s, side="right")) - 1
            idx = max(0, min(len(route_pts) - 2, idx))
            span = route_arc[idx + 1] - route_arc[idx]
            t = max(0.0, min(1.0, (s - route_arc[idx]) / span)) if span > 1e-6 else 0.0
            return route_pts[idx] + (route_pts[idx + 1] - route_pts[idx]) * t

        n_samples = len(frames) - 1
        file_obs = np.zeros((n_samples, OBS_DIM), dtype=np.float32)
        file_masks = np.zeros((n_samples,), dtype=np.uint8)

        for i in range(n_samples):
            fr = frames[i]
            pos = np.array([float(fr[1]), float(fr[2]), float(fr[3])], dtype=np.float64)
            q = (float(fr[4]), float(fr[5]), float(fr[6]), float(fr[7]))
            vel = np.array([float(fr[8]), float(fr[9]), float(fr[10])], dtype=np.float64)
            rgt, fwd, up = _quat_wxyz_to_basis(q)

            # [0..17] 6 ego-frame waypoints at [5, 12, 20, 30, 45, 65] m
            if len(route_pts) >= 2:
                ap = pos[None, :] - route_pts[:-1]
                t_all = np.where(seg_lens2 > 1e-12, np.sum(ap * seg_vecs, axis=1) / np.maximum(seg_lens2, 1e-12), 0.0)
                t_all = np.clip(t_all, 0.0, 1.0)
                proj = route_pts[:-1] + seg_vecs * t_all[:, None]
                d2 = np.sum((proj - pos[None, :]) ** 2, axis=1)
                best_seg = int(np.argmin(d2))
                base_arc = float(route_arc[best_seg] + t_all[best_seg] * seg_lens[best_seg])
                for w_idx, dist in enumerate(WAYPOINT_LOOKAHEAD_M):
                    wp = eval_route_at(base_arc + dist)
                    delta = wp - pos
                    base = w_idx * 3
                    file_obs[i, base + 0] = np.clip(float(np.dot(delta, fwd)) / 65.0, -2.0, 2.0)
                    file_obs[i, base + 1] = np.clip(float(np.dot(delta, rgt)) / 25.0, -2.0, 2.0)
                    file_obs[i, base + 2] = np.clip(float(np.dot(delta, up)) / 10.0, -2.0, 2.0)
            else:
                for w_idx, dist in enumerate(WAYPOINT_LOOKAHEAD_M):
                    base = w_idx * 3
                    file_obs[i, base + 0] = np.clip(dist / 65.0, -2.0, 2.0)

            # [18..25] kinematics
            if i > 0:
                prev_fr = frames[i - 1]
                dt_ms = max(1e-3, float(fr[0]) - float(prev_fr[0]))
                q_prev = (float(prev_fr[4]), float(prev_fr[5]), float(prev_fr[6]), float(prev_fr[7]))
                wx, wy, wz = _estimate_body_angvel(q_prev, q, dt_ms / 1000.0)
            else:
                wx, wy, wz = (0.0, 0.0, 0.0)
            fwd_spd = float(np.dot(vel, fwd))
            lat_spd = float(np.dot(vel, rgt))
            file_obs[i, 18] = np.clip(float(fr[11]) / 300.0, 0.0, 2.0)
            file_obs[i, 19] = np.clip(fwd_spd / 85.0, -1.0, 2.0)
            file_obs[i, 20] = np.clip(lat_spd / 35.0, -2.0, 2.0)
            file_obs[i, 21] = np.clip(float(vel[2]) / 25.0, -2.0, 2.0)
            file_obs[i, 22] = np.clip(wx / 5.0, -2.0, 2.0)
            file_obs[i, 23] = np.clip(wy / 5.0, -2.0, 2.0)
            file_obs[i, 24] = np.clip(wz / 5.0, -2.0, 2.0)
            file_obs[i, 25] = 1.0 if float(fr[21]) != 0.0 else 0.0

            # [26..31] racing state
            file_obs[i, 26] = 1.0 if float(fr[20]) != 0.0 else 0.0
            file_obs[i, 27] = np.clip(float(fr[13]), 0.0, 1.0)
            file_obs[i, 28] = np.clip(float(fr[14]) / 2.0, 0.0, 1.0)
            file_obs[i, 29] = 1.0 if float(fr[15]) != 0.0 else 0.0
            file_obs[i, 30] = 1.0 if float(fr[16]) != 0.0 else 0.0
            file_obs[i, 31] = np.clip(float(fr[18]), 0.0, 1.0)

            # Causally aligned target mask: frames[i+1][12] is applied at state frames[i]
            file_masks[i] = int(frames[i + 1][12]) & 0x7F

        obs_list.append(file_obs)
        mask_list.append(file_masks)

    if not obs_list:
        raise ValueError("No valid training frames extracted from .ksvx inputs")
    obs_all = np.concatenate(obs_list, axis=0)
    masks_all = np.concatenate(mask_list, axis=0)
    return obs_all, masks_to_multilabel(masks_all)


def load_dataset(
    data_path: Path | None,
    synthetic_demo: bool,
    ksvx_inputs: list[str] | None = None,
    pack_dir: Path | None = None,
    sampler_path: Path | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    if ksvx_inputs:
        ksvx_files = collect_ksvx_files(ksvx_inputs)
        if not ksvx_files:
            raise ValueError(f"No .ksvx files found from --ksvx {ksvx_inputs}")
        needs_node_extractor = pack_dir is not None or sampler_path is not None
        if needs_node_extractor:
            extractor_js = Path(__file__).resolve().parent / "extract-ksvx-dataset.mjs"
            node_bin = shutil.which("node")
            if not node_bin:
                raise RuntimeError(
                    "--pack and/or --sampler with --ksvx require Node.js 22+ on PATH to run extract-ksvx-dataset.mjs "
                    "(refusing silent fallback to default 32D Python extractor)."
                )
            if not extractor_js.is_file():
                raise FileNotFoundError(f"Missing Node extractor script: {extractor_js}")
            with tempfile.TemporaryDirectory(prefix="rekart-bc-ksvx-") as tmpdir:
                tmp_npz = Path(tmpdir) / "ksvx_dataset.npz"
                cmd = [node_bin, str(extractor_js), "--out", str(tmp_npz)]
                if pack_dir is not None:
                    cmd.extend(["--pack", str(pack_dir.resolve())])
                if sampler_path is not None:
                    cmd.extend(["--sampler", str(sampler_path.resolve())])
                for kf in ksvx_files:
                    cmd.extend(["--ksvx", str(kf)])
                print(f"[KSVX] Running exact Node sampler extraction ({len(ksvx_files)} replay(s))...")
                subprocess.run(cmd, check=True)
                with np.load(tmp_npz) as npz:
                    obs = np.asarray(npz["obs"], dtype=np.float32)
                    targets = masks_to_multilabel(np.asarray(npz["action_masks"]))
                return obs, targets
        print(f"[KSVX] Extracting 32D ego-waypoint dataset directly from {len(ksvx_files)} .ksvx file(s)...")
        return _extract_ksvx_python(ksvx_files)

    if synthetic_demo or data_path is None:
        return make_synthetic_demo_dataset()
    with np.load(data_path) as npz:
        obs = np.asarray(npz["obs"], dtype=np.float32)
        if obs.ndim != 2 or obs.shape[1] < 1:
            raise ValueError(f"Expected 2D obs array [N, D], got {obs.shape}")
        if "actions_bits" in npz:
            targets = np.asarray(npz["actions_bits"], dtype=np.float32)
        elif "action_masks" in npz:
            targets = masks_to_multilabel(np.asarray(npz["action_masks"]))
        else:
            raise ValueError("Dataset .npz must contain 'action_masks' [N] or 'actions_bits' [N, 7]")
    return obs, targets


def train_bc(
    model: nn.Module,
    obs: np.ndarray,
    targets: np.ndarray,
    epochs: int,
    batch_size: int,
    lr: float,
    recurrent_state_dim: int,
    device: torch.device,
) -> None:
    ds = TensorDataset(torch.from_numpy(obs), torch.from_numpy(targets))
    loader = DataLoader(ds, batch_size=batch_size, shuffle=True)
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    loss_fn = nn.BCEWithLogitsLoss()
    model.to(device)
    model.train()

    for epoch in range(1, epochs + 1):
        total_loss = 0.0
        total_correct = 0
        total_elems = 0
        for bx, by in loader:
            bx = bx.to(device)
            by = by.to(device)
            opt.zero_grad(set_to_none=True)
            if recurrent_state_dim > 0:
                h_in = torch.zeros((bx.shape[0], recurrent_state_dim), dtype=bx.dtype, device=device)
                logits, _ = model(bx, h_in)
            else:
                logits = model(bx)
            loss = loss_fn(logits, by)
            loss.backward()
            opt.step()
            total_loss += float(loss.item()) * bx.shape[0]
            preds = (logits > 0.0).float()
            total_correct += int((preds == by).sum().item())
            total_elems += by.numel()
        if epoch == 1 or epoch % max(1, epochs // 5) == 0 or epoch == epochs:
            avg_loss = total_loss / max(1, len(ds))
            bit_acc = 100.0 * total_correct / max(1, total_elems)
            print(f"[BC] epoch {epoch:03d}/{epochs:03d}  bce_loss={avg_loss:.4f}  bit_acc={bit_acc:.2f}%")


def export_submission(
    model: nn.Module,
    out_dir: Path,
    team: str,
    engine_id: str,
    kart_id: str,
    opset: int,
    recurrent_state_dim: int,
    quantize_int8: bool,
    obs_dim: int = OBS_DIM,
    sampler_src: Path | None = None,
) -> None:
    if engine_id not in SUPPORTED_ENGINES:
        raise ValueError(f"Unsupported engine '{engine_id}', expected one of {SUPPORTED_ENGINES}")
    if opset < 17 or opset > 21:
        raise ValueError(f"ONNX opset {opset} must be in [17, 21]")

    macs = model.static_macs()
    if macs > MAX_MACS:
        raise ValueError(f"Model static MACs ({macs:,}) exceed limit ({MAX_MACS:,})")

    hidden_state_bytes = recurrent_state_dim * 4
    if hidden_state_bytes > MAX_HIDDEN_STATE_BYTES:
        raise ValueError(
            f"Recurrent hidden state ({hidden_state_bytes} B) exceeds 64 KB limit ({MAX_HIDDEN_STATE_BYTES} B)"
        )

    obs_bytes = obs_dim * 4
    if obs_bytes > MAX_OBS_BYTES:
        raise ValueError(f"Observation size ({obs_bytes} B) exceeds 256 KB limit")

    out_dir.mkdir(parents=True, exist_ok=True)
    model_cpu = model.to("cpu").eval()
    fp32_path = out_dir / ("model_fp32.onnx" if quantize_int8 else "model.onnx")
    final_model_path = out_dir / "model.onnx"

    dummy_obs = torch.zeros((1, obs_dim), dtype=torch.float32)
    if recurrent_state_dim > 0:
        dummy_h = torch.zeros((1, recurrent_state_dim), dtype=torch.float32)
        torch.onnx.export(
            model_cpu,
            (dummy_obs, dummy_h),
            str(fp32_path),
            opset_version=opset,
            input_names=["obs", "h_in"],
            output_names=["action_logits", "h_out"],
            do_constant_folding=True,
        )
    else:
        torch.onnx.export(
            model_cpu,
            dummy_obs,
            str(fp32_path),
            opset_version=opset,
            input_names=["obs"],
            output_names=["action_logits"],
            do_constant_folding=True,
        )

    if quantize_int8:
        from onnxruntime.quantization import QuantType, quantize_dynamic

        quantize_dynamic(
            model_input=str(fp32_path),
            model_output=str(final_model_path),
            weight_type=QuantType.QUInt8,
        )
        fp32_path.unlink(missing_ok=True)

    # Copy exact matching sampler.mjs next to model.onnx (guard self-copy)
    resolved_sampler = sampler_src.resolve() if sampler_src is not None else (Path(__file__).resolve().parent / "sampler.mjs")
    dest_sampler = (out_dir / "sampler.mjs").resolve()
    if resolved_sampler != dest_sampler:
        shutil.copy2(resolved_sampler, dest_sampler)

    manifest = {
        "schema": "rekart-arena-submission/v2",
        "team": team,
        "engineId": engine_id,
        "kartId": kart_id,
        "stepDtMs": 16,
        "speedTier": "official_default",
        "sampler": {
            "path": "sampler.mjs",
            "format": "mjs",
        },
        "model": {
            "path": "model.onnx",
            "opset": opset,
        },
        "obsBytes": obs_bytes,
        "hiddenStateBytes": hidden_state_bytes,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    total_bytes = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    if total_bytes > MAX_PACKAGE_BYTES:
        raise ValueError(f"Submission directory ({total_bytes:,} B) exceeds 64 MB limit")

    print(
        f"[EXPORT] Ready at {out_dir} | macs={macs:,} | h_state={hidden_state_bytes} B "
        f"| total_size={total_bytes:,} B | opset={opset} | int8={quantize_int8}"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="ReKart Arena BC trainer & ONNX Opset 17 exporter")
    parser.add_argument("--data", type=Path, default=None, help="Path to .npz demonstration dataset")
    parser.add_argument(
        "--ksvx",
        type=str,
        action="append",
        default=None,
        help="Path to .ksvx file, directory (e.g. arena/verify-physics/golden), or golden manifest.json (repeatable)",
    )
    parser.add_argument(
        "--pack",
        type=Path,
        default=None,
        help="Optional local BYOA pack dir for 0-skew exact sampler.mjs + rekart_phys.wasm feature extraction",
    )
    parser.add_argument(
        "--sampler",
        type=Path,
        default=None,
        help="Optional custom sampler.mjs (used with --ksvx --pack and copied into exported submission)",
    )
    parser.add_argument("--synthetic-demo", action="store_true", help="Train on synthetic demo data")
    parser.add_argument("--out", type=Path, default=Path("./submission_bc"), help="Output submission dir")
    parser.add_argument("--team", type=str, default="bc-starter", help="Team slug")
    parser.add_argument("--engine", type=str, default="rekart_phys", choices=SUPPORTED_ENGINES)
    parser.add_argument("--kart-id", type=str, default="demo_kart", help="Official kartId (no custom params)")
    parser.add_argument("--hidden-dim", type=int, default=128)
    parser.add_argument("--recurrent-state-dim", type=int, default=0, help="Optional h_state float count (<= 16384)")
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=128)
    parser.add_argument("--lr", type=float, default=3e-3)
    parser.add_argument("--opset", type=int, default=17)
    parser.add_argument("--quantize-int8", action="store_true", help="Apply ONNX dynamic INT8 quantization")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    obs, targets = load_dataset(
        args.data,
        args.synthetic_demo,
        ksvx_inputs=args.ksvx,
        pack_dir=args.pack,
        sampler_path=args.sampler,
    )
    obs_dim = int(obs.shape[1])
    if args.recurrent_state_dim > 0:
        model: nn.Module = BCPolicyRecurrent(
            obs_dim=obs_dim,
            hidden_dim=args.hidden_dim,
            state_dim=args.recurrent_state_dim,
            out_dim=ACTION_BITS,
        )
    else:
        model = BCPolicyMLP(obs_dim=obs_dim, hidden_dim=args.hidden_dim, out_dim=ACTION_BITS)

    print(f"[BC] device={device} samples={len(obs)} obs_dim={obs_dim} macs={model.static_macs():,}")
    train_bc(
        model=model,
        obs=obs,
        targets=targets,
        epochs=args.epochs,
        batch_size=args.batch_size,
        lr=args.lr,
        recurrent_state_dim=args.recurrent_state_dim,
        device=device,
    )
    export_submission(
        model=model,
        out_dir=args.out,
        team=args.team,
        engine_id=args.engine,
        kart_id=args.kart_id,
        opset=args.opset,
        recurrent_state_dim=args.recurrent_state_dim,
        quantize_int8=args.quantize_int8,
        obs_dim=obs_dim,
        sampler_src=args.sampler,
    )


if __name__ == "__main__":
    main()
