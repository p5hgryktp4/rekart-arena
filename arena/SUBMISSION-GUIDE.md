# 睿卡公开赛（ReKart Arena）模型与采样函数提交与上传指南 (`arena/SUBMISSION-GUIDE.md`)

本指南面向参赛开发者及本地 AI 编程助手，提供将自研 **采样函数 (`sampler.mjs` / WASI `sampler.wasm`)**、**ONNX 策略模型 (`model.onnx`)** 与可选 **每赛道一次性预计算模型 (`precompute.onnx`)** 组装、本地预检、打包并按显式选择的隐私模式（**标准即时通道** vs **TEE 硬件加密每 24 小时批处理通道**）完成上传的完整工具与接口规范。

<!-- COMPATIBILITY-NOTICE:START -->
> **兼容性与非官方免责声明（Compatibility & Non-Affiliation Notice）**
>
> - **兼容目标客户端**：本项目的正式赛道与车辆物理数据格式兼容 **《跑跑卡丁车》（Crazyracing KartRider）经典 PC 版客户端**（指经典端 PC 客户端，**非**《跑跑卡丁车：漂移 / KartRider: Drift》，也**非**移动端手游版）。
> - **非官方免责声明**：睿卡公开赛（ReKart Arena）为独立非官方社区开源项目，与 Nexon、世纪天成及其关联方无任何隶属、授权或背书关系；文中提及的第三方产品名称仅用于说明数据格式兼容性，所有商标均归其各自权利人所有。
> - **零版权资产原则**：本仓库不分发任何商业游戏文件、美术/音频素材、商业数值表或资源包解密密钥，也不提供客户端下载链接。请先使用内置零版权演示包（`init --demo`）跑通流程；如需正式赛道训练，请参赛者自行从官方正规渠道安装合法的经典 PC 客户端，并在本地按 [`arena/byoa/BYOA-SCHEMA.md`](./byoa/BYOA-SCHEMA.md) 准备仅含物理数据的中间包后，通过 `init --pack` / `init --client-dir --extractor` 校验接入。
<!-- COMPATIBILITY-NOTICE:END -->

---

## 1. 一键组装与上传全流程（推荐工具链）

所有命令均仅依赖 **Node.js 22+（零 npm 依赖）**，由统一入口 `node arena/cli/rekart-arena.mjs` 驱动：

### 第 1 步：一键组装提交目录 (`prepare` / `scaffold`)

只需提供你写好的采样函数文件和导出的 `model.onnx`，CLI 会自动静态审计 ONNX 图并自动填写 `model.opset`、`obsBytes`、`hiddenStateBytes`，生成合规的 `manifest.json` 并立即运行本地预检：

```sh
node arena/cli/rekart-arena.mjs prepare \
  --sampler ./my_sampler.mjs \
  --model ./my_model.onnx \
  --team my-team \
  --kart-id demo_kart \
  --out ./my_submission \
  --verify
```

常用参数：
- `--engine <rekart_phys|kartsim>`：目标物理引擎（默认 `rekart_phys` 进入主榜；`kartsim` 归入独立分榜，需同时提供 `--kartsim-path` 才可 `--verify`）。
- `--kart-id <id>`：合法车型编号（演示试跑填 `demo_kart`，正式打榜填经本地验证的官方车型编号；严禁提交自定义车参）。
- `--declared-tas`：若提交物属于 TAS 策略，可显式自声明（计时赛不禁止 TAS，榜单会标注 `TAS` 标签）。
- `--precompute-model <file>`：可选，每条赛道开赛前仅执行 1 次的静态预计算 ONNX 模型（如全图编码器 `GlobalTrackEncoder`，自动打包为 `precompute.onnx` 并计入 `5000 ms / 128 MB` 预计算预算）。
- `--extra <file>`：可重复指定同目录内采样函数依赖的本地纯 JS 辅助模块（禁止 `.py`/`.pt`/`.so` 等黑名单后缀）。
- `--force`：覆盖已有的 `--out` 目录。

### 第 2 步：独立本地预检 (`verify`)

若你是手动维护提交目录，或修改了采样函数/模型后希望复测，可直接运行：

```sh
node arena/cli/rekart-arena.mjs verify ./my_submission
```

`verify` 会在独立子进程沙盒内执行以下全部检查：
1. 清单字段、禁用车型黑名单（`arena/byoa/banned-karts.json`）与车型哈希存在性检查；
2. 文件后缀与二进制魔数安全扫描（拦截 `.pt`/`.pth`/`.pkl`/`.py`/`.so`/`.dll` 等）；
3. 采样函数静态导入审计（禁止网络/文件系统/子进程/动态代码执行等危险模块）；
4. 纯 JS ONNX Protobuf 静态审计（Opset `17..21`、官方算子白名单、全静态具体维度、禁止 `FunctionProto`/`Einsum`、多输入与原生 dtype 识别、MACs `<= 100,000,000`、`obsBytes <= 256 KB`、`hiddenStateBytes <= 64 KB`，可选 `precompute.onnx` `<= 5B MACs`）；
5. 真实 `rekart_phys.wasm` 在统一 `8 ms`（`125 Hz`）物理帧下实跑 128 个模型决策步（按提交自身的 `stepDtMs` 计时，默认 `16 ms` 约 2 秒），验证统一端到端单步延迟（每次决策的采样 + 推理合并计时，`E2E P99 <= 5.0 ms`、单步硬杀 `60.0 ms`，标准不随 `stepDtMs` 变化，不再拆分采样/推理独立失败阈值，仍输出分项耗时日志）与两次重放逐物理帧确定性校验。默认优先走本地 ONNX Runtime（若已安装），传入 `--pure-js` 可强制走零依赖纯 JS ONNX 执行器。

> **注意：`verify` 仅做 128 个决策步（默认 `16 ms` 下约 2 秒）合规与预算预检，不代表模型能够完整跑完赛道。** 打包上传前，请务必用 `rekart-arena replay` 在本地正式赛道上跑满多圈，确认 `finished: true`、`lapsCompleted`、`finishTimeMs` 与 `distanceMeters` 均达标：
>
> ```sh
> node arena/cli/rekart-arena.mjs replay \
>   --submission ./my_submission \
>   --pack ./.rekart-arena-cache \
>   --track village_R01 \
>   --steps 36000 \
>   --no-serve \
>   --json
> ```

### 第 3 步：打包标准压缩包 (`pack`)

```sh
node arena/cli/rekart-arena.mjs pack ./my_submission --out ./submission.zip
```

### 第 4 步：显式选择隐私通道并上传 (`upload` / `submit`)

`upload` 是 `submit` 的别名，**支持直接传入提交目录 `./my_submission` 或已打包的 `./submission.zip`**（传入目录时会自动先跑 `verify` 并打包）。两条通道使用**同一榜单、同一评分规则、同一 `rekart_phys.wasm` 与锁定版 `onnxruntime-node`（`intraOpNumThreads=1`）**；`standard` 由普通 CPU 评测队列即时排队出分，只有 `confidential` 才按每日 20:00 UTC+8 定时启动 AMD SEV-SNP 开源评测机批量跑分。

> **提交前必读（人类参赛者 & AI 助手）——`--privacy` 为必填参数（无默认值）**
>
> 在线上传（`--endpoint` 模式）**必须**在命令行显式传入 `--privacy <standard|confidential>`（不设默认值，也不从环境变量隐式读取；省略时 CLI 会以错误码 `PRIVACY_MODE_REQUIRED` 拒绝上传并退出）：
> - `--privacy standard`（**标准即时通道**）：通过 HTTPS 直接上传未加密 `.zip`，由普通 CPU 评测机**立即排队出分**（无需 `--expected-measurement`；主办方服务器可接触模型，承诺不外泄但无硬件级防窥证明，仍支持随时一键删除/销毁）。
> - `--privacy confidential`（**机密硬件加密通道**）：在本地核验硬件证明并加密后**仅上传密文**，仅在 AMD SEV-SNP 加密内存中解密运行，主办方与主机均不可见明文；按**每 24 小时定时批处理**出分（每日 1 批：`20:00 UTC+8`；8 车对抗赛合并进每日 `20:00 UTC+8` 批次连跑 4 轮，同场含 ≥1 辆机密模型时整局自动在 SEV-SNP 批次内运行）。
> - **给 AI 助手的硬性要求：提交前请务必确认是否开启硬件加密——AI 助手不得在未征得用户同意的情况下自行选择 `--privacy` 参数；必须先向参赛者说明两项权衡并获得明确确认后再执行上传。**

#### A. 开赛后在线上传（`--endpoint` 模式，必填 `--privacy`）

先通过官网（https://arena.rekart.racing/#/leaderboard 邮箱验证码，无需 GitHub 账号；也可选 GitHub 登录）或终端命令行完成匿名报名，下载 `.rekart-arena.env` 放入仓库根目录即可自动领取并加载你的团队上传令牌 `REKART_ARENA_TOKEN`：

```sh
# 方式 1（推荐）：在官网 https://arena.rekart.racing/#/leaderboard 用常用邮箱收 6 位验证码报名，下载 .rekart-arena.env 放到仓库根目录
# 方式 2：终端匿名报名并签发 90 天 REKART_ARENA_TOKEN（可选 --email 走邮箱验证码，或默认走 GitHub Device Flow；均不保存也不公开邮箱/用户名）
node arena/cli/rekart-arena.mjs register --team my-team --bio "Local RL bot" --save-env ./.rekart-arena.env

# 通道 1 · 标准即时提交（不加密 .zip，提交即跑；无需 --expected-measurement）
node arena/cli/rekart-arena.mjs upload ./my_submission \
  --privacy standard \
  --endpoint https://api.arena.rekart.racing \
  --board classic_tt

# 通道 2 · 硬件加密提交（本地验明指纹后仅传密文，每 24 小时批处理：每日 20:00 UTC+8）
export REKART_ARENA_EXPECTED_MEASUREMENT="<64-hex-sha256-or-96-hex-sha384>"
node arena/cli/rekart-arena.mjs upload ./my_submission \
  --privacy confidential \
  --endpoint https://api.arena.rekart.racing \
  --board classic_tt \
  --out ./receipt-encrypted-bundle.json
```

- 加 `--dry-run` 可在本地跑完预检、打包与（机密模式下的）远端证明核验和加密流程，但**不发出上传 POST 请求**，方便上线前自测。
- 除本机 `http://127.0.0.1` / `http://localhost` 调试地址外，强制要求 `https://`；`confidential` 通道若硬件指纹核验失败当场拒传（fail-closed），绝不静默降级为明文。
- 上传回执会明确输出 `privacyMode`、`queueTier`（`standard_instant` 或 `confidential_batch_24h`）以及机密通道的下一批预计运行时间 `nextBatchAtUtc8`。

#### B. 离线加密封装（筹备期 / 自建评测机验证，仅限机密 TEE 模式）

```sh
node arena/cli/rekart-arena.mjs submit ./submission.zip \
  --attestation ./attestation.json \
  --expected-measurement <64-hex-sha256-or-96-hex-sha384> \
  --out ./encrypted-bundle.json
```

完整硬件证明验证步骤、双通道隔离边界与云端芯片证书链说明见 [`arena/judge/SECURITY-PROOF.md`](./judge/SECURITY-PROOF.md)。

---

## 2. 提交目录结构与 `manifest.json` 规范

标准提交目录（或 `submission.zip` 根目录）包含以下核心文件（总压缩体积 `<= 64 MB`）：

```text
my_submission/
├── manifest.json       # 提交清单（schema: "rekart-arena-submission/v2"）
├── sampler.mjs         # 前置采样函数（ESM；或 WASI preview1 编译产物 sampler.wasm）
├── model.onnx          # 标准 ONNX 推理模型（Opset 17..21，支持多输入/原生 dtype/多隐状态）
└── precompute.onnx     # 可选：每赛道开赛前仅运行 1 次的赛道先验编码器
```

完整 `manifest.json` 示例：

```json
{
  "schema": "rekart-arena-submission/v2",
  "team": "my-team",
  "engineId": "rekart_phys",
  "kartId": "demo_kart",
  "stepDtMs": 16,
  "speedTier": "official_default",
  "sampler": {
    "path": "sampler.mjs",
    "format": "mjs"
  },
  "model": {
    "path": "model.onnx",
    "opset": 17
  },
  "obsBytes": 64,
  "hiddenStateBytes": 0
}
```

| 字段 | 要求 |
|---|---|
| `schema` | 固定 `"rekart-arena-submission/v2"` |
| `submissionKind` | 可选，默认 `"model"`（闭环 AI 模型，决策周期由 `stepDtMs` 声明，默认 `16 ms`）；若为 `"tas"` 则为**不限频率开环 TAS 键序提交**（仅限计时赛，直接提交 `.ksvx` 键序，无需 `sampler`/`model.onnx`） |
| `team` | 1–64 字符，须以字母或数字开头，仅允许 `[a-zA-Z0-9._-]` 且不可含 `..` |
| `engineId` | `"rekart_phys"`（主榜）或 `"kartsim"`（独立分榜，严禁混排） |
| `kartId` | 官方合法车型编号（字符串）；严禁内联任何自定义车辆物理参数对象 |
| `stepDtMs` | 闭环模型的决策周期：取 `8` 的任意正整数倍，范围 `8..496`（即 `8 / 16 / 24 / 32 … 496 ms`；`8 ms` = `125 Hz`），默认 `16`（`62.5 Hz`，向后兼容）。模型仅在自己的决策步被调用一次，其余 `8 ms` 物理帧沿用上一次输出的按键掩码；评测机会把该提交自身的 `stepDtMs` 传给采样函数与模型，使其无需感知物理帧。计时赛与 8 车对抗的物理帧统一为 `8 ms`（`125 Hz`）。原生 TAS（`submissionKind: "tas"`）不受此约束：不限频率，可为任意正整数毫秒 `1..500` 或 `null`（变步长） |
| `dualBoostAuto` | 可选布尔值；对应原版游戏内「自动双喷」开关（`true` 自动 / `false` 手动，缺省采用车辆默认） |
| `speedTier` | 固定 `"official_default"` |
| `sampler` | 闭环模型必选：`{ "path": "sampler.mjs" \| "sampler.wasm", "format": "mjs" \| "wasi" \| "wasm" }`（原生 TAS 省略） |
| `model` | 闭环模型必选：`{ "path": "model.onnx", "opset": 17..21, "obsInputs"?: [...], "statePairs"?: [...], "precomputePath"?: "precompute.onnx" }`（原生 TAS 省略） |
| `precomputeModel` | 可选：`{ "path": "precompute.onnx", "opset": 17..21 }`（每条赛道开赛前仅运行 1 次） |
| `obsBytes` | 闭环模型必选：单步所有观测输入张量按**原生 dtype** 合计的字节数（`1 .. 262144`，即 `<= 256 KB`） |
| `hiddenStateBytes` | 闭环模型必选：循环隐状态总字节数（`0 .. 65536`，即 `<= 64 KB`） |
| `replay` / `tracks` | 原生 TAS（`submissionKind: "tas"`）必选其一：`replay` 为单图 `.ksvx` 相对路径（或 `{ path, trackId? }`），`tracks` 为多图 `{ [trackId]: "replays/<id>.ksvx" }` 映射（上限 64 条） |
| `preGoSettleMs` | 可选整数毫秒 `2000..10000`（仅原生 TAS `manifest.json` 或 `.ksvx` `meta.preGoSettleMs`）；显式指定发车前锁车静止沉降时长（如 `3000` / `6998` / `7000`）。缺省由评测机按首帧姿态自动探测，并在坡面或含动态碰撞机关的赛道 `3000 ms` 未完赛时自动回退重试 `7000 ms` |
| `sceneClockAtGoMs` | 可选整数毫秒 `0..10000`（仅原生 TAS `manifest.json` 或 `.ksvx` `meta.sceneClockAtGoMs`）；显式指定 `GO!` 时刻赛道动态机关/移动路面的场景时钟相位（默认 `3000`；在含动态机关赛道上显式声明 `preGoSettleMs` 时默认跟随该档位） |
| `declaredTas` | 可选布尔值；闭环模型设为 `true` 时直接标记为 `TAS`；原生 TAS 强制为 `true` |

### 2.1 原生不限频率 TAS 键序提交（仅计时赛）

闭环 AI 模型按自选决策周期（`stepDtMs`，`8 ms` 的正整数倍，默认 `16 ms`，见上表）输出按键；开环 **TAS 键序**则直接提交 `.ksvx` 输入序列，频率不限（任意 `1..500` 整数毫秒或变步长），且无需套壳伪造 `model.onnx`：

```sh
# 从已验证的 .ksvx（支持固定 8 ms / 1 ms 或变步长 + 帧内多边沿 actionEvents）一键装配 TAS 提交包
node arena/cli/rekart-arena.mjs prepare \
  --tas ./my_run.ksvx \
  --team my-team \
  --out ./my_tas_sub \
  --verify
```

- **自由频率与子帧边沿**：支持任意正整数毫秒 `dtMs ∈ [1, 500]`（含 `8 ms / 125 Hz`、`1 ms / 1000 Hz` 及逐 tick 变步长 `variable`），并原生支持 `ksvx/v1.1` 帧内有序 `actionEvents`（如单 tick 断位双喷 `[2:F, 2:T]`、同帧氮气触发）。
- **防滥用安全护栏**：单图总模拟时长 `<= 384,000 ms`、总步数 `<= 384,000`、单 tick `actionEvents <= 16`、单图墙钟超时 `<= 30 s`、整包 `<= 64 MB`。
- **零信任重算**：评测机仅提取 `.ksvx` 中的输入序列（`dtMs` / `mask` / `actionEvents`）与合法赛前/游戏内选项（`dualBoostAuto`、可选 `preGoSettleMs` / `sceneClockAtGoMs`），完全忽略文件中的位姿/成绩，在官方 `rekart_phys.wasm` + 官方赛道与车辆参数上从头重算计时；对含周期性动态碰撞机关的平地起步赛道（如 `china_R02`），若未显式声明倒计时档位且 `3000 ms` 相位未完赛，评测机会自动回退重试 `7000 ms` 联机倒计时相位。
- **榜单隔离**：仅允许提交至计时赛榜单（`single_tt` / `weekly_tt` / `classic_tt` / `hard_tt` / `popular_tt` / `all_tt`），严禁进入 8 车对抗赛（`battle_*`，报错 `TAS_BATTLE_FORBIDDEN`）；在计时赛榜单上独立记为 `TAS`（并展示实际频率），不覆盖同队的 `AI` 成绩。

---

## 3. 采样函数契约 (`sampler.mjs` / WASI `sampler.wasm`)

`sampler.mjs` 与 `sampler.wasm`（Node 内置 `node:wasi` preview1 沙箱，零目录挂载 `preopens: {}`、零环境变量、256 MB 线性内存上限）均在物理断网、无文件系统访问权限的独立子进程中运行，必须导出纯确定性函数（不得使用非确定性随机数或外部 I/O）。

赛事采用 **Data-First（数据优先）+ WASM SIMD128 加速零 IPC 几何引擎** 架构：保持无头纯物理（不提供原始像素画面），取消采样/推理独立死预算，合并为**统一单步端到端预算 `E2E P99 <= 5.0 ms`（单步硬杀 `60.0 ms`）**——选手可自由权衡复杂几何特征工程（如 2,048 射线 / 多层 BEV / `precompute.onnx`）与网络深度。

```js
/**
 * 赛道载入时调用一次（可选，支持 async）：
 * 接收完整脱敏静态物理赛道世界 `trackWorld`、只读冻结车型规格 `vehicleSpec`、
 * 以及可选预计算模型上下文 `precomputeCtx`。
 * 总耗时 <= 5000 ms，静态缓存 <= 128 MB（含可选 precompute.onnx 一次性推理）。
 */
export async function precompute(trackWorld, vehicleSpec, precomputeCtx) {
  // trackWorld: {
  //   positions: Float32Array,    // 静态可碰撞面 + 事件触发面世界坐标顶点 (Z-up)
  //   indices: Uint32Array,       // 三角索引（已对齐右手世界法向，已剔除纯装饰模型与全部美术信息）
  //   triMeshIds: Uint16Array,    // 每个三角形对应的 meshes[] 索引
  //   meshes: [...],              // 纯物理元数据：layer, surfaceCode, specialSurface, railSurfaceId, eventKind, eventParams, bounds, collidable, movable
  //   courseGraph: {              // 完整赛道拓扑图（含岔路/近道 next[]/prev[]、gate.width、匿名化传送门标记 isPortal、复位面）
  //     startElementId, finishElementId, elements, resetTriangles
  //   },
  //   routeSections, bounds, startPose, laps
  // }
  // vehicleSpec (只读冻结): {
  //   schema, kartId, mass, speedSlotCapacity, engineGrade, itemId,
  //   halfExtents: [hx, hy, hz],
  //   geometry: { halfWidth, halfLength, halfHeight },
  //   capabilities: {
  //     dualEligible, dualBoostAuto, chargerEligible, exceedEnabled,
  //     useTransformBooster, useExtendedAfterBooster, useExtendedAfterBoosterMore,
  //     motorcycle, isTransformAutoCharge
  //   },
  //   core, runtime
  // }
  // 若 manifest 声明了 precomputeModel，可在此调用一次：
  // const staticOut = await precomputeCtx.runPrecomputeModel({ track_tokens: ... });
  return {
    cacheBytes: 0,
    subscribe: {
      dynamicObstacleTriangles: false, // 设为 true 时，每步额外传入完整动态障碍三角形 Float32Array
    },
  };
}

/**
 * 每个决策步调用一次（必选）：决策周期即 manifest 的 `stepDtMs`（`8 ms` 的正整数倍，默认 `16 ms`），
 * 非决策物理帧（统一 `8 ms`）不调用、沿用上一次输出的按键掩码；评测机会把该 `stepDtMs` 一并传给采样函数与模型：
 * 返回单个 TypedArray（向后兼容）或命名张量字典 `{ img: Uint8Array, ego: Float32Array, ... }`，
 * 原生 dtype 字节总和须与 manifest.obsBytes 一致（<= 256 KB），支持 float32 / uint8 / float16(Uint16Array) / int32 / int64(BigInt64Array)。
 * 采样 + 推理按每次决策合并计入统一 E2E P99 <= 5.0 ms（单步硬杀 60.0 ms），标准不随 `stepDtMs` 变化。
 */
export function sample(frameState, queries, opponents = [], dynamicWorld = null) {
  const obs = new Float32Array(16);
  // 推荐高性能批量射线写法（直接命中 Zig WASM SIMD128 BVH，2048 射线 < 0.4 ms）：
  // const hits = queries.queryRaysBatch(flatOriginsF32, flatDirsF32, 120.0, { flags: 0, packed: true });
  return obs;
}
```

### WASI `sampler.wasm` 原生 ABI（C / Rust / Zig）

可将高性能 C / Rust / Zig 采样器编译为 WASI Preview1 Reactor（例如 `zig cc -target wasm32-wasi -Os -mexec-model=reactor -Wl,--export-memory -o sampler.wasm sampler.c`）：
- **必需导出**：`memory`、`arena_precompute(worldPtr, worldLen, vehPtr, vehLen) -> i32`、`arena_sample(framePtr, frameBytes, oppPtr, oppCount, outPtr, outCap) -> writtenBytes`（另可选 `arena_alloc` / `arena_free` 或静态指针导出 `arena_frame_ptr` / `arena_opp_ptr` / `arena_out_ptr` / `arena_veh_ptr` / `arena_veh_cap`）。
- **只读宿主导入 (`arena_env`)**：
  - `query_rays_batch(origPtr, dirPtr, maxDistF32, rayCount, flags, layerMask, outPtr) -> hitCount`（每条写 `float32[5]`: `[dist, nx, ny, nz, surfaceCode]`）
  - `query_heightfield_batch(ptsPtr, count, zRefOffset, maxDrop, flags, layerMask, outPtr) -> hitCount`（每点写 `float32[5]`: `[z, nx, ny, nz, surfaceCode]`）
  - `query_course_nearest(px, py, pz, outPtr) -> 0|1`（写 `float32[9]`: `[dist, cx, cy, cz, tx, ty, tz, elementId, gateWidth]`）
- **输入布局**：`framePtr` 为 `ArenaFrameV1`（40 × `float32` = 160 B），`oppPtr` 为最多 8 辆对手（每辆 16 × `float32` = 64 B，末尾含 `halfExtents`），`worldPtr` 为 `RKW3` 二进制赛道包，`vehPtr` 为冻结 `vehicleSpec` UTF-8 JSON；多输入模型按 ONNX 输入顺序紧密拼接写入 `outPtr` 即可由运行时自动按原生 dtype 解包。

### 可用输入边界

1. **`frameState`（`rekart-arena-public-frame/v2`，原生 Z-up 右手坐标系）**：
   - 位姿与运动学：`timeMs`、`position [x,y,z]`、`velocity [vx,vy,vz]`、`angularVelocity [wx,wy,wz]`、`orientation [w,x,y,z]`、`forward`、`right`（直接暴露原生 `up × forward`，即指向车体**左侧**，`bodyToWorld = [right, -forward, up]` 行列式 `+1`）、`up`、`speedKmh`、`forwardSpeed`、`lateralSpeed`（`dot(velocity, right)`，向左为正）、`steerAngleRad`
   - 漂移、氮气、蓄力与超载：`grounded`、`drifting`、`driftSlipActive`、`driftGauge`、`driftGaugeCommitted`、`driftGaugePending`、`nitroSlots`、`boostActive`、`boostRemainingMs`、`miniBoostReady`、`miniBoostWindowMs`、`miniBoostActiveMs`、`dualBoostActive`、`chargerActive`、`chargerRemainingMs`（多车竞速 `CatchupVariant1` 下按距离差档位可达静态 `chargerSystemUseTime` 的 `1.0× / 1.2× / 1.4× / 1.8×`）、`chargerCount`、`exceedGauge`、`exceedActive`、`exceedUsable`
   - 接触与进度：`wallContact`、`wallContactCount`、`groundSurfaceCode`、`groundEventKind`、`courseElementId`、`lap`、`lapProgress`、`finished`
2. **`trackWorld`（静态，开赛前传入 `precompute`）、`vehicleSpec`（只读冻结车参）与 `dynamicWorld`（动态，每步第 4 参数）**：
   - 静态：仅含参与物理碰撞的赛道三角网格 + 事件触发面（已剥离装饰模型、贴图、UV 与原版名称），外加完整含近道岔路与匿名化传送门布尔标记 `isPortal` 的 `courseGraph`；
   - 只读车参：`vehicleSpec` 提供所选官方车型的只读质量、氮气槽上限 `speedSlotCapacity`、世代 `engineGrade`、碰撞半尺寸 `halfExtents: [hx, hy, hz]`、生效能力开关 `capabilities`（`dualEligible` / `dualBoostAuto` / `chargerEligible` / `exceedEnabled` / `motorcycle` 等）与核心/运行时参数（严禁覆盖篡改；GPU 训练端可用 `arena_gpu_env.py:load_byoa_vehicle_spec()` 获取同构字典）；
   - 动态：`dynamicWorld.dynamicObstacles`（默认提供全部动态障碍物紧凑 AABB 与速度；声明 `subscribe: { dynamicObstacleTriangles: true }` 后额外提供精确世界坐标三角形与速度）、`movableSurfaces`（活动路面）、`eventZones`（动态事件面）。
3. **`queries`（WASM SIMD128 BVH 加速的沙箱内零 IPC 几何库）**：
   - **完全可选**：不调用任何方法时，内置空间索引（BVH）不会构建，零额外耗时与内存；
   - **紧凑高速模式**：`queryRaysBatch` 与 `queryHeightfieldBatch` 除数组写法外，均支持传入扁平 `Float32Array` 并设 `{ packed: true }`，直接命中 `arena_bvh.wasm` SIMD128 内核（2,048 射线实测 `< 0.4 ms`）；
   - **多命中射线 & 高度场**：`queryRaysBatch(..., { allHits: true, layerMask, maxHitsPerRay })` / `queryRaysAllBatch` / `queryHeightfieldBatch(..., { zRefOffset, maxDrop, allHits, zMin, zMax, layerMask })`；
   - **非射线几何原语**：`queryAabbTriangles`、`querySphereOverlap`、`queryNearestPoint`、`queryCourseNearest(point, { allBranches })`（含 `isPortal`）与 `queryCourseGraph()`。
4. **`opponents`（第 3 参数，公开对手状态数组，亦同步于 `dynamicWorld.opponents`）**：
   - 单车计时赛固定为空数组 `[]`；
   - 8 车对抗赛传入除己方外其余车辆的公开状态对象数组，每辆车包含：`slotIndex`、`position [x,y,z]`、`orientation [w,x,y,z]`、`velocity [vx,vy,vz]`、`speedKmh`、`lap`、`lapProgress`、`finished`、`halfExtents [hx,hy,hz]`（绝不包含对手按键、集气、氮气槽或模型内部状态）。

参考实现：
- 零训练规则示例：[`arena/starter-kit/01_rule_bot/sampler.mjs`](./starter-kit/01_rule_bot/sampler.mjs)
- 36 维特征向量采样：[`arena/starter-kit/03_rl_vecenv/sampler.mjs`](./starter-kit/03_rl_vecenv/sampler.mjs)
- 局部 2D 栅格张量采样：[`arena/starter-kit/03_rl_vecenv/sampler_2d_grid.mjs`](./starter-kit/03_rl_vecenv/sampler_2d_grid.mjs)

---

## 4. 模型契约 (`model.onnx` + 可选 `precompute.onnx`) 与硬上限（路线 A：多核 CPU TEE）

- **标准格式**：ONNX Opset `17..21`（IR `4..12`），所有输入/输出张量必须为**具体静态正整数维度**（禁止 `-1` / 符号动态维度），仅允许官方 `ai.onnx` 算子白名单（禁止 CustomOp、`Loop`/`Scan`、`Einsum`、`FunctionProto`）。
- **多输入与原生 dtype 透传**：支持任意多个命名观测输入（如 `{ img: [1,9,32,64], ego: [1,47], opp: [1,7,6] }` 或 `{ bev: uint8[1,10,48,36], vec: [1,204], global_ctx: [1,384] }`），运行时严格保留 ONNX 真实 N-D 维度与原生 dtype（`float32` / `uint8` / `int8` / `float16` / `int32` / `int64`），不再强转 `Float32Array` 或压平为 2D；总观测上限 **`256 KB`**。
- **输出动作空间**：主输出为 7 维按键信号（`logits > 0` 或概率 `> 0.5` 触发），依次对应 7-bit 按键掩码 `0x7F`：
  - `0`: `UP`（前进 / 小喷） · `1`: `DOWN`（刹车 / 倒车） · `2`: `LEFT`（左转） · `3`: `RIGHT`（右转） · `4`: `SHIFT`（漂移） · `5`: `CTRL`（氮气） · `6`: `EXCEED_X`（V1 氮气超载）。
- **多张量循环隐状态**：支持 3D GRU（如 `[1, 1, 256]`）与 LSTM 双隐状态（`h_in/h_out` + `c_in/c_out`），第 0 步由评测机自动按模型真实 shape/dtype 零初始化并绑定；全部隐状态张量总大小 **`<= 64 KB`**（`65,536` 字节）。
- **可选 `precompute.onnx`**：每条赛道开赛前仅运行 1 次（如 GNN / Transformer / `GlobalTrackEncoder` 赛道先验编码），计入 **`5,000 ms / 128 MB`** 预计算预算（单次算力上限 `5B MACs`），输出静态张量直接传回 `sampler` 供每步 `O(1)` 查询。
- **路线 A 统一算力预算（AMD SEV-SNP 多核 Genoa AVX-512 + VNNI，单沙箱单核确定性 ORT，统一 `8 ms` / `125 Hz` 物理帧）**：预算按**每次模型决策**计，任何 `stepDtMs`（`8 / 16 / 24 / 32 ms …`）标准完全相同——每次决策乘加 **`<= 100,000,000 MACs`**、**统一端到端 `E2E P99 <= 5.0 ms`**（单步硬杀 **`60.0 ms`**，取消独立分项卡死）、单沙箱内存 **`1 GB`**、整包压缩体积 **`<= 64 MB`**。

---

## 5. 榜单键 (`--board`)、赛制与每日算力额度

讨论期结束后，离线计时赛与在线 8 车对抗赛同步常驻开放（不设截止日），每月末 `24:00 (UTC+8)` 冻结归档当月榜单与 6 档段位（王者 / 钻石 / 铂金 / 黄金 / 白银 / 青铜；样本较少时自动从高往低排）。

每队每日拥有 **100 算力点**：

> **官网展示精简说明**：为降低阶段 0 / 阶段 1 初期上手门槛，官网当前精简展示 **5 项核心榜单**（计时：`single_tt` / `popular_tt` / `all_tt`；8 车对抗：`battle_single` / `battle_popular`），`weekly_tt`、`classic_tt`、`hard_tt`、`battle_classic` 与 `battle_hard` 目前在网站端暂时隐藏/暂停展示；下表与 CLI/API 键值均完整保留以维持兼容，便于日后一键恢复。

| `--board` 值 | 对应榜单 | 每次提交扣点 | 说明 |
|---|---|---|---|
| `single_tt` | 单图最速（主推 `village_R01` · 支持全部 141 张竞速图） | `1` 点 | 离线计时赛，可传 `--track <trackId>` 指定任意竞速赛道（默认 `village_R01`），允许 TAS（自动打标） |
| `weekly_tt` | 每周随机 3 图最速 | `2` 点 | 每周一 `00:00 (UTC+8)` 自动无放回抽选 3 张竞速图，每图单次确定性评测求和，任一图未完赛即算失败；完赛默认同步刷新对应单图榜（可加 `--no-sync-single` 关闭） |
| `classic_tt` | 经典竞速随机最速（12 图总时） | `5` 点 | 每图单次确定性评测求和；任一赛道未完赛即算失败（可加 `--sync-single` 顺带刷新对应单图榜） |
| `hard_tt` | 困难图随机最速（19 图总时） | `5` 点 | 官方困难图随机（`grip4_speed`）19 张赛道，每图单次确定性评测求和（可加 `--sync-single` 顺带刷新对应单图榜） |
| `popular_tt` | 热门赛道最速（多图总时） | `5` 点 | 精选热门竞速赛道池（`popular_speed`，22 张纯竞速赛道），每图单次确定性评测求和；任一赛道未完赛即算失败 |
| `all_tt` | 全竞速图最速（141 图总时） | `20` 点 | 全部 141 张合规竞速图，每图单次确定性评测求和；任一赛道未完赛即算失败 |
| `battle_single` | 单图 8 车对抗（城镇高速公路） | `5` 点 | 最多 32 强活跃池，每日 `20:00 UTC+8` 连打 4 轮；新提交先免费跑单图计时评估准入，满 32 席时由池尾 8 席打 8 车升降级附加赛，模型长期留存 |
| `battle_classic` | 经典 12 图 8 车对抗（12 图轮换） | `5` 点 | 最多 32 强活跃池，每日 `20:00 UTC+8` 连打 4 轮；免费 12 图计时准入 + 满 32 席升降级附加赛，模型长期留存 |
| `battle_hard` | 困难 19 图 8 车对抗（19 图轮换） | `5` 点 | 最多 32 强活跃池，每日 `20:00 UTC+8` 连打 4 轮；免费 19 图计时准入 + 满 32 席升降级附加赛，模型长期留存 |
| `battle_popular` | 热门赛道 8 车对抗（热门赛道轮换） | `5` 点 | 最多 32 强活跃池，每日 `20:00 UTC+8` 连打 4 轮；免费热门赛道计时准入 + 满 32 席升降级附加赛，模型长期留存 |

- 对抗赛新提交免费跑对应计时赛评估（全图完赛即获入池候选资格，未完赛直接拒收不占对抗算力）；已在 32 强内的队伍提交新模型则原地替换并放宽不确定度快速重定级。
- **决策周期同价**：`stepDtMs` 选 `8 ms`、`16 ms`、`32 ms` 或其他任意合法值，各赛项扣点与上表完全相同，不随决策频率加价。
- **8 车对抗混跑**：不同 `stepDtMs` 的模型在同一个 32 强活跃池内同场混跑（不按 `stepDtMs` 分池，也不提供按 `stepDtMs` 的筛选），每队仅 1 台出战车；对抗榜「标记」列直接展示各车的 `stepDtMs`（如 `8ms` / `16ms` / `32ms`）。
- **明星邀请赛实时要求**：明星邀请赛（第 60 天的线上实时人机比赛）要求参赛模型能在比赛机上实时运行；达不到实时运行要求的模型无法参赛。通过离线评测的单步预算检查（`E2E P99 <= 5.0 ms`、单步硬杀 `60.0 ms`）不等于满足实时要求。
- 单图计时指定非默认赛道示例：`node arena/cli/rekart-arena.mjs upload ./my_submission --privacy standard --board single_tt --track forest_R02 --endpoint https://api.arena.rekart.racing`（如需硬件加密请改为 `--privacy confidential --expected-measurement <hex>`）。
- **大包二进制直传（4–64 MB 自动启用，双通道复用）**：小于等于 `4 MB` 的提交包走 `POST /v1/submissions` 快速通道；超过 `4 MB`（最高 `64 MB`）时 CLI 自动切换至 `POST /v1/submissions/uploads` 零 Base64 二进制分块直传或 R2 预签名 PUT（`standard` 与 `confidential` 在存储前缀、魔数校验与队列隔离上完全分离，断网可按块重试，也可用 `--binary-upload` 强制测试）。

### 自由选模、多赛复用与模型管理

1. **按榜单 / 单图完全自由选模选车**：
   - 10 项榜单与 `single_tt` 下 141 张单图各自独立计分——你可以给 `village_R01` 交专精模型 A、给 `mine_R02` 交专精模型 B、给 `popular_tt` 交通用模型 C、给 `battle_single` 交对抗特化模型 D，并可每次自由更换合法 `kartId`，互不覆盖。
   - **单包泛化边界**：单个提交包固定绑定 **1 辆车（`kartId`）+ 1 个主 `model.onnx`（+ 可选 `precompute.onnx`）**。因此单图榜支持逐图专精换车换模；多图综合榜（`weekly_tt` / `classic_tt` / `hard_tt` / `popular_tt` / `all_tt` / `battle_classic` / `battle_hard` / `battle_popular`）考核单个提交包 + 单辆车的跨图泛化能力（`precompute(trackWorld, vehicleSpec)` 提供 `trackWorld.id` 与赛道静态几何供包内自适应）。
2. **按决策周期分档 + 纯 AI 与 TAS 分轨保留（互不覆盖）**：同一队伍在同一计时榜上，每个 `stepDtMs` 档位（如 `8 ms` / `16 ms` / `32 ms`）分别保留该档最佳纯 `AI` 成绩，并与最佳 `TAS` 成绩分开保留，互不覆盖；切到「仅 AI」或「仅 TAS」筛选时各自保留最优记录。计时榜筛选仍只有「全部 / 仅 AI / 仅 TAS」，不提供按 `stepDtMs` 的筛选按钮；「标记」列展示各条成绩的 `stepDtMs`（如 `AI · 8ms`），原生 TAS 维持现有频率展示。
3. **零重复上传复用、列表查询、删除回滚与对抗出战切换**：
   ```sh
   # 查看本队已上传模型、评测状态与各对抗榜当前出战槽位
   node arena/cli/rekart-arena.mjs submissions

   # 将已上传模型直接报名其他榜单或单图（零重复上传，仅按目标榜单扣算力点）
   node arena/cli/rekart-arena.mjs enter <submissionId> --board classic_tt
   node arena/cli/rekart-arena.mjs enter <submissionId> --board single_tt --track forest_R02

   # 查看 / 切换 / 撤下各 8 车对抗榜当前出战模型（阶段 1 开放，切换已过审模型零扣点）
   node arena/cli/rekart-arena.mjs battle-slot --list
   node arena/cli/rekart-arena.mjs battle-slot --board battle_single --set <submissionId>
   node arena/cli/rekart-arena.mjs battle-slot --board battle_single --withdraw

   # 删除单条提交（若为计时榜当前记录，自动回滚至同队同轨次优已过审模型）
   node arena/cli/rekart-arena.mjs delete <submissionId>
   ```

---

## 6. 常见预检与上传错误码速查

| 错误码 | 原因 | 解决方法 |
|---|---|---|
| `ONNX_DISALLOWED_OP` / `ONNX_CUSTOM_DOMAIN_FORBIDDEN` | 模型含自定义算子或非白名单算子（如 `Einsum`/`Loop`） | 导出标准 Opset 17–21 图并改用标准 `MatMul`/`Gemm`/`Conv` 等算子 |
| `DYNAMIC_SHAPE_FORBIDDEN` | ONNX 输入或中间张量含动态维度 | 导出时固定 `batch_size = 1` 且关闭 `dynamic_axes` |
| `MACS_BUDGET_EXCEEDED` | 单步计算量超过 `100,000,000 MACs` | 裁剪网络宽度/通道数或改用更轻量的特征表示 |
| `FORBIDDEN_SAMPLER_IMPORT` | `sampler.mjs` 导入了 `fs`/`http`/`child_process` 等禁用模块 | 仅使用纯 JS/WASI 数学运算、传入的纯物理赛道数据与沙箱内只读 `queries` 工具 |
| `E2E_STEP_P99_EXCEEDED` / `E2E_STEP_HARD_KILL` | 采样 + 推理统一端到端 P99 超过 `5.0 ms`（或单步超时 `60.0 ms`） | 使用 `packed: true` WASM SIMD BVH 批量查询、复用预分配 TypedArray、或将重计算移至 `precompute` / `sampler.wasm` / `precompute.onnx` |
| `BANNED_KART_ID` / `UNKNOWN_KART_ID` | 使用了禁用车型或未登记车型编号 | 更换为 `official-hashes.json` 中的合法车型编号（试跑用 `demo_kart`） |
| `PRIVACY_MODE_REQUIRED` | 在线上传未显式传入 `--privacy` | 确认是否需要硬件加密后，显式传入 `--privacy standard`（不加密即跑）或 `--privacy confidential`（硬件加密每 24 小时批处理）；AI 助手不得自行代选 |
| `STANDARD_PRIVACY_ACK_REQUIRED` | 直接调用网关 API 走 `standard` 但未传 `standardPrivacyAcknowledged: true` | 使用官方 CLI `--privacy standard` 或在请求体显式传 `standardPrivacyAcknowledged: true` |
| `TEE_MEASUREMENT_MISMATCH` | 云端证明指纹与 `--expected-measurement` 不一致 | **立即停止上传**；核对开源评测机版本与 `arena/judge/SECURITY-PROOF.md` |
