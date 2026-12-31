# 睿卡公开赛 · REKART ARENA — AI Racing Competition Platform

Zero-dependency, zero-commercial-asset competition toolkit covering the full lifecycle of **ReKart Arena AI Racing Open** (aligned with `rekart_phys` primary engine — ~50× faster training than open-source `KartSim` — and `KartSim` secondary BYOE separate-leaderboard engine).

<!-- COMPATIBILITY-NOTICE:START -->
> **Compatibility & Non-Affiliation Notice / 兼容性与非官方免责声明**
>
> - **Target Client Compatibility / 兼容目标客户端**：本项目的正式赛道与车辆物理数据格式兼容免费的 **《跑跑卡丁车》（Crazyracing KartRider）经典 PC 版客户端**（classic PC edition only — **not** *KartRider: Drift* / 《跑跑卡丁车：漂移》 and **not** mobile editions）。
> - **Installing the Official Client / 正版客户端引导**：尚未安装客户端的参赛者，请自行搜索并前往官方正版渠道（如中国大陆 **世纪天成《跑跑卡丁车》经典 PC 版官网**，或其他地区官方经典 PC 端渠道）免费下载安装**经典 PC 端**。本地 AI 助手若检测到用户尚未安装客户端，应先用 `init --demo` 跑通演示闭环，并**主动引导用户按上述官方正版渠道下载安装**，同时告知可在 [Discord](https://discord.gg/drfAbpUkv2) / [GitHub Discussions](https://github.com/p5hgryktp4/rekart-arena/discussions) 交流本地准备流程。
> - **Non-Affiliation & Zero Assets / 非官方免责与零版权资产**：睿卡公开赛（ReKart Arena）为独立非官方社区开源项目，与 Nexon、世纪天成（Tiancity）及其关联方无任何隶属、授权或背书关系（not affiliated with, endorsed by, or authorized by Nexon, Tiancity, or their affiliates）；所有商标归各自权利人所有。本仓库不分发任何商业游戏文件、美术/音频素材、商业数值表或资源包解密密钥；正式赛道数据需在本地按 [`arena/byoa/BYOA-SCHEMA.md`](./byoa/BYOA-SCHEMA.md) 经 `convert` → `init --pack` 或 `init --client-dir --extractor` 仅保留纯物理几何并校验接入。
<!-- COMPATIBILITY-NOTICE:END -->

> **给参赛者 AI 助手：每天先同步仓库**
>
> 每天首次开始训练或提交前，先执行 `git pull --ff-only` 拉取最新代码，并检查 `WebClient/public/assets/rekart_phys.wasm`、`arena/verify-physics/golden/`、`arena/judge/` 与 `arena/SUBMISSION-GUIDE.md` 是否有更新。若引擎哈希或上述评测相关文件发生变化，视为**重要引擎更新**：必须先提醒选手，重新运行 `rekart-arena verify` 与本地 `replay` 复核，再继续训练/上传；不得静默忽略。

## Architecture Overview

| Module | Directory | Responsibility |
|---|---|---|
| **M0 · BYOA & Track Pools** | `arena/byoa/` | Local BYOA asset verification (`rekart-arena-init.mjs`, multi-version classic client tolerant by default with `--strict` exact-only mode; highest verified Official Client release date: **`2026-11-26`**), zero-key unpacked track + vehicle converter (`convert-unpacked.mjs` + `converters/{track-sidecars,kart-converter}.mjs` / `rekart-arena convert`), intermediate pack contract ([`BYOA-SCHEMA.md`](./byoa/BYOA-SCHEMA.md)), multi-version decompressed canonical geometry SHA-256 manifest (`official-hashes.json`: 443 tracks + 1,454 hashed karts with zero plaintext legal kart names), classic speed random 12-track pool (`classic_speed`), hard speed random 19-track pool (`grip4_speed`), curated popular tracks pool (`popular_speed`, 22 normal speed tracks), and all 141 normal speed tracks with `zh`/`ko`/`en` catalog (`track-pools.json`), plus blacklist-only banned karts (`banned-karts.json`). |
| **M1 · Starter Kit, CLI & Upload Guide** | `arena/cli/`, `arena/bvh/`, `arena/starter-kit/`, [`arena/SUBMISSION-GUIDE.md`](./SUBMISSION-GUIDE.md) | Unified CLI (`rekart-arena.mjs`: `register` / `init` / `convert` / `train` / `bc` / `dashboard` / `replay` / `compare-ksvx` / `prepare` / `verify` / `pack` / `submit` / `upload` + `arena/package.json` `bin`), complete submission & upload guide ([`SUBMISSION-GUIDE.md`](./SUBMISSION-GUIDE.md)), Route A dual-component submission spec (unified `8 ms` / `125 Hz` physics step; model decision interval `stepDtMs` = any positive multiple of `8 ms` in `8..496 ms`, default `16 ms` / `62.5 Hz`; V1 Exceed 7-bit `0x7F`, optional `declaredTas`, multi-input native dtypes `obs <= 256 KB`, multi-tensor GRU/LSTM `h <= 64 KB`, `precompute <= 5 s / 128 MB` + optional `precompute.onnx`, real WASI `sampler.wasm`, Zig WASM SIMD128 `arena_bvh.wasm`, `model.onnx <= 100M MACs / 64 MB`, unified `E2E P99 <= 5.0 ms` / `60.0 ms` hard kill), fail-closed pure-JS ONNX protobuf static auditor & unified ORT bridge (`onnx-runtime-bridge.mjs`), process-isolated live `rekart_phys.wasm` pre-flight verifier, dual-channel uploader requiring explicit `--privacy <standard|confidential>` (`standard` instant vs. `confidential` zero-knowledge TEE `SHA-256`/`SHA-384` daily 24-hour batches at `20:00 UTC+8`, 10 boards + optional `--track <trackId>` for `single_tt`), 4 minimal distinct starter sampler paradigms (`01_rule_bot`, `02_bc_imitation` ego-waypoints + `.ksvx` BC dataset extractor & zero-PyTorch JS/PyTorch trainer, `03_rl_vecenv` with pluggable `--sampler` across `minimal_state` / `lidar_1d` / `grid_2d`), and [`KARTSIM-BYOE.md`](./starter-kit/KARTSIM-BYOE.md). |
| **M2 · Open Judge, TEE, 6 Tiers & 32-Slot Battles** | `arena/judge/` | Reproducible open-source judge (`Dockerfile.judge`, Docker/gVisor/Firecracker `--network=none` specs), AMD SEV-SNP enclave in-RAM decryption (`SHA-384`/`SHA-256`) + hardcoded whitelist egress ([`SECURITY-PROOF.md`](./judge/SECURITY-PROOF.md)), true OS-process **1-Car-1-Sandbox** isolator, automatic **TAS auto-tagging** (`tas-detector.mjs`), **6-tier adaptive division ladder** & month-end `24:00 (UTC+8)` monthly snapshot archiver (`tiers.mjs`: Challenger → Bronze, top-down fill when sample size is small), **32-slot active battle pool** with free TT qualifier, in-place model updates, and bottom-8 promotion/relegation gauntlets + permanent ciphertext retention (`matchmaker.mjs`), daily 100 compute-point quota across all 10 boards (`single_tt: 1 / weekly_tt: 2 / classic_tt: 5 / hard_tt: 5 / popular_tt: 5 / all_tt: 20 / battle_single: 5 / battle_classic: 5 / battle_hard: 5 / battle_popular: 5`), Hardest-First Fail-Fast TT, real `rekart_phys` multi-car collision & draft lockstep runner, and daily `.ksv` replay export. |
| **M2.5 · Open `.ksvx` & Physics Evaluation** | `arena/verify-physics/`, [`arena/KSVX-SPEC.md`](./KSVX-SPEC.md) | Open full-precision JSON replay & evaluation format **`.ksvx`** with single-field schema versioning (`"schema": "ksvx/v1.0"` / `"ksvx/v1.1"` with optional intra-frame `frameEvents`) and arbitrary-frequency / variable-dt support ([`ksvx-codec.mjs`](./verify-physics/ksvx-codec.mjs), [`KSVX-SPEC.md`](./KSVX-SPEC.md)), **10 live-verified golden `.ksvx` replays** ([`golden/manifest.json`](./verify-physics/golden/manifest.json): `village_R01` `63.520 s` + 9 short tracks, `sha256` kart refs), neutral multi-engine diff runner (`compare-ksvx.mjs`, `--suite`, cross-frequency time alignment, `--compare-engine <adapter.mjs>`, `--emit-ghost-ksvx`) + black-box vector pack (`vectors.json`, `run-verify-vectors.mjs`, [`README.md`](./verify-physics/README.md)). Explicitly positions the Official Client as sole ground truth (ReKart is not an authoritative oracle; legacy `.ksv` is auxiliary viewer playback only). |
| **M3 · Static Portal** | `arena/portal/` | Trilingual (`中文 / English / 한국어`) 7-view static portal (`#/` overview, `#/leaderboard`, `#/replays` with in-browser `.ksvx` import/validate/export + sample download, `#/rules`, `#/security`, `#/engine` with honest non-authoritative ReKart positioning & `.ksvx` evaluation workflow, `#/quickstart`) with browser locale auto-detection and UTC+8 countdowns. |
| **M4 · Team Registry & Weekly Rotation** | `arena/registry/`, `.github/workflows/weekly-tracks.yml`, `arena/api/`, `arena/cli/rekart-arena-register.mjs` | Anonymous team registration & ownership enforcement via Website Email OTP (Resend + Cloudflare Turnstile, no GitHub account required) and optional GitHub OAuth / CLI (`https://arena.rekart.racing/#/leaderboard`, `rekart-arena register`) backed by Cloudflare KV (no engine lock; email & GitHub username never stored or published; auto-mints 90-day `REKART_ARENA_TOKEN`), plus scheduled Monday `00:00 (UTC+8)` non-repeating **Weekly Random 3 Tracks** rotator (`weekly-tracks.mjs` / `weekly-tracks.json`). |
| **M5 · Training Monitor & 3D Replay** | `arena/dashboard/` | Zero-dependency trilingual (`zh` / `en` / `ko`) local browser Training Monitor (read-only; training is operated via AI assistant / CLI) & Local 3D Replay Studio (`rekart-arena dashboard` / `rekart-arena replay`, `http://127.0.0.1:4180/`, [`README.md`](./dashboard/README.md)) + starter RL trainer CLI (`rekart-arena train`, pluggable `--sampler`) featuring real-time progress/curves, auto-saved `.ksvx` replays, on-demand local unpacked official art bridge (`track/`, `theme/`, `kart_/` with cross-theme texture fallback, on-demand `track.1s` replay fallback, per-layer fallback UI, `/api/art/*` reference & native Z-up / Direct3D UV / 2-layer kart compositing docs), 1-car TT / 2–8 AI battle / ghost comparison, animated dynamic obstacles, sampler-agnostic `debugPrimitives`, **`.ksvx` import/export** (+ auxiliary `.ksv` viewing), one-click `verify`, and external PyTorch `metrics.jsonl` discovery. |
| **M6 · Submission & Auth Gateway API** | `arena/api/` | Dual-channel Cloudflare Worker gateway (`https://api.arena.rekart.racing`): serves anonymous Email OTP (Resend + Cloudflare Turnstile) and optional GitHub OAuth / Device Flow team registration (`/v1/auth/config`, `/v1/auth/email/start`, `/v1/auth/email/verify`, `/v1/teams`, `/v1/teams/register`, `/v1/teams/:team/token`), signed `/v1/attestation` + `/v1/attestation/root-key`, holds ZERO decryption private keys, enforces strict isolation between explicit opt-in `standard` instant `.zip` uploads and fail-closed `confidential` ciphertext-only uploads (daily 24-hour batch at `20:00 UTC+8`), supports 64 MiB zero-Base64 binary / R2 presigned PUT uploads, enforces UTC+8 daily 100 compute-point quota, and supports one-click team submission purge. |
| **M7 · Intro Video Studio** | `arena/video/` | Programmatic trilingual (`zh` / `en` / `ko`) Remotion intro video pipeline (`scripts/glm-scripts.json`, local MLX Qwen3-TTS, `title.mp3` BGM mastering, deterministic brand bumper renderer in `scripts/brand-transitions/`, and `< 25 MiB` Cloudflare-safe portal media exporter; see [`arena/video/README.md`](./video/README.md)). |

## CLI Onboarding Workflow (`init → prepare / verify → pack → submit / upload`)

> Node.js 22+, zero npm dependencies. Designed for both human developers and AI coding assistants cloning this repository.

### Step 1 · 准备本地赛道数据 (`init` / `convert`)

先用零版权内置演示包快速跑通流程；正式训练时改为从本地官方客户端提取赛道与车辆数据（中间包规范见 [`arena/byoa/BYOA-SCHEMA.md`](./byoa/BYOA-SCHEMA.md)）：

> **客户端归档提示（`.lpk` vs 旧版 `.rho`）**：新版 64 位经典 PC 客户端采用 `.lpk` 加密归档（旧版 `.rho` 解包工具无法读取）。睿卡公开赛（ReKart Arena）不内置任何解密密钥或解包器，请先使用兼容对应格式的本地第三方工具解包为明文目录（支持平铺、套层或按包分目录布局），再直接传入 `init --pack <unpacked-dir>` 一步自动转换，或通过 `--extractor` 仅输出明文 `track/` + `kart_/`（无需自写转换器）。第三方解包工具选型可在 [Discord](https://discord.gg/drfAbpUkv2) / [GitHub Discussions](https://github.com/p5hgryktp4/rekart-arena/discussions) 交流。

```sh
# 演示包模式（零门槛快速跑通）
node arena/cli/rekart-arena.mjs init --demo

# 正式赛道模式（一步传入本地已解包明文目录，内置零密钥转换器自动处理 track/、track_/ 与 kart_/；可加 --pool classic_speed 或 --tracks village_R01 快速局部初始化，后续追加 --tracks 会自动增量合并保留已有缓存，加 --replace 清空重建，--strict 开启严格逐字节匹配）
node arena/cli/rekart-arena.mjs init --pack <unpacked-dir> --out ./.rekart-arena-cache
# 或分步转换与校验：
# node arena/cli/rekart-arena.mjs convert --in <unpacked-dir> --out ./my-byoa-pack
# node arena/cli/rekart-arena.mjs init --pack ./my-byoa-pack --out ./.rekart-arena-cache
# 或通过自定义提取命令（extractor 只需将明文 track/ 与 kart_/ 解包到 {outDir}，无需自写几何转换）：
node arena/cli/rekart-arena.mjs init --client-dir <dir> --extractor "<unpack-cmd> {clientDir} {outDir}" --out ./.rekart-arena-cache
```

### Step 1.5 · 一键从裸采样函数与 ONNX 模型组装提交目录 (`prepare`)

如果你已经写好自己的采样函数与 `model.onnx`，无需手写 `manifest.json`，直接用 `prepare` 自动审计 ONNX 维度并生成合规提交目录（完整提交与上传规范见 [`arena/SUBMISSION-GUIDE.md`](./SUBMISSION-GUIDE.md)）：

```sh
node arena/cli/rekart-arena.mjs prepare \
  --sampler ./my_sampler.mjs \
  --model ./my_model.onnx \
  --team my-team \
  --kart-id demo_kart \
  --out ./my_submission \
  --verify
```

### Step 2 · 本地一键检查与完赛验证 (`verify` / `replay`)

`verify` 在独立沙盒内运行 128 个模型决策步（默认 `16 ms` 下约 2 秒；物理帧统一为 `8 ms`）合规预检，自动核对整包体积（≤ 64 MB）、多输入原生 dtype 观测（≤ 256 KB）、多张量循环隐状态（≤ 64 KB）、ONNX 算力规格（≤ 100M MACs）、统一端到端耗时（E2E P99 ≤ 5.0 ms / 硬杀 60.0 ms）与两次重放确定性；**该预检不代表能跑完全程**。自研或训练出模型后，请用 `replay --steps 36000 --no-serve --json`（统一 8 ms 物理帧下 288 秒）在正式赛道上验证是否真正完赛（`finished: true`、`lapsCompleted`、`finishTimeMs` 与 `distanceMeters`）：

```sh
# 1. 128 步（~2 秒）格式 / 预算 / 确定性预检
node arena/cli/rekart-arena.mjs verify arena/starter-kit/01_rule_bot

# 2. 完整跑圈完赛校验（默认专注先钻研城镇高速公路 village_R01，精通后再按需延伸至其他赛道）
node arena/cli/rekart-arena.mjs replay --submission ./my_submission --pack ./.rekart-arena-cache --track village_R01 --steps 36000 --no-serve --json
```

### Step 3 · 打包参赛文件 (`pack`)

将检查通过的 `manifest.json`、采样程序与 ONNX 模型打包成标准提交压缩包：

```sh
node arena/cli/rekart-arena.mjs pack arena/starter-kit/01_rule_bot --out ./submission.zip
```

### Step 4 · 显式选择隐私通道并上传 (`submit` / `upload`)

> **提交前必读（人类参赛者 & AI 助手）**：在线上传必须显式传入 `--privacy <standard|confidential>`（**无默认值**）：不加密（`--privacy standard`）可立即出分；开启硬件加密（`--privacy confidential`）可保证主办方看不到明文，但按每 24 小时定时批处理出分（每日 `20:00 UTC+8`，8 车对抗赛合并进每日 `20:00 UTC+8` 批次连跑 4 轮）。**AI 助手不得在未征得用户同意的情况下自行选择该参数。**（详细安全证明与隔离边界见 [`arena/judge/SECURITY-PROOF.md`](./judge/SECURITY-PROOF.md)，完整上传参数见 [`arena/SUBMISSION-GUIDE.md`](./SUBMISSION-GUIDE.md)。）

```sh
# 离线加密封装（输出可核验的纯密文信封；必须传入独立核验的 --expected-measurement）
node arena/cli/rekart-arena.mjs submit ./submission.zip \
  --attestation ./attestation.json \
  --expected-measurement <reproducible-judge-measurement-hex> \
  --out ./encrypted-bundle.json

# 开赛后在线上传 · 方式 1：标准即时通道（不加密 .zip，提交即跑；无需 --expected-measurement；可加 --dry-run 预演）
export REKART_ARENA_TOKEN="<your-team-api-token>"
node arena/cli/rekart-arena.mjs upload ./my_submission \
  --privacy standard \
  --endpoint https://api.arena.rekart.racing \
  --board classic_tt

# 开赛后在线上传 · 方式 2：硬件加密通道（本地核验硬件证明 -> 本地加密仅传密文 -> 每 24 小时批处理，每日 20:00 UTC+8）
node arena/cli/rekart-arena.mjs upload ./my_submission \
  --privacy confidential \
  --endpoint https://api.arena.rekart.racing \
  --board classic_tt \
  --expected-measurement <reproducible-judge-measurement-hex>

# 自由管理已上传模型：查看列表 / 零重复上传复用报名其他榜单 / 切换对抗出战槽位 / 删除（自动回滚次优成绩）
node arena/cli/rekart-arena.mjs submissions
node arena/cli/rekart-arena.mjs enter <submissionId> --board single_tt --track village_R01
node arena/cli/rekart-arena.mjs battle-slot --list
node arena/cli/rekart-arena.mjs delete <submissionId>
```

## Migrating an Existing KartSim Model to ReKart (Low Cost)

> 对比范围说明：速度与物理差异说明仅针对截至 2026-12-09 的 GitHub 开源版本 KartSim，并非与 KartSim 项目原作者版本的对比。

手头已有 KartSim 训练模型的参赛者迁移到 ReKart 主榜的代价非常小：

1. **统一接口与按键空间**：两套引擎共用同一套 7-bit 按键掩码（`0x7F`）与标准化 `PublicFrameState` / 4 几何查询接口，坐标系仅差一次固定正交轴映射（`Z-up ↔ Y-up`，见 `WebClient/public/engine/arena-engine-adapter.js` 与 [`arena/starter-kit/KARTSIM-BYOE.md`](./starter-kit/KARTSIM-BYOE.md)），无需重写网络结构。
2. **核心物理规律99.9%一致**：起步、转向、漂移集气、小喷、氮气与超载逻辑相通，已有 KartSim 权重可直接作为热启动起点。
3. **快约 50 倍、短时微调即可适应**：借助 ReKart 约 50 倍的后台训练速度，将 `"engineId"` 切为 `"rekart_phys"` 后用原权重做极短时间微调，即可快速抹平局部细节差异。

## Additional Verification & Local Portal Commands

```sh
# Run open .ksvx cross-engine evaluation (ReKart vs reference .ksvx or your own --compare-engine adapter)
node arena/verify-physics/compare-ksvx.mjs --ref ./reference.ksvx --emit-ghost-ksvx ./diff-ghost.ksvx

# Run public black-box physics verification vectors (supports --compare-engine & --emit-ksvx)
node arena/verify-physics/run-verify-vectors.mjs

# Run full unified Arena suite (all 9 module suites + 3 cross-module E2E pipelines)
node arena/test-all.mjs

# Preview the trilingual static portal locally
node arena/portal/serve-portal.mjs --port 4173

# Launch the trilingual Local Training Control Panel & 3D Replay Studio
node arena/cli/rekart-arena.mjs dashboard --port 4180

# Record a 3D AI replay (tt / battle / ghost) or import .ksvx / .ksv and open the 3D Replay Studio
node arena/cli/rekart-arena.mjs replay --submission arena/starter-kit/01_rule_bot --steps 400 --no-serve

# Or run the zero-dependency starter workflow trainer (default --eval-steps 64 is a minimal pipeline scaffold, not a competitive baseline)
node arena/cli/rekart-arena.mjs train --team my-team --sampler minimal_state --steps 4096 --envs 4

# Rebuild trilingual (zh/en/ko) homepage intro videos & export <25 MiB portal assets (see arena/video/README.md)
(cd arena/video && npm ci && npm run setup:assets && npm run bgm && npm run setup:tts)
(cd arena/video && npm run tts:all && npm run render:all && npm run export:portal)
```
