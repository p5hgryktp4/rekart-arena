# ReKart 物理引擎公开复验渠道 (`arena/verify-physics`)

本目录提供 **零源码、零商业素材、可逐帧复现** 的公开物理验证向量与三方对比工具，让参赛者在不获取任何闭源物理源码、不分发任何商业客户端资产的前提下，自行核验 **ReKart (`rekart_phys.wasm`)**、**KartSim (BYOE)** 与 **本地原版客户端** 的物理行为一致性，并标准化提交差异点报告。

---

## 1. 为什么不公开源码也能严格验真伪？

公开物理引擎源码或提取后的商业车辆/赛道参数会触及合规与版权红线，但物理行为的真伪完全可以通过 **黑盒确定性向量 + 复播对照** 严格验证：

1. **公开元数据与哈希锚点**：仅公布赛道 ID、公有物理哈希（`arena/byoa/official-hashes.json`）、起步位姿、统一时间步长（`32 ms` / `31.25 Hz`）与 7-bit 按键掩码规范。
2. **公开确定性按键序列 (`inputScript`)**：逐毫秒精确指定按键区段（`UP / DOWN / LEFT / RIGHT / SHIFT / CTRL / EXCEED_X`）。
3. **公开预期状态检查点 (`expectedCheckpoints`)**：给出精确到浮点位级的位置、速度、朝向四元数、前向/横向速度、漂移集气 (`driftGauge`)、氮气槽 (`nitroSlots`)、V1 迅捷槽 (`exceedGauge` / `exceedActive`) 与小喷窗口 (`miniBoostReady`)，任何 1 位改动都能立刻检出。
4. **原版客户端 `.ksv` 复播与实测对照**：拥有本地原版客户端的参赛者，可通过本机 BYOA 缓存跑同一条赛道与同一按键序列，并结合原版客户端实机/复播时间戳做三方交叉比对。

---

## 2. ReKart 与 KartSim 的速度与物理一致性说明

- **训练与推理效率**：在无头单步物理吞吐基准下，ReKart (`rekart_phys.wasm`) 比 KartSim **快约 50 倍**（支持通过 `--compare-kartsim` 在本机直接实测 `rekartStepsPerSec / kartsimStepsPerSec` 速度比）。
- **物理一致性现状**：
  - 二者的物理实现**不完全一致**（因此赛场排行榜严格按 `rekart_phys:*` 与 `kartsim:*` 分榜隔离，禁止混排）。
  - **目前未发现 ReKart 与原版客户端存在物理不符**；
  - **已发现存在 KartSim 与原版客户端物理不符的情况**。
- **大致差异对照**：

> **对比范围说明**：以下对比仅针对截至 **2026-12-09** 的 **GitHub 开源版本 KartSim**，**并非**与 KartSim 项目原作者版本的对比。

| 对比维度 | ReKart（主榜 · 推荐） | KartSim（独立分榜） |
|---|---|---|
| 核心实现与速度 | 编译型原生核心，专为后台高速并行训练优化，吞吐约为 KartSim 的 50 倍 | 车辆动力学与碰撞由浏览器脚本实现，按 2 ms 切片推进，后台批量训练吞吐明显更低 |
| 对齐版本与精度 | 直接面向目标经典原版桌面客户端逐帧核对，目前未发现与原版不一致 | 重建自不同代际的网页发行版本，版本基线与参数规则不同，已存在与原版表现不符 |
| 已核验物理范围 | 覆盖直行转向、连漂集气、小喷、氮气超载、腾空、3D 轨道、特殊路面、周期性动态障碍物与多车碰撞 | 以网页发行包脚本迁移与浏览器实玩为主，未面向本赛事目标桌面客户端做逐帧一致性核验 |
| 参数与接入方式 | 直接读取选手本地提取的官方客户端参数，内置无头单车与 8 车对抗环境 | 采用网页版参数合成与不同坐标系，需选手本地自行外接无头模块并经适配层转换 |
| 榜单与三方核验 | 计入主榜；支持公开按键复验包直接与原版逐帧核对 | 归入独立分榜（严禁混排）；支持用同一复验包实测与原版、ReKart 的逐帧差异 |

- **三方公开自证**：本目录提供统一按键序列与差分报告工具，欢迎有本地原版客户端条件的参赛者与第三方自行运行对照，将任何可复现的差异点以纯数据 JSON 形式提交核实。

---

## 3. 三步完成本地复验与三方对比

### 第 1 步：零门槛离线复验 ReKart（无需原版客户端资产）

直接基于仓库内置的 CC0 演示车辆 `demo_kart` 与确定性平地赛道，运行 3 组离线验证向量（直线起步加速、右漂移反打小喷、漂移集气 + `CTRL` 氮气 + `X` 键 V1 迅捷序列）：

```sh
node arena/verify-physics/run-verify-vectors.mjs
```

预期结果：
- 3 组用例全部通过，且在相同 `rekart_phys.wasm` SHA-256 下 **`maxAbsDelta = 0`**（0-ULP 精确匹配）。
- 终端同步打印实测单步吞吐（`steps/s` 与 `ms/step`）。

如需重新从当前 `rekart_phys.wasm` 生成/校对向量文件：

```sh
node arena/verify-physics/generate-vectors.mjs
```

### 第 2 步：双引擎同序列对比（ReKart vs 本机 BYOE KartSim）

将同一套 `inputScript` 同时喂给 `rekart_phys` 与你本机的外部无头 KartSim ESM 模块（契约见 `arena/starter-kit/KARTSIM-BYOE.md`）：

```sh
node arena/verify-physics/run-verify-vectors.mjs \
  --compare-kartsim /path/to/headless-kartsim.mjs \
  --emit-diff-report ./diff-rekart-vs-kartsim.json
```

脚本会自动计算并输出：
- **速度比**：`speedRatio = rekartStepsPerSec / kartsimStepsPerSec`
- **逐检查点物理偏差**：`positionMaxDeltaM`（位置最大偏差，米）、`speedMaxDeltaKmh`（速度最大偏差，km/h）、`driftGaugeMaxDelta`（集气偏差）、`exceedMismatchCount`（V1 迅捷状态不一致次数）、`miniBoostMismatchCount`（小喷窗口不一致次数）等。

### 第 3 步：三方原版客户端验证与提交 `diff-report.json`

`vectors.json` 中的 `crossClientProtocolCases` 预置了 3 条官方经典竞速赛道的 6400 ms 标准化跨端按键序列：

| 用例 ID | 赛道 ID | 赛道名 | 验证重点 |
|---|---|---|---|
| `village_R01_launch_and_drift` | `village_R01` | 城镇 高速公路 | 起步加速、首弯漂移集气、小喷与加速衔接 |
| `forest_R02_hairpin_drift_chain` | `forest_R02` | 森林 发夹 | 连续发夹左右漂移链、反打拉正、氮气槽衔接 |
| `ice_R01_low_friction_slide` | `ice_R01` | 冰河 滑雪场 | 低摩擦冰面侧滑衰减、反打救车与集气窗口 |

操作步骤：

1. 使用你本机已通过 BYOA 校验的缓存目录（`node arena/byoa/rekart-arena-init.mjs --pack <dir> --out ./.rekart-arena-cache`），运行对应跨端用例并生成空白报告骨架：
   ```sh
   node arena/verify-physics/run-verify-vectors.mjs \
     --case village_R01_launch_and_drift \
     --byoa-pack ./.rekart-arena-cache \
     --kart <your_verified_kart_id> \
     --emit-diff-report ./diff-village_R01.json
   ```
   （如同时希望与本机 KartSim 对比，追加 `--compare-kartsim /path/to/headless-kartsim.mjs`。）
2. 在你本机的原版客户端中，选择完全相同的赛道与车辆，在默认竞速档位下执行同一 `inputScript` 按键序列（或结合 `.ksv` 复播时间戳记录对应 `checkpointTimesMs` 的速度、位置、集气、小喷与 V1 迅捷状态）。
3. 将原版客户端观测数据填入 `diff-village_R01.json` 的 `clientNotes.observedOriginalClientCheckpoints`，并填写 `originalClientVersion` / `osAndCpu`。
4. 在公开 Issue 中仅提交该纯文本 `diff-report.json`（协议版本 `rekart-physics-diff-report/v1`）。

> **合规提醒**：提交差异点报告时，**只能**附带纯数值 JSON（`caseId`、`engineId`、`engineSha256`、`trackId`、`kartId`、`inputScript`、`observedCheckpoints`、`expectedCheckpoints`、`maxDeltas`、`clientNotes`）。**严禁**上传任何原版客户端程序、数据包、提取后的模型/贴图/音频或商业车辆参数文件。

---

## 4. 统一 7-bit 按键掩码与检查点字段

| Bit | 掩码值 | 按键名 | 说明 |
|---|---|---|---|
| 0 | `1` | `UP` | 油门前进 / 小喷触发 |
| 1 | `2` | `DOWN` | 刹车 / 倒车 |
| 2 | `4` | `LEFT` | 左转向 |
| 3 | `8` | `RIGHT` | 右转向 |
| 4 | `16` | `SHIFT` | 漂移键 |
| 5 | `32` | `CTRL` | 氮气道具使用 |
| 6 | `64` | `EXCEED_X` | V1 迅捷 `X` 键 |

检查点核心字段（统一采用 Z-up 右手坐标系、四元数 `[w, x, y, z]`）：
`timeMs`, `position`, `velocity`, `orientation`, `speedKmh`, `forwardSpeed`, `lateralSpeed`, `driftGauge`, `nitroSlots`, `exceedGauge`, `exceedActive`, `miniBoostReady`, `grounded`, `drifting`, `boostActive`。

---

## 5. 自检测试

```sh
node arena/verify-physics/test-verify-physics.mjs
```
