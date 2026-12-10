# `.ksvx` 开放回放与物理评估格式规范 (`ksvx/v1`)

**`.ksvx`**（Extended Kart Replay JSON）是 ReKart Arena 面向参赛者、引擎作者与观赛回放开放的**全精度 UTF-8 JSON 回放与物理对比标准格式**（schema：`ksvx/v1`）。

---

## 1. 为什么推出 `.ksvx`？（对比传统 `.ksv`）

传统 `.ksv` 是原版客户端用于观赛复播的紧凑二进制格式，**信息量过于有限，不足以作为可靠的物理引擎一致性评估基准**——因此在 ReKart Arena 中，`.ksv` 仅作为可选辅助格式供拥有原版客户端的观众自行回放研究；**所有正式全量遥测回放、跨引擎物理对比与差异举证统一使用 `.ksvx`**。

| 维度 | `.ksvx`（开放标准 · 推荐） | `.ksv`（辅助观赛复播） |
|---|---|---|
| 文件封装 | 纯 UTF-8 JSON（易读、零二进制密钥、任意语言可读写） | 专有压缩二进制容器 |
| 时间分辨率 | 完整物理步长 **`32 ms`**（`31.25 Hz`，支持任意正步长） | 仅 `100 ms`（`10 Hz`） |
| 坐标与姿态精度 | 完整 IEEE-754 浮点数 | 量化截断（XY `0.1 m`、Z `0.02 m`、四元数 `1e-4`） |
| **每步按键输入 (`mask`)** | **完整记录 7-bit 按键掩码**（可直接重放驱动任意物理引擎） | **无按键输入** |
| **3D 速度向量 (`vx/vy/vz`)** | **完整记录** | **无** |
| **集气与推进状态** | **`driftGauge` / `nitroSlots` / `exceedGauge` / `miniBoostReady` / `dualBoostReady` / `grounded` / `lapProgress`** | 仅少量粗粒度视觉状态位 |
| 多车 / 幽灵叠加 | 原生支持 `tt` / `battle` / `ghost`（1–8 车同轴叠放） | 仅原版联机录像格式 |
| 引擎溯源 | 显式声明 `engineId`、`engineSha256`、`coordinateFrame` | 无 |

---

## 2. 顶层 JSON 结构 (`schema: "ksvx/v1"`)

```json
{
  "schema": "ksvx/v1",
  "format": "ksvx",
  "replayId": "village_R01-tt-20261210-120000-ab12",
  "mode": "tt",
  "source": "recorded",
  "createdAt": "2026-12-10T04:00:00.000Z",
  "engineId": "rekart_phys",
  "engineSha256": "<64-hex-or-empty>",
  "trackId": "village_R01",
  "laps": 2,
  "stepDtMs": 32,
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
| `schema` | `string` | 是 | 固定 `"ksvx/v1"`（导入器向后兼容旧版 `"rekart-arena-replay/v1"` / `.replay.json` 并自动规范化为 `"ksvx/v1"`）。 |
| `format` | `string` | 推荐 | 固定 `"ksvx"`。 |
| `replayId` | `string` | 是 | 1–120 位安全标识符（`[A-Za-z0-9._-]`，不可含 `..` 或路径分隔符）。 |
| `mode` | `string` | 是 | `"tt"`（单车计时）、`"battle"`（2–8 车碰撞对抗）或 `"ghost"`（2–8 车无碰撞同轴对比，适合跨引擎叠影）。 |
| `source` | `string` | 推荐 | 录制来源标签，如 `"recorded"`、`"ksvx-compare"`、`"external-engine"`、`"official-client"`、`"ksv"`。 |
| `createdAt` | `string` | 推荐 | ISO-8601 UTC 时间戳。 |
| `engineId` | `string` | 是 | 产出该录像的引擎标识（如 `"rekart_phys"`、`"kartsim"`、`"official_client"` 或参赛者自定义引擎 ID）。 |
| `engineSha256` | `string` | 选填 | 引擎二进制或版本的 SHA-256 哈希，便于版本溯源。 |
| `trackId` | `string` | 是 | 赛道 ID（如 `"village_R01"`、`"demo_oval"`）。 |
| `laps` | `integer` | 是 | 赛道总圈数（正整数）。 |
| `stepDtMs` | `number` | 是 | 物理时间步长（毫秒），赛场标准固定 `32`。 |
| `durationMs` | `number` | 是 | 录像总时长（毫秒）。 |
| `coordinateSpace` | `string` | 是 | `"native"`（原始赛道世界坐标）、`"web-track"`（经 `transform` 居中偏移）或 `"raw-ksv"`。 |
| `coordinateFrame` | `string` | 是 | `"native"`（右手 Z-up，车头朝 `-Y`、左 `+X`、上 `+Z`，推荐）或 `"web-mirrored"`（旧版 X 轴镜像）。 |
| `transform` | `object \| null` | 选填 | `{ centerX, centerY, groundZ, mirrorX }`，用于将坐标统一映射到 3D 场景。 |
| `frameFields` | `string[24]` | 是 | 固定 24 列字段名数组（见第 3 节）。 |
| `cars` | `Car[1..8]` | 是 | 1 至 8 辆车的元信息与逐帧数组 `frames`。 |
| `meta` | `object` | 选填 | 扩展元信息（如碰撞计数、尾流步数、测试说明、原版客户端版本号等）。 |

---

## 3. 24 列逐帧元组规格 (`cars[i].frames[f]`)

每帧为一个固定长度 **24** 的有限数值数组（严禁 `NaN` / `Infinity`），`tMs` 必须单调非递减：

| 列索引 | 字段名 | 类型 / 单位 | 说明 |
|---:|---|---|---|
| `0` | `tMs` | `number` (ms) | 相对发车 GO 的经过时间（`>= 0`） |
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
| 5 | `32` | `CTRL` | 氮气道具 |
| 6 | `64` | `EXCEED_X` | V1 超载（`X`） |

---

## 4. 使用 `.ksvx` 进行引擎评估与跨引擎对比

**官方原版客户端是唯一权威物理基准；ReKart 不是绝对权威引擎。** 任何参赛者或引擎作者都可以基于 `.ksvx` 执行开放评估：

```sh
# 1. 在本地 3D 回放工坊导入 / 导出 .ksvx
node arena/cli/rekart-arena.mjs dashboard
# 或命令行直接导入 .ksvx：
node arena/cli/rekart-arena.mjs replay --ksvx ./my-run.ksvx --pack ./.rekart-arena-cache

# 2. 直接对比任意两份 .ksvx（无需运行引擎，适用于任意语言/任意引擎产出）
node arena/verify-physics/compare-ksvx.mjs \
  --ref ./reference.ksvx \
  --candidate ./my-engine-run.ksvx \
  --emit-ghost-ksvx ./visual-diff.ksvx \
  --out ./ksvx-diff-report.json

# 3. 从参考 .ksvx 提取精确 32ms 按键序列，同时驱动 ReKart 与你的自研引擎做三方对比
node arena/verify-physics/compare-ksvx.mjs \
  --ref ./reference.ksvx \
  --byoa-pack ./.rekart-arena-cache \
  --compare-engine ./my-engine-adapter.mjs \
  --emit-ghost-ksvx ./three-way-ghost.ksvx \
  --out ./three-way-report.json
```

生成的 `three-way-ghost.ksvx` 可直接拖入本地 **3D 回放工坊**（或上传至官网 `#/replays` 的本地浏览器检验工具），在 3D 视图里逐帧观察各引擎车影的分叉位置、姿态差异与遥测曲线。

---

## 5. 合规与体量约束

- **体积上限**：单文件 `<= 32 MB`，最多 `8` 辆车，每车最多 `120,000` 帧。
- **零商业资产红线**：`.ksvx` 仅允许包含纯数值运动轨迹、按键掩码、状态遥测与公开赛道/车型 ID。**严禁**在 `.ksvx` 或 `meta` 中夹带任何官方客户端二进制、贴图/模型/音频、解密密钥或商业车辆参数表。
- **参考编解码器**：唯一权威校验与编解码实现见 [`arena/verify-physics/ksvx-codec.mjs`](./verify-physics/ksvx-codec.mjs)（零外部依赖，Node.js 与浏览器通用）。
