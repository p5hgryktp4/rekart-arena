#!/usr/bin/env python3
"""
ReKart Arena Starter Template 02 — Behavioral Cloning Trainer & ONNX Exporter

Trains a compact 7-bit multi-label racing policy (UP, DOWN, LEFT, RIGHT, SHIFT,
CTRL, EXCEED_X) on 32-dim observations matching `02_bc_colab/sampler.mjs`,
exports standard ONNX Opset 17 (optional INT8 dynamic quantization), verifies
Arena v2 Route A hard caps (<= 150M MACs, <= 64 MB package, h_state <= 64 KB), and emits
a complete `manifest.json` + `sampler.mjs` + `model.onnx` submission directory.

Usage:
  python3 bc_train_and_export.py --synthetic-demo --out ./out_bc_submission
  python3 bc_train_and_export.py --data ./demos.npz --out ./out_bc_submission --quantize-int8
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, TensorDataset

OBS_DIM = 32
ACTION_BITS = 7
MAX_MACS = 150_000_000
MAX_PACKAGE_BYTES = 67_108_864
MAX_HIDDEN_STATE_BYTES = 65_536
MAX_OBS_BYTES = 262_144
SUPPORTED_ENGINES = ("rekart_phys", "kartsim")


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
    """Generate a deterministic synthetic demonstration set aligned with 02_bc_colab/sampler.mjs.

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
    steer_cmd = obs[:, 4] * 1.4 + obs[:, 7] * 0.8
    targets = np.zeros((num_samples, ACTION_BITS), dtype=np.float32)
    targets[:, 0] = 1.0  # UP
    targets[:, 1] = (obs[:, 0] < -0.05).astype(np.float32)  # DOWN if waypoint behind
    targets[:, 2] = (steer_cmd < -0.08).astype(np.float32)  # LEFT
    targets[:, 3] = (steer_cmd > 0.08).astype(np.float32)  # RIGHT
    targets[:, 4] = ((np.abs(steer_cmd) > 0.45) & (obs[:, 18] > 0.25)).astype(np.float32)  # SHIFT
    targets[:, 5] = (
        (obs[:, 30] > 0.5) | ((obs[:, 28] >= 0.5) & (np.abs(steer_cmd) < 0.25))
    ).astype(np.float32)  # CTRL
    targets[:, 6] = ((obs[:, 31] >= 0.5) & (np.abs(steer_cmd) < 0.3)).astype(np.float32)  # EXCEED_X
    return obs, targets


def load_dataset(data_path: Path | None, synthetic_demo: bool) -> tuple[np.ndarray, np.ndarray]:
    if synthetic_demo or data_path is None:
        return make_synthetic_demo_dataset()
    npz = np.load(data_path)
    obs = np.asarray(npz["obs"], dtype=np.float32)
    if obs.ndim != 2 or obs.shape[1] != OBS_DIM:
        raise ValueError(f"Expected obs shape [N, {OBS_DIM}], got {obs.shape}")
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

    obs_bytes = OBS_DIM * 4
    if obs_bytes > MAX_OBS_BYTES:
        raise ValueError(f"Observation size ({obs_bytes} B) exceeds 256 KB limit")

    out_dir.mkdir(parents=True, exist_ok=True)
    model_cpu = model.to("cpu").eval()
    fp32_path = out_dir / ("model_fp32.onnx" if quantize_int8 else "model.onnx")
    final_model_path = out_dir / "model.onnx"

    dummy_obs = torch.zeros((1, OBS_DIM), dtype=torch.float32)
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

    # Copy exact matching sampler.mjs next to model.onnx
    sampler_src = Path(__file__).resolve().parent / "sampler.mjs"
    shutil.copy2(sampler_src, out_dir / "sampler.mjs")

    manifest = {
        "schema": "rekart-arena-submission/v2",
        "team": team,
        "engineId": engine_id,
        "kartId": kart_id,
        "stepDtMs": 32,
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
    parser.add_argument("--synthetic-demo", action="store_true", help="Train on synthetic demo data")
    parser.add_argument("--out", type=Path, default=Path("./submission_bc"), help="Output submission dir")
    parser.add_argument("--team", type=str, default="bc-colab-starter", help="Team slug")
    parser.add_argument("--engine", type=str, default="rekart_phys", choices=SUPPORTED_ENGINES)
    parser.add_argument("--kart-id", type=str, default="demo_kart", help="Official kartId (no custom params)")
    parser.add_argument("--hidden-dim", type=int, default=128)
    parser.add_argument("--recurrent-state-dim", type=int, default=0, help="Optional h_state float count (<= 4096)")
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

    obs, targets = load_dataset(args.data, args.synthetic_demo)
    if args.recurrent_state_dim > 0:
        model: nn.Module = BCPolicyRecurrent(
            obs_dim=OBS_DIM,
            hidden_dim=args.hidden_dim,
            state_dim=args.recurrent_state_dim,
            out_dim=ACTION_BITS,
        )
    else:
        model = BCPolicyMLP(obs_dim=OBS_DIM, hidden_dim=args.hidden_dim, out_dim=ACTION_BITS)

    print(f"[BC] device={device} samples={len(obs)} macs={model.static_macs():,}")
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
    )


if __name__ == "__main__":
    main()
