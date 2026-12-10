# ReKart Arena 模型与采样函数提交与上传指南 (`arena/SUBMISSION-GUIDE.md`)

本指南面向参赛开发者及本地 AI 编程助手，提供将自研 **采样函数 (`sampler.mjs` / `sampler.wasm`)** 与 **ONNX 模型 (`model.onnx`)** 组装、本地预检、打包并在验证硬件证明后完成零知识加密上传的完整工具与接口规范。

<!-- COMPATIBILITY-NOTICE:START -->
> **兼容性与非官方免责声明（Compatibility & Non-Affiliation Notice）**
>
> - **兼容目标客户端**：本项目的正式赛道与车辆物理数据格式兼容 **《跑跑卡丁车》（Crazyracing KartRider）经典 PC 版客户端**（指经典端 PC 客户端，**非**《跑跑卡丁车：漂移 / KartRider: Drift》，也**非**移动端手游版）。
> - **非官方免责声明**：ReKart Arena 为独立非官方社区开源项目，与 Nexon、世纪天成及其关联方无任何隶属、授权或背书关系；文中提及的第三方产品名称仅用于说明数据格式兼容性，所有商标均归其各自权利人所有。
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
4. 纯 JS ONNX Protobuf 静态审计（Opset `17..21`、官方算子白名单、全静态具体维度、禁止 `FunctionProto`/`Einsum`、MACs `<= 36,000,000`、`obsBytes <= 64 KB`、`hiddenStateBytes <= 16 KB`）；
5. 真实 `rekart_phys.wasm` 实跑 64 步（约 2 秒）验证采样耗时（P99 `<= 0.5 ms`、硬杀 `3.0 ms`）、端到端推理耗时与两次重放逐帧确定性校验。

> **注意：`verify` 仅做 64 步合规与预算预检，不代表模型能够完整跑完赛道。** 打包上传前，请务必用 `rekart-arena replay` 在本地正式赛道上跑满多圈，确认 `finished: true`、`lapsCompleted`、`finishTimeMs` 与 `distanceMeters` 均达标：
>
> ```sh
> node arena/cli/rekart-arena.mjs replay \
>   --submission ./my_submission \
>   --pack ./.rekart-arena-cache \
>   --track village_R01 \
>   --steps 9000 \
>   --no-serve \
>   --json
> ```

### 第 3 步：打包标准压缩包 (`pack`)

```sh
node arena/cli/rekart-arena.mjs pack ./my_submission --out ./submission.zip
```

### 第 4 步：核验硬件指纹并本地加密上传 (`upload` / `submit`)

`upload` 是 `submit` 的别名，**支持直接传入提交目录 `./my_submission` 或已打包的 `./submission.zip`**（传入目录时会自动先跑 `verify` 并打包）。无论离线模式还是在线上传模式，**明文模型与采样源码永远不会离开你的电脑**：

#### A. 开赛后在线加密上传（`--endpoint` 模式）

先通过官网（https://arena.rekart.racing/#/leaderboard 邮箱验证码，无需 GitHub 账号；也可选 GitHub 登录）或终端命令行完成匿名报名，下载 `.rekart-arena.env` 放入仓库根目录即可自动领取并加载你的团队上传令牌 `REKART_ARENA_TOKEN`：

```sh
# 方式 1（推荐）：在官网 https://arena.rekart.racing/#/leaderboard 用常用邮箱收 6 位验证码报名，下载 .rekart-arena.env 放到仓库根目录
# 方式 2：终端匿名报名并签发 90 天 REKART_ARENA_TOKEN（可选 --email 走邮箱验证码，或默认走 GitHub Device Flow；均不保存也不公开邮箱/用户名）
node arena/cli/rekart-arena.mjs register --team my-team --bio "Local RL bot" --save-env ./.rekart-arena.env

# 将团队令牌与你从开源评测机复现构建算出的唯一镜像指纹写入环境变量：
export REKART_ARENA_TOKEN="<your-team-api-token>"
export REKART_ARENA_EXPECTED_MEASUREMENT="<64-hex-sha256-or-96-hex-sha384>"

# 一键完成：本地预检 -> 打包 -> 拉取远端硬件证明 -> 逐位核验镜像指纹 -> 本地加密 -> 仅上传密文信封
node arena/cli/rekart-arena.mjs upload ./my_submission \
  --endpoint https://api.arena.rekart.racing \
  --board classic_tt \
  --out ./receipt-encrypted-bundle.json
```

- 加 `--dry-run` 可在本地跑完远端证明拉取、指纹核验与本地加密全流程，但**不发出上传 POST 请求**，方便上线前自测。
- 除本机 `http://127.0.0.1` / `http://localhost` 调试地址外，强制要求 `https://`，并在核验失败时当场拒传（fail-closed）。

#### B. 离线加密封装（筹备期 / 自建评测机验证）

```sh
node arena/cli/rekart-arena.mjs submit ./submission.zip \
  --attestation ./attestation.json \
  --expected-measurement <64-hex-sha256-or-96-hex-sha384> \
  --out ./encrypted-bundle.json
```

完整硬件证明验证步骤与云端芯片证书链说明见 [`arena/judge/SECURITY-PROOF.md`](./judge/SECURITY-PROOF.md)。

---

## 2. 提交目录结构与 `manifest.json` 规范

标准提交目录（或 `submission.zip` 根目录）包含以下核心文件（总压缩体积 `<= 32 MB`）：

```text
my_submission/
├── manifest.json     # 提交清单（schema: "rekart-arena-submission/v2"）
├── sampler.mjs       # 前置采样函数（ESM；或 WASI sampler.wasm）
└── model.onnx        # 标准 ONNX 推理模型（Opset 17..21）
```

完整 `manifest.json` 示例：

```json
{
  "schema": "rekart-arena-submission/v2",
  "team": "my-team",
  "engineId": "rekart_phys",
  "kartId": "demo_kart",
  "stepDtMs": 32,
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
| `team` | 1–64 字符，须以字母或数字开头，仅允许 `[a-zA-Z0-9._-]` 且不可含 `..` |
| `engineId` | `"rekart_phys"`（主榜）或 `"kartsim"`（独立分榜，严禁混排） |
| `kartId` | 官方合法车型编号（字符串）；严禁内联任何自定义车辆物理参数对象 |
| `stepDtMs` | 固定 `32`（`31.25 Hz`） |
| `speedTier` | 固定 `"official_default"` |
| `sampler` | `{ "path": "sampler.mjs" \| "sampler.wasm", "format": "mjs" \| "wasi" }` |
| `model` | `{ "path": "model.onnx", "opset": 17..21 }` |
| `obsBytes` | 单步采样输出张量字节数（`1 .. 65536`，即 `<= 64 KB`） |
| `hiddenStateBytes` | 可选循环隐状态总字节数（`0 .. 16384`，即 `<= 16 KB`） |
| `declaredTas` | 可选布尔值；若为 `true`，计时赛直接标记为 `TAS` |

---

## 3. 采样函数契约 (`sampler.mjs`)

`sampler.mjs` 在物理断网、无文件系统访问权限的独立子进程中运行，必须导出纯确定性函数（不得使用非确定性随机数或外部 I/O）。

赛事采用 **Data-First（数据优先）+ 沙箱内零 IPC 可选查询库** 架构：保持无头纯物理（不提供原始像素画面）与单步 `0.5 ms` 预算，同时把**完整脱敏纯物理赛道世界**直接送入沙箱——**做不做射线、打多少层、自建空间索引还是离线烘焙查找表，全部由参赛者自由决定**。

```js
/**
 * 赛道载入时调用一次（可选）：
 * 接收完整脱敏静态物理赛道世界 `trackWorld`，可离线构建 BVH / SDF / 最优线 / 局部查找表。
 * 耗时 <= 2000 ms，缓存 <= 64 MB。
 * 可选返回 `subscribe` 声明是否需要每步接收完整动态障碍三角形（默认仅传轻量 AABB + 速度）。
 */
export function precompute(trackWorld) {
  // trackWorld: {
  //   positions: Float32Array,    // 静态可碰撞面 + 事件触发面世界坐标顶点 (Z-up)
  //   indices: Uint32Array,       // 三角索引（已对齐右手世界法向，已剔除纯装饰模型与全部美术信息）
  //   triMeshIds: Uint16Array,    // 每个三角形对应的 meshes[] 索引
  //   meshes: [...],              // 每组纯物理元数据：layer, surfaceCode, specialSurface, railSurfaceId, eventKind, eventParams, bounds, collidable, movable
  //   courseGraph: {              // 完整赛道拓扑图（含全部岔路/近道分支 next[]/prev[]、过门左右边界与宽度 gate.width、复位面）
  //     startElementId, finishElementId, elements, resetTriangles
  //   },
  //   routeSections, bounds, startPose, laps
  // }
  return {
    cacheBytes: 0,
    subscribe: {
      dynamicObstacleTriangles: false, // 设为 true 时，每步额外传入完整动态障碍三角形 Float32Array
    },
  };
}

/**
 * 每 32 ms 物理步调用一次（必选）：
 * 返回固定大小的 Float32Array / TypedArray（字节数须与 manifest.obsBytes 一致，<= 64 KB）。
 * P99 耗时 <= 0.5 ms（单步超时 3.0 ms 硬杀）；自定义代码与内置查询库均在沙箱内统一计入该 0.5 ms 预算。
 * 可完全不调用 `queries`（零射线模式，懒加载 BVH 零开销）。
 */
export function sample(frameState, queries, opponents = [], dynamicWorld = null) {
  const obs = new Float32Array(16);
  // ... 自由构造任意特征向量、2D/3D 栅格、局部点云或无射线查表特征 ...
  return obs;
}
```

### 可用输入边界

1. **`frameState`（`rekart-arena-public-frame/v2`，Z-up 右手坐标系）**：
   - 位姿与运动学：`timeMs`、`position [x,y,z]`、`velocity [vx,vy,vz]`、`angularVelocity [wx,wy,wz]`、`orientation [w,x,y,z]`、`forward`、`right`、`up`、`speedKmh`、`forwardSpeed`、`lateralSpeed`、`steerAngleRad`
   - 漂移、氮气与超载：`grounded`、`drifting`、`driftGauge`、`nitroSlots`、`boostActive`、`boostRemainingMs`、`miniBoostReady`、`miniBoostWindowMs`、`miniBoostActiveMs`、`dualBoostActive`、`exceedGauge`、`exceedActive`
   - 接触与进度：`wallContact`、`wallContactCount`、`groundSurfaceCode`、`groundEventKind`、`courseElementId`、`lap`、`lapProgress`、`finished`
2. **`trackWorld`（静态，开赛前传入 `precompute`）与 `dynamicWorld`（动态，每步第 4 参数）**：
   - 静态：仅含参与物理碰撞的赛道三角网格 + 事件触发面（加速带、跳板、特殊路面、重置区等，已剥离装饰模型、贴图、UV 与原版名称），外加完整含近道岔路的 `courseGraph`；
   - 动态：`dynamicWorld.dynamicObstacles`（默认每步提供全部动态障碍物的紧凑 `min/max/center/velocity` AABB 列表；在 `precompute` 声明 `subscribe: { dynamicObstacleTriangles: true }` 后额外提供精确世界坐标三角形 `triangles` 与 `velocities`）、`movableSurfaces`（活动桥/移动路面实时三角形与速度）、`eventZones`（动态事件触发面）。
3. **`queries`（可选沙箱内零 IPC 几何库，无“单次最近命中”和“调用次数”硬卡）**：
   - **完全可选**：不调用任何方法时，内置空间索引（BVH）不会构建，零额外耗时与内存；
   - **多命中射线 & 高度场**：
     - `queries.queryRaysBatch(origins, dirs, maxDist, optsOrFlags)`（支持 `allHits: true`、`layerMask`、`maxHitsPerRay`）与快捷方式 `queries.queryRaysAllBatch(origins, dirs, maxDist, opts)`——按距离返回沿途全部命中（天然穿透立交桥多层与事件面），每条命中均携带 `layer`、`surfaceCode`、`specialSurface`、`railSurfaceId`、`eventKind`、`velocity`；
     - `queries.queryHeightfieldBatch(points, { zRefOffset, maxDrop, allHits, zMin, zMax, layerMask })`——支持单层或 `allHits: true` 多层高度切片；
   - **非射线几何原语**：
     - `queries.queryAabbTriangles(min, max, opts)`：返回局部包围盒内所有静态/动态三角形及语义；
     - `queries.querySphereOverlap(center, radius, opts)`：返回球体半径内按距离排序的所有表面接触点；
     - `queries.queryNearestPoint(point, { maxDist, layerMask })`：查询任意点到赛道/障碍的精确最近表面点与法向；
     - `queries.queryCourseNearest(point, { allBranches })` & `queries.queryCourseGraph()`：支持主线或全岔路近道拓扑投影。
4. **`opponents`（第 3 参数，公开对手状态数组，亦同步于 `dynamicWorld.opponents`）**：
   - 单车计时赛（Time Trial）和本地单车预检固定为空数组 `[]`；
   - 8 车对抗赛传入除己方外其余车辆的公开状态对象数组，每辆车包含：`slotIndex`、`position [x,y,z]`、`orientation [w,x,y,z]`、`velocity [vx,vy,vz]`、`speedKmh`、`lap`、`lapProgress`、`finished`（绝不包含对手按键、集气、氮气槽或模型内部状态）。

参考实现：
- 零训练规则示例：[`arena/starter-kit/01_rule_bot/sampler.mjs`](./starter-kit/01_rule_bot/sampler.mjs)
- 36 维特征向量采样：[`arena/starter-kit/03_rl_vecenv/sampler.mjs`](./starter-kit/03_rl_vecenv/sampler.mjs)
- 局部 2D 栅格张量采样：[`arena/starter-kit/03_rl_vecenv/sampler_2d_grid.mjs`](./starter-kit/03_rl_vecenv/sampler_2d_grid.mjs)

---

## 4. 模型契约 (`model.onnx`) 与硬上限

- **标准格式**：ONNX Opset `17..21`（IR `4..12`），所有输入/输出张量必须为**具体静态正整数维度**（禁止 `-1` / 符号动态维度），仅允许官方 `ai.onnx` 算子白名单（禁止 CustomOp、`Loop`/`Scan`、`Einsum`、`FunctionProto`）。
- **输出动作空间**：主输出为 7 维按键信号（`logits > 0` 或概率 `> 0.5` 触发），依次对应 7-bit 按键掩码 `0x7F`：
  - `0`: `UP`（前进 / 小喷） · `1`: `DOWN`（刹车 / 倒车） · `2`: `LEFT`（左转） · `3`: `RIGHT`（右转） · `4`: `SHIFT`（漂移） · `5`: `CTRL`（氮气） · `6`: `EXCEED_X`（V1 氮气超载）。
- **可选循环隐状态**：允许额外的状态输入/输出张量（如 GRU/LSTM 隐状态），总大小 `<= 16 KB`（`16,384` 字节）。
- **硬性算力预算**：单步乘加 `<= 36,000,000 MACs`、单核推理 P99 `<= 2.0 ms`、端到端 P99 `<= 2.5 ms`（单步硬杀 `8.0 ms`）、整包压缩体积 `<= 32 MB`。

---

## 5. 榜单键 (`--board`)、赛制与每日算力额度

讨论期结束后，离线计时赛与在线 8 车对抗赛同步常驻开放（不设截止日），每月末 `24:00 (UTC+8)` 冻结归档当月榜单与 6 档段位（王者 / 钻石 / 铂金 / 黄金 / 白银 / 青铜；样本较少时自动从高往低排）。

每队每日拥有 **100 算力点**：

| `--board` 值 | 对应榜单 | 每次提交扣点 | 说明 |
|---|---|---|---|
| `single_tt` | 单图最速（主推 `village_R01` · 支持全部 141 张竞速图） | `1` 点 | 离线计时赛，可传 `--track <trackId>` 指定任意竞速赛道（默认 `village_R01`），允许 TAS（自动打标） |
| `weekly_tt` | 每周随机 3 图最速 | `2` 点 | 每周一 `00:00 (UTC+8)` 自动无放回抽选 3 张竞速图，任一图 10 次均未完赛即算失败 |
| `classic_tt` | 经典竞速随机最速（12 图总时） | `5` 点 | 每图跑 10 次取最快求和；任一赛道 10 次均未完赛即算失败 |
| `hard_tt` | 困难图随机最速（19 图总时） | `5` 点 | 官方困难图随机（`grip4_speed`）19 张赛道，每图 10 次取最快求和 |
| `all_tt` | 全竞速图最速（141 图总时） | `20` 点 | 全部 141 张合规竞速图，每图跑 10 次取最快成绩；任一赛道 10 次均未完赛即算失败 |
| `battle_single` | 单图 8 车对抗（城镇高速公路） | `5` 点 | 最多 32 强活跃池，每日 6 轮；新提交先免费跑单图计时评估准入，满 32 席时由池尾 8 席打 8 车升降级附加赛，密文长期留存 |
| `battle_classic` | 经典 12 图 8 车对抗（12 图轮换） | `5` 点 | 最多 32 强活跃池，每日 6 轮；免费 12 图计时准入 + 满 32 席升降级附加赛，密文长期留存 |
| `battle_hard` | 困难 19 图 8 车对抗（19 图轮换） | `5` 点 | 最多 32 强活跃池，每日 6 轮；免费 19 图计时准入 + 满 32 席升降级附加赛，密文长期留存 |

- 对抗赛新提交免费跑对应计时赛评估（全图完赛即获入池候选资格，未完赛直接拒收不占对抗算力）；已在 32 强内的队伍提交新模型则原地替换并放宽不确定度快速重定级。
- 单图计时指定非默认赛道示例：`node arena/cli/rekart-arena.mjs upload ./my_submission --board single_tt --track forest_R02 --endpoint https://api.arena.rekart.racing --expected-measurement <hex>`。

---

## 6. 常见预检与上传错误码速查

| 错误码 | 原因 | 解决方法 |
|---|---|---|
| `ONNX_DISALLOWED_OP` / `ONNX_CUSTOM_DOMAIN_FORBIDDEN` | 模型含自定义算子或非白名单算子（如 `Einsum`/`Loop`） | 导出标准 Opset 17–21 图并改用标准 `MatMul`/`Gemm`/`Conv` 等算子 |
| `DYNAMIC_SHAPE_FORBIDDEN` | ONNX 输入或中间张量含动态维度 | 导出时固定 `batch_size = 1` 且关闭 `dynamic_axes` |
| `MACS_BUDGET_EXCEEDED` | 单步计算量超过 `36,000,000 MACs` | 裁剪网络宽度/通道数或改用更轻量的特征表示 |
| `FORBIDDEN_SAMPLER_IMPORT` | `sampler.mjs` 导入了 `fs`/`http`/`child_process` 等禁用模块 | 仅使用纯 JS/WASM 数学运算、传入的纯物理赛道数据与沙箱内只读 `queries` 工具 |
| `SAMPLER_LATENCY_EXCEEDED` | 采样单步 P99 超过 `0.5 ms` | 复用预分配 `Float32Array`、减少冗余射线并将静几何索引移至 `precompute` |
| `BANNED_KART_ID` / `UNKNOWN_KART_ID` | 使用了禁用车型或未登记车型编号 | 更换为 `official-hashes.json` 中的合法车型编号（试跑用 `demo_kart`） |
| `TEE_MEASUREMENT_MISMATCH` | 云端证明指纹与 `--expected-measurement` 不一致 | **立即停止上传**；核对开源评测机版本与 `arena/judge/SECURITY-PROOF.md` |
