"""
ReKart Arena — 0-ULP GPU Vectorized Physics & Geometry Environment.

Supports Apple Silicon Metal (`darwin-arm64-metal`), NVIDIA CUDA (`linux-x86_64-cuda`),
and official 0-ULP multithreaded Native CPU (`cpu`, pthread pool inside `librekart_phys_rl.so`)
via prebuilt stripped binaries installed by `rekart-arena gpu-install` (or local dev builds).

Arena Contract Guarantees:
  - Unified step      : `dt_ms = 16` (62.5 Hz) default
  - Control mask      : 7-bit V1 Exceed mask (`0x7F`: UP, DOWN, LEFT, RIGHT, SHIFT, CTRL, EXCEED_X)
  - PublicFrameState  : 192 B GPU-packed struct matching `rekart-arena-public-frame/v2` to 0 ULP
  - 4 GPU Geometry    : `query_rays_batch`, `query_heightfield_batch`,
                        `query_nearest_point_batch`, `query_course_nearest_batch`
  - Zero-copy CUDA    : `step_masks_torch`, `get_public_frames_torch`, `query_*_batch_torch`
                        execute directly on `torch.cuda.current_stream()` with zero CPU sync.
"""

from __future__ import annotations

import ctypes
import hashlib
import json
import math
import os
import platform
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[3]
GPU_MANIFEST_PATH = REPO_ROOT / "arena" / "portal" / "gpu-releases.json"
WASM_PATH = REPO_ROOT / "WebClient" / "public" / "assets" / "rekart_phys.wasm"

ARENA_ABI_VERSION = 1

# 7-bit V1 Exceed control mask bits matching `arena-engine-adapter.js:ARENA_CONTROL_BITS`.
ARENA_BIT_UP = 1 << 0
ARENA_BIT_DOWN = 1 << 1
ARENA_BIT_LEFT = 1 << 2
ARENA_BIT_RIGHT = 1 << 3
ARENA_BIT_SHIFT = 1 << 4
ARENA_BIT_CTRL = 1 << 5
ARENA_BIT_EXCEED_X = 1 << 6
ARENA_CONTROL_MASK = 0x7F

# Per-env step flags matching `rk_gpu_types.h`.
RK_GPU_STEP_FLAG_SKIP_ENV = 1 << 0
RK_GPU_STEP_FLAG_SKIP_AUTO_GRANT_NITRO = 1 << 1
RK_GPU_STEP_FLAG_RAW_BOOST_KEY = 1 << 2
RK_GPU_STEP_FLAG_ARENA_OBS_CLOCK = 1 << 3

# Raycast flags matching `arena-world-geometry.js:ARENA_RAY_FLAGS`.
ARENA_RAY_FLAG_NONE = 0
ARENA_RAY_FLAG_BACKFACE_CULL = 1 << 0
ARENA_RAY_FLAG_VERTICAL_GATE = 1 << 1

# `rk_arena_public_frame.flags` bitfield.
FRAME_FLAG_GROUNDED = 1 << 0
FRAME_FLAG_DRIFTING = 1 << 1
FRAME_FLAG_DRIFT_SLIP_ACTIVE = 1 << 2
FRAME_FLAG_BOOST_ACTIVE = 1 << 3
FRAME_FLAG_MINI_BOOST_READY = 1 << 4
FRAME_FLAG_DUAL_BOOST_ACTIVE = 1 << 5
FRAME_FLAG_WALL_CONTACT = 1 << 6
FRAME_FLAG_EXCEED_ACTIVE = 1 << 7
FRAME_FLAG_EXCEED_USABLE = 1 << 8
FRAME_FLAG_FINISHED = 1 << 9


class RlKartSpec(ctypes.Structure):
    _fields_ = [
        ("mass", ctypes.c_float),
        ("forward_accel_force", ctypes.c_float),
        ("backward_accel_force", ctypes.c_float),
        ("grip_brake_force", ctypes.c_float),
        ("slip_brake_force", ctypes.c_float),
        ("drift_escape_force", ctypes.c_float),
        ("drift_boost_mul", ctypes.c_float),
        ("draft_mul", ctypes.c_float),
        ("air_friction", ctypes.c_float),
        ("drag_factor", ctypes.c_float),
        ("max_steer_deg", ctypes.c_float),
        ("steer_constraint", ctypes.c_float),
        ("front_grip_factor", ctypes.c_float),
        ("rear_grip_factor", ctypes.c_float),
        ("drift_slip_factor", ctypes.c_float),
        ("drift_lean_factor", ctypes.c_float),
        ("steer_lean_factor", ctypes.c_float),
        ("corner_draw_factor", ctypes.c_float),
        ("drift_trigger_factor", ctypes.c_float),
        ("drift_trigger_time_s", ctypes.c_float),
        ("gauge_cap", ctypes.c_float),
        ("drift_gauge_factor", ctypes.c_float),
        ("charge_boost_by_speed", ctypes.c_float),
        ("charge_boost_by_speed_added", ctypes.c_float),
        ("auto_charge_low_speed_kmh", ctypes.c_float),
        ("draft_tick", ctypes.c_float),
        ("wall_max_vel_loss", ctypes.c_float),
        ("wall_min_vel_loss", ctypes.c_float),
        ("wall_min_vel_bound", ctypes.c_float),
        ("wall_cooldown_ms", ctypes.c_float),
        ("boost_accel_factor", ctypes.c_float),
        ("trans_accel_factor", ctypes.c_float),
        ("dual_mul_accel_factor", ctypes.c_float),
        ("inst_accel_factor", ctypes.c_float),
        ("start_force_speed", ctypes.c_float),
        ("start_booster_time_ms", ctypes.c_float),
        ("normal_booster_time_ms", ctypes.c_float),
        ("use_transform", ctypes.c_uint32),
        ("dual_enabled", ctypes.c_uint32),
        ("dual_tick_min", ctypes.c_uint32),
        ("dual_tick_max", ctypes.c_uint32),
        ("dual_low_speed", ctypes.c_float),
        ("transform_ms", ctypes.c_float),
        ("untransform_ms", ctypes.c_float),
        ("motorcycle_type", ctypes.c_uint32),
    ]


class RlExceedConfig(ctypes.Structure):
    _fields_ = [
        ("cap", ctypes.c_float),
        ("min_usable", ctypes.c_float),
        ("min_vel_bound", ctypes.c_float),
        ("min_vel_loss", ctypes.c_float),
        ("by_grip", ctypes.c_float),
        ("by_boost", ctypes.c_float),
        ("by_wall", ctypes.c_float),
        ("by_wall_added", ctypes.c_float),
        ("by_boost_added", ctypes.c_float),
        ("cooldown_ms", ctypes.c_uint32),
        ("auto_charge_low_speed_kmh", ctypes.c_float),
    ]


class RlRewardConfig(ctypes.Structure):
    _fields_ = [
        ("progress_scale", ctypes.c_float),
        ("time_penalty", ctypes.c_float),
        ("wall_hit_penalty", ctypes.c_float),
        ("wall_grind_penalty", ctypes.c_float),
        ("offtrack_penalty", ctypes.c_float),
        ("speed_bonus_scale", ctypes.c_float),
        ("boost_gain_bonus", ctypes.c_float),
        ("boost_use_bonus", ctypes.c_float),
        ("lap_bonus", ctypes.c_float),
        ("terminate_penalty", ctypes.c_float),
        ("max_episode_steps", ctypes.c_uint32),
        ("max_stuck_steps", ctypes.c_uint32),
        ("max_wrong_steps", ctypes.c_uint32),
        ("use_raycasts", ctypes.c_uint32),
        ("target_laps", ctypes.c_uint32),
        ("frame_dt_ms", ctypes.c_uint32),
        ("key_hold_penalty", ctypes.c_float),
        ("key_press_penalty", ctypes.c_float),
        ("lap_time_bonus_scale", ctypes.c_float),
    ]


class RlTrackInfo(ctypes.Structure):
    _fields_ = [
        ("track_id", ctypes.c_char * 32),
        ("kart_id", ctypes.c_char * 32),
        ("lap_length_m", ctypes.c_float),
        ("sample_spacing_m", ctypes.c_float),
        ("course_points", ctypes.c_uint32),
        ("branch_points", ctypes.c_uint32),
        ("golden_frames", ctypes.c_uint32),
        ("has_rail_blob", ctypes.c_uint32),
    ]


STEP_INPUT_DTYPE = np.dtype([
    ("action", "<i4"),
    ("key_bits", "<u4"),
    ("dt_ms", "<u4"),
    ("flags", "<u4"),
], align=True)

ARENA_PUBLIC_FRAME_DTYPE = np.dtype([
    ("position", "<f4", (3,)),
    ("speed_kmh", "<f4"),
    ("orientation", "<f4", (4,)),
    ("velocity", "<f4", (3,)),
    ("forward_speed", "<f4"),
    ("angular_velocity", "<f4", (3,)),
    ("lateral_speed", "<f4"),
    ("forward", "<f4", (3,)),
    ("steer_angle_rad", "<f4"),
    ("right", "<f4", (3,)),
    ("lap_progress", "<f4"),
    ("up", "<f4", (3,)),
    ("drift_gauge", "<f4"),
    ("drift_gauge_committed", "<f4"),
    ("drift_gauge_pending", "<f4"),
    ("boost_remaining_ms", "<f4"),
    ("mini_boost_window_ms", "<f4"),
    ("mini_boost_active_ms", "<f4"),
    ("exceed_gauge", "<f4"),
    ("time_ms", "<f4"),
    ("step_dt_ms", "<f4"),
    ("flags", "<u4"),
    ("nitro_slots", "<u4"),
    ("wall_contact_count", "<u4"),
    ("ground_surface_code", "<u4"),
    ("ground_event_kind", "<u4"),
    ("course_element_id", "<i4"),
    ("lap", "<u4"),
    ("step_count", "<u4"),
    ("drift_state", "<u4"),
    ("action_state", "<u4"),
    ("rail_surface_id", "<u4"),
    ("reserved0", "<u4"),
], align=True)

ARENA_RAY_HIT_DTYPE = np.dtype([
    ("distance", "<f4"),
    ("point", "<f4", (3,)),
    ("normal", "<f4", (3,)),
    ("triangle_index", "<i4"),
    ("mesh_index", "<i4"),
    ("surface_code", "<u4"),
    ("special_surface", "<u4"),
    ("event_kind", "<u4"),
    ("rail_surface_id", "<u4"),
    ("hit", "<u4"),
    ("pad", "<u4", (2,)),
], align=True)

ARENA_HEIGHT_HIT_DTYPE = np.dtype([
    ("z", "<f4"),
    ("distance", "<f4"),
    ("normal", "<f4", (3,)),
    ("triangle_index", "<i4"),
    ("mesh_index", "<i4"),
    ("surface_code", "<u4"),
    ("special_surface", "<u4"),
    ("event_kind", "<u4"),
    ("rail_surface_id", "<u4"),
    ("hit", "<u4"),
], align=True)

ARENA_NEAREST_HIT_DTYPE = np.dtype([
    ("distance", "<f4"),
    ("point", "<f4", (3,)),
    ("normal", "<f4", (3,)),
    ("triangle_index", "<i4"),
    ("mesh_index", "<i4"),
    ("surface_code", "<u4"),
    ("special_surface", "<u4"),
    ("event_kind", "<u4"),
    ("rail_surface_id", "<u4"),
    ("hit", "<u4"),
    ("pad", "<u4", (2,)),
], align=True)

ARENA_COURSE_HIT_DTYPE = np.dtype([
    ("distance", "<f4"),
    ("point", "<f4", (3,)),
    ("tangent", "<f4", (3,)),
    ("s", "<f4"),
    ("progress", "<f4"),
    ("half_width", "<f4"),
    ("segment_index", "<i4"),
    ("hit", "<u4"),
], align=True)

assert STEP_INPUT_DTYPE.itemsize == 16
assert ARENA_PUBLIC_FRAME_DTYPE.itemsize == 192
assert ARENA_RAY_HIT_DTYPE.itemsize == 64
assert ARENA_HEIGHT_HIT_DTYPE.itemsize == 48
assert ARENA_NEAREST_HIT_DTYPE.itemsize == 64
assert ARENA_COURSE_HIT_DTYPE.itemsize == 48


def _f32(x: float) -> float:
    return ctypes.c_float(x).value


def _s7_packet_f32(combined: float, s7_offset: float) -> float:
    """Exact port of rekart-phys-backend.js:s7PacketFloat32()."""
    xml_val = math.floor((combined - s7_offset) * 1e6 + 0.5) / 1e6
    return _f32(_f32(s7_offset) + _f32(xml_val))


def _start_forward_accel_force(
    factor: Optional[float],
    base_forward: float,
    level_forward: float = 2150.0,
) -> float:
    """Exact float32 port of WebClient/public/engine/rekart-phys-rules.js:startForwardAccelForce().

    Computes f32(f32(level_forward * f) + f32(kart_forward / f)).
    """
    if factor is None:
        return -1.0
    if not (base_forward > 0.0):
        return _f32(float(base_forward))
    f = _f32(float(factor)) if float(factor) > 0.0 else 1.0
    if f == 1.0:
        return _f32(float(base_forward))
    lf = _f32(float(level_forward))
    kf = _f32(_f32(float(base_forward)) - lf)
    return _f32(_f32(lf * f) + _f32(kf / f))


def _fnum(d: Dict[str, Any], key: str, default: float) -> float:
    val = d.get(key)
    return float(default) if val is None else float(val)


def load_byoa_kart_spec(kart_json_path: str | Path) -> RlKartSpec:
    """Convert any BYOA `karts/<id>.json` (or CC0 `demo_kart.json`) into `RlKartSpec`."""
    entry = json.loads(Path(kart_json_path).read_text(encoding="utf-8"))
    c = entry.get("core") or {}
    r = entry.get("runtime") or {}
    is_oracle = entry.get("paramStatus", "oracle") == "oracle"
    is_v2_parts = r.get("v2PartsApplied") is True

    def s7_num(val: float, s7_offset: float) -> float:
        return _s7_packet_f32(val, s7_offset) if is_oracle else val

    def s7_v2_num(val: float, s7_offset: float) -> float:
        if not is_oracle:
            return val
        return _f32(val) if is_v2_parts else _s7_packet_f32(val, s7_offset)

    fwd = _fnum(c, "forward", 2300.0)
    if r.get("autoChargeLowSpeedKmh") is not None:
        auto_low_kmh = float(r["autoChargeLowSpeedKmh"])
    elif r.get("autoChargeLowSpeed") is not None:
        auto_low_kmh = float(r["autoChargeLowSpeed"]) * 3.6
    else:
        auto_low_kmh = 999999.0

    start_mul_raw = r.get("startMul")
    start_force = _start_forward_accel_force(
        float(start_mul_raw) if start_mul_raw is not None else None, fwd
    )

    use_tx = 1 if r.get("useTransformBooster") is True else 0
    dmin = r.get("dualTickMin")
    dmax = r.get("dualTickMax")
    dlow = r.get("dualTransLowSpeed")
    if dlow is None and r.get("dualTransLowSpeedKmh") is not None:
        dlow = float(r["dualTransLowSpeedKmh"]) / 3.6
    dual_en = (
        1
        if (
            use_tx == 1
            and isinstance(dmin, (int, float))
            and isinstance(dmax, (int, float))
            and 0 <= int(dmin) <= int(dmax) <= 100
            and isinstance(dlow, (int, float))
            and float(dlow) >= 0.0
        )
        else 0
    )
    tx_ms = float(r["transformTimeMs"]) if (use_tx and (r.get("transformTimeMs") or 0) > 0) else 0.0
    untx_ms = float(r["untransformTimeMs"]) if (use_tx and (r.get("untransformTimeMs") or 0) > 0) else 0.0

    return RlKartSpec(
        mass=_fnum(c, "mass", 100.0),
        forward_accel_force=fwd,
        backward_accel_force=_fnum(c, "backward", 1825.0),
        grip_brake_force=_fnum(c, "grip", 2070.0),
        slip_brake_force=_fnum(c, "slip", 1415.0),
        drift_escape_force=_fnum(c, "driftEscape", 4000.0),
        drift_boost_mul=_fnum(r, "driftBoostMul", 1.0),
        draft_mul=_fnum(r, "draftMul", 1.0),
        air_friction=_fnum(c, "air", 3.0),
        drag_factor=s7_num(_fnum(c, "drag", 0.67), 0.75),
        max_steer_deg=_fnum(c, "maxSteer", 10.0),
        steer_constraint=s7_v2_num(_fnum(c, "steerConstraint", 25.0), 22.25),
        front_grip_factor=_fnum(c, "frontGrip", 5.0),
        rear_grip_factor=_fnum(c, "rearGrip", 5.0),
        drift_slip_factor=_fnum(c, "driftSlip", 0.2),
        drift_lean_factor=_fnum(c, "driftLean", 0.06),
        steer_lean_factor=_fnum(c, "steerLean", 0.01),
        corner_draw_factor=s7_num(_fnum(c, "cornerDraw", 0.25), 0.18),
        drift_trigger_factor=_fnum(c, "driftTrigger", 0.2),
        drift_trigger_time_s=_fnum(c, "driftTriggerTime", 0.2),
        gauge_cap=_fnum(r, "driftMaxGauge", 3700.0),
        drift_gauge_factor=_fnum(r, "driftGaugeFactor", 0.0),
        charge_boost_by_speed=_fnum(r, "chargeBoostBySpeed", 0.0),
        charge_boost_by_speed_added=_fnum(r, "chargeBoostBySpeedAdded", 0.0),
        auto_charge_low_speed_kmh=auto_low_kmh,
        draft_tick=_fnum(r, "draftTick", 0.0),
        wall_max_vel_loss=_fnum(r, "wallCollGaugeMaxVelLoss", 200.0),
        wall_min_vel_loss=_fnum(r, "wallCollGaugeMinVelLoss", 50.0),
        wall_min_vel_bound=_fnum(r, "wallCollGaugeMinVelBound", 200.0),
        wall_cooldown_ms=_fnum(r, "wallCollGaugeCooldownTime", 0.0),
        boost_accel_factor=s7_num(_fnum(r, "boostAccelFactor", 1.494), -0.006),
        trans_accel_factor=s7_v2_num(_fnum(r, "transAccelFactor", 1.85), -0.0045),
        dual_mul_accel_factor=_fnum(r, "dualMul", 1.07),
        inst_accel_factor=_fnum(r, "instMul", 1.25),
        start_force_speed=start_force,
        start_booster_time_ms=_fnum(r, "startBoosterTimeMs", 1000.0),
        normal_booster_time_ms=_fnum(r, "normalBoosterTimeMs", 3000.0),
        use_transform=int(use_tx),
        dual_enabled=int(dual_en),
        dual_tick_min=int(dmin) if dual_en else 0,
        dual_tick_max=int(dmax) if dual_en else 0,
        dual_low_speed=float(dlow) if dual_en else 0.0,
        transform_ms=tx_ms,
        untransform_ms=untx_ms,
        motorcycle_type=1 if r.get("motorcycleType") else 0,
    )


def load_byoa_exceed_config(kart_json_path: str | Path) -> RlExceedConfig:
    """Load an `RlExceedConfig` from a BYOA `karts/<id>.json` file (matches `_applyBoostFeatures()`)."""
    raw = json.loads(Path(kart_json_path).read_text(encoding="utf-8"))
    r = raw.get("runtime") or {}
    cap = _fnum(r, "instAccelGaugeLength", 0.0)
    if not (cap > 0.0):
        return RlExceedConfig()
    auto_low = _fnum(r, "autoChargeLowSpeed", 0.0)
    auto_low_kmh = auto_low * 3.6 if auto_low > 0.0 else 0.0
    return RlExceedConfig(
        cap=cap,
        min_usable=_fnum(r, "instAccelGaugeMinUsable", 0.0),
        min_vel_bound=_fnum(r, "instAccelGaugeMinVelBound", 0.0),
        min_vel_loss=_fnum(r, "instAccelGaugeMinVelLoss", 0.0),
        by_grip=_fnum(r, "chargeInstAccelGaugeByGrip", 0.0),
        by_boost=_fnum(r, "chargeInstAccelGaugeByBoost", 0.0),
        by_wall=_fnum(r, "chargeInstAccelGaugeByWall", 0.0),
        by_wall_added=_fnum(r, "chargeInstAccelGaugeByWallAdded", 0.0),
        by_boost_added=_fnum(r, "chargeInstAccelGaugeByBoostAdded", 0.0),
        cooldown_ms=max(0, int(_fnum(r, "instAccelGaugeCooldownTime", 0.0))),
        auto_charge_low_speed_kmh=auto_low_kmh,
    )


def _plain_scalar_dict(obj: Any) -> Dict[str, Any]:
    if not isinstance(obj, dict):
        return {}
    return {
        k: v
        for k, v in obj.items()
        if isinstance(v, (int, float, bool, str))
    }


def _opt_int(val: Any) -> Optional[int]:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, int):
        return val
    return None


def _pos_float(val: Any) -> Optional[float]:
    if isinstance(val, bool) or val is None:
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    return num if np.isfinite(num) and num > 0.0 else None


def load_byoa_vehicle_spec(
    kart_json_path: str | Path,
    *,
    kart_id: Optional[str] = None,
    dual_boost_auto: Optional[bool] = None,
    f220: float = 1.0,
) -> Dict[str, Any]:
    """
    Build the canonical read-only `vehicleSpec` dictionary (`rekart-arena-vehicle-spec/v1`)
    matching JS `buildReadOnlyVehicleSpec()` in `WebClient/public/engine/arena-engine-adapter.js`.

    Use this during GPU RL training so vehicle-attribute features extracted in Python
    match the `vehicleSpec` passed to `sampler.precompute(trackWorld, vehicleSpec)` at evaluation.
    """
    p = Path(kart_json_path)
    entry = json.loads(p.read_text(encoding="utf-8"))
    resolved_id = str(kart_id or entry.get("id") or p.stem or "demo_kart")
    core = _plain_scalar_dict(entry.get("core"))
    runtime = _plain_scalar_dict(entry.get("runtime"))
    if isinstance(dual_boost_auto, bool):
        runtime["dualBoosterSetAutoOption"] = dual_boost_auto
    geom = dict(entry.get("geometry")) if isinstance(entry.get("geometry"), dict) else {}

    engine_grade = _opt_int(entry.get("engineGrade"))
    item_id = _opt_int(entry.get("itemId"))
    if resolved_id.strip().lower() != "demo_kart":
        hashes_path = REPO_ROOT / "arena" / "byoa" / "official-hashes.json"
        if hashes_path.is_file():
            try:
                manifest = json.loads(hashes_path.read_text(encoding="utf-8"))
                id_hash = hashlib.sha256(resolved_id.strip().lower().encode("utf-8")).hexdigest()
                bounds_tbl = manifest.get("kartCollisionBoundsByIdHash") or {}
                if isinstance(bounds_tbl, dict) and id_hash in bounds_tbl:
                    b = bounds_tbl[id_hash]
                    if isinstance(b, dict):
                        bw = _pos_float(b.get("halfWidth"))
                        bl = _pos_float(b.get("halfLength"))
                        if bw is not None and bl is not None:
                            geom["halfWidth"] = float(np.float32(min(bw, 0.98)))
                            geom["halfLength"] = float(np.float32(bl))
                meta_tbl = manifest.get("kartEngineMetaByIdHash") or {}
                if isinstance(meta_tbl, dict) and id_hash in meta_tbl:
                    m = meta_tbl[id_hash]
                    if isinstance(m, dict):
                        if engine_grade is None:
                            engine_grade = _opt_int(m.get("engineGrade"))
                        if item_id is None:
                            mi = _opt_int(m.get("itemId"))
                            if mi in (0, 1096, 1097, 1106):
                                item_id = mi
            except Exception:
                pass

    raw_hx = _pos_float(geom.get("halfWidth"))
    hx = min(0.98, raw_hx) if raw_hx is not None else 0.754264
    raw_hy = _pos_float(geom.get("halfLength"))
    hy = raw_hy if raw_hy is not None else 1.095991
    raw_hz = _pos_float(geom.get("halfHeight"))
    hz = raw_hz if raw_hz is not None else 0.7 * (float(f220) if float(f220) > 0.0 else 1.0)

    mass = _pos_float(core.get("mass")) or 100.0
    slot_cap = _opt_int(entry.get("speedSlotCapacity"))
    speed_slot_capacity = slot_cap if (slot_cap is not None and slot_cap > 0) else 2

    is_oracle = entry.get("paramStatus") == "oracle"
    engine_sound = runtime.get("engineSound") if isinstance(runtime.get("engineSound"), str) else None
    inst_len = _fnum(runtime, "instAccelGaugeLength", 0.0)
    if engine_grade is not None:
        dual_eligible = item_id == 0 or engine_grade > 6
    elif is_oracle:
        dual_eligible = engine_sound in ("X", "V1") or inst_len > 0.0
    else:
        dual_eligible = True

    if item_id == 1097:
        resolved_dual_auto = False
    elif item_id in (1096, 1106):
        resolved_dual_auto = True
    elif "dualBoosterSetAutoOption" in runtime:
        resolved_dual_auto = bool(runtime["dualBoosterSetAutoOption"])
    else:
        resolved_dual_auto = True

    if "chargerEligible" in runtime:
        charger_eligible = bool(runtime["chargerEligible"])
    else:
        charger_eligible = engine_grade == 9

    is_tx_auto_charge_raw = runtime.get("isTransformAutoCharge")
    is_tx_auto_charge = (
        is_tx_auto_charge_raw is None
        or is_tx_auto_charge_raw is True
        or is_tx_auto_charge_raw == 1
    )

    return {
        "schema": "rekart-arena-vehicle-spec/v1",
        "kartId": resolved_id,
        "mass": mass,
        "speedSlotCapacity": speed_slot_capacity,
        "engineGrade": engine_grade,
        "itemId": item_id,
        "halfExtents": [hx, hy, hz],
        "geometry": {
            "halfWidth": hx,
            "halfLength": hy,
            "halfHeight": hz,
        },
        "capabilities": {
            "dualEligible": dual_eligible,
            "dualBoostAuto": resolved_dual_auto,
            "chargerEligible": charger_eligible,
            "exceedEnabled": inst_len > 0.0,
            "useTransformBooster": runtime.get("useTransformBooster") is True,
            "useExtendedAfterBooster": runtime.get("useExtendedAfterBooster") is True,
            "useExtendedAfterBoosterMore": runtime.get("useExtendedAfterBoosterMore") is True,
            "motorcycle": runtime.get("motorcycleType") is True or runtime.get("motorcycleType") == 1,
            "isTransformAutoCharge": is_tx_auto_charge,
        },
        "core": core,
        "runtime": runtime,
    }


def _detect_backend(backend: str) -> str:
    if backend != "auto":
        if backend not in ("metal", "cuda", "cpu"):
            raise ValueError(f"Unsupported backend={backend!r}; expected 'auto', 'metal', 'cuda', or 'cpu'")
        return backend
    return "metal" if platform.system() == "Darwin" else "cuda"


def _default_cache_dir(platform_id: str) -> Optional[Path]:
    if not GPU_MANIFEST_PATH.is_file():
        return None
    try:
        manifest = json.loads(GPU_MANIFEST_PATH.read_text(encoding="utf-8"))
        version = manifest.get("version")
        if not version:
            return None
        override = os.environ.get("REKART_ARENA_GPU_CACHE", "").strip()
        if override:
            root = Path(override).expanduser()
        else:
            xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
            root = Path(xdg).expanduser() / "rekart-arena" / "gpu" if xdg else Path.home() / ".cache" / "rekart-arena" / "gpu"
        cand = root / version / platform_id
        if (cand / "installed.json").is_file():
            # Verify WASM SHA-256 binding matches local rekart_phys.wasm if present.
            if WASM_PATH.is_file():
                receipt = json.loads((cand / "installed.json").read_text(encoding="utf-8"))
                local_wasm_sha = hashlib.sha256(WASM_PATH.read_bytes()).hexdigest()
                if receipt.get("wasmSha256") != local_wasm_sha:
                    raise RuntimeError(
                        f"Cached GPU runtime at {cand} is bound to wasmSha256={receipt.get('wasmSha256')} "
                        f"!= local rekart_phys.wasm={local_wasm_sha}. Re-run `rekart-arena gpu-install --force`."
                    )
            return cand
    except RuntimeError:
        raise
    except Exception:
        return None
    return None


def resolve_gpu_runtime_paths(
    backend: str,
    runtime_dir: Optional[str | Path] = None,
) -> Dict[str, Path]:
    """Locate `librekart_phys_rl.so` + Metal/CUDA backend binary (cache, env, or dev tree)."""
    native_name = "librekart_phys_rl.so"
    if backend == "cpu":
        plat_id = "darwin-arm64-metal" if platform.system() == "Darwin" else "linux-x86_64-cuda"
        candidates: List[Path] = []
        if runtime_dir is not None:
            candidates.append(Path(runtime_dir).expanduser().resolve())
        env_dir = os.environ.get("REKART_ARENA_GPU_DIR", "").strip()
        if env_dir:
            candidates.append(Path(env_dir).expanduser().resolve())
        for base in candidates:
            nat = base / native_name
            if nat.is_file():
                return {"native": nat, "gpu": nat}
        dev_nat = REPO_ROOT / "ai" / "native" / native_name
        if dev_nat.is_file():
            return {"native": dev_nat, "gpu": dev_nat}
        cached = _default_cache_dir(plat_id)
        if cached is not None:
            nat = cached / native_name
            if nat.is_file():
                return {"native": nat, "gpu": nat}
        raise FileNotFoundError(
            f"ReKart Arena native runtime ({plat_id}/{native_name}) not found. "
            f"Install via `node arena/cli/rekart-arena.mjs gpu-install` or set REKART_ARENA_GPU_DIR."
        )

    plat_id = "darwin-arm64-metal" if backend == "metal" else "linux-x86_64-cuda"
    gpu_lib_name = "librekart_gpu_metal.dylib" if backend == "metal" else "librekart_gpu_cuda_f64native.so"

    # Prefer explicit runtime_dir / env override, then local source build, then cached release.
    candidates: List[Path] = []
    if runtime_dir is not None:
        candidates.append(Path(runtime_dir).expanduser().resolve())
    env_dir = os.environ.get("REKART_ARENA_GPU_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir).expanduser().resolve())

    for base in candidates:
        nat = base / native_name
        gpu = base / gpu_lib_name
        if nat.is_file() and gpu.is_file():
            out = {"native": nat, "gpu": gpu}
            if backend == "metal":
                mlib = base / "rk_metal_megakernel.metallib"
                if not mlib.is_file():
                    raise FileNotFoundError(f"Missing Metal shader library: {mlib}")
                out["metallib"] = mlib
            return out

    # Local source build layout (`ai/native` + `ai/gpu/{metal,cuda}`).
    dev_nat = REPO_ROOT / "ai" / "native" / native_name
    dev_gpu = REPO_ROOT / "ai" / "gpu" / backend / gpu_lib_name
    if dev_nat.is_file() and dev_gpu.is_file():
        out = {"native": dev_nat, "gpu": dev_gpu}
        if backend == "metal":
            mlib = REPO_ROOT / "ai" / "gpu" / "metal" / "rk_metal_megakernel.metallib"
            if not mlib.is_file():
                raise FileNotFoundError(f"Missing Metal shader library: {mlib}")
            out["metallib"] = mlib
        return out

    cached = _default_cache_dir(plat_id)
    if cached is not None:
        nat = cached / native_name
        gpu = cached / gpu_lib_name
        if nat.is_file() and gpu.is_file():
            out = {"native": nat, "gpu": gpu}
            if backend == "metal":
                mlib = cached / "rk_metal_megakernel.metallib"
                if not mlib.is_file():
                    raise FileNotFoundError(f"Missing Metal shader library: {mlib}")
                out["metallib"] = mlib
            return out

    raise FileNotFoundError(
        f"ReKart Arena GPU runtime ({plat_id}) not found. "
        f"Install via `node arena/cli/rekart-arena.mjs gpu-install` or set REKART_ARENA_GPU_DIR."
    )


def _bind_native_rl(path: Path) -> ctypes.CDLL:
    lib = ctypes.CDLL(str(path))
    lib.rl_load_track.argtypes = [ctypes.c_char_p]
    lib.rl_load_track.restype = ctypes.c_int32
    lib.rl_get_track_info.argtypes = [ctypes.POINTER(RlTrackInfo)]
    lib.rl_pool_create.argtypes = [ctypes.c_int32]
    lib.rl_pool_create.restype = ctypes.c_int32
    lib.rl_pool_destroy.argtypes = []
    lib.rl_default_reward_config.argtypes = [ctypes.POINTER(RlRewardConfig)]
    lib.rl_set_reward_config.argtypes = [ctypes.POINTER(RlRewardConfig)]
    lib.rl_env_set_kart_spec.argtypes = [ctypes.c_int32, ctypes.POINTER(RlKartSpec)]
    lib.rl_env_set_kart_spec.restype = ctypes.c_int32
    lib.rl_env_reset.argtypes = [
        ctypes.c_int32, ctypes.c_int32, ctypes.c_int32,
        ctypes.c_float, ctypes.c_float, ctypes.c_float, ctypes.c_void_p,
    ]
    lib.rl_env_reset.restype = ctypes.c_int32
    lib.rl_env_set_energy.argtypes = [ctypes.c_int32, ctypes.c_float, ctypes.c_int32, ctypes.c_void_p]
    lib.rl_env_set_energy.restype = ctypes.c_int32
    lib.rl_export_gpu_track.argtypes = [
        ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(ctypes.c_uint32),
    ]
    lib.rl_export_gpu_track.restype = ctypes.c_int32
    lib.rl_free_gpu_blob.argtypes = [ctypes.c_void_p]
    lib.rl_export_gpu_env.argtypes = [ctypes.c_int32, ctypes.c_void_p]
    lib.rl_export_gpu_env.restype = ctypes.c_int32
    if hasattr(lib, "rl_env_set_exceed_config"):
        lib.rl_env_set_exceed_config.argtypes = [ctypes.c_int32, ctypes.POINTER(RlExceedConfig)]
        lib.rl_env_set_exceed_config.restype = ctypes.c_int32
    return lib


def frame_row_to_public_dict(row: np.void, engine_sha256: str = "") -> Dict[str, Any]:
    """Convert one `ARENA_PUBLIC_FRAME_DTYPE` row into an Arena `PublicFrameState` v2 dict."""
    fl = int(row["flags"])
    return {
        "schema": "rekart-arena-public-frame/v2",
        "contractVersion": 1,
        "engineId": "rekart_phys",
        "engineSha256": engine_sha256,
        "stepDtMs": int(round(float(row["step_dt_ms"]))),
        "timeMs": float(row["time_ms"]),
        "position": [float(x) for x in row["position"]],
        "orientation": [float(x) for x in row["orientation"]],
        "velocity": [float(x) for x in row["velocity"]],
        "angularVelocity": [float(x) for x in row["angular_velocity"]],
        "forward": [float(x) for x in row["forward"]],
        "right": [float(x) for x in row["right"]],
        "up": [float(x) for x in row["up"]],
        "forwardSpeed": float(row["forward_speed"]),
        "lateralSpeed": float(row["lateral_speed"]),
        "speedKmh": float(row["speed_kmh"]),
        "grounded": bool(fl & FRAME_FLAG_GROUNDED),
        "drifting": bool(fl & FRAME_FLAG_DRIFTING),
        "driftSlipActive": bool(fl & FRAME_FLAG_DRIFT_SLIP_ACTIVE),
        "driftGauge": float(row["drift_gauge"]),
        "driftGaugeCommitted": float(row["drift_gauge_committed"]),
        "driftGaugePending": float(row["drift_gauge_pending"]),
        "nitroSlots": int(row["nitro_slots"]),
        "boostActive": bool(fl & FRAME_FLAG_BOOST_ACTIVE),
        "boostRemainingMs": float(row["boost_remaining_ms"]),
        "miniBoostReady": bool(fl & FRAME_FLAG_MINI_BOOST_READY),
        "miniBoostWindowMs": float(row["mini_boost_window_ms"]),
        "miniBoostActiveMs": float(row["mini_boost_active_ms"]),
        "dualBoostActive": bool(fl & FRAME_FLAG_DUAL_BOOST_ACTIVE),
        "wallContact": bool(fl & FRAME_FLAG_WALL_CONTACT),
        "wallContactCount": int(row["wall_contact_count"]),
        "groundSurfaceCode": int(row["ground_surface_code"]),
        "groundEventKind": int(row["ground_event_kind"]),
        "courseElementId": int(row["course_element_id"]),
        "steerAngleRad": float(row["steer_angle_rad"]),
        "exceedGauge": float(row["exceed_gauge"]),
        "exceedActive": bool(fl & FRAME_FLAG_EXCEED_ACTIVE),
        "exceedUsable": bool(fl & FRAME_FLAG_EXCEED_USABLE),
        "lap": int(row["lap"]),
        "lapProgress": float(row["lap_progress"]),
        "finished": bool(fl & FRAME_FLAG_FINISHED),
    }


class ArenaGpuEnv:
    """
    ReKart Arena 0-ULP GPU Vectorized Physics & Geometry Environment.

    Exposes the exact Arena competition boundary:
      - `dt_ms = 16` (62.5 Hz) default
      - 7-bit control mask (`0x7F`)
      - Canonical `PublicFrameState` (`ARENA_PUBLIC_FRAME_DTYPE`, 192 B/env)
      - 4 GPU batch geometry queries: rays, heightfield, nearest point, course nearest
    """

    def __init__(
        self,
        rkpack_path: str | Path,
        n_envs: int,
        *,
        backend: str = "auto",
        runtime_dir: Optional[str | Path] = None,
        dt_ms: int = 16,
        auto_grant_nitro: bool = True,
        arena_obs_clock: bool = True,
        use_split: bool = False,
        use_graph: bool = True,
        device_id: int = 0,
        num_threads: int = 0,
        rolling_spawn: bool = False,
        kart_specs: Optional[Sequence[Optional[RlKartSpec]]] = None,
        exceed_configs: Optional[Sequence[Optional[RlExceedConfig]]] = None,
    ) -> None:
        if int(n_envs) <= 0:
            raise ValueError(f"n_envs must be positive, got {n_envs!r}")
        if int(dt_ms) <= 0:
            raise ValueError(f"dt_ms must be positive, got {dt_ms!r}")

        self.backend = _detect_backend(backend)
        self.n_envs = int(n_envs)
        self.dt_ms = int(dt_ms)
        self.use_split = bool(use_split)
        self.use_graph = bool(use_graph)
        self.device_id = int(device_id)
        self.num_threads = int(num_threads)
        self.step_flags = RK_GPU_STEP_FLAG_RAW_BOOST_KEY
        if not auto_grant_nitro:
            self.step_flags |= RK_GPU_STEP_FLAG_SKIP_AUTO_GRANT_NITRO
        if arena_obs_clock:
            self.step_flags |= RK_GPU_STEP_FLAG_ARENA_OBS_CLOCK

        self.runtime_paths = resolve_gpu_runtime_paths(self.backend, runtime_dir=runtime_dir)
        self.native = _bind_native_rl(self.runtime_paths["native"])
        self.gpu = self.native if self.backend == "cpu" else ctypes.CDLL(str(self.runtime_paths["gpu"]))
        self.ctx: Optional[int] = None

        rc = self.native.rl_load_track(str(Path(rkpack_path).resolve()).encode("utf-8"))
        if rc != 0:
            raise RuntimeError(f"rl_load_track failed: rc={rc} path={rkpack_path}")
        self.track_info = RlTrackInfo()
        self.native.rl_get_track_info(ctypes.byref(self.track_info))

        if self.backend == "metal":
            self._bind_metal()
            self._verify_abi_metal()
            mlib = str(self.runtime_paths["metallib"]).encode("utf-8")
            self.ctx = self.gpu.rk_metal_create(mlib)
            if not self.ctx:
                raise RuntimeError("rk_metal_create failed")
            self.hdr_bytes = int(self.gpu.rk_metal_sizeof_track_header())
            self.env_bytes = int(self.gpu.rk_metal_sizeof_env_state())
        elif self.backend == "cpu":
            if not hasattr(self.gpu, "rk_cpu_create"):
                raise RuntimeError(
                    "Loaded librekart_phys_rl.so does not expose rk_cpu_* symbols. "
                    "Upgrade the runtime via `node arena/cli/rekart-arena.mjs gpu-install --force`."
                )
            self._bind_cpu()
            self._verify_abi_cpu()
            self.ctx = self.gpu.rk_cpu_create(self.num_threads)
            if not self.ctx:
                raise RuntimeError("rk_cpu_create failed")
            self.num_threads = int(self.gpu.rk_cpu_get_num_threads(self.ctx))
            self.hdr_bytes = int(self.gpu.rk_cpu_sizeof_track_header())
            self.env_bytes = int(self.gpu.rk_cpu_sizeof_env_state())
        else:
            self._bind_cuda()
            self._verify_abi_cuda()
            self.ctx = self.gpu.rk_cuda_create(self.device_id)
            if not self.ctx:
                raise RuntimeError("rk_cuda_create failed")
            self.hdr_bytes = int(self.gpu.rk_cuda_sizeof_track_header())
            self.env_bytes = int(self.gpu.rk_cuda_sizeof_env_state())

        # Export track from CPU host and upload to backend in one contiguous blob.
        hdr_buf = (ctypes.c_uint8 * self.hdr_bytes)()
        blob_ptr = ctypes.c_void_p()
        blob_bytes = ctypes.c_uint32(0)
        rc = self.native.rl_export_gpu_track(hdr_buf, ctypes.byref(blob_ptr), ctypes.byref(blob_bytes))
        if rc != 0:
            self.close()
            raise RuntimeError(f"rl_export_gpu_track failed: rc={rc}")
        try:
            if self.backend == "metal":
                rc = self.gpu.rk_metal_load_track(self.ctx, hdr_buf, blob_ptr, blob_bytes.value)
            elif self.backend == "cpu":
                rc = self.gpu.rk_cpu_load_track(self.ctx, hdr_buf, blob_ptr, blob_bytes.value)
            else:
                rc = self.gpu.rk_cuda_load_track(self.ctx, hdr_buf, blob_ptr, blob_bytes.value)
            if rc != 0:
                self.close()
                raise RuntimeError(f"{self.backend} load_track failed: rc={rc}")
        finally:
            self.native.rl_free_gpu_blob(blob_ptr)

        if self.backend == "metal":
            rc = self.gpu.rk_metal_alloc_envs(self.ctx, self.n_envs, 1)
        elif self.backend == "cpu":
            rc = self.gpu.rk_cpu_alloc_envs(self.ctx, self.n_envs, 1)
        else:
            rc = self.gpu.rk_cuda_alloc_envs(self.ctx, self.n_envs, 1)
        if rc != 0:
            self.close()
            raise RuntimeError(f"{self.backend} alloc_envs failed: rc={rc}")

        self.blob_bytes = int(blob_bytes.value)
        self._host_envs = np.zeros((self.n_envs, self.env_bytes), dtype=np.uint8)
        self._host_inputs = np.zeros((self.n_envs,), dtype=STEP_INPUT_DTYPE)
        self._host_frames = np.zeros((self.n_envs,), dtype=ARENA_PUBLIC_FRAME_DTYPE)
        self._reset_templates: Optional[np.ndarray] = None

        if self.backend == "metal":
            envs_addr = self.gpu.rk_metal_get_envs_ptr(self.ctx)
            in_addr = self.gpu.rk_metal_get_inputs_ptr(self.ctx)
            fr_addr = self.gpu.rk_metal_get_arena_frames_ptr(self.ctx)
            self._metal_envs_view = np.ctypeslib.as_array(
                (ctypes.c_uint8 * (self.n_envs * self.env_bytes)).from_address(envs_addr)
            ).reshape(self.n_envs, self.env_bytes)
            self._metal_inputs_view = np.ctypeslib.as_array(
                (ctypes.c_uint8 * (self.n_envs * STEP_INPUT_DTYPE.itemsize)).from_address(in_addr)
            ).view(STEP_INPUT_DTYPE)
            self._metal_frames_view = np.ctypeslib.as_array(
                (ctypes.c_uint8 * (self.n_envs * ARENA_PUBLIC_FRAME_DTYPE.itemsize)).from_address(fr_addr)
            ).view(ARENA_PUBLIC_FRAME_DTYPE)
        elif self.backend == "cpu":
            envs_addr = self.gpu.rk_cpu_get_envs_ptr(self.ctx)
            in_addr = self.gpu.rk_cpu_get_inputs_ptr(self.ctx)
            fr_addr = self.gpu.rk_cpu_get_arena_frames_ptr(self.ctx)
            self._cpu_envs_view = np.ctypeslib.as_array(
                (ctypes.c_uint8 * (self.n_envs * self.env_bytes)).from_address(envs_addr)
            ).reshape(self.n_envs, self.env_bytes)
            self._cpu_inputs_view = np.ctypeslib.as_array(
                (ctypes.c_uint8 * (self.n_envs * STEP_INPUT_DTYPE.itemsize)).from_address(in_addr)
            ).view(STEP_INPUT_DTYPE)
            self._cpu_frames_view = np.ctypeslib.as_array(
                (ctypes.c_uint8 * (self.n_envs * ARENA_PUBLIC_FRAME_DTYPE.itemsize)).from_address(fr_addr)
            ).view(ARENA_PUBLIC_FRAME_DTYPE)

        self.reset_all(
            rolling_spawn=rolling_spawn,
            kart_specs=kart_specs,
            exceed_configs=exceed_configs,
        )

    def _bind_metal(self) -> None:
        g = self.gpu
        g.rk_metal_create.argtypes = [ctypes.c_char_p]
        g.rk_metal_create.restype = ctypes.c_void_p
        g.rk_metal_destroy.argtypes = [ctypes.c_void_p]
        g.rk_metal_load_track.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_metal_load_track.restype = ctypes.c_int32
        g.rk_metal_alloc_envs.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32]
        g.rk_metal_alloc_envs.restype = ctypes.c_int32
        g.rk_metal_get_envs_ptr.argtypes = [ctypes.c_void_p]
        g.rk_metal_get_envs_ptr.restype = ctypes.c_void_p
        g.rk_metal_get_inputs_ptr.argtypes = [ctypes.c_void_p]
        g.rk_metal_get_inputs_ptr.restype = ctypes.c_void_p
        g.rk_metal_get_arena_frames_ptr.argtypes = [ctypes.c_void_p]
        g.rk_metal_get_arena_frames_ptr.restype = ctypes.c_void_p
        g.rk_metal_sync_envs_to_soa.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        g.rk_metal_sync_envs_to_soa.restype = ctypes.c_int32
        g.rk_metal_sync_envs_from_soa.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        g.rk_metal_sync_envs_from_soa.restype = ctypes.c_int32
        g.rk_metal_step_batch.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int32, ctypes.c_int32]
        g.rk_metal_step_batch.restype = ctypes.c_int32
        g.rk_metal_pack_arena_public_frames.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
        g.rk_metal_pack_arena_public_frames.restype = ctypes.c_int32
        g.rk_metal_query_rays_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_uint32, ctypes.c_void_p,
        ]
        g.rk_metal_query_rays_batch.restype = ctypes.c_int32
        g.rk_metal_query_heightfield_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_void_p,
        ]
        g.rk_metal_query_heightfield_batch.restype = ctypes.c_int32
        g.rk_metal_query_nearest_point_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_float, ctypes.c_void_p,
        ]
        g.rk_metal_query_nearest_point_batch.restype = ctypes.c_int32
        g.rk_metal_query_course_nearest_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p,
        ]
        g.rk_metal_query_course_nearest_batch.restype = ctypes.c_int32
        for fn in (
            "rk_metal_arena_abi_version",
            "rk_metal_sizeof_track_header",
            "rk_metal_sizeof_env_state",
            "rk_metal_sizeof_step_input",
            "rk_metal_sizeof_arena_public_frame",
            "rk_metal_sizeof_arena_ray_hit",
            "rk_metal_sizeof_arena_height_hit",
            "rk_metal_sizeof_arena_nearest_hit",
            "rk_metal_sizeof_arena_course_hit",
        ):
            getattr(g, fn).restype = ctypes.c_uint32

    def _verify_abi_metal(self) -> None:
        g = self.gpu
        checks = [
            ("arena_abi_version", int(g.rk_metal_arena_abi_version()), ARENA_ABI_VERSION),
            ("sizeof_step_input", int(g.rk_metal_sizeof_step_input()), STEP_INPUT_DTYPE.itemsize),
            ("sizeof_arena_public_frame", int(g.rk_metal_sizeof_arena_public_frame()), ARENA_PUBLIC_FRAME_DTYPE.itemsize),
            ("sizeof_arena_ray_hit", int(g.rk_metal_sizeof_arena_ray_hit()), ARENA_RAY_HIT_DTYPE.itemsize),
            ("sizeof_arena_height_hit", int(g.rk_metal_sizeof_arena_height_hit()), ARENA_HEIGHT_HIT_DTYPE.itemsize),
            ("sizeof_arena_nearest_hit", int(g.rk_metal_sizeof_arena_nearest_hit()), ARENA_NEAREST_HIT_DTYPE.itemsize),
            ("sizeof_arena_course_hit", int(g.rk_metal_sizeof_arena_course_hit()), ARENA_COURSE_HIT_DTYPE.itemsize),
        ]
        for name, got, exp in checks:
            if got != exp:
                raise RuntimeError(f"Metal ABI mismatch for {name}: library={got} != python={exp}")

    def _bind_cuda(self) -> None:
        g = self.gpu
        g.rk_cuda_create.argtypes = [ctypes.c_int32]
        g.rk_cuda_create.restype = ctypes.c_void_p
        g.rk_cuda_destroy.argtypes = [ctypes.c_void_p]
        g.rk_cuda_load_track.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cuda_load_track.restype = ctypes.c_int32
        g.rk_cuda_alloc_envs.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32]
        g.rk_cuda_alloc_envs.restype = ctypes.c_int32
        g.rk_cuda_upload_envs.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cuda_upload_envs.restype = ctypes.c_int32
        g.rk_cuda_download_envs.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cuda_download_envs.restype = ctypes.c_int32
        g.rk_cuda_upload_inputs.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cuda_upload_inputs.restype = ctypes.c_int32
        g.rk_cuda_step_batch_stream.argtypes = [
            ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int32, ctypes.c_int32,
            ctypes.c_int32, ctypes.c_uint64, ctypes.c_int32,
        ]
        g.rk_cuda_step_batch_stream.restype = ctypes.c_int32
        g.rk_cuda_set_key_bits_from_device_stream.argtypes = [
            ctypes.c_void_p, ctypes.c_uint64, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint64,
        ]
        g.rk_cuda_set_key_bits_from_device_stream.restype = ctypes.c_int32
        g.rk_cuda_pack_arena_public_frames_stream.argtypes = [
            ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint64, ctypes.c_uint64,
        ]
        g.rk_cuda_pack_arena_public_frames_stream.restype = ctypes.c_int32
        g.rk_cuda_pack_arena_public_frames_host.argtypes = [
            ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p,
        ]
        g.rk_cuda_pack_arena_public_frames_host.restype = ctypes.c_int32
        g.rk_cuda_query_rays_batch_stream.argtypes = [
            ctypes.c_void_p, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_uint32, ctypes.c_uint64, ctypes.c_uint64,
        ]
        g.rk_cuda_query_rays_batch_stream.restype = ctypes.c_int32
        g.rk_cuda_query_rays_batch_host.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_uint32, ctypes.c_void_p,
        ]
        g.rk_cuda_query_rays_batch_host.restype = ctypes.c_int32
        g.rk_cuda_query_heightfield_batch_stream.argtypes = [
            ctypes.c_void_p, ctypes.c_uint64, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_uint64, ctypes.c_uint64,
        ]
        g.rk_cuda_query_heightfield_batch_stream.restype = ctypes.c_int32
        g.rk_cuda_query_heightfield_batch_host.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_void_p,
        ]
        g.rk_cuda_query_heightfield_batch_host.restype = ctypes.c_int32
        g.rk_cuda_query_nearest_point_batch_stream.argtypes = [
            ctypes.c_void_p, ctypes.c_uint64, ctypes.c_uint32, ctypes.c_float, ctypes.c_uint64, ctypes.c_uint64,
        ]
        g.rk_cuda_query_nearest_point_batch_stream.restype = ctypes.c_int32
        g.rk_cuda_query_nearest_point_batch_host.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_float, ctypes.c_void_p,
        ]
        g.rk_cuda_query_nearest_point_batch_host.restype = ctypes.c_int32
        g.rk_cuda_query_course_nearest_batch_stream.argtypes = [
            ctypes.c_void_p, ctypes.c_uint64, ctypes.c_uint32, ctypes.c_uint64, ctypes.c_uint64,
        ]
        g.rk_cuda_query_course_nearest_batch_stream.restype = ctypes.c_int32
        g.rk_cuda_query_course_nearest_batch_host.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p,
        ]
        g.rk_cuda_query_course_nearest_batch_host.restype = ctypes.c_int32
        for fn in (
            "rk_cuda_arena_abi_version",
            "rk_cuda_sizeof_track_header",
            "rk_cuda_sizeof_env_state",
            "rk_cuda_sizeof_step_input",
            "rk_cuda_sizeof_arena_public_frame",
            "rk_cuda_sizeof_arena_ray_hit",
            "rk_cuda_sizeof_arena_height_hit",
            "rk_cuda_sizeof_arena_nearest_hit",
            "rk_cuda_sizeof_arena_course_hit",
        ):
            getattr(g, fn).restype = ctypes.c_uint32

    def _verify_abi_cuda(self) -> None:
        g = self.gpu
        checks = [
            ("arena_abi_version", int(g.rk_cuda_arena_abi_version()), ARENA_ABI_VERSION),
            ("sizeof_step_input", int(g.rk_cuda_sizeof_step_input()), STEP_INPUT_DTYPE.itemsize),
            ("sizeof_arena_public_frame", int(g.rk_cuda_sizeof_arena_public_frame()), ARENA_PUBLIC_FRAME_DTYPE.itemsize),
            ("sizeof_arena_ray_hit", int(g.rk_cuda_sizeof_arena_ray_hit()), ARENA_RAY_HIT_DTYPE.itemsize),
            ("sizeof_arena_height_hit", int(g.rk_cuda_sizeof_arena_height_hit()), ARENA_HEIGHT_HIT_DTYPE.itemsize),
            ("sizeof_arena_nearest_hit", int(g.rk_cuda_sizeof_arena_nearest_hit()), ARENA_NEAREST_HIT_DTYPE.itemsize),
            ("sizeof_arena_course_hit", int(g.rk_cuda_sizeof_arena_course_hit()), ARENA_COURSE_HIT_DTYPE.itemsize),
        ]
        for name, got, exp in checks:
            if got != exp:
                raise RuntimeError(f"CUDA ABI mismatch for {name}: library={got} != python={exp}")

    def _bind_cpu(self) -> None:
        g = self.gpu
        g.rk_cpu_create.argtypes = [ctypes.c_int32]
        g.rk_cpu_create.restype = ctypes.c_void_p
        g.rk_cpu_destroy.argtypes = [ctypes.c_void_p]
        g.rk_cpu_set_num_threads.argtypes = [ctypes.c_void_p, ctypes.c_int32]
        g.rk_cpu_set_num_threads.restype = ctypes.c_int32
        g.rk_cpu_get_num_threads.argtypes = [ctypes.c_void_p]
        g.rk_cpu_get_num_threads.restype = ctypes.c_int32
        g.rk_cpu_load_track.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cpu_load_track.restype = ctypes.c_int32
        g.rk_cpu_alloc_envs.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32]
        g.rk_cpu_alloc_envs.restype = ctypes.c_int32
        g.rk_cpu_upload_envs.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cpu_upload_envs.restype = ctypes.c_int32
        g.rk_cpu_download_envs.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cpu_download_envs.restype = ctypes.c_int32
        g.rk_cpu_upload_inputs.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
        g.rk_cpu_upload_inputs.restype = ctypes.c_int32
        g.rk_cpu_get_envs_ptr.argtypes = [ctypes.c_void_p]
        g.rk_cpu_get_envs_ptr.restype = ctypes.c_void_p
        g.rk_cpu_get_inputs_ptr.argtypes = [ctypes.c_void_p]
        g.rk_cpu_get_inputs_ptr.restype = ctypes.c_void_p
        g.rk_cpu_get_arena_frames_ptr.argtypes = [ctypes.c_void_p]
        g.rk_cpu_get_arena_frames_ptr.restype = ctypes.c_void_p
        g.rk_cpu_step_batch.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int32, ctypes.c_int32]
        g.rk_cpu_step_batch.restype = ctypes.c_int32
        g.rk_cpu_pack_arena_public_frames.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]
        g.rk_cpu_pack_arena_public_frames.restype = ctypes.c_int32
        g.rk_cpu_query_rays_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_uint32, ctypes.c_void_p,
        ]
        g.rk_cpu_query_rays_batch.restype = ctypes.c_int32
        g.rk_cpu_query_heightfield_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_uint32,
            ctypes.c_float, ctypes.c_float, ctypes.c_void_p,
        ]
        g.rk_cpu_query_heightfield_batch.restype = ctypes.c_int32
        g.rk_cpu_query_nearest_point_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_float, ctypes.c_void_p,
        ]
        g.rk_cpu_query_nearest_point_batch.restype = ctypes.c_int32
        g.rk_cpu_query_course_nearest_batch.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p,
        ]
        g.rk_cpu_query_course_nearest_batch.restype = ctypes.c_int32
        for fn in (
            "rk_cpu_arena_abi_version",
            "rk_cpu_sizeof_track_header",
            "rk_cpu_sizeof_env_state",
            "rk_cpu_sizeof_step_input",
            "rk_cpu_sizeof_arena_public_frame",
            "rk_cpu_sizeof_arena_ray_hit",
            "rk_cpu_sizeof_arena_height_hit",
            "rk_cpu_sizeof_arena_nearest_hit",
            "rk_cpu_sizeof_arena_course_hit",
        ):
            getattr(g, fn).restype = ctypes.c_uint32

    def _verify_abi_cpu(self) -> None:
        g = self.gpu
        checks = [
            ("arena_abi_version", int(g.rk_cpu_arena_abi_version()), ARENA_ABI_VERSION),
            ("sizeof_step_input", int(g.rk_cpu_sizeof_step_input()), STEP_INPUT_DTYPE.itemsize),
            ("sizeof_arena_public_frame", int(g.rk_cpu_sizeof_arena_public_frame()), ARENA_PUBLIC_FRAME_DTYPE.itemsize),
            ("sizeof_arena_ray_hit", int(g.rk_cpu_sizeof_arena_ray_hit()), ARENA_RAY_HIT_DTYPE.itemsize),
            ("sizeof_arena_height_hit", int(g.rk_cpu_sizeof_arena_height_hit()), ARENA_HEIGHT_HIT_DTYPE.itemsize),
            ("sizeof_arena_nearest_hit", int(g.rk_cpu_sizeof_arena_nearest_hit()), ARENA_NEAREST_HIT_DTYPE.itemsize),
            ("sizeof_arena_course_hit", int(g.rk_cpu_sizeof_arena_course_hit()), ARENA_COURSE_HIT_DTYPE.itemsize),
        ]
        for name, got, exp in checks:
            if got != exp:
                raise RuntimeError(f"CPU ABI mismatch for {name}: library={got} != python={exp}")

    def _require_open(self) -> None:
        if not getattr(self, "ctx", None):
            raise RuntimeError("ArenaGpuEnv is closed")

    def _validate_cuda_f32_nx3(self, tensor: Any, name: str) -> Any:
        import torch
        if not isinstance(tensor, torch.Tensor):
            raise TypeError(f"{name} must be a torch.Tensor")
        if tensor.ndim != 2 or int(tensor.shape[1]) != 3:
            raise ValueError(f"{name} shape {tuple(tensor.shape)} must be (N, 3)")
        if not tensor.is_cuda or int(tensor.device.index) != self.device_id:
            raise ValueError(f"{name} must reside on cuda:{self.device_id}, got {tensor.device}")
        if tensor.dtype != torch.float32 or not tensor.is_contiguous():
            tensor = tensor.to(dtype=torch.float32).contiguous()
        return tensor

    def _validate_cuda_out_u8(self, out_u8_cuda: Any, required_bytes: int, name: str = "out_u8_cuda") -> Any:
        import torch
        if not isinstance(out_u8_cuda, torch.Tensor):
            raise TypeError(f"{name} must be a torch.Tensor")
        if not out_u8_cuda.is_cuda or int(out_u8_cuda.device.index) != self.device_id:
            raise ValueError(f"{name} must reside on cuda:{self.device_id}, got {out_u8_cuda.device}")
        if not out_u8_cuda.is_contiguous():
            raise ValueError(f"{name} must be contiguous")
        actual_bytes = int(out_u8_cuda.element_size()) * int(out_u8_cuda.numel())
        if actual_bytes < required_bytes:
            raise ValueError(f"{name} size {actual_bytes} B < required {required_bytes} B")
        if required_bytes > 0 and (int(out_u8_cuda.data_ptr()) & 15) != 0:
            raise ValueError(f"{name} data_ptr must be 16-byte aligned")
        return out_u8_cuda

    def close(self) -> None:
        self._metal_envs_view = None
        self._metal_inputs_view = None
        self._metal_frames_view = None
        self._cpu_envs_view = None
        self._cpu_inputs_view = None
        self._cpu_frames_view = None
        if getattr(self, "ctx", None):
            if self.backend == "metal":
                self.gpu.rk_metal_destroy(self.ctx)
            elif self.backend == "cpu":
                self.gpu.rk_cpu_destroy(self.ctx)
            else:
                self.gpu.rk_cuda_destroy(self.ctx)
            self.ctx = None

    def __del__(self) -> None:
        self.close()

    def __enter__(self) -> "ArenaGpuEnv":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def reset_all(
        self,
        *,
        rolling_spawn: bool = False,
        kart_specs: Optional[Sequence[Optional[RlKartSpec]]] = None,
        exceed_configs: Optional[Sequence[Optional[RlExceedConfig]]] = None,
    ) -> np.ndarray:
        """Reset all N environments on host and sync to GPU. Returns initial PublicFrameState array."""
        self._require_open()
        has_overrides = kart_specs is not None or exceed_configs is not None
        seed_n = self.n_envs if has_overrides else (min(self.n_envs, 64) if rolling_spawn else 1)
        if kart_specs is not None and len(kart_specs) < self.n_envs:
            raise ValueError(f"kart_specs length {len(kart_specs)} < n_envs {self.n_envs}")
        if exceed_configs is not None and len(exceed_configs) < self.n_envs:
            raise ValueError(f"exceed_configs length {len(exceed_configs)} < n_envs {self.n_envs}")
        # Always use a 1-slot host pool so arbitrary n_envs (>512) with per-env kart_specs works in O(1) RAM.
        rc = self.native.rl_pool_create(1)
        if rc != 0:
            raise RuntimeError(f"rl_pool_create(1) failed: rc={rc}")
        try:
            rcfg = RlRewardConfig()
            self.native.rl_default_reward_config(ctypes.byref(rcfg))
            rcfg.use_raycasts = 0
            rcfg.frame_dt_ms = self.dt_ms
            rcfg.max_episode_steps = 100000
            rcfg.max_stuck_steps = 100000
            rcfg.max_wrong_steps = 100000
            rcfg.target_laps = 100
            self.native.rl_set_reward_config(ctypes.byref(rcfg))

            obs = np.zeros((316,), dtype=np.float32)
            seed_buf = np.zeros((seed_n, self.env_bytes), dtype=np.uint8)
            cp = max(1, int(self.track_info.course_points))
            has_set_exceed = hasattr(self.native, "rl_env_set_exceed_config")
            for e in range(seed_n):
                ks = kart_specs[e] if kart_specs is not None else None
                rc = self.native.rl_env_set_kart_spec(0, ctypes.byref(ks) if ks is not None else None)
                if rc != 0:
                    raise RuntimeError(f"rl_env_set_kart_spec(env={e}) failed: rc={rc}")
                if exceed_configs is not None and has_set_exceed:
                    ec = exceed_configs[e]
                    rc = self.native.rl_env_set_exceed_config(0, ctypes.byref(ec) if ec is not None else None)
                    if rc != 0:
                        raise RuntimeError(f"rl_env_set_exceed_config(env={e}) failed: rc={rc}")
                elif has_set_exceed:
                    self.native.rl_env_set_exceed_config(0, None)
                if not rolling_spawn or e < 4 or cp < 8:
                    rc = self.native.rl_env_reset(0, 0, 0, 0.0, 0.0, 0.0, obs.ctypes.data)
                else:
                    cidx = ((e - 4) * cp) // max(1, seed_n - 4)
                    rc = self.native.rl_env_reset(0, 1, cidx, 0.0, 0.0, 25.0, obs.ctypes.data)
                if rc != 0:
                    raise RuntimeError(f"rl_env_reset(env={e}) failed: rc={rc}")
                rc = self.native.rl_export_gpu_env(0, seed_buf[e].ctypes.data)
                if rc != 0:
                    raise RuntimeError(f"rl_export_gpu_env(env={e}) failed: rc={rc}")

            self._reset_templates = seed_buf.copy()
            for e in range(self.n_envs):
                self._host_envs[e] = seed_buf[e % seed_n]

            self._upload_host_envs()
        finally:
            self.native.rl_pool_destroy()
        return self.get_public_frames()

    def reset_indices(self, indices: Sequence[int]) -> np.ndarray:
        """Reset a subset of environment indices back to their cached initial templates."""
        self._require_open()
        idx_list = [int(i) for i in indices]
        for i in idx_list:
            if i < 0 or i >= self.n_envs:
                raise IndexError(f"reset_indices index {i} out of range [0, {self.n_envs})")
        if not idx_list:
            return self.get_public_frames()
        if self._reset_templates is None:
            return self.reset_all()
        if self.backend == "metal":
            rc = self.gpu.rk_metal_sync_envs_from_soa(self.ctx, self.n_envs)
            if rc != 0:
                raise RuntimeError(f"rk_metal_sync_envs_from_soa failed: rc={rc}")
            tpl_n = self._reset_templates.shape[0]
            for i in idx_list:
                self._metal_envs_view[i] = self._reset_templates[i % tpl_n]
            rc = self.gpu.rk_metal_sync_envs_to_soa(self.ctx, self.n_envs)
            if rc != 0:
                raise RuntimeError(f"rk_metal_sync_envs_to_soa failed: rc={rc}")
        elif self.backend == "cpu":
            tpl_n = self._reset_templates.shape[0]
            for i in idx_list:
                self._cpu_envs_view[i] = self._reset_templates[i % tpl_n]
        else:
            rc = self.gpu.rk_cuda_download_envs(self.ctx, self._host_envs.ctypes.data, self.n_envs)
            if rc != 0:
                raise RuntimeError(f"rk_cuda_download_envs failed: rc={rc}")
            tpl_n = self._reset_templates.shape[0]
            for i in idx_list:
                self._host_envs[i] = self._reset_templates[i % tpl_n]
            rc = self.gpu.rk_cuda_upload_envs(self.ctx, self._host_envs.ctypes.data, self.n_envs)
            if rc != 0:
                raise RuntimeError(f"rk_cuda_upload_envs failed: rc={rc}")
        return self.get_public_frames()

    def _upload_host_envs(self) -> None:
        self._require_open()
        if self.backend == "metal":
            self._metal_envs_view[:] = self._host_envs
            rc = self.gpu.rk_metal_sync_envs_to_soa(self.ctx, self.n_envs)
            if rc != 0:
                raise RuntimeError(f"rk_metal_sync_envs_to_soa failed: rc={rc}")
        elif self.backend == "cpu":
            self._cpu_envs_view[:] = self._host_envs
        else:
            rc = self.gpu.rk_cuda_upload_envs(self.ctx, self._host_envs.ctypes.data, self.n_envs)
            if rc != 0:
                raise RuntimeError(
                    f"rk_cuda_upload_envs failed: rc={rc}. "
                    f"If running on a newer GPU architecture, update the runtime via "
                    f"`node arena/cli/rekart-arena.mjs gpu-install --force` or use `backend='cpu'`."
                )

    # --------------------- Stepping (7-bit Arena Control Mask) ---------------------

    def step_masks(
        self,
        masks_u32: np.ndarray | Sequence[int],
        *,
        dt_ms: Optional[int] = None,
        step_flags: Optional[int] = None,
    ) -> np.ndarray:
        """Step all N environments by `dt_ms` using 7-bit Arena control masks (`0x7F`).

        Note: On GPU, pressing `LEFT | RIGHT` simultaneously (`0x0C`) resolves to neutral
        steering (`0.0`). Policies should avoid asserting both steering bits simultaneously
        for 100% 0-ULP parity with `rekart_phys.wasm`.
        """
        self._require_open()
        dt = self.dt_ms if dt_ms is None else int(dt_ms)
        fl = self.step_flags if step_flags is None else int(step_flags)
        arr = np.ascontiguousarray(masks_u32, dtype=np.uint32)
        if arr.shape != (self.n_envs,):
            raise ValueError(f"masks_u32 shape {arr.shape} != ({self.n_envs},)")

        if self.backend == "metal":
            self._metal_inputs_view["action"] = -1
            self._metal_inputs_view["key_bits"] = arr & ARENA_CONTROL_MASK
            self._metal_inputs_view["dt_ms"] = dt
            self._metal_inputs_view["flags"] = fl
            rc = self.gpu.rk_metal_step_batch(self.ctx, self.n_envs, 1 if self.use_split else 0, 0)
            if rc != 0:
                raise RuntimeError(f"rk_metal_step_batch failed: rc={rc}")
            rc = self.gpu.rk_metal_pack_arena_public_frames(self.ctx, self.n_envs, dt, None)
            if rc != 0:
                raise RuntimeError(f"rk_metal_pack_arena_public_frames failed: rc={rc}")
            return self._metal_frames_view.copy()

        if self.backend == "cpu":
            self._cpu_inputs_view["action"] = -1
            self._cpu_inputs_view["key_bits"] = arr & ARENA_CONTROL_MASK
            self._cpu_inputs_view["dt_ms"] = dt
            self._cpu_inputs_view["flags"] = fl
            rc = self.gpu.rk_cpu_step_batch(self.ctx, self.n_envs, 1 if self.use_split else 0, 0)
            if rc != 0:
                raise RuntimeError(f"rk_cpu_step_batch failed: rc={rc}")
            rc = self.gpu.rk_cpu_pack_arena_public_frames(self.ctx, self.n_envs, dt, None)
            if rc != 0:
                raise RuntimeError(f"rk_cpu_pack_arena_public_frames failed: rc={rc}")
            return self._cpu_frames_view.copy()

        self._host_inputs["action"] = -1
        self._host_inputs["key_bits"] = arr & ARENA_CONTROL_MASK
        self._host_inputs["dt_ms"] = dt
        self._host_inputs["flags"] = fl
        rc = self.gpu.rk_cuda_upload_inputs(self.ctx, self._host_inputs.ctypes.data, self.n_envs)
        if rc != 0:
            raise RuntimeError(f"rk_cuda_upload_inputs failed: rc={rc}")
        rc = self.gpu.rk_cuda_step_batch_stream(
            self.ctx, self.n_envs, 1 if self.use_split else 0, 0,
            1 if self.use_graph else 0, 0, 0,
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_step_batch_stream failed: rc={rc}")
        rc = self.gpu.rk_cuda_pack_arena_public_frames_host(
            self.ctx, self.n_envs, dt, self._host_frames.ctypes.data
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_pack_arena_public_frames_host failed: rc={rc}")
        return self._host_frames.copy()

    def get_public_frames(self, *, dt_ms: Optional[int] = None) -> np.ndarray:
        """Pack current GPU environment states into `ARENA_PUBLIC_FRAME_DTYPE` (192 B/env)."""
        self._require_open()
        dt = self.dt_ms if dt_ms is None else int(dt_ms)
        if self.backend == "metal":
            rc = self.gpu.rk_metal_pack_arena_public_frames(self.ctx, self.n_envs, dt, None)
            if rc != 0:
                raise RuntimeError(f"rk_metal_pack_arena_public_frames failed: rc={rc}")
            return self._metal_frames_view.copy()
        if self.backend == "cpu":
            rc = self.gpu.rk_cpu_pack_arena_public_frames(self.ctx, self.n_envs, dt, None)
            if rc != 0:
                raise RuntimeError(f"rk_cpu_pack_arena_public_frames failed: rc={rc}")
            return self._cpu_frames_view.copy()
        rc = self.gpu.rk_cuda_pack_arena_public_frames_host(
            self.ctx, self.n_envs, dt, self._host_frames.ctypes.data
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_pack_arena_public_frames_host failed: rc={rc}")
        return self._host_frames.copy()

    def step_masks_torch(
        self,
        masks_u32_cuda: Any,
        *,
        dt_ms: Optional[int] = None,
        step_flags: Optional[int] = None,
    ) -> None:
        """Zero-copy PyTorch CUDA step directly on `torch.cuda.current_stream(device=self.device_id)`.

        Note: Simultaneous `LEFT | RIGHT` (`0x0C`) resolves to neutral steering (`0.0`) on GPU.
        """
        self._require_open()
        if self.backend != "cuda":
            raise RuntimeError("step_masks_torch is only available on the CUDA backend")
        import torch
        if not isinstance(masks_u32_cuda, torch.Tensor):
            raise TypeError("masks_u32_cuda must be a torch.Tensor")
        if not masks_u32_cuda.is_cuda or int(masks_u32_cuda.device.index) != self.device_id:
            raise ValueError(f"masks_u32_cuda must reside on cuda:{self.device_id}, got {masks_u32_cuda.device}")
        dt = self.dt_ms if dt_ms is None else int(dt_ms)
        fl = self.step_flags if step_flags is None else int(step_flags)
        u32_dtype = getattr(torch, "uint32", None)
        valid_dtypes = (torch.int32, u32_dtype) if u32_dtype is not None else (torch.int32,)
        if masks_u32_cuda.dtype not in valid_dtypes:
            masks_u32_cuda = masks_u32_cuda.to(torch.int32)
        if not masks_u32_cuda.is_contiguous():
            masks_u32_cuda = masks_u32_cuda.contiguous()
        if masks_u32_cuda.numel() != self.n_envs:
            raise ValueError(f"masks_u32_cuda numel {masks_u32_cuda.numel()} != {self.n_envs}")
        stream_ptr = int(torch.cuda.current_stream(device=self.device_id).cuda_stream)
        rc = self.gpu.rk_cuda_set_key_bits_from_device_stream(
            self.ctx, int(masks_u32_cuda.data_ptr()), self.n_envs, dt, fl, stream_ptr
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_set_key_bits_from_device_stream failed: rc={rc}")
        rc = self.gpu.rk_cuda_step_batch_stream(
            self.ctx, self.n_envs, 1 if self.use_split else 0, 0,
            1 if self.use_graph else 0, stream_ptr, 0,
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_step_batch_stream failed: rc={rc}")

    def get_public_frames_torch(
        self,
        out_u8_cuda: Optional[Any] = None,
        *,
        dt_ms: Optional[int] = None,
    ) -> Any:
        """Zero-copy CUDA pack into a `(n_envs, 192)` uint8 GPU tensor on current stream."""
        self._require_open()
        if self.backend != "cuda":
            raise RuntimeError("get_public_frames_torch is only available on the CUDA backend")
        import torch
        dt = self.dt_ms if dt_ms is None else int(dt_ms)
        req_bytes = self.n_envs * ARENA_PUBLIC_FRAME_DTYPE.itemsize
        if out_u8_cuda is None:
            out_u8_cuda = torch.empty(
                (self.n_envs, ARENA_PUBLIC_FRAME_DTYPE.itemsize),
                dtype=torch.uint8,
                device=f"cuda:{self.device_id}",
            )
        else:
            out_u8_cuda = self._validate_cuda_out_u8(out_u8_cuda, req_bytes)
        stream_ptr = int(torch.cuda.current_stream(device=self.device_id).cuda_stream)
        rc = self.gpu.rk_cuda_pack_arena_public_frames_stream(
            self.ctx, self.n_envs, dt, int(out_u8_cuda.data_ptr()), stream_ptr
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_pack_arena_public_frames_stream failed: rc={rc}")
        return out_u8_cuda

    # --------------------- 4 GPU Batch Geometry Queries (NumPy) ---------------------

    def query_rays_batch(
        self,
        origins: np.ndarray,
        dirs: np.ndarray,
        *,
        max_dist: float = 60.0,
        flags: int = ARENA_RAY_FLAG_NONE,
    ) -> np.ndarray:
        """GPU batch raycast (`origins: (N,3) f32`, `dirs: (N,3) f32`) -> `ARENA_RAY_HIT_DTYPE (N,)`."""
        self._require_open()
        o = np.ascontiguousarray(origins, dtype=np.float32)
        d = np.ascontiguousarray(dirs, dtype=np.float32)
        if o.ndim != 2 or o.shape[1] != 3 or d.shape != o.shape:
            raise ValueError(f"origins {o.shape} and dirs {d.shape} must both have shape (N, 3)")
        n = int(o.shape[0])
        out = np.empty((n,), dtype=ARENA_RAY_HIT_DTYPE)
        if n == 0:
            return out
        if self.backend == "metal":
            rc = self.gpu.rk_metal_query_rays_batch(
                self.ctx, o.ctypes.data, d.ctypes.data, n, float(max_dist), int(flags), out.ctypes.data
            )
        elif self.backend == "cpu":
            rc = self.gpu.rk_cpu_query_rays_batch(
                self.ctx, o.ctypes.data, d.ctypes.data, n, float(max_dist), int(flags), out.ctypes.data
            )
        else:
            rc = self.gpu.rk_cuda_query_rays_batch_host(
                self.ctx, o.ctypes.data, d.ctypes.data, n, float(max_dist), int(flags), out.ctypes.data
            )
        if rc != 0:
            raise RuntimeError(f"query_rays_batch failed: rc={rc}")
        return out

    def query_heightfield_batch(
        self,
        points: np.ndarray,
        *,
        z_ref_offset: float = 50.0,
        max_drop: float = 200.0,
        flags: int = ARENA_RAY_FLAG_NONE,
        z_min: float = -1e9,
        z_max: float = 1e9,
    ) -> np.ndarray:
        """GPU batch downward heightfield probe (`points: (N,3) f32`) -> `ARENA_HEIGHT_HIT_DTYPE (N,)`."""
        self._require_open()
        p = np.ascontiguousarray(points, dtype=np.float32)
        if p.ndim != 2 or p.shape[1] != 3:
            raise ValueError(f"points {p.shape} must have shape (N, 3)")
        n = int(p.shape[0])
        out = np.empty((n,), dtype=ARENA_HEIGHT_HIT_DTYPE)
        if n == 0:
            return out
        if self.backend == "metal":
            rc = self.gpu.rk_metal_query_heightfield_batch(
                self.ctx, p.ctypes.data, n, float(z_ref_offset), float(max_drop),
                int(flags), float(z_min), float(z_max), out.ctypes.data
            )
        elif self.backend == "cpu":
            rc = self.gpu.rk_cpu_query_heightfield_batch(
                self.ctx, p.ctypes.data, n, float(z_ref_offset), float(max_drop),
                int(flags), float(z_min), float(z_max), out.ctypes.data
            )
        else:
            rc = self.gpu.rk_cuda_query_heightfield_batch_host(
                self.ctx, p.ctypes.data, n, float(z_ref_offset), float(max_drop),
                int(flags), float(z_min), float(z_max), out.ctypes.data
            )
        if rc != 0:
            raise RuntimeError(f"query_heightfield_batch failed: rc={rc}")
        return out

    def query_nearest_point_batch(
        self,
        points: np.ndarray,
        *,
        max_dist: float = 50.0,
    ) -> np.ndarray:
        """GPU batch nearest-point-on-mesh query (`points: (N,3) f32`) -> `ARENA_NEAREST_HIT_DTYPE (N,)`."""
        self._require_open()
        p = np.ascontiguousarray(points, dtype=np.float32)
        if p.ndim != 2 or p.shape[1] != 3:
            raise ValueError(f"points {p.shape} must have shape (N, 3)")
        n = int(p.shape[0])
        out = np.empty((n,), dtype=ARENA_NEAREST_HIT_DTYPE)
        if n == 0:
            return out
        if self.backend == "metal":
            rc = self.gpu.rk_metal_query_nearest_point_batch(
                self.ctx, p.ctypes.data, n, float(max_dist), out.ctypes.data
            )
        elif self.backend == "cpu":
            rc = self.gpu.rk_cpu_query_nearest_point_batch(
                self.ctx, p.ctypes.data, n, float(max_dist), out.ctypes.data
            )
        else:
            rc = self.gpu.rk_cuda_query_nearest_point_batch_host(
                self.ctx, p.ctypes.data, n, float(max_dist), out.ctypes.data
            )
        if rc != 0:
            raise RuntimeError(f"query_nearest_point_batch failed: rc={rc}")
        return out

    def query_course_nearest_batch(self, points: np.ndarray) -> np.ndarray:
        """GPU batch course centerline projection (`points: (N,3) f32`) -> `ARENA_COURSE_HIT_DTYPE (N,)`."""
        self._require_open()
        p = np.ascontiguousarray(points, dtype=np.float32)
        if p.ndim != 2 or p.shape[1] != 3:
            raise ValueError(f"points {p.shape} must have shape (N, 3)")
        n = int(p.shape[0])
        out = np.empty((n,), dtype=ARENA_COURSE_HIT_DTYPE)
        if n == 0:
            return out
        if self.backend == "metal":
            rc = self.gpu.rk_metal_query_course_nearest_batch(self.ctx, p.ctypes.data, n, out.ctypes.data)
        elif self.backend == "cpu":
            rc = self.gpu.rk_cpu_query_course_nearest_batch(self.ctx, p.ctypes.data, n, out.ctypes.data)
        else:
            rc = self.gpu.rk_cuda_query_course_nearest_batch_host(self.ctx, p.ctypes.data, n, out.ctypes.data)
        if rc != 0:
            raise RuntimeError(f"query_course_nearest_batch failed: rc={rc}")
        return out

    # --------------------- 4 GPU Batch Geometry Queries (Zero-Copy CUDA Torch) ---------------------

    def query_rays_batch_torch(
        self,
        origins_cuda: Any,
        dirs_cuda: Any,
        *,
        max_dist: float = 60.0,
        flags: int = ARENA_RAY_FLAG_NONE,
        out_u8_cuda: Optional[Any] = None,
    ) -> Any:
        self._require_open()
        if self.backend != "cuda":
            raise RuntimeError("query_rays_batch_torch requires CUDA backend")
        import torch
        o = self._validate_cuda_f32_nx3(origins_cuda, "origins_cuda")
        d = self._validate_cuda_f32_nx3(dirs_cuda, "dirs_cuda")
        if o.shape != d.shape:
            raise ValueError(f"origins_cuda {tuple(o.shape)} != dirs_cuda {tuple(d.shape)}")
        n = int(o.shape[0])
        req_bytes = n * ARENA_RAY_HIT_DTYPE.itemsize
        if out_u8_cuda is None:
            out_u8_cuda = torch.empty((n, ARENA_RAY_HIT_DTYPE.itemsize), dtype=torch.uint8, device=o.device)
        else:
            out_u8_cuda = self._validate_cuda_out_u8(out_u8_cuda, req_bytes)
        if n == 0:
            return out_u8_cuda
        stream_ptr = int(torch.cuda.current_stream(device=self.device_id).cuda_stream)
        rc = self.gpu.rk_cuda_query_rays_batch_stream(
            self.ctx, int(o.data_ptr()), int(d.data_ptr()), n,
            float(max_dist), int(flags), int(out_u8_cuda.data_ptr()), stream_ptr
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_query_rays_batch_stream failed: rc={rc}")
        return out_u8_cuda

    def query_heightfield_batch_torch(
        self,
        points_cuda: Any,
        *,
        z_ref_offset: float = 50.0,
        max_drop: float = 200.0,
        flags: int = ARENA_RAY_FLAG_NONE,
        z_min: float = -1e9,
        z_max: float = 1e9,
        out_u8_cuda: Optional[Any] = None,
    ) -> Any:
        self._require_open()
        if self.backend != "cuda":
            raise RuntimeError("query_heightfield_batch_torch requires CUDA backend")
        import torch
        p = self._validate_cuda_f32_nx3(points_cuda, "points_cuda")
        n = int(p.shape[0])
        req_bytes = n * ARENA_HEIGHT_HIT_DTYPE.itemsize
        if out_u8_cuda is None:
            out_u8_cuda = torch.empty((n, ARENA_HEIGHT_HIT_DTYPE.itemsize), dtype=torch.uint8, device=p.device)
        else:
            out_u8_cuda = self._validate_cuda_out_u8(out_u8_cuda, req_bytes)
        if n == 0:
            return out_u8_cuda
        stream_ptr = int(torch.cuda.current_stream(device=self.device_id).cuda_stream)
        rc = self.gpu.rk_cuda_query_heightfield_batch_stream(
            self.ctx, int(p.data_ptr()), n, float(z_ref_offset), float(max_drop),
            int(flags), float(z_min), float(z_max), int(out_u8_cuda.data_ptr()), stream_ptr
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_query_heightfield_batch_stream failed: rc={rc}")
        return out_u8_cuda

    def query_nearest_point_batch_torch(
        self,
        points_cuda: Any,
        *,
        max_dist: float = 50.0,
        out_u8_cuda: Optional[Any] = None,
    ) -> Any:
        self._require_open()
        if self.backend != "cuda":
            raise RuntimeError("query_nearest_point_batch_torch requires CUDA backend")
        import torch
        p = self._validate_cuda_f32_nx3(points_cuda, "points_cuda")
        n = int(p.shape[0])
        req_bytes = n * ARENA_NEAREST_HIT_DTYPE.itemsize
        if out_u8_cuda is None:
            out_u8_cuda = torch.empty((n, ARENA_NEAREST_HIT_DTYPE.itemsize), dtype=torch.uint8, device=p.device)
        else:
            out_u8_cuda = self._validate_cuda_out_u8(out_u8_cuda, req_bytes)
        if n == 0:
            return out_u8_cuda
        stream_ptr = int(torch.cuda.current_stream(device=self.device_id).cuda_stream)
        rc = self.gpu.rk_cuda_query_nearest_point_batch_stream(
            self.ctx, int(p.data_ptr()), n, float(max_dist), int(out_u8_cuda.data_ptr()), stream_ptr
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_query_nearest_point_batch_stream failed: rc={rc}")
        return out_u8_cuda

    def query_course_nearest_batch_torch(
        self,
        points_cuda: Any,
        *,
        out_u8_cuda: Optional[Any] = None,
    ) -> Any:
        self._require_open()
        if self.backend != "cuda":
            raise RuntimeError("query_course_nearest_batch_torch requires CUDA backend")
        import torch
        p = self._validate_cuda_f32_nx3(points_cuda, "points_cuda")
        n = int(p.shape[0])
        req_bytes = n * ARENA_COURSE_HIT_DTYPE.itemsize
        if out_u8_cuda is None:
            out_u8_cuda = torch.empty((n, ARENA_COURSE_HIT_DTYPE.itemsize), dtype=torch.uint8, device=p.device)
        else:
            out_u8_cuda = self._validate_cuda_out_u8(out_u8_cuda, req_bytes)
        if n == 0:
            return out_u8_cuda
        stream_ptr = int(torch.cuda.current_stream(device=self.device_id).cuda_stream)
        rc = self.gpu.rk_cuda_query_course_nearest_batch_stream(
            self.ctx, int(p.data_ptr()), n, int(out_u8_cuda.data_ptr()), stream_ptr
        )
        if rc != 0:
            raise RuntimeError(f"rk_cuda_query_course_nearest_batch_stream failed: rc={rc}")
        return out_u8_cuda
