# ReKart Arena — Contestant AI Assistant Playbook

Follow this playbook step by step when helping a competitor set up assets, train models, inspect 3D replays, and submit to **ReKart Arena**.

## 1. Hard Rules & Safety Boundaries

1. **Daily Engine Sync**: Before the first training or submission of the day, run `git pull --ff-only` and check if `WebClient/public/assets/rekart_phys.wasm`, `arena/verify-physics/golden/`, `arena/judge/`, or `arena/SUBMISSION-GUIDE.md` changed. If any changed, alert the user and re-run `rekart-arena verify` + a local `replay` before continuing.
2. **Zero Keys / Zero Commercial Assets**: ReKart Arena ships zero archive decryption keys and refuses directories containing encrypted `.lpk` or `.rho*` files. Never attempt to decrypt archives inside this repo; guide the user to unpack their legally owned **classic PC** client (see the Compatibility Notice in [`README.md`](./README.md) — classic PC edition only, not *Drift* or mobile) locally with a third-party unpacker into a plaintext folder.
3. **Never Pick `--privacy` Automatically**: `rekart-arena upload` requires an explicit `--privacy standard` or `--privacy confidential`. Always explain the trade-off (instant standard CPU scoring vs. daily 20:00 UTC+8 AMD SEV-SNP encrypted batch) and wait for explicit user confirmation before uploading.
4. **Dashboard Is Monitor-Only**: `rekart-arena dashboard` (`http://127.0.0.1:4180/`) only monitors runs and plays 3D replays. Always start/stop training from the CLI, never via Dashboard UI buttons.

## 2. Asset Loading Decision Tree (Track / Kart / Character)

### A. Track Models (Physics + 3D Visuals)
- **Quick Start (No Client Required)**:
  ```sh
  node arena/cli/rekart-arena.mjs init --demo
  ```
- **Official Tracks (BYOA)**:
  - Unpack the user's legally owned classic PC client locally into a plaintext directory. Flat (`track/`, `kart_/`), nested wrapper (`extracted/track/`), and per-archive split (`packA/track/`, `packB/theme/`, `packC/kart_/`) layouts are all accepted by both `init` and the Dashboard Art Bridge (`--art-dir`).
  - Note: newer 64-bit classic PC clients use `.lpk` archives (legacy `.rho`-only unpackers will not read `.lpk`).
  - Convert & verify in one step (use `--pool classic_speed` or `--tracks village_R01` for fast subset setup):
    ```sh
    node arena/cli/rekart-arena.mjs init --pack <unpacked-dir> --pool classic_speed --save-config
    ```

### B. Kart / Vehicle Models (Physics + 3D Visuals)
- **Physics**: Converted into `./.rekart-arena-cache/karts/<kartId>.json`. Check `arena/byoa/banned-karts.json` (blacklist-only) and pass a real official `--kart-id <id>` (not `demo_kart`) when training or exporting for official leaderboards.
- **3D Visuals**: Served on-demand in Replay Studio when `--art-dir <unpacked-dir>` (or `.rekart-arena.local.json`) is configured, reading `kart_/<id>/model.1s` and `0/1/2/shadow.png`.

### C. Character Models (Explicit Scope Boundary)
- **Not supported and not needed**: Character models and character stats have **zero effect** on Arena physics (stripped by `canonical-hash.mjs`) and are **not rendered** in the Local Replay Studio (no character endpoints or `character/` asset loader exist).
- Do **not** spend time trying to parse, convert, or load `character/` or `character_/` folders.

## 3. Choosing the Right Training Path

| Goal | Recommended Tool | Notes |
|---|---|---|
| **Competitive High-Throughput RL (Recommended)** | **`04_gpu_vecenv/train_ppo_gpu.py`** | 256–4096 parallel envs at 0-ULP parity (Apple Metal, NVIDIA CUDA, or multithreaded Native CPU). Auto-logs to Dashboard (`./.rekart-arena-runs/`). |
| **Zero-PyTorch Warm Start / Imitation** | `rekart-arena bc --ksvx arena/verify-physics/golden/village_R01.ksvx` | Pure Node.js behavioral cloning from verified golden `.ksvx` replays; produces a valid ONNX bot in seconds. |
| **Custom Sampler RL (CPU / Any OS)** | `03_rl_vecenv/train_ppo.py` | Pluggable `--sampler <lidar_1d\|minimal_state\|grid_2d\|waypoints_ego\|path.mjs>`, ~4–16 envs over Node WASM. |
| **Pipeline Smoke Test Only (NOT for Competitive RL)** | `rekart-arena train` | Minimal zero-dependency evolutionary scaffold to verify Dashboard & submission plumbing—do **not** use for serious RL training. |

### High-Efficiency GPU / Native CPU Workflow (`04_gpu_vecenv`)
- **Platform Support**: Prebuilt binaries support **macOS 14+ Apple Silicon** (`metal` + native CPU) and **Linux x86_64** (`cuda` 13.0 / Driver R580+ / glibc 2.35+ + native CPU).
- **Windows Users**: Unpack the classic PC client on Windows if needed, then run `04_gpu_vecenv` inside **WSL2 Linux** (or use `02_bc_imitation` / `03_rl_vecenv` on native Windows).
- **End-to-End Commands**:
  ```sh
  # 1. Download & verify 0-ULP GPU + Native CPU accelerator binaries
  node arena/cli/rekart-arena.mjs gpu-install

  # 2. Export a .rkpack for your target track and kart (or --demo for CC0 Demo)
  node arena/cli/rekart-arena.mjs export-rkpack \
    --pack ./.rekart-arena-cache --track village_R01 --kart-id <kartId> --out ./rkpacks

  # 3. Train with GPU/Metal/CUDA (or add --backend cpu --threads 8 on CPU-only Linux/macOS)
  python3 arena/starter-kit/04_gpu_vecenv/train_ppo_gpu.py \
    --rkpack ./rkpacks/village_R01.rkpack \
    --envs 256 --updates 50 --save-ckpt ./gpu_ppo.pt
  ```
  - Pass `--kart-json ./.rekart-arena-cache/karts/<kartId>.json` if overriding the kart inside an existing `.rkpack` (automatically loads both `KartSpec` and `ExceedConfig`).
  - Pass `--device auto|cuda|mps|cpu` to control the PyTorch policy device (`auto` picks `cuda` > `mps` > `cpu`).

## 4. Export, Verify & Full-Lap Gate (Required Before Upload)

1. **Export ONNX Submission** (`export_onnx.py` auto-reads `obs_dim`, `sampler`, and `kart_id` from the checkpoint; pass `--kart-id` / `--sampler` only to override):
   ```sh
   python3 arena/starter-kit/03_rl_vecenv/export_onnx.py \
     --ckpt ./gpu_ppo.pt --out ./my_submission --team <team-name>
   ```
   - Never submit `.pt`/`.pth`/`.pkl` files. Confirm `manifest.json` has the real `kartId` you trained with (not `demo_kart`).
2. **Pre-Flight Compliance Check** (~2 s smoke check for ONNX ops, MACs <= 100M, E2E P99 <= 5 ms, determinism):
   ```sh
   node arena/cli/rekart-arena.mjs verify ./my_submission
   ```
3. **Full-Lap Completion Gate** (confirm `finished: true` and competitive `finishTimeMs` before spending daily upload quota):
   ```sh
   node arena/cli/rekart-arena.mjs replay \
     --submission ./my_submission --pack ./.rekart-arena-cache \
     --track village_R01 --steps 36000 --no-serve --json
   ```

## 5. Track & Engine Wiring Contract (Mandatory for Custom Harnesses)

1. **Always use the canonical track loader and engine session factory**:
   - Preferred one-call factory: `createArenaTrackSession` (alias of `createLiveArenaTestEngine`) from `arena/cli/rekart-arena-verify.mjs`.
   - Or pair `loadByoaTrackRuntime({ packDir, trackId })` from `arena/byoa/track-runtime.mjs` with `createArenaEngine(...)` from `WebClient/public/engine/arena-engine-adapter.js`, forwarding **every** runtime field (`id`, `ktkzBytes`, `sidecarBytes`, `railBlobBytes`, `obsData`, `transform`, `movableTrackMeshes`, `courseGraph`, `worldCourseGraph`, `warpConfig`, `startPose`, `lapCount`).
   - Pass `strictWiring: true` during development and check `engine.getTrackWiringDiagnostics()` (`ok === true`, `issues.length === 0`).
2. **Never instantiate `rekart_physBackend` directly for racing or RL training**:
   - Portal teleportation (`warpnext`), portal mode selection (`fairy` instant warp vs. `deferred` 3-second hold), fall-respawn, and dynamic obstacle clocks run in `createKartHostStepController` inside `createArenaEngine`.
3. **Keep `warp-config.json` intact on all portal tracks (e.g., `abyss_R01`, `fairy_R01`, `ice_R01`)**:
   - Both `rekart-arena convert` and `rekart-arena init --pack` extract/merge explicit per-track `<warp ...>` configs from `track.bml` / `track.xml` into `<packDir>/warp-config.json` (`inType: "fairy"` for instant portals and `inType: ""` for 3-second cutaway portals).
   - If you see `[WARPNEXT_MISSING_WARP_CONFIG]`, re-run `rekart-arena init --pack <unpacked-dir> --replace` (ensuring per-track `track.bml` / `track.xml` files exist alongside `track.1s`) to regenerate `warp-config.json`.
4. **Derive out-of-bounds Z thresholds from track geometry & preserve official reset options**:
   - Derive Z fall thresholds from `staticGeometry.bounds.min[2]` / `routeSections` (never hardcode `z < -5.0`), and use `resolveArenaCarResetOptions({ engineId, startPose, fromByoaPack, standingStart: true })` so standing-start GO release and lap counting match the official judge.
