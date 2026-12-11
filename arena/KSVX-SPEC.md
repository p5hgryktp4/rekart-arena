# `.ksvx` 开放回放与物理评估格式规范 (`ksvx/v1.0` / `ksvx/v1.1`)

**`.ksvx`**（Extended Kart Replay JSON）是 ReKart Arena 面向参赛者、引擎作者与观赛回放开放的**全精度、单字段内置版本号、支持任意采样频率与可选帧内按键事件流的 UTF-8 JSON 回放与物理对比标准格式**（当前规范支持 `"schema": "ksvx/v1.0"` 与向后兼容增量扩展 `"schema": "ksvx/v1.1"`）。

> **赛场步长 vs 格式频率**：ReKart Arena 官方比赛评测统一以 `16 ms`（`62.5 Hz`）运行，但 **`.ksvx` 格式本身不锁定 `16 ms`**——它原生支持任意固定频率（如 `16 ms / 62.5 Hz`、`16.6667 ms / 60 Hz`、`32 ms / 31.25 Hz`、`10 ms / 100 Hz`、`1 ms / 1000 Hz`、`100 ms / 10 Hz` 等）以及**变步长/不规则时间戳**（`timingMode: "variable"`、`stepDtMs: null`，以每帧浮点 `tMs` 为准），方便直接承载原版客户端采样、高帧率自研引擎或不同步长的跨引擎对比。

---

## 1. 为什么推出 `.ksvx`？（对比传统 `.ksv`）

传统 `.ksv` 是原版客户端用于观赛复播的紧凑二进制格式，**信息量过于有限，不足以作为可靠的物理引擎一致性评估基准**——因此在 ReKart Arena 中，`.ksv` 仅作为可选辅助格式供拥有原版客户端的观众自行回放研究；**所有正式全量遥测回放、跨引擎物理对比与差异举证统一使用 `.ksvx`**。

| 维度 | `.ksvx`（开放标准 · 推荐） | `.ksv`（辅助观赛复播） |
|---|---|---|
| 文件封装与版本控制 | 纯 UTF-8 JSON，顶层单字段内置版本号 `"schema": "ksvx/v1.0"`（`MAJOR.MINOR`） | 专有压缩二进制容器 |
| 采样频率与时间分辨率 | **任意采样频率**：支持任意正定步长（`stepDtMs` / `sampleRateHz`）及变步长浮点 `tMs`（`timingMode: "variable"`）；赛场默认输出 `16 ms`（`62.5 Hz`） | 固定粗采样 `100 ms`（`10 Hz`） |
| 坐标与姿态精度 | 完整 IEEE-754 浮点数 | 量化截断（XY `0.1 m`、Z `0.02 m`、四元数 `1e-4`） |
| **每步按键输入 (`mask`)** | **完整记录 7-bit 按键掩码**（可直接重放驱动任意物理引擎） | **无按键输入** |
| **3D 速度向量 (`vx/vy/vz`)** | **完整记录** | **无** |
| **集气与推进状态** | **`driftGauge` / `nitroSlots` / `exceedGauge` / `miniBoostReady` / `dualBoostReady` / `grounded` / `lapProgress`** | 仅少量粗粒度视觉状态位 |
| 多车 / 跨频率叠影 | 原生支持 `tt` / `battle` / `ghost`（1–8 车同轴叠放，支持不同频率轨迹按 `tMs` 实时对齐对比） | 仅原版联机录像格式 |
| 引擎溯源 | 显式声明 `engineId`、`engineSha256`、`coordinateFrame` | 无 |

---

## 2. 内置版本号与演进兼容规则

由于 `.ksvx` 后续可能随社区需求迭代，每个 `.ksvx` 文件顶层采用**单字段** `"schema": "ksvx/v<MAJOR>.<MINOR>"`（当前支持 `"ksvx/v1.0"` 与 `"ksvx/v1.1"`）统一承担格式标识与版本控制，不再额外冗余拆出 `format` 或 `version` 字段。

- **`"ksvx/v1.0"`**：基础 24 列全量遥测 + 每步 7-bit 按键掩码；不含帧内多事件边沿的常规回放默认继续输出 `"ksvx/v1.0"`。
- **`"ksvx/v1.1"`**：在保持全部 24 列语义与 `v1.0` 结构完全不变的前提下，新增可选的逐物理步帧内有序按键事件数组 `cars[i].frameEvents`（及 `cars[i].inputLog.frameEvents`），用于无损记录单帧内多次按键脉冲（如一帧内松开再按下油门）及按键先后顺序。

### 兼容性策略

| 版本变化 | 含义 | 解析器行为 |
|---|---|---|
| **`MINOR` 递增**（如 `ksvx/v1.0` → `ksvx/v1.1` → `ksvx/v1.2`） | 向后兼容的增量扩展（如 `v1.1` 新增可选 `frameEvents`，不改变现有 24 列语义） | **双向兼容**：当前编解码器原生支持 `ksvx/v1.0` 与 `ksvx/v1.1`；对更高次版本（如 `ksvx/v1.2`）前向兼容加载并输出非阻断提示；旧 `ksvx/v1.0` 解析器也可安全忽略 `frameEvents` 正常读取 `v1.1` 文件。 |
| **`MAJOR` 递增**（如 `ksvx/v1.x` → `ksvx/v2.0`） | 不兼容的破坏性变更 | **严格拒绝（fail-closed）**：`v1.x` 解析器直接报错并提示升级工具链，绝不静默误读。 |
| **简写 / 遗留格式** (`ksvx/v1` / `rekart-arena-replay/v1`) | 早期草案与 `.replay.json` | 解析器自动升级规范化为 `"ksvx/v1.0"` 并附升级提示。 |

---

## 3. 任意频率与时间轴模型 (`timingMode` / `stepDtMs` / `sampleRateHz`)

`.ksvx` 每一帧的第 `0` 列 `tMs` 都是精确的浮点毫秒时间戳（单调非递减，`>= 0`），因此可以无损表达两类时间轴：

1. **固定频率 (`timingMode: "fixed"`)**：
   - 适用于固定物理步长引擎（如赛场 `16 ms / 62.5 Hz`、`16.6667 ms / 60 Hz`、`32 ms / 31.25 Hz`、`10 ms / 100 Hz`、`8.3333 ms / 120 Hz`、`1 ms / 1000 Hz` 等）。
   - 生成器可以只提供 `stepDtMs`（合法范围 `[0.0001, 60000]` ms）或只提供 `sampleRateHz`，也可以两者同时提供（编解码器自动互相推导并校验 `stepDtMs * sampleRateHz ≈ 1000`）。
2. **可变频率 / 变步长 (`timingMode: "variable"`)**：
   - 适用于带帧率抖动的原版客户端实采轨迹、变帧率仿真器或事件触发日志。
   - 设置 `timingMode: "variable"`、`stepDtMs: null`、`sampleRateHz: null`（或省略两者，编解码器检测到 `tMs` 间隔不均匀时自动归类为 `"variable"`）。
   - 每一帧之间经过的真实步长为 `dtMs[i] = frames[i][0] - frames[i-1][0]`；3D 回放工坊与 `compare-ksvx.mjs` 均严格按每帧 `tMs` 进行二分定位、插值与逐步输入驱动。

### 跨频率自动对齐比对

当 `compare-ksvx.mjs` 比对两份不同采样频率的 `.ksvx`（例如原版客户端 `60 Hz` 轨迹 vs ReKart `62.5 Hz` 轨迹，或 `16 ms` vs `32 ms`）时：
- 时间戳逐帧一致时自动启用 **`exact-step`**（逐帧锁步零容差比对）；
- 频率不同或变步长时自动启用 **`time-aligned`**（在时间重叠区间内按 `tMs` 对连续物理量线性插值、对四元数执行最短路径归一化插值、对离散标志取最近帧），输出真实的物理轨迹误差而非错位帧对比。

---

## 4. 顶层 JSON 结构 (`"schema": "ksvx/v1.0"` / `"ksvx/v1.1"`)

```json
{
  "schema": "ksvx/v1.0",
  "replayId": "village_R01-tt-20261210-120000-ab12",
  "mode": "tt",
  "source": "recorded",
  "createdAt": "2026-12-10T04:00:00.000Z",
  "engineId": "rekart_phys",
  "engineSha256": "<64-hex-or-empty>",
  "trackId": "village_R01",
  "laps": 2,
  "timingMode": "fixed",
  "stepDtMs": 16,
  "sampleRateHz": 62.5,
  "durationMs": 12800,
  "coordinateSpace": "web-track",
  "coordinateFrame": "native",
  "transform": {
    "centerX": 0,
    "centerY": 0,
    "groundZ": 0,
    "mirrorX": false
  },
  "frameFields": [
    "tMs", "x", "y", "z",
    "qw", "qx", "qy", "qz",
    "vx", "vy", "vz", "speedKmh",
    "mask", "driftGauge", "nitroSlots",
    "boostActive", "miniBoostReady", "dualBoostReady",
    "exceedGauge", "exceedActive",
    "drifting", "grounded", "lap", "lapProgress"
  ],
  "cars": [
    {
      "carIndex": 0,
      "label": "starter-rule-bot",
      "team": "starter-rule-bot",
      "kartId": "demo_kart",
      "color": "#3b82f6",
      "finished": false,
      "finishMs": null,
      "finalLap": 0,
      "finalLapProgress": 0.42,
      "totalDistance": 612.4,
      "maxSpeedKmh": 248.5,
      "avgSpeedKmh": 191.2,
      "frames": [
        [0, 0, 0, 0.25, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0]
      ],
      "debugPrimitives": []
    }
  ],
  "meta": {
    "collisionEvents": 0,
    "draftSteps": 0
  }
}
```

### 顶层字段说明

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `schema` | `string` | 是 | 格式与内置版本单字段标识 `"ksvx/v1.0"` 或 `"ksvx/v1.1"`（格式 `ksvx/v<MAJOR>.<MINOR>`；原生支持 `v1.0` / `v1.1`，前向兼容 `ksvx/v1.x`，并向后兼容升级 `ksvx/v1` 与旧版 `rekart-arena-replay/v1`）。 |
| `replayId` | `string` | 是 | 1–120 位安全标识符（`[A-Za-z0-9._-]`，不可含 `..` 或路径分隔符）。 |
| `mode` | `string` | 是 | `"tt"`（单车计时）、`"battle"`（2–8 车碰撞对抗）或 `"ghost"`（2–8 车无碰撞同轴叠影，支持跨引擎/跨频率对比）。 |
| `source` | `string` | 推荐 | 录制来源标签，如 `"recorded"`、`"ksvx-compare"`、`"external-engine"`、`"official-client"`、`"ksv"`。 |
| `createdAt` | `string` | 推荐 | ISO-8601 UTC 时间戳。 |
| `engineId` | `string` | 是 | 产出该录像的引擎标识（如 `"rekart_phys"`、`"kartsim"`、`"official_client"` 或参赛者自定义引擎 ID）。 |
| `engineSha256` | `string` | 选填 | 引擎二进制或版本的 SHA-256 哈希，便于版本溯源。 |
| `trackId` | `string` | 是 | 赛道 ID（如 `"village_R01"`、`"demo_oval"`）。 |
| `laps` | `integer` | 是 | 赛道总圈数（正整数）。 |
| `timingMode` | `string` | 推荐 | `"fixed"`（固定频率）或 `"variable"`（变步长，以每帧 `tMs` 为准）；省略时自动按 `stepDtMs`/`sampleRateHz` 或帧间 `tMs` 推断。 |
| `stepDtMs` | `number \| null` | 条件 | 固定频率时的名义帧间隔（ms，任意正数 `[0.0001, 60000]`，赛场默认 `16`）；变步长时为 `null`。 |
| `sampleRateHz` | `number \| null` | 选填 | 固定频率时的名义采样率（Hz，`1000 / stepDtMs`，如 `31.25`、`60`、`62.5`、`100`）；变步长时为 `null`。 |
| `durationMs` | `number` | 是 | 录像总时长（毫秒，可为浮点数）。 |
| `coordinateSpace` | `string` | 是 | `"native"`（原始赛道世界坐标）、`"web-track"`（经 `transform` 居中偏移）或 `"raw-ksv"`。 |
| `coordinateFrame` | `string` | 是 | `"native"`（右手 Z-up，车头朝 `-Y`、左 `+X`、上 `+Z`，推荐）或 `"web-mirrored"`（旧版 X 轴镜像）。 |
| `transform` | `object \| null` | 选填 | `{ centerX, centerY, groundZ, mirrorX }`，用于将坐标统一映射到 3D 场景。 |
| `frameFields` | `string[24]` | 是 | 固定 24 列字段名数组（见第 5 节）。 |
| `cars` | `Car[1..8]` | 是 | 1 至 8 辆车的元信息、逐帧数组 `frames`，以及可选 `frameEvents`（`ksvx/v1.1` 帧内有序按键事件）。 |
| `meta` | `object` | 选填 | 扩展元信息（如碰撞计数、尾流步数、测试说明、原版客户端版本号等）。 |

---

## 5. 24 列逐帧元组规格 (`cars[i].frames[f]`)

每帧为一个固定长度 **24** 的有限数值数组（严禁 `NaN` / `Infinity`），`tMs` 必须单调非递减（允许浮点毫秒与变步长）：

| 列索引 | 字段名 | 类型 / 单位 | 说明 |
|---:|---|---|---|
| `0` | `tMs` | `number` (ms) | 相对发车 GO 的经过时间（`>= 0`，支持任意频率与小数毫秒） |
| `1` | `x` | `number` (m) | 位置 X（右手 Z-up，驾驶员左侧为 `+X`） |
| `2` | `y` | `number` (m) | 位置 Y（车头初始方向为 `-Y`） |
| `3` | `z` | `number` (m) | 位置 Z（竖直向上 `+Z`） |
| `4` | `qw` | `number` | 车身姿态单位四元数 `W`（顺序 `[w, x, y, z]`） |
| `5` | `qx` | `number` | 车身姿态单位四元数 `X` |
| `6` | `qy` | `number` | 车身姿态单位四元数 `Y` |
| `7` | `qz` | `number` | 车身姿态单位四元数 `Z` |
| `8` | `vx` | `number` (m/s) | 世界坐标速度 X |
| `9` | `vy` | `number` (m/s) | 世界坐标速度 Y |
| `10` | `vz` | `number` (m/s) | 世界坐标速度 Z |
| `11` | `speedKmh` | `number` (km/h) | 车辆速度标量（km/h） |
| `12` | `mask` | `integer` (`0..127`) | 7-bit 按键掩码（见下表），记录推进到该帧所施加的操作 |
| `13` | `driftGauge` | `number` | 当前漂移集气值 |
| `14` | `nitroSlots` | `integer` (`0..3`) | 当前可用氮气槽数量 |
| `15` | `boostActive` | `0 \| 1` | 当前是否处于任意加速状态（小喷/双喷/氮气/加速带等） |
| `16` | `miniBoostReady` | `0 \| 1` | 小喷可触发窗口是否开启 |
| `17` | `dualBoostReady` | `0 \| 1` | 双喷可触发窗口是否开启 |
| `18` | `exceedGauge` | `number` | V1 / X 超载（Exceed）充能值 |
| `19` | `exceedActive` | `0 \| 1` | V1 / X 超载推进是否激活 |
| `20` | `drifting` | `0 \| 1` | 是否处于漂移状态 |
| `21` | `grounded` | `0 \| 1` | 车轮是否接地 |
| `22` | `lap` | `integer` | 当前圈数计数 |
| `23` | `lapProgress` | `number` (`0..1`) | 沿赛道中心线的归一化圈进度 |

### `mask`（第 12 列）7-bit 按键掩码定义

| Bit | 掩码值 | 按键 | 含义 |
|---:|---:|---|---|
| 0 | `1` | `UP` | 油门前进 / 触发小喷 |
| 1 | `2` | `DOWN` | 刹车 / 倒车 |
| 2 | `4` | `LEFT` | 左转向 |
| 3 | `8` | `RIGHT` | 右转向 |
| 4 | `16` | `SHIFT` | 漂移 |
| 5 | `32` | `CTRL` | 氮气道具 / 手动双喷 |
| 6 | `64` | `EXCEED_X` | V1 超载（`X`） |

---

## 5.1 可选帧内按键事件流 (`ksvx/v1.1` · `cars[i].frameEvents`)

对于原版客户端高频采样或需要在单个物理步内表达**多次按键脉冲 / 精确先后顺序**（例如同帧内先松开再按下 `UP` 触发小喷，或同帧内按序触发 `UP` 与 `CTRL`）的回放，可在每辆车对象上附加可选字段 `cars[i].frameEvents`（或同步附于 `cars[i].inputLog.frameEvents`），并将顶层 `schema` 标为 `"ksvx/v1.1"`。

> **与赛场提交接口的区别**：ReKart Arena 官方比赛评测的 Bot 提交契约（`arena/SUBMISSION-GUIDE.md`）保持每 `16 ms` 输出 1 个 7-bit `mask` 不变；`frameEvents` 仅用于 `.ksvx` 开放回放与跨引擎高保真物理对账。

### 结构与校验规则

- **步对齐长度**：`cars[i].frameEvents` 为二维数组，长度必须严格等于 `Math.max(0, cars[i].frames.length - 1)`。索引 `s` 对应从 `frames[s]` 推进到 `frames[s + 1]` 这一物理步之前派发的有序按键边沿列表（若存在 `cars[i].inputLog.frameEvents`，其长度须与 `inputLog.masks.length` 一致，且回放提取时优先读取 `inputLog.frameEvents`）。
- **单步上限**：每个物理步最多包含 **64** 条事件（`KSVX_ACTION_EVENT_MAX_PER_FRAME = 64`）；无事件步写空数组 `[]`。
- **单条事件对象 `{ action, down, timeMs? }`**：
  - `action`（必填，`integer`）：动作编号，仅允许集合 `{0, 1, 2, 3, 4, 5, 8}`（见下表）。
  - `down`（必填，`boolean`）：`true` 表示按下边沿，`false` 表示松开边沿。
  - `timeMs`（选填，`uint32` 整数 `0..4294967295`）：事件发生时的毫秒时间戳，用于溯源记录。
- **向后兼容回退**：无论是否携带 `frameEvents`，`frames[f][12]`（`mask`）都必须保持该步结束时的准确 7-bit 按键状态，以便旧版 `ksvx/v1.0` 解析器或不消费帧内事件的引擎仍可正常重放。

### `frameEvents` 动作编号映射 (`action`)

| `action` | 对应按键 | 对应 `mask` 位 | 含义 |
|---:|---|---:|---|
| `0` | `LEFT` | `4` (Bit 2) | 左转向 |
| `1` | `RIGHT` | `8` (Bit 3) | 右转向 |
| `2` | `UP` | `1` (Bit 0) | 油门前进 / 触发小喷 |
| `3` | `DOWN` | `2` (Bit 1) | 刹车 / 倒车 |
| `4` | `SHIFT` | `16` (Bit 4) | 漂移 |
| `5` | `CTRL` | `32` (Bit 5) | 氮气道具 / 手动双喷 |
| `8` | `EXCEED_X` | `64` (Bit 6) | V1 超载（`X`） |

示例片段（某单步内先松开 `UP` 再立即按下 `UP` 触发小喷，同时保持 `mask` 完备）：

```json
{
  "schema": "ksvx/v1.1",
  "cars": [
    {
      "carIndex": 0,
      "frames": [
        [0, 0, 0, 0.25, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0],
        [16, 0, -0.5, 0.25, 1, 0, 0, 0, 0, -31.2, 0, 112.3, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0.01]
      ],
      "frameEvents": [
        [
          { "action": 2, "down": false },
          { "action": 2, "down": true }
        ]
      ]
    }
  ]
}
```

### 跨引擎回放接入

- `extractKsvxInputTimeline()` 在检测到 `frameEvents` 时，会在每个时间步对象上附加 `actionEvents` 数组；
- `compare-ksvx.mjs` 与 `arena-engine-adapter.js` 会将其透传至 `engine.step(dtMs, mask7Bit, { actionEvents })`；未实现 `stepOpts.actionEvents` 的外部引擎适配器可忽略第 3 参数，回退消费 `mask7Bit`。

---

## 6. 使用 `.ksvx` 进行引擎评估与跨引擎对比

**官方原版客户端是唯一权威物理基准；ReKart 不是绝对权威引擎。** 任何参赛者或引擎作者都可以基于 `.ksvx`（任意频率或变步长）执行开放评估：

```sh
# 1. 在本地 3D 回放工坊导入 / 导出 .ksvx
node arena/cli/rekart-arena.mjs dashboard
# 或命令行直接导入 .ksvx：
node arena/cli/rekart-arena.mjs replay --ksvx ./my-run.ksvx --pack ./.rekart-arena-cache

# 2. 直接对比任意两份 .ksvx（支持同频 exact-step 或跨频 time-aligned 自动对齐）
node arena/cli/rekart-arena.mjs compare-ksvx \
  --ref ./official-60hz.ksvx \
  --candidate ./rekart-16ms.ksvx \
  --emit-ghost-ksvx ./visual-diff.ksvx \
  --out ./ksvx-diff-report.json

# 3. 从参考 .ksvx 提取按时间戳驱动的按键序列，同时驱动 ReKart 与你的自研引擎做三方对比
node arena/cli/rekart-arena.mjs compare-ksvx \
  --ref ./reference.ksvx \
  --byoa-pack ./.rekart-arena-cache \
  --compare-engine ./my-engine-adapter.mjs \
  --emit-ghost-ksvx ./three-way-ghost.ksvx \
  --out ./three-way-report.json
```

生成的 `three-way-ghost.ksvx` 可直接拖入本地 **3D 回放工坊**（或上传至官网 `#/replays` 的本地浏览器检验工具），在 3D 视图里逐帧观察各引擎车影的分叉位置、姿态差异与遥测曲线。

---

## 7. 合规与体量约束

- **体积上限**：单文件 `<= 32 MB`，最多 `8` 辆车，每车最多 `300,000` 帧（满足高频 120 Hz–1000 Hz 采样场景）。
- **零商业资产红线**：`.ksvx` 仅允许包含纯数值运动轨迹、按键掩码、状态遥测与公开赛道/车型 ID。**严禁**在 `.ksvx` 或 `meta` 中夹带任何官方客户端二进制、贴图/模型/音频、解密密钥或商业车辆参数表。
- **参考编解码器**：唯一权威校验与编解码实现见 [`arena/verify-physics/ksvx-codec.mjs`](./verify-physics/ksvx-codec.mjs)（零外部依赖，Node.js 与浏览器通用）。
