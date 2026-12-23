# ReKart 物理引擎公开评估与 `.ksvx` 对比机制 (`arena/verify-physics`)

> **权威性声明**：**官方原版客户端是唯一的物理权威基准**。ReKart (`rekart_phys.wasm`) 是赛事主榜默认采用的高速无头物理引擎，**并非绝对权威物理引擎**——参赛选手完全可能拥有与官方客户端更贴近的物理实现，或发现 ReKart 在特定场景下的边界偏差。

本目录提供 **零源码、零商业素材、基于开放 `.ksvx` 格式** 的公开物理评估与跨引擎对比工具，让任何参赛者与引擎作者都能在合规前提下，将 **ReKart**、**KartSim** 或**选手自研引擎**与**本地官方客户端**的物理行为进行逐帧量化对比，并提交纯数据差异报告共同校准。

---

## 1. 为什么采用开放 `.ksvx` 格式（而不是传统 `.ksv`）？

- 传统 `.ksv` 仅以 `100 ms`（`10 Hz`）粗量化记录位姿，**不包含按键输入、3D 速度、漂移集气、氮气槽、小喷/双喷窗口与 V1 超载值**，信息过于有限，**不作为可靠物理一致性的评判依据**，仅作辅助格式供观众在原版客户端自行回放研究。
- **`.ksvx` (`ksvx/v1.0`)** 是项目正式公开的全精度 JSON 回放与物理评估格式（完整规格见 [`arena/KSVX-SPEC.md`](../KSVX-SPEC.md)）：
  1. **内置版本标识**（单字段 `"schema": "ksvx/v1.0"`），明确区分向后兼容小版本（`ksvx/v1.x`）与破坏性主版本（`ksvx/v2.0`）演进；
  2. **支持任意采样频率与变步长**（赛场物理帧为 8 ms / 125 Hz，但 `.ksvx` 本身不锁定步长——原生支持 8 ms / 125 Hz、16 ms / 62.5 Hz、60 Hz / 100 Hz / 1000 Hz 及变步长浮点 `tMs`，`compare-ksvx.mjs` 可自动按时间戳跨频率对齐对比）；
  3. 完整 IEEE-754 浮点位姿/速度与全部 24 列物理状态字段，完整保留每步 7-bit 按键掩码（`mask`），可将同一份 `.ksvx` 的操作序列直接重放到 ReKart 或任意外接引擎；
  4. 原生支持 `ghost` 多车无碰撞叠放，导出后可直接拖入本地 3D 回放工坊（`arena/dashboard`）逐帧肉眼复盘误差分叉点；
  5. 纯数值与按键掩码，**零官方程序、零美术资源、零解密密钥、零商业车辆参数**，完全合规。

---

## 2. ReKart 与 KartSim 的定位与大致差异说明

- **训练与推理效率**：在无头单步物理吞吐基准下，ReKart (`rekart_phys.wasm`) 比开源版 KartSim **快约 50 倍**（支持通过 `--compare-engine` / `--compare-kartsim` 在本机直接实测 `rekartStepsPerSec / targetStepsPerSec` 速度比）。
- **物理一致性定位**：
  - **官方原版客户端是唯一权威基准**；ReKart 持续向官方经典桌面客户端逐帧校准，但**不自称绝对零误差**，欢迎任何选手借助 `.ksvx` 工具提交可复现的差异报告。
  - ReKart 与开源版 KartSim 的物理实现不完全一致，因此赛场排行榜严格按 `rekart_phys:*` 与 `kartsim:*` 分榜隔离，禁止混排。
- **大致差异对照**：

> **对比范围说明**：以下对比仅针对截至 **2026-12-09** 的 **GitHub 开源版本 KartSim**，**并非**与 KartSim 项目原作者版本的对比。

| 对比维度 | ReKart（主榜默认 · 高速迭代） | KartSim（独立分榜） |
|---|---|---|
| 核心实现与速度 | 编译型原生核心，专为后台高速并行训练优化，吞吐约为开源版 KartSim 的 50 倍 | 车辆动力学与碰撞由浏览器脚本实现，按 2 ms 切片推进，后台批量训练吞吐明显更低 |
| 对齐目标与校准 | 持续面向本赛事目标经典原版桌面客户端校准（非绝对权威，开放 `.ksvx` 接受社区验证与纠偏） | 重建自不同代际的网页发行版本，版本基线与参数规则不同，与目标经典桌面原版存在已知差异 |
| 已覆盖物理机制 | 覆盖直行转向、连漂集气、小喷/双喷、氮气超载、腾空、3D 轨道、特殊路面、周期性动态障碍物与多车碰撞 | 以网页发行包脚本迁移与浏览器实玩为主，未面向本赛事目标经典桌面客户端做逐帧校准 |
| 参数与接入方式 | 直接读取选手本地提取的官方客户端参数，内置无头单车与 8 车对抗环境 | 采用网页版参数合成与不同坐标系，需选手本地自行外接无头模块并经适配层转换 |
| 榜单与开放评估 | 计入主榜；全面开放 `.ksvx` 规格与 `compare-ksvx.mjs` 供与原版客户端及其他引擎公开比对 | 归入独立分榜（严禁混排）；支持用同一套 `.ksvx` 与复验包实测与原版、ReKart 的逐帧差异 |

---

## 3. 四步完成本地评估、`.ksvx` 对比与提交差异报告

### 第 1 步：零门槛离线回归验证 ReKart（支持导出 `.ksvx`）

```sh
node arena/verify-physics/run-verify-vectors.mjs
# 导出首条向量为标准 .ksvx 文件，可直接拖入本地 3D 回放工坊或官网 #/replays 检验器：
node arena/verify-physics/run-verify-vectors.mjs --case demo_drift_steer_miniboost_16ms --emit-ksvx ./demo-drift.ksvx
```

### 第 2 步：使用内置 10 条实机验证黄金 `.ksvx`（或任意 `.ksvx`）对比引擎

仓库内置 [`arena/verify-physics/golden/`](./golden/manifest.json)（共 **10 条**在原版经典 PC 客户端实机逐帧验证过的单圈全量遥测 `.ksvx`，含 `village_R01` `63.520 s` 与 9 条 36–59 s 短赛道，覆盖普通竞速、经典池、困难池、滑轨、360° 大回环与动态障碍/可动路面；所有车型严格以 `sha256:<64-hex>` 索引，零商业车型明文与素材）：

```sh
# 1. 一键批量验证全部 10 条实机黄金 `.ksvx`（自动解析本地 BYOA 赛道、滑轨、动障与 sha256 车型）
node arena/cli/rekart-arena.mjs compare-ksvx \
  --suite arena/verify-physics/golden \
  --byoa-pack ./.rekart-arena-cache

# 2. 用单条黄金 `.ksvx`（如城镇高速公路 village_R01）同时驱动 ReKart 与你的自研引擎，生成 3 车同屏对比 `.ksvx`
node arena/cli/rekart-arena.mjs compare-ksvx \
  --ref arena/verify-physics/golden/village_R01.ksvx \
  --byoa-pack ./.rekart-arena-cache \
  --compare-engine /path/to/my-engine-adapter.mjs \
  --emit-ghost-ksvx ./three-way-ghost.ksvx \
  --out ./three-way-diff.json

# 3. 直接对比任意两份 `.ksvx`（适用于任意编程语言/任意引擎产出，无需挂载 JS 适配器）
node arena/cli/rekart-arena.mjs compare-ksvx \
  --ref ./official_or_engine_a.ksvx \
  --candidate ./engine_b.ksvx \
  --emit-ghost-ksvx ./visual-diff.ksvx \
  --out ./ksvx-diff-report.json
```

生成的 `three-way-ghost.ksvx`（以及 `golden/*.ksvx` 本身）均可直接导入本地 3D 回放工坊（`node arena/cli/rekart-arena.mjs dashboard`），同屏逐帧复盘多车轨迹与遥测状态；同时这 10 条 `.ksvx` 也可直接作为行为克隆（BC）入门训练数据（见 [`arena/starter-kit/02_bc_imitation/README.md`](../starter-kit/02_bc_imitation/README.md)）。

> **客户端版本差异提示**：每条黄金 `.ksvx` 均在 `meta` 中记录了 `trackPhysicsSha256` 与 `kartPhysicsSha256`。若你本地安装的官方客户端版本与录制基线略有差异，`compare-ksvx` 会输出非阻断提示，帮助你区分“客户端版本参数变化”与“物理引擎实现差异”。

### 第 3 步：固定按键向量双引擎吞吐与偏差对比

将同一套 `inputScript` 同时喂给 `rekart_phys` 与任意外接引擎模块（契约见 `arena/starter-kit/KARTSIM-BYOE.md`，`--compare-engine` 与 `--compare-kartsim` 等价）：

```sh
node arena/verify-physics/run-verify-vectors.mjs \
  --compare-engine /path/to/my-engine-adapter.mjs \
  --emit-diff-report ./diff-rekart-vs-engine.json \
  --emit-ksvx ./diff-ghost.ksvx
```

### 第 4 步：对照本地官方客户端提交纯数据差异报告

1. 在本地使用已通过 BYOA 校验的缓存目录跑对应经典赛道用例或自选赛道录像，导出 `.ksvx` 与 `diff-report.json`；
2. 结合你本地合法安装的官方原版客户端（在官方默认竞速档位下对照同一赛道、车辆与操作序列），将可复现的偏差记录整理为纯数据 `.ksvx` 或 `rekart-physics-diff-report/v1` / `rekart-ksvx-comparison/v1` JSON；
3. 在 GitHub Issues / Discussions 提交该纯数据报告。

> **合规红线**：提交差异报告与 `.ksvx` 时，**严禁**上传任何官方客户端二进制、数据包、贴图/模型/音频、解密密钥或提取后的商业车辆参数表；也禁止在联机环境使用自动化脚本。

---

## 4. 统一 7-bit 按键掩码与检查点字段

完整 24 列 `.ksvx` 字段规格见 [`arena/KSVX-SPEC.md`](../KSVX-SPEC.md)。

| Bit | 掩码值 | 按键名 | 说明 |
|---|---|---|---|
| 0 | `1` | `UP` | 油门前进 / 小喷触发 |
| 1 | `2` | `DOWN` | 刹车 / 倒车 |
| 2 | `4` | `LEFT` | 左转向 |
| 3 | `8` | `RIGHT` | 右转向 |
| 4 | `16` | `SHIFT` | 漂移键 |
| 5 | `32` | `CTRL` | 氮气道具使用 |
| 6 | `64` | `EXCEED_X` | V1 迅捷 `X` 键 |

---

## 5. 自检测试

```sh
node arena/verify-physics/test-verify-physics.mjs
```
