#!/usr/bin/env python3
"""
ReKart Arena — 0-ULP GPU vs `rekart_phys.wasm` & `arena-world-geometry.js` Parity Verifier.

Verifies two hard competition invariants end-to-end:
  1. Physics `PublicFrameState` parity (`rekart-arena-public-frame/v2`, 38 fields):
     Runs `createLiveArenaTestEngine` (`rekart_phys.wasm`, 16 ms step, 7-bit control mask)
     side-by-side with `ArenaGpuEnv` (Metal or CUDA, plus zero-copy PyTorch CUDA stream
     when `--test-torch` is set on CUDA) across `N` steps covering throttle, steer, drift,
     counter-steer, boost, and exceed inputs. Asserts exact 0-ULP bit identity on all
     kinematics, orientation, gauge, boost, drift, wall, surface, course, and lap fields!
  2. All 4 GPU batch geometry queries vs `arena-world-geometry.js` (`createSandboxWorldQueryEngine`):
     - `query_rays_batch` (default, backface-cull, vertical-gate)
     - `query_heightfield_batch` (downward ground probe + z_min/z_max filter)
     - `query_nearest_point_batch` (3D closest point on triangle mesh)
     - `query_course_nearest_batch` (course centerline polyline projection)

Usage:
  python3 arena/starter-kit/04_gpu_vecenv/test_arena_gpu_parity.py --backend metal
  python3 arena/starter-kit/04_gpu_vecenv/test_arena_gpu_parity.py --backend cuda --test-torch
  python3 arena/starter-kit/04_gpu_vecenv/test_arena_gpu_parity.py --pack <byoa-dir> --track <id>
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List

import numpy as np

from arena_gpu_env import (
    ARENA_BIT_CTRL,
    ARENA_BIT_DOWN,
    ARENA_BIT_EXCEED_X,
    ARENA_BIT_LEFT,
    ARENA_BIT_RIGHT,
    ARENA_BIT_SHIFT,
    ARENA_BIT_UP,
    ARENA_COURSE_HIT_DTYPE,
    ARENA_HEIGHT_HIT_DTYPE,
    ARENA_NEAREST_HIT_DTYPE,
    ARENA_PUBLIC_FRAME_DTYPE,
    ARENA_RAY_FLAG_BACKFACE_CULL,
    ARENA_RAY_FLAG_NONE,
    ARENA_RAY_FLAG_VERTICAL_GATE,
    ARENA_RAY_HIT_DTYPE,
    ArenaGpuEnv,
    frame_row_to_public_dict,
    load_byoa_kart_spec,
)

REPO_ROOT = Path(__file__).resolve().parents[3]


def build_test_masks(n_steps: int) -> List[int]:
    """Deterministic rich 7-bit control schedule exercising every Arena control bit."""
    masks: List[int] = []
    for f in range(n_steps):
        m = ARENA_BIT_UP
        if 18 <= f < 34:
            m |= ARENA_BIT_RIGHT
            if 22 <= f < 30:
                m |= ARENA_BIT_SHIFT
        elif 34 <= f < 40:
            m = (0 if f == 35 else ARENA_BIT_UP) | ARENA_BIT_LEFT
        elif 46 <= f < 66:
            m |= ARENA_BIT_LEFT
            if 50 <= f < 60:
                m |= ARENA_BIT_SHIFT
        elif 66 <= f < 72:
            m = (0 if f == 67 else ARENA_BIT_UP) | ARENA_BIT_RIGHT
        elif f == 78:
            m |= ARENA_BIT_CTRL
        elif 85 <= f < 92:
            m |= ARENA_BIT_EXCEED_X
        elif 96 <= f < 102:
            m = ARENA_BIT_DOWN
        elif 104 <= f < 120:
            m |= ARENA_BIT_RIGHT | ARENA_BIT_SHIFT
        masks.append(int(m))
    return masks


def run_node_wasm_oracle(
    *,
    demo: bool,
    pack_dir: str | None,
    track_id: str | None,
    kart_id: str,
    native_coordinates: bool,
    reset_mode: str,
    auto_grant_nitro: bool,
    masks: List[int],
    dt_ms: int,
    ray_origins: List[List[float]],
    ray_dirs: List[List[float]],
    ray_max_dist: float,
    hf_points: List[List[float]],
    np_points: List[List[float]],
    cn_points: List[List[float]],
) -> Dict[str, Any]:
    """Run live `createLiveArenaTestEngine` (`rekart_phys.wasm`) + `arena-world-geometry.js`."""
    payload = {
        "demo": demo,
        "packDir": pack_dir,
        "trackId": track_id,
        "kartId": kart_id,
        "nativeCoordinates": native_coordinates,
        "resetMode": reset_mode,
        "autoGrantNitro": auto_grant_nitro,
        "masks": masks,
        "dtMs": dt_ms,
        "rayOrigins": ray_origins,
        "rayDirs": ray_dirs,
        "rayMaxDist": ray_max_dist,
        "hfPoints": hf_points,
        "npPoints": np_points,
        "cnPoints": cn_points,
    }
    js_script = r"""
import fs from "node:fs";
import path from "node:path";
import { createLiveArenaTestEngine } from "./arena/cli/rekart-arena-verify.mjs";
import { ARENA_ENGINE_IDS, resolveArenaCarResetOptions } from "./WebClient/public/engine/arena-engine-adapter.js";
import { ARENA_RAY_FLAGS } from "./WebClient/public/engine/arena-world-geometry.js";

const req = JSON.parse(fs.readFileSync(0, "utf8"));
const live = await createLiveArenaTestEngine({
  engineId: "rekart_phys",
  kartId: req.kartId,
  packDir: req.demo ? null : req.packDir,
  trackId: req.demo ? null : req.trackId,
  nativeCoordinates: Boolean(req.nativeCoordinates),
  stepDtMs: req.dtMs,
});
const engine = live.engine;
const backend = engine.backend;
const resetOpts = resolveArenaCarResetOptions({
  engineId: ARENA_ENGINE_IDS.PRIMARY,
  startPose: live.startPose,
  fromByoaPack: true,
  standingStart: req.resetMode === "standing-go",
});

const frames = [];
const initFrame = engine.reset(resetOpts);
frames.push(initFrame);

if (!req.autoGrantNitro) {
  throw new Error("arena-engine-adapter always auto-grants nitro; autoGrantNitro=false is unsupported");
}
for (const mask of req.masks) {
  frames.push(engine.step(req.dtMs, mask));
}

const qe = engine.getQueryEngine();
const raysNone = qe.queryRaysBatch(req.rayOrigins, req.rayDirs, req.rayMaxDist, ARENA_RAY_FLAGS.NONE);
const raysBack = qe.queryRaysBatch(req.rayOrigins, req.rayDirs, req.rayMaxDist, ARENA_RAY_FLAGS.BACKFACE_CULL);
const raysVert = qe.queryRaysBatch(req.rayOrigins, req.rayDirs, req.rayMaxDist, ARENA_RAY_FLAGS.VERTICAL_GATE);
const hfHits = qe.queryHeightfieldBatch(req.hfPoints, { zRefOffset: 50.0, maxDrop: 200.0, flags: 0 });
const hfVertHits = qe.queryHeightfieldBatch(req.hfPoints, { zRefOffset: 50.0, maxDrop: 200.0, flags: ARENA_RAY_FLAGS.VERTICAL_GATE });
const hfBackHits = qe.queryHeightfieldBatch(req.hfPoints, { zRefOffset: 50.0, maxDrop: 200.0, flags: ARENA_RAY_FLAGS.BACKFACE_CULL });
const npHits = req.npPoints.map((pt) => qe.queryNearestPoint(pt, { maxDist: 50.0 }));
const cnHits = req.cnPoints.map((pt) => qe.queryCourseNearest(pt));

engine.dispose();
process.stdout.write(JSON.stringify({
  trackId: live.trackId,
  engineSha256: engine.engineSha256,
  frames,
  queries: { raysNone, raysBack, raysVert, hfHits, hfVertHits, hfBackHits, npHits, cnHits },
}));
"""
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", js_script],
        cwd=str(REPO_ROOT),
        input=json.dumps(payload).encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Node WASM oracle failed (rc={proc.returncode}):\n{proc.stderr.decode('utf-8', errors='replace')}"
        )
    return json.loads(proc.stdout.decode("utf-8"))


def f32_ulp_diff(a: float, b: float) -> int:
    fa = np.float32(a)
    fb = np.float32(b)
    if np.isnan(fa) and np.isnan(fb):
        return 0
    if fa == 0.0 and fb == 0.0:
        return 0
    ia = int(np.frombuffer(fa.tobytes(), dtype=np.int32)[0])
    ib = int(np.frombuffer(fb.tobytes(), dtype=np.int32)[0])
    if ia < 0:
        ia = 0x80000000 - ia
    if ib < 0:
        ib = 0x80000000 - ib
    return abs(ia - ib)


def compare_public_frames_exact(
    wasm_frames: List[Dict[str, Any]],
    gpu_frames: List[Dict[str, Any]],
    label: str,
) -> Dict[str, Any]:
    assert len(wasm_frames) == len(gpu_frames), f"{label}: length mismatch {len(wasm_frames)} vs {len(gpu_frames)}"
    vec_fields = ["position", "orientation", "velocity", "angularVelocity", "forward", "right", "up"]
    scalar_f32_fields = [
        "timeMs", "forwardSpeed", "lateralSpeed", "speedKmh",
        "driftGauge", "driftGaugeCommitted", "driftGaugePending",
        "boostRemainingMs", "miniBoostWindowMs", "miniBoostActiveMs",
        "steerAngleRad", "exceedGauge", "lapProgress",
    ]
    exact_int_bool_fields = [
        "stepDtMs", "grounded", "drifting", "driftSlipActive", "nitroSlots",
        "boostActive", "miniBoostReady", "dualBoostActive",
        "wallContact", "wallContactCount", "groundSurfaceCode", "groundEventKind",
        "courseElementId", "exceedActive", "exceedUsable", "lap", "finished",
    ]

    max_ulp = 0
    max_abs = 0.0
    mismatches: List[str] = []

    for step_idx, (wf, gf) in enumerate(zip(wasm_frames, gpu_frames)):
        for k in exact_int_bool_fields:
            wv = wf[k]
            gv = gf[k]
            if wv != gv:
                mismatches.append(f"step={step_idx} {k}: wasm={wv!r} != gpu={gv!r}")
        for k in scalar_f32_fields:
            wv = float(wf[k])
            gv = float(gf[k])
            ulp = f32_ulp_diff(wv, gv)
            diff = abs(float(np.float32(wv)) - float(np.float32(gv)))
            if ulp > max_ulp:
                max_ulp = ulp
            if diff > max_abs:
                max_abs = diff
            if ulp != 0:
                mismatches.append(f"step={step_idx} {k}: wasm={wv:.9g} gpu={gv:.9g} ulp={ulp}")
        for k in vec_fields:
            warr = wf[k]
            garr = gf[k]
            for c in range(len(warr)):
                wv = float(warr[c])
                gv = float(garr[c])
                ulp = f32_ulp_diff(wv, gv)
                diff = abs(float(np.float32(wv)) - float(np.float32(gv)))
                if ulp > max_ulp:
                    max_ulp = ulp
                if diff > max_abs:
                    max_abs = diff
                if ulp != 0:
                    mismatches.append(f"step={step_idx} {k}[{c}]: wasm={wv:.9g} gpu={gv:.9g} ulp={ulp}")
        if len(mismatches) >= 12:
            break

    if mismatches:
        raise AssertionError(
            f"[{label}] PublicFrameState 0-ULP mismatch ({len(mismatches)}+ diffs, max_ulp={max_ulp}):\n  "
            + "\n  ".join(mismatches[:12])
        )
    return {"steps": len(wasm_frames) - 1, "max_ulp": max_ulp, "max_abs": max_abs}


def compare_geometry_queries(
    oracle_q: Dict[str, Any],
    gpu_rays_none: np.ndarray,
    gpu_rays_back: np.ndarray,
    gpu_rays_vert: np.ndarray,
    gpu_hf: np.ndarray,
    gpu_hf_vert: np.ndarray,
    gpu_hf_back: np.ndarray,
    gpu_np: np.ndarray,
    gpu_cn: np.ndarray,
    label: str,
) -> Dict[str, float]:
    stats: Dict[str, float] = {}

    for tag, js_list, gpu_arr in [
        ("rays_none", oracle_q["raysNone"], gpu_rays_none),
        ("rays_back", oracle_q["raysBack"], gpu_rays_back),
        ("rays_vert", oracle_q["raysVert"], gpu_rays_vert),
    ]:
        max_d_err = 0.0
        for i, jh in enumerate(js_list):
            gh = gpu_arr[i]
            j_hit = bool(jh["hit"])
            g_hit = bool(gh["hit"] != 0)
            if j_hit != g_hit:
                raise AssertionError(f"[{label} {tag} i={i}] hit mismatch: js={j_hit} gpu={g_hit} ({jh})")
            if j_hit:
                de = abs(float(jh["distance"]) - float(gh["distance"]))
                if de > max_d_err:
                    max_d_err = de
                if de > 1e-4:
                    raise AssertionError(f"[{label} {tag} i={i}] dist mismatch: js={jh['distance']} gpu={gh['distance']}")
                if int(jh.get("triangleIndex", -1)) == int(gh["triangle_index"]):
                    ne = max(abs(float(jh["normal"][c]) - float(gh["normal"][c])) for c in range(3))
                    if ne > 1e-3:
                        raise AssertionError(f"[{label} {tag} i={i}] normal mismatch: js={jh['normal']} gpu={gh['normal'].tolist()}")
                    if int(jh.get("surfaceCode", 0)) != int(gh["surface_code"]):
                        raise AssertionError(f"[{label} {tag} i={i}] surface_code mismatch: js={jh.get('surfaceCode')} gpu={gh['surface_code']}")
        stats[tag] = max_d_err

    for tag, js_list, gpu_arr in [
        ("heightfield", oracle_q["hfHits"], gpu_hf),
        ("heightfield_vert", oracle_q["hfVertHits"], gpu_hf_vert),
        ("heightfield_back", oracle_q["hfBackHits"], gpu_hf_back),
    ]:
        max_hf_err = 0.0
        for i, jh in enumerate(js_list):
            gh = gpu_arr[i]
            j_hit = bool(jh["hit"])
            g_hit = bool(gh["hit"] != 0)
            if j_hit != g_hit:
                raise AssertionError(f"[{label} {tag} i={i}] hit mismatch: js={j_hit} gpu={g_hit}")
            if j_hit:
                ze = abs(float(jh["z"]) - float(gh["z"]))
                if ze > max_hf_err:
                    max_hf_err = ze
                if ze > 1e-4:
                    raise AssertionError(f"[{label} {tag} i={i}] z mismatch: js={jh['z']} gpu={gh['z']}")
                if int(jh.get("triangleIndex", -1)) == int(gh["triangle_index"]):
                    ne = max(abs(float(jh["normal"][c]) - float(gh["normal"][c])) for c in range(3))
                    if ne > 1e-3:
                        raise AssertionError(f"[{label} {tag} i={i}] normal mismatch: js={jh['normal']} gpu={gh['normal'].tolist()}")
                    if int(jh.get("surfaceCode", 0)) != int(gh["surface_code"]):
                        raise AssertionError(f"[{label} {tag} i={i}] surface_code mismatch: js={jh.get('surfaceCode')} gpu={gh['surface_code']}")
        stats[tag] = max_hf_err

    max_np_err = 0.0
    for i, jh in enumerate(oracle_q["npHits"]):
        gh = gpu_np[i]
        j_hit = bool(jh["hit"])
        g_hit = bool(gh["hit"] != 0)
        if j_hit != g_hit:
            raise AssertionError(f"[{label} nearest_point i={i}] hit mismatch: js={j_hit} gpu={g_hit}")
        if j_hit:
            de = abs(float(jh["distance"]) - float(gh["distance"]))
            if de > max_np_err:
                max_np_err = de
            if de > 1e-4:
                raise AssertionError(f"[{label} nearest_point i={i}] dist mismatch: js={jh['distance']} gpu={gh['distance']}")
            if int(jh.get("triangleIndex", -1)) == int(gh["triangle_index"]):
                ne = max(abs(float(jh["normal"][c]) - float(gh["normal"][c])) for c in range(3))
                if ne > 1e-3:
                    raise AssertionError(f"[{label} nearest_point i={i}] normal mismatch: js={jh['normal']} gpu={gh['normal'].tolist()}")
                if int(jh.get("surfaceCode", 0)) != int(gh["surface_code"]):
                    raise AssertionError(f"[{label} nearest_point i={i}] surface_code mismatch: js={jh.get('surfaceCode')} gpu={gh['surface_code']}")
    stats["nearest_point"] = max_np_err

    max_cn_err = 0.0
    for i, jh in enumerate(oracle_q["cnHits"]):
        gh = gpu_cn[i]
        if bool(gh["hit"] == 0):
            raise AssertionError(f"[{label} course_nearest i={i}] GPU missed while JS hit")
        de = abs(float(jh["distance"]) - float(gh["distance"]))
        pe = max(abs(float(jh["point"][c]) - float(gh["point"][c])) for c in range(3))
        te = max(abs(float(jh["tangent"][c]) - float(gh["tangent"][c])) for c in range(3))
        err = max(de, pe)
        if err > max_cn_err:
            max_cn_err = err
        if err > 1e-4:
            raise AssertionError(
                f"[{label} course_nearest i={i}] mismatch: js=({jh['distance']}, {jh['point']}) "
                f"vs gpu=({gh['distance']}, {gh['point'].tolist()})"
            )
        if int(jh.get("segmentIndex", -1)) == int(gh["segment_index"]) and te > 1e-3:
            raise AssertionError(
                f"[{label} course_nearest i={i}] tangent mismatch: js={jh['tangent']} vs gpu={gh['tangent'].tolist()}"
            )
    stats["course_nearest"] = max_cn_err
    return stats


def main() -> None:
    parser = argparse.ArgumentParser(description="ReKart Arena GPU 0-ULP Parity Verifier")
    parser.add_argument("--backend", default="auto", choices=["auto", "metal", "cuda", "cpu"])
    parser.add_argument("--threads", type=int, default=0, help="Worker threads for --backend cpu (0 = auto)")
    parser.add_argument("--runtime-dir", default=None)
    parser.add_argument("--pack", default=None, help="Optional BYOA pack dir (defaults to --demo)")
    parser.add_argument("--track", default=None, help="Track ID inside --pack")
    parser.add_argument("--kart-id", default="demo_kart")
    parser.add_argument("--native", dest="native", action="store_true", default=True)
    parser.add_argument("--web-mirrored", dest="native", action="store_false")
    parser.add_argument("--steps", type=int, default=128)
    parser.add_argument("--envs", type=int, default=8)
    parser.add_argument("--test-torch", action="store_true", help="Also verify zero-copy PyTorch CUDA stream APIs")
    args = parser.parse_args()

    is_demo = args.pack is None
    reset_mode = "immediate" if is_demo else "standing-go"
    dt_ms = 16
    masks = build_test_masks(args.steps)

    with tempfile.TemporaryDirectory(prefix="rk_arena_gpu_parity_") as tmp_dir:
        exp_cmd = [
            "node",
            str(REPO_ROOT / "arena" / "cli" / "rekart-arena.mjs"),
            "export-rkpack",
            "--out",
            tmp_dir,
            "--golden-frames",
            "32",
            "--json",
        ]
        if is_demo:
            exp_cmd.append("--demo")
        else:
            exp_cmd.extend(["--pack", args.pack, "--kart", args.kart_id])
            if args.track:
                exp_cmd.extend(["--track", args.track])
            if args.native:
                exp_cmd.append("--native")
            else:
                exp_cmd.append("--web-mirrored")
        exp_proc = subprocess.run(exp_cmd, cwd=str(REPO_ROOT), stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
        if exp_proc.returncode != 0:
            raise RuntimeError(f"export-rkpack failed:\n{exp_proc.stderr.decode('utf-8', errors='replace')}")
        exp_res = json.loads(exp_proc.stdout.decode("utf-8"))
        rkpack_path = exp_res["tracks"][0]["outPath"]
        track_id = exp_res["tracks"][0]["id"]

        # Build test geometry queries anchored around start pose + sampled trajectory points.
        # First step GPU once with all-UP to collect valid on-track points across the corridor.
        with ArenaGpuEnv(
            rkpack_path,
            args.envs,
            backend=args.backend,
            runtime_dir=args.runtime_dir,
            dt_ms=dt_ms,
            num_threads=args.threads,
            auto_grant_nitro=True,
            arena_obs_clock=True,
        ) as env:
            f0 = env.get_public_frames()[0]
            p0 = f0["position"].astype(np.float64)
            fwd0 = f0["forward"].astype(np.float64)
            rgt0 = f0["right"].astype(np.float64)
            up0 = f0["up"].astype(np.float64)

            # 16 horizontal lidar rays + 4 oblique downward rays
            ray_origins: List[List[float]] = []
            ray_dirs: List[List[float]] = []
            for deg in range(-84, 85, 12):
                rad = math.radians(deg)
                d = fwd0 * math.cos(rad) + rgt0 * math.sin(rad)
                d = d / (np.linalg.norm(d) or 1.0)
                ray_origins.append([float(p0[0] + up0[0] * 0.6), float(p0[1] + up0[1] * 0.6), float(p0[2] + up0[2] * 0.6)])
                ray_dirs.append([float(d[0]), float(d[1]), float(d[2])])
            for k in range(4):
                off = (k + 1) * 8.0
                ray_origins.append([float(p0[0] + fwd0[0] * off), float(p0[1] + fwd0[1] * off), float(p0[2] + 5.0)])
                ray_dirs.append([0.0, 0.0, -1.0])

            probe_pts: List[List[float]] = []
            for k in range(-2, 10):
                for lat in (-14.0, -6.0, 0.0, 6.0, 14.0):
                    pt = p0 + fwd0 * (k * 10.0) + rgt0 * lat + up0 * 0.5
                    probe_pts.append([float(pt[0]), float(pt[1]), float(pt[2])])

            # Run live Node WASM oracle (adapter always auto-grants nitro).
            oracle = run_node_wasm_oracle(
                demo=is_demo,
                pack_dir=args.pack,
                track_id=args.track,
                kart_id=args.kart_id,
                native_coordinates=args.native,
                reset_mode=reset_mode,
                auto_grant_nitro=True,
                masks=masks,
                dt_ms=dt_ms,
                ray_origins=ray_origins,
                ray_dirs=ray_dirs,
                ray_max_dist=60.0,
                hf_points=probe_pts,
                np_points=probe_pts,
                cn_points=probe_pts,
            )

            # 1. Verify NumPy step_masks + PublicFrameState across ALL B envs (0 ULP exact!).
            env.reset_all(rolling_spawn=False)
            gpu_frames_e0 = [frame_row_to_public_dict(env.get_public_frames()[0], oracle["engineSha256"])]
            for m in masks:
                mask_arr = np.full((args.envs,), m, dtype=np.uint32)
                fr_batch = env.step_masks(mask_arr)
                # Also verify batch lane symmetry: lane B-1 == lane 0 bit-for-bit!
                assert fr_batch[0].tobytes() == fr_batch[-1].tobytes(), "Batch env symmetry broken"
                gpu_frames_e0.append(frame_row_to_public_dict(fr_batch[0], oracle["engineSha256"]))

            phys_stats = compare_public_frames_exact(
                oracle["frames"], gpu_frames_e0, f"{env.backend}/{track_id}/numpy-mega"
            )

            # 1a. Verify divergent-timestamp per-env fallback (`sh->valid == 0`) on megakernel:
            # reset lane 0 mid-episode while lanes 1..B-1 continue in lockstep.
            if args.envs >= 2 and len(masks) >= 16:
                k_split = min(20, len(masks) // 2)
                k_tail = min(24, len(masks) - k_split)
                env.reset_all(rolling_spawn=False)
                for m in masks[:k_split]:
                    env.step_masks(np.full((args.envs,), m, dtype=np.uint32))
                env.reset_indices([0])
                lane0_frames = [frame_row_to_public_dict(env.get_public_frames()[0], oracle["engineSha256"])]
                lane_last_frames = [frame_row_to_public_dict(env.get_public_frames()[-1], oracle["engineSha256"])]
                for step_off in range(k_tail):
                    mask_arr = np.full((args.envs,), masks[k_split + step_off], dtype=np.uint32)
                    mask_arr[0] = masks[step_off]
                    fr_batch = env.step_masks(mask_arr)
                    lane0_frames.append(frame_row_to_public_dict(fr_batch[0], oracle["engineSha256"]))
                    lane_last_frames.append(frame_row_to_public_dict(fr_batch[-1], oracle["engineSha256"]))
                compare_public_frames_exact(
                    oracle["frames"][: k_tail + 1], lane0_frames, f"{env.backend}/{track_id}/mega-divergent-lane0"
                )
                compare_public_frames_exact(
                    oracle["frames"][k_split : k_split + k_tail + 1],
                    lane_last_frames,
                    f"{env.backend}/{track_id}/mega-divergent-laneLast",
                )

            # 2. Verify all 4 GPU batch geometry queries vs `arena-world-geometry.js`.
            o_np = np.asarray(ray_origins, dtype=np.float32)
            d_np = np.asarray(ray_dirs, dtype=np.float32)
            p_np = np.asarray(probe_pts, dtype=np.float32)
            gpu_np_50 = env.query_nearest_point_batch(p_np, max_dist=50.0)
            q_stats = compare_geometry_queries(
                oracle["queries"],
                env.query_rays_batch(o_np, d_np, max_dist=60.0, flags=ARENA_RAY_FLAG_NONE),
                env.query_rays_batch(o_np, d_np, max_dist=60.0, flags=ARENA_RAY_FLAG_BACKFACE_CULL),
                env.query_rays_batch(o_np, d_np, max_dist=60.0, flags=ARENA_RAY_FLAG_VERTICAL_GATE),
                env.query_heightfield_batch(p_np, z_ref_offset=50.0, max_drop=200.0, flags=0),
                env.query_heightfield_batch(p_np, z_ref_offset=50.0, max_drop=200.0, flags=ARENA_RAY_FLAG_VERTICAL_GATE),
                env.query_heightfield_batch(p_np, z_ref_offset=50.0, max_drop=200.0, flags=ARENA_RAY_FLAG_BACKFACE_CULL),
                gpu_np_50,
                env.query_course_nearest_batch(p_np),
                f"{env.backend}/{track_id}/numpy",
            )
            # Guard int32 ring-clamp overflow on huge max_dist & NaN resilience
            gpu_np_huge = env.query_nearest_point_batch(p_np[:4], max_dist=1e12)
            for i in range(4):
                assert int(gpu_np_huge[i]["hit"]) == int(gpu_np_50[i]["hit"]), "Huge max_dist ring overflow"
                if gpu_np_50[i]["hit"] != 0:
                    assert abs(float(gpu_np_huge[i]["distance"]) - float(gpu_np_50[i]["distance"])) < 1e-4

            # Guard negative index rejection in reset_indices
            try:
                env.reset_indices([-1])
                raise AssertionError("reset_indices([-1]) must raise IndexError")
            except IndexError:
                pass

            # Guard load_byoa_kart_spec unit conversion (autoChargeLowSpeed m/s -> km/h & startMul -> N)
            demo_kart_path = REPO_ROOT / "WebClient" / "public" / "assets" / "demo-pack" / "karts" / "demo_kart.json"
            if demo_kart_path.is_file():
                demo_raw = json.loads(demo_kart_path.read_text(encoding="utf-8"))
                demo_ks = load_byoa_kart_spec(demo_kart_path)
                expected_auto_kmh = float(demo_raw["runtime"]["autoChargeLowSpeed"]) * 3.6
                assert abs(demo_ks.auto_charge_low_speed_kmh - expected_auto_kmh) < 1e-3, (
                    f"auto_charge_low_speed_kmh={demo_ks.auto_charge_low_speed_kmh} != {expected_auto_kmh}"
                )
                assert demo_ks.start_force_speed > 1000.0, f"start_force_speed={demo_ks.start_force_speed} too small"

            # 3. Optional zero-copy PyTorch CUDA stream verification.
            torch_verified = False
            if args.test_torch and env.backend == "cuda":
                import torch
                env.reset_all(rolling_spawn=False)
                gpu_frames_tc = []
                fr_u8 = env.get_public_frames_torch()
                torch.cuda.synchronize()
                fr_np = np.frombuffer(fr_u8.cpu().numpy().tobytes(), dtype=ARENA_PUBLIC_FRAME_DTYPE)
                gpu_frames_tc.append(frame_row_to_public_dict(fr_np[0], oracle["engineSha256"]))
                for m in masks:
                    m_t = torch.full((args.envs,), m, dtype=torch.int32, device=f"cuda:{env.device_id}")
                    env.step_masks_torch(m_t)
                    env.get_public_frames_torch(fr_u8)
                    torch.cuda.synchronize()
                    fr_np = np.frombuffer(fr_u8.cpu().numpy().tobytes(), dtype=ARENA_PUBLIC_FRAME_DTYPE)
                    gpu_frames_tc.append(frame_row_to_public_dict(fr_np[0], oracle["engineSha256"]))
                compare_public_frames_exact(
                    oracle["frames"], gpu_frames_tc, f"{env.backend}/{track_id}/torch-cuda"
                )
                o_t = torch.from_numpy(o_np).cuda(env.device_id)
                d_t = torch.from_numpy(d_np).cuda(env.device_id)
                p_t = torch.from_numpy(p_np).cuda(env.device_id)
                rn_t = env.query_rays_batch_torch(o_t, d_t, max_dist=60.0, flags=ARENA_RAY_FLAG_NONE)
                rb_t = env.query_rays_batch_torch(o_t, d_t, max_dist=60.0, flags=ARENA_RAY_FLAG_BACKFACE_CULL)
                rv_t = env.query_rays_batch_torch(o_t, d_t, max_dist=60.0, flags=ARENA_RAY_FLAG_VERTICAL_GATE)
                hf_t = env.query_heightfield_batch_torch(p_t, z_ref_offset=50.0, max_drop=200.0, flags=0)
                hfv_t = env.query_heightfield_batch_torch(p_t, z_ref_offset=50.0, max_drop=200.0, flags=ARENA_RAY_FLAG_VERTICAL_GATE)
                hfb_t = env.query_heightfield_batch_torch(p_t, z_ref_offset=50.0, max_drop=200.0, flags=ARENA_RAY_FLAG_BACKFACE_CULL)
                np_t = env.query_nearest_point_batch_torch(p_t, max_dist=50.0)
                cn_t = env.query_course_nearest_batch_torch(p_t)
                # Empty (0, 3) CUDA batch guard & invalid out_u8_cuda guard
                empty_t = torch.empty((0, 3), dtype=torch.float32, device=f"cuda:{env.device_id}")
                assert env.query_rays_batch_torch(empty_t, empty_t).shape == (0, ARENA_RAY_HIT_DTYPE.itemsize)
                assert env.query_heightfield_batch_torch(empty_t).shape == (0, ARENA_HEIGHT_HIT_DTYPE.itemsize)
                assert env.query_nearest_point_batch_torch(empty_t).shape == (0, ARENA_NEAREST_HIT_DTYPE.itemsize)
                assert env.query_course_nearest_batch_torch(empty_t).shape == (0, ARENA_COURSE_HIT_DTYPE.itemsize)
                try:
                    env.get_public_frames_torch(torch.empty((1,), dtype=torch.uint8))
                    raise AssertionError("CPU out_u8_cuda must raise ValueError")
                except ValueError:
                    pass
                torch.cuda.synchronize()
                compare_geometry_queries(
                    oracle["queries"],
                    np.frombuffer(rn_t.cpu().numpy().tobytes(), dtype=ARENA_RAY_HIT_DTYPE),
                    np.frombuffer(rb_t.cpu().numpy().tobytes(), dtype=ARENA_RAY_HIT_DTYPE),
                    np.frombuffer(rv_t.cpu().numpy().tobytes(), dtype=ARENA_RAY_HIT_DTYPE),
                    np.frombuffer(hf_t.cpu().numpy().tobytes(), dtype=ARENA_HEIGHT_HIT_DTYPE),
                    np.frombuffer(hfv_t.cpu().numpy().tobytes(), dtype=ARENA_HEIGHT_HIT_DTYPE),
                    np.frombuffer(hfb_t.cpu().numpy().tobytes(), dtype=ARENA_HEIGHT_HIT_DTYPE),
                    np.frombuffer(np_t.cpu().numpy().tobytes(), dtype=ARENA_NEAREST_HIT_DTYPE),
                    np.frombuffer(cn_t.cpu().numpy().tobytes(), dtype=ARENA_COURSE_HIT_DTYPE),
                    f"{env.backend}/{track_id}/torch-cuda",
                )
                torch_verified = True

        # 4. Verify split-kernel pipeline (`use_split=True`) sequentially after closing `env`
        #    (no nested global `g_track` aliasing), covering both shared (`sh->valid==1`) and
        #    divergent (`sh->valid==0`) timestamp paths at 0 ULP!
        with ArenaGpuEnv(
            rkpack_path,
            args.envs,
            backend=args.backend,
            runtime_dir=args.runtime_dir,
            dt_ms=dt_ms,
            num_threads=args.threads,
            auto_grant_nitro=True,
            arena_obs_clock=True,
            use_split=True,
        ) as split_env:
            split_env.reset_all(rolling_spawn=False)
            split_frames_e0 = [
                frame_row_to_public_dict(split_env.get_public_frames()[0], oracle["engineSha256"])
            ]
            for m in masks:
                mask_arr = np.full((args.envs,), m, dtype=np.uint32)
                fr_batch = split_env.step_masks(mask_arr)
                assert fr_batch[0].tobytes() == fr_batch[-1].tobytes(), "Split batch env symmetry broken"
                split_frames_e0.append(frame_row_to_public_dict(fr_batch[0], oracle["engineSha256"]))
            compare_public_frames_exact(
                oracle["frames"], split_frames_e0, f"{split_env.backend}/{track_id}/numpy-split"
            )
            if args.envs >= 2 and len(masks) >= 16:
                k_split = min(20, len(masks) // 2)
                k_tail = min(24, len(masks) - k_split)
                split_env.reset_all(rolling_spawn=False)
                for m in masks[:k_split]:
                    split_env.step_masks(np.full((args.envs,), m, dtype=np.uint32))
                split_env.reset_indices([0])
                lane0_frames = [frame_row_to_public_dict(split_env.get_public_frames()[0], oracle["engineSha256"])]
                lane_last_frames = [frame_row_to_public_dict(split_env.get_public_frames()[-1], oracle["engineSha256"])]
                for step_off in range(k_tail):
                    mask_arr = np.full((args.envs,), masks[k_split + step_off], dtype=np.uint32)
                    mask_arr[0] = masks[step_off]
                    fr_batch = split_env.step_masks(mask_arr)
                    lane0_frames.append(frame_row_to_public_dict(fr_batch[0], oracle["engineSha256"]))
                    lane_last_frames.append(frame_row_to_public_dict(fr_batch[-1], oracle["engineSha256"]))
                compare_public_frames_exact(
                    oracle["frames"][: k_tail + 1], lane0_frames, f"{split_env.backend}/{track_id}/split-divergent-lane0"
                )
                compare_public_frames_exact(
                    oracle["frames"][k_split : k_split + k_tail + 1],
                    lane_last_frames,
                    f"{split_env.backend}/{track_id}/split-divergent-laneLast",
                )

        # Guard >512 envs with explicit kart_specs (1-slot host pool reset_all) + closed-env guard
        if is_demo:
            demo_kart_path = REPO_ROOT / "WebClient" / "public" / "assets" / "demo-pack" / "karts" / "demo_kart.json"
            if demo_kart_path.is_file():
                demo_ks = load_byoa_kart_spec(demo_kart_path)
                big_env = ArenaGpuEnv(
                    rkpack_path,
                    520,
                    backend=args.backend,
                    runtime_dir=args.runtime_dir,
                    dt_ms=dt_ms,
                    num_threads=args.threads,
                    kart_specs=[demo_ks] * 520,
                )
                fr_big = big_env.get_public_frames()
                assert fr_big.shape == (520,)
                big_env.close()
                try:
                    big_env.get_public_frames()
                    raise AssertionError("Closed ArenaGpuEnv must raise RuntimeError")
                except RuntimeError:
                    pass

        print(
            f"PASS ArenaGpuEnv 0-ULP parity ({env.backend}, track={track_id}, envs={args.envs}, "
            f"steps={phys_stats['steps']}, max_ulp={phys_stats['max_ulp']}, "
            f"queries={ {k: round(v, 7) for k, v in q_stats.items()} }, "
            f"torch_stream={torch_verified})"
        )


if __name__ == "__main__":
    main()
