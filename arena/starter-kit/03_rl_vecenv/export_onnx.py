#!/usr/bin/env python3
"""
ReKart Arena Starter Template 03 — ONNX Opset 17 & INT8 VNNI Exporter

Converts a trained `train_ppo.py` PyTorch checkpoint into a clean Arena v2
submission directory (`manifest.json` + `sampler.mjs` + `model.onnx`) without
any `.pt` files inside the output submission folder.

Usage:
  python3 export_onnx.py --ckpt ./rl_policy_ckpt.pt --out ./submission_rl --kart-id demo_kart
  python3 export_onnx.py --ckpt ./rl_policy_ckpt.pt --out ./submission_rl --quantize-int8
"""

from __future__ import annotations

import argparse
import json
import shutil
from pathlib import Path

import torch
import torch.nn as nn

from train_ppo import ACTION_BITS, OBS_DIM, ActorCriticPolicy

MAX_MACS = 100_000_000
MAX_PACKAGE_BYTES = 67_108_864
MAX_HIDDEN_STATE_BYTES = 65_536
SUPPORTED_ENGINES = ("rekart_phys", "kartsim")


class ExportableActorWrapper(nn.Module):
    """Strips the training-only critic head so model.onnx exports pure actor inference."""

    def __init__(self, policy: ActorCriticPolicy):
        super().__init__()
        self.policy = policy

    def forward(self, obs: torch.Tensor, h_in: torch.Tensor | None = None):
        logits, h_out = self.policy.forward_actor(obs, h_in)
        if self.policy.state_dim > 0:
            return logits, h_out
        return logits


def main() -> None:
    parser = argparse.ArgumentParser(description="Export RL checkpoint to Arena v2 ONNX Opset 17 (+ optional INT8)")
    parser.add_argument("--ckpt", type=Path, default=None, help="Checkpoint from train_ppo.py (or omit for fresh init)")
    parser.add_argument("--out", type=Path, default=Path("./submission_rl"))
    parser.add_argument("--team", type=str, default="rl-vecenv-starter")
    parser.add_argument("--engine", type=str, default="rekart_phys", choices=SUPPORTED_ENGINES)
    parser.add_argument("--kart-id", type=str, default="demo_kart")
    parser.add_argument("--hidden-dim", type=int, default=128)
    parser.add_argument("--state-dim", type=int, default=0)
    parser.add_argument("--opset", type=int, default=17)
    parser.add_argument("--quantize-int8", action="store_true", help="Apply INT8 VNNI dynamic quantization")
    args = parser.parse_args()

    if args.opset < 17 or args.opset > 21:
        raise ValueError(f"ONNX opset {args.opset} must be in [17, 21]")

    hidden_dim = args.hidden_dim
    state_dim = args.state_dim
    state_dict = None
    if args.ckpt is not None:
        ckpt = torch.load(args.ckpt, map_location="cpu", weights_only=True)
        hidden_dim = int(ckpt.get("hidden_dim", hidden_dim))
        state_dim = int(ckpt.get("state_dim", state_dim))
        state_dict = ckpt["state_dict"]

    policy = ActorCriticPolicy(
        obs_dim=OBS_DIM,
        hidden_dim=hidden_dim,
        state_dim=state_dim,
    )
    if state_dict is not None:
        policy.load_state_dict(state_dict)
    policy.eval()

    macs = policy.actor_static_macs()
    if macs > MAX_MACS:
        raise ValueError(f"Actor static MACs ({macs:,}) exceed limit ({MAX_MACS:,})")

    hidden_state_bytes = state_dim * 4
    if hidden_state_bytes > MAX_HIDDEN_STATE_BYTES:
        raise ValueError(f"h_state ({hidden_state_bytes} B) exceeds 64 KB limit")

    args.out.mkdir(parents=True, exist_ok=True)
    wrapper = ExportableActorWrapper(policy).eval()
    fp32_onnx = args.out / ("model_fp32.onnx" if args.quantize_int8 else "model.onnx")
    final_onnx = args.out / "model.onnx"

    dummy_obs = torch.zeros((1, OBS_DIM), dtype=torch.float32)
    if state_dim > 0:
        dummy_h = torch.zeros((1, state_dim), dtype=torch.float32)
        torch.onnx.export(
            wrapper,
            (dummy_obs, dummy_h),
            str(fp32_onnx),
            opset_version=args.opset,
            input_names=["obs", "h_in"],
            output_names=["action_logits", "h_out"],
            do_constant_folding=True,
        )
    else:
        torch.onnx.export(
            wrapper,
            dummy_obs,
            str(fp32_onnx),
            opset_version=args.opset,
            input_names=["obs"],
            output_names=["action_logits"],
            do_constant_folding=True,
        )

    if args.quantize_int8:
        from onnxruntime.quantization import QuantType, quantize_dynamic

        quantize_dynamic(
            model_input=str(fp32_onnx),
            model_output=str(final_onnx),
            weight_type=QuantType.QUInt8,
        )
        fp32_onnx.unlink(missing_ok=True)

    sampler_src = Path(__file__).resolve().parent / "sampler.mjs"
    shutil.copy2(sampler_src, args.out / "sampler.mjs")

    manifest = {
        "schema": "rekart-arena-submission/v2",
        "team": args.team,
        "engineId": args.engine,
        "kartId": args.kart_id,
        "stepDtMs": 16,
        "speedTier": "official_default",
        "sampler": {
            "path": "sampler.mjs",
            "format": "mjs",
        },
        "model": {
            "path": "model.onnx",
            "opset": args.opset,
        },
        "obsBytes": OBS_DIM * 4,
        "hiddenStateBytes": hidden_state_bytes,
    }
    (args.out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    total_bytes = sum(p.stat().st_size for p in args.out.rglob("*") if p.is_file())
    if total_bytes > MAX_PACKAGE_BYTES:
        raise ValueError(f"Submission directory ({total_bytes:,} B) exceeds 64 MB limit")

    print(
        f"[EXPORT] Ready at {args.out} | obs_dim={OBS_DIM} | action_bits={ACTION_BITS} | "
        f"macs={macs:,} | h_state={hidden_state_bytes} B | total_bytes={total_bytes:,} | int8={args.quantize_int8}"
    )


if __name__ == "__main__":
    main()
