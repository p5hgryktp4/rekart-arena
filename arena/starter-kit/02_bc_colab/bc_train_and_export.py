#!/usr/bin/env python3
"""
ReKart Arena Starter Template 02 — Behavioral Cloning Trainer & ONNX Exporter

Trains a compact 7-bit multi-label racing policy (UP, DOWN, LEFT, RIGHT, SHIFT,
CTRL, EXCEED_X) on 32-dim observations matching `02_bc_colab/sampler.mjs`,
exports standard ONNX Opset 17 (optional INT8 dynamic quantization), verifies
Arena v2 hard caps (<= 36M MACs, <= 32 MB package, h_state <= 16 KB), and emits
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
MAX_MACS = 36_000_000
MAX_PACKAGE_BYTES = 33_554_432
MAX_HIDDEN_STATE_BYTES = 16_384
MAX_OBS_BYTES = 65_536
SUPPORTED_ENGINES = ("rekart_phys", "kartsim")


class BCPolicyMLP(nn.Module):
    """Feedforward MLP mapping 32D sampled geometry+kinematics to 7 action logits."""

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
    """Recurrent policy with explicit bounded hidden state (h_in -> h_out, <= 16 KB)."""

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
    """Generate a deterministic synthetic demonstration set aligned with sampler.mjs."""
    rng = np.random.default_rng(seed)
    obs = np.zeros((num_samples, OBS_DIM), dtype=np.float32)
    obs[:, 0:9] = rng.uniform(0.15, 1.0, size=(num_samples, 9)).astype(np.float32)
    obs[:, 9:12] = rng.normal(0.0, 0.05, size=(num_samples, 3)).astype(np.float32)
    obs[:, 12] = rng.uniform(-1.0, 1.0, size=num_samples).astype(np.float32)  # latOffset
    obs[:, 13] = rng.uniform(-0.8, 0.8, size=num_samples).astype(np.float32)  # headingSin
    obs[:, 14] = np.sqrt(np.clip(1.0 - obs[:, 13] ** 2, 0.0, 1.0)).astype(np.float32)
    obs[:, 16] = rng.uniform(0.1, 0.85, size=num_samples).astype(np.float32)  # speedKmh/300
    obs[:, 23] = 1.0  # grounded
    obs[:, 26] = rng.choice([0.0, 0.5, 1.0], size=num_samples).astype(np.float32)  # nitro
    obs[:, 28] = (rng.random(num_samples) < 0.15).astype(np.float32)  # miniBoostReady
    obs[:, 29] = rng.uniform(0.0, 1.0, size=num_samples).astype(np.float32)  # exceedGauge

    steer_cmd = obs[:, 13] * 1.8 - obs[:, 12] * 0.6 + (obs[:, 6] - obs[:, 2]) * 0.35
    targets = np.zeros((num_samples, ACTION_BITS), dtype=np.float32)
    targets[:, 0] = 1.0  # UP
    targets[:, 1] = (obs[:, 4] < 0.05).astype(np.float32)  # DOWN emergency brake
    targets[:, 2] = (steer_cmd < -0.08).astype(np.float32)  # LEFT
    targets[:, 3] = (steer_cmd > 0.08).astype(np.float32)  # RIGHT
    targets[:, 4] = ((np.abs(steer_cmd) > 0.45) & (obs[:, 16] > 0.22)).astype(np.float32)  # SHIFT
    targets[:, 5] = (
        (obs[:, 28] > 0.5) | ((obs[:, 26] >= 0.5) & (np.abs(steer_cmd) < 0.25))
    ).astype(np.float32)  # CTRL
    targets[:, 6] = ((obs[:, 29] >= 0.45) & (np.abs(steer_cmd) < 0.3)).astype(np.float32)  # EXCEED_X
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
            f"Recurrent hidden state ({hidden_state_bytes} B) exceeds 16 KB limit ({MAX_HIDDEN_STATE_BYTES} B)"
        )

    obs_bytes = OBS_DIM * 4
    if obs_bytes > MAX_OBS_BYTES:
        raise ValueError(f"Observation size ({obs_bytes} B) exceeds 64 KB limit")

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
        raise ValueError(f"Submission directory ({total_bytes:,} B) exceeds 32 MB limit")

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
