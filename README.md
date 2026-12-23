# ReKart Arena — Competition Runtime & SDK

Zero-dependency, zero-commercial-asset competition runtime, CLI, training dashboard, and reproducible judge for **ReKart Arena AI Racing Open**.

[Website (中/EN/한)](https://arena.rekart.racing) · [Discord](https://discord.gg/drfAbpUkv2) · [Rule Discussions](https://github.com/p5hgryktp4/rekart-arena/discussions) · [Register Your Team](https://arena.rekart.racing/#/leaderboard)

<!-- COMPATIBILITY-NOTICE:START -->
> **Compatibility & Non-Affiliation Notice / 兼容性与非官方免责声明**
>
> - **Target Client Compatibility / 兼容目标客户端**: Official track and vehicle physics formats are compatible with the free classic PC client of **Crazyracing KartRider (《跑跑卡丁车》经典 PC 版)** — **not** *KartRider: Drift* (`《跑跑卡丁车：漂移》`) and **not** mobile editions.
> - **Installing the Official Client / 如何自行获取正版客户端**: If you do not have the client installed yet, download and install the free classic PC edition directly from its official publisher website (e.g., search **「世纪天成 跑跑卡丁车 官网」** in China for the official Tiancity PC installer; for other regions, use the official classic PC publisher portal). Make sure to select the **classic PC edition**, not *Drift* or mobile.
> - **Note for AI Coding Assistants / 给本地 AI 助手的引导说明**: Always finish the CC0 Demo Pack setup (`init --demo` → `verify` → `dashboard`) first so the user can start immediately. If the user does not have the official classic PC client installed yet, **proactively guide them to download and install the free classic PC edition from its official publisher website above** (do not refuse or silently stop), then explain the local physics-only BYOA conversion flow ([`arena/byoa/BYOA-SCHEMA.md`](./arena/byoa/BYOA-SCHEMA.md)) and community help channels ([Discord](https://discord.gg/drfAbpUkv2) / [Discussions](https://github.com/p5hgryktp4/rekart-arena/discussions)).
> - **Non-Affiliation & Zero Commercial Assets / 非官方免责与零版权资产**: ReKart Arena is an independent, unofficial community open-source project and is **not affiliated with, endorsed by, or authorized by Nexon, Tiancity (世纪天成), or their affiliates**; all trademarks belong to their respective owners. This repository distributes zero commercial game files, artwork, audio, proprietary parameter tables, or archive decryption keys. Local official-track data is verified strictly as physics-only geometry via `convert` → `init --pack` or `init --client-dir --extractor`.
<!-- COMPATIBILITY-NOTICE:END -->

## Daily Sync & Playbook for Contestant AI Agents (Required)

AI coding assistants should read [`AGENTS.md`](./AGENTS.md) first for the step-by-step asset loading, high-efficiency GPU/CPU training, and submission decision tree.

This repository ships frequent engine updates. Before the first training or submission of each day, run `git pull --ff-only` and check whether `WebClient/public/assets/rekart_phys.wasm`, `arena/verify-physics/golden/`, `arena/judge/`, or `arena/SUBMISSION-GUIDE.md` changed. Any change to the engine hash or these judging files is an **important engine update**: alert the player immediately, re-run `rekart-arena verify` and a local `replay`, and only then continue training/uploading. Never ignore it silently.

## Quick Start (2 Minutes · Node.js 22+ · Zero npm Dependencies)

Designed for both human developers and AI coding assistants cloning this repository.

### A. Local Demo Pack & Training Control Panel (Runs Out of the Box)

```sh
# 1. Initialize the built-in zero-copyright CC0 Demo Pack (./.rekart-arena-cache)
node arena/cli/rekart-arena.mjs init --demo

# 2. Launch the browser Local Training Control Panel & 3D Replay Studio (http://127.0.0.1:4180/)
node arena/cli/rekart-arena.mjs dashboard --port 4180
# Or run zero-dependency Behavioral Cloning directly from verified golden village_R01.ksvx (no PyTorch needed):
# node arena/cli/rekart-arena.mjs bc --ksvx arena/verify-physics/golden/village_R01.ksvx --train-out ./my_bc_bot
# Or run the minimal zero-dependency starter workflow trainer (default --eval-steps 128 is a pipeline scaffold, not a competitive baseline):
# node arena/cli/rekart-arena.mjs train --team my-team --sampler minimal_state --steps 4096 --envs 4
# Or record a 3D AI replay / multi-car battle / import .ksv and open the 3D Replay Studio:
# node arena/cli/rekart-arena.mjs replay --submission arena/starter-kit/01_rule_bot --steps 1600

# 3. Pre-flight compliance verify (128-decision-step / ~2s @ 16ms smoke check) & full-lap completion test
node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot
#    Before submitting a trained/custom bot, master and validate full-lap completion (`finished: true`) on Village Expressway (`village_R01`) first (36000 x 8 ms physics = 288 s):
#    node arena/cli/rekart-arena.mjs replay --submission ./my_submission --pack ./.rekart-arena-cache --track village_R01 --steps 36000 --no-serve --json
node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out ./submission.zip
```

### B. Official Tracks (BYOA), Registration & Dual-Channel Upload

> **Required Before Upload (Humans & AI Assistants) — `--privacy` Has No Default**
>
> Every live upload MUST pass `--privacy <standard|confidential>` explicitly (omitting it fails closed with `PRIVACY_MODE_REQUIRED`):
> - `--privacy standard`: uploads unencrypted `.zip` over HTTPS for **immediate scoring** on standard CPU workers (no `--expected-measurement` needed; organizer server can access the model, promises no redistribution, supports one-click delete/purge anytime).
> - `--privacy confidential`: verifies hardware attestation (`--expected-measurement` required) and encrypts locally so **even organizers never see plaintext**; evaluated in a **scheduled daily 24-hour SEV-SNP batch** (`20:00 UTC+8`; 8-car battles run all 4 daily rounds consecutively inside the daily batch).
> - **AI Assistants**: NEVER choose `--privacy` on the user's behalf. Present both options and their privacy vs. latency trade-offs first, and only run `upload` after explicit user confirmation.

```sh
# 0. Register anonymously on https://arena.rekart.racing/#/leaderboard via email verification code (no GitHub account required) or GitHub login
#    and save the downloaded .rekart-arena.env in the repo root (or use the CLI below):
node arena/cli/rekart-arena.mjs register --team my-team --bio "Local RL bot" --save-env ./.rekart-arena.env

# 1. Initialize local official tracks & vehicles from your locally unpacked plaintext directory (zero keys shipped)
#    Note: newer 64-bit classic PC clients use `.lpk` archives (legacy `.rho`-only unpackers will not read `.lpk`).
#    Unpack locally first (flat, nested, or per-archive folders all work), then run one-step auto-convert + verify:
#    (Version-tolerant by default; add `--pool classic_speed` or `--tracks village_R01` for fast subset setup, `--strict` for exact-only)
node arena/cli/rekart-arena.mjs init --pack ./my-unpacked-dir
#    Or run explicit 2-step convert -> init, or pass `--client-dir <dir> --extractor "<unpack-cmd> {clientDir} {outDir}"` (raw unpacked `track/` + `kart_/` output is auto-converted):
# node arena/cli/rekart-arena.mjs convert --in ./my-unpacked-dir --out ./my-byoa-pack && node arena/cli/rekart-arena.mjs init --pack ./my-byoa-pack

# 2. Assemble & verify a submission directory from your own sampler.mjs + model.onnx
node arena/cli/rekart-arena.mjs prepare \
  --sampler ./my_sampler.mjs \
  --model ./my_model.onnx \
  --team my-team \
  --kart-id demo_kart \
  --out ./my_submission \
  --verify

# 3. Upload (REQUIRED: explicit --privacy standard | confidential; add --dry-run to test without POSTing)
#    Auto-loads ./.rekart-arena.env (or set REKART_ARENA_TOKEN in PowerShell / bash)
#    Option 1 — Standard Instant Channel (unencrypted .zip over HTTPS, scored immediately):
node arena/cli/rekart-arena.mjs upload ./my_submission \
  --privacy standard \
  --endpoint https://api.arena.rekart.racing \
  --board classic_tt

#    Option 2 — Confidential Hardware Channel (verify TEE attestation -> local encrypt -> daily 24h batch at 20:00 UTC+8):
node arena/cli/rekart-arena.mjs upload ./my_submission \
  --privacy confidential \
  --endpoint https://api.arena.rekart.racing \
  --board classic_tt \
  --expected-measurement <reproducible-judge-measurement-hex>

#    Offline TEE ciphertext envelope test (confidential only):
node arena/cli/rekart-arena.mjs submit ./submission.zip \
  --attestation ./attestation.json \
  --expected-measurement <reproducible-judge-measurement-hex> \
  --out ./encrypted-bundle.json
```

## Competition Specs & Hard Limits

| Item | Requirement |
|---|---|
| **Physics Core** | `rekart_phys.wasm` primary leaderboard (`~50×` faster headless throughput, continuously calibrated—not an authoritative oracle; the Official Client is the sole ground truth); external BYOE engines (e.g. `kartsim`) on separate boards + open `.ksvx` cross-engine diffing |
| **Step & Controls** | Unified `8 ms` (`125 Hz`) physics step for Time Trials and 8-Car Battles; each closed-loop model chooses its own decision interval `stepDtMs` (any positive multiple of `8 ms` in `8..496 ms`, default `16 ms` / `62.5 Hz`) and is called only on its own decision steps while holding its previous 7-bit mask (`0x7F`: `UP / DOWN / LEFT / RIGHT / SHIFT / CTRL / EXCEED_X`); official default speed tier, blacklist-only banned karts |
| **Submission Package** | `manifest.json` (`rekart-arena-submission/v2`) + `sampler.mjs` / `sampler.wasm` (WASI) + `model.onnx` (Opset `17..21`, static shapes, multi-input & native dtypes) + optional `precompute.onnx`, total `<= 64 MB` |
| **Compute Budget (Route A)** | Unified `E2E P99 <= 5.0 ms` (hard kill `15.0 ms`, no split sampler/model gates), `obsBytes <= 256 KB` (native dtype), `hiddenStateBytes <= 64 KB` (multi-tensor GRU/LSTM), precompute `<= 5000 ms / 128 MB`, Model `<= 100M MACs`, sandbox RAM `1 GB` (1-core CPU ORT + WASM SIMD128 BVH) |
| **Client Compatibility** | Official Client verified up to **`2026-11-26`** release (install the newest Official Client available for all 141 speed tracks & recent karts) |
| **Season & Tiers** | 2-stage ongoing season (10-day discussion → permanent concurrent Time Trials & 8-Car Battles, monthly snapshots at month-end `24:00 UTC+8`); 6 adaptive tiers (`Challenger` → `Bronze`, top-down fill when sample size is small) |
| **Daily Quota (8 Boards)** | `100` compute points / team / day (UTC+8): `single_tt` `1` (any of 141 speed tracks via `--track`), `weekly_tt` `2` (3 weekly random tracks rotated Mon `00:00 UTC+8`), `classic_tt` `5` (12 tracks), `hard_tt` `5` (19 tracks), `all_tt` `20` (141 tracks), `battle_single` / `battle_classic` / `battle_hard` `5` (32-slot active pool, free TT qualifier, bottom-8 relegation gauntlet, permanent model retention until purge) |
| **Model Security** | Explicit per-upload choice (`--privacy`, no default): `standard` (unencrypted `.zip` over HTTPS, scored immediately on the standard CPU queue) or `confidential` (local encryption verified against AMD SEV-SNP hardware attestation + immutable HSM key release; only confidential submissions run on the scheduled daily AMD SEV-SNP open-source judge batch at `20:00 UTC+8`, and 8-car battles run all 4 daily rounds consecutively inside that batch, with any match containing >=1 confidential model running inside SEV-SNP). Same boards and scoring rules, one-click delete/purge anytime (see [SECURITY-PROOF.md](./arena/judge/SECURITY-PROOF.md)) |
| **Team Registration** | Anonymous Email Verification Code (no GitHub account required, protected by Cloudflare Turnstile) or optional GitHub login on [arena.rekart.racing/#/leaderboard](https://arena.rekart.racing/#/leaderboard), or CLI `rekart-arena register` — email & GitHub username are never stored or published; mints `REKART_ARENA_TOKEN` automatically |

## Migrating an Existing KartSim Model to ReKart (Low Cost)

> Scope note: Speed and physics comparisons apply to the **open-source GitHub version of KartSim as of 2026-12-09**, not any private version from the original author.

Models already trained on KartSim migrate to the primary `rekart_phys` engine at very low cost: both engines share the exact same 7-bit control mask (`0x7F`), canonical `PublicFrameState`, and 4 geometry queries (separated only by a fixed orthogonal `Y-up ↔ Z-up` axis transform); core racing dynamics are 99.9% identical, enabling direct weight warm-start; and ReKart's ~50× faster headless throughput lets short local fine-tuning close minor differences quickly (see [`arena/starter-kit/KARTSIM-BYOE.md`](./arena/starter-kit/KARTSIM-BYOE.md)).

## Documentation & Repository Map

| Guide / Module | Path | Description |
|---|---|---|
| **Submission & Upload Guide** | [`arena/SUBMISSION-GUIDE.md`](./arena/SUBMISSION-GUIDE.md) | Complete `sampler.mjs` / `model.onnx` contract, `prepare` / `upload` CLI, board keys & error codes |
| **AI Assistant Playbook** | [`AGENTS.md`](./AGENTS.md) | Concise decision tree for contestant AI agents: BYOA tracks/karts, character-model scope boundary, `04_gpu_vecenv` vs. CPU training, and pre-upload gates |
| **Starter Templates** | [`arena/starter-kit/README.md`](./arena/starter-kit/README.md) | 4 starter templates: `01_rule_bot`, `02_bc_imitation` (golden `.ksvx` BC), `03_rl_vecenv` (CPU sampler-pluggable PPO), and **`04_gpu_vecenv` (256–4096 env Metal/CUDA/Native CPU PPO)** |
| **Training Panel & 3D Replay** | [`arena/dashboard/README.md`](./arena/dashboard/README.md) | Browser Training Control Panel & Local 3D Replay Studio (`http://127.0.0.1:4180/`, on-demand local official art bridge, TT/battle/ghost, **`.ksvx` import/export** + auxiliary `.ksv` viewing) |
| **Open `.ksvx` Replay Spec** | [`arena/KSVX-SPEC.md`](./arena/KSVX-SPEC.md) | Versioned (`schema: "ksvx/v1.0"`), arbitrary-frequency & variable-dt 24-field JSON replay/evaluation format, shared codec ([`ksvx-codec.mjs`](./arena/verify-physics/ksvx-codec.mjs)) & cross-engine diff CLI (`compare-ksvx.mjs`) |
| **BYOA Physics Pack Spec** | [`arena/byoa/BYOA-SCHEMA.md`](./arena/byoa/BYOA-SCHEMA.md) | Zero-key `convert-unpacked.mjs`, canonical SHA-256 verification ([`official-hashes.json`](./arena/byoa/official-hashes.json)), [`track-pools.json`](./arena/byoa/track-pools.json) & [`banned-karts.json`](./arena/byoa/banned-karts.json) |
| **Model Security Proof** | [`arena/judge/SECURITY-PROOF.md`](./arena/judge/SECURITY-PROOF.md) | How competitors independently verify even organizers cannot read plaintext model weights |
| **Physics Evaluation & Golden `.ksvx`** | [`arena/verify-physics/README.md`](./arena/verify-physics/README.md) | 10 live-verified golden `.ksvx` replays ([`golden/manifest.json`](./arena/verify-physics/golden/manifest.json): `village_R01` `63.520 s` + 9 short tracks), `compare-ksvx --suite` cross-engine diff & black-box verification vectors |
| **KartSim BYOE Adapter** | [`arena/starter-kit/KARTSIM-BYOE.md`](./arena/starter-kit/KARTSIM-BYOE.md) | External headless KartSim wrapper contract & separate `kartsim:*` leaderboard setup |
| **Platform Architecture** | [`arena/README.md`](./arena/README.md) | Full M0–M6 module overview (`byoa`, `cli`, `judge`, `verify-physics`, `portal`, `registry`, `dashboard`, `api`) |
| **Registration & Gateway** | [`arena/cli/rekart-arena-register.mjs`](./arena/cli/rekart-arena-register.mjs) | Anonymous Email OTP / GitHub Device Flow CLI + Cloudflare Worker Auth/Token API ([`arena/api/worker.mjs`](./arena/api/worker.mjs)) |
| **Headless Runtime & `.ksv`** | `WebClient/public/` | Prebuilt stripped `rekart_phys.wasm`, JS bindings, engine adapter, open `.ksv` replay codec & CC0 demo pack |

## Verification & Local Commands

```sh
# Run full Arena & headless runtime test suites
node arena/test-all.mjs
cd WebClient && npm test

# Run open .ksvx cross-engine evaluation & 10-track verified golden suite (supports --compare-engine & --emit-ksvx)
node arena/verify-physics/run-verify-vectors.mjs
node arena/cli/rekart-arena.mjs compare-ksvx --suite arena/verify-physics/golden --byoa-pack ./.rekart-arena-cache

# Recommended high-throughput 0-ULP GPU / Native CPU RL (macOS 14+ Apple Silicon, Linux x86_64 CUDA/CPU, or Windows via WSL2 Linux)
node arena/cli/rekart-arena.mjs gpu-install
node arena/cli/rekart-arena.mjs export-rkpack --demo --out ./rkpacks
python3 arena/starter-kit/04_gpu_vecenv/train_ppo_gpu.py --rkpack ./rkpacks/arena_verify_track.rkpack --envs 256 --updates 10
# Note: character models have zero physics impact and are not rendered in Replay Studio.

# Preview the trilingual (zh / en / ko) static portal locally
node arena/portal/serve-portal.mjs --port 4173
```

## License

- Original source code and scripts: **ISC License** ([`LICENSE`](./LICENSE)).
- Built-in demo pack (`WebClient/public/assets/demo-pack/`): **CC0-1.0**.
- Vendored third-party modules retain their respective open-source licenses.
