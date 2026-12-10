# 双通道隐私隔离与“主办方也看不到明文”技术自证说明

本文面向参赛开发者与安全审计者，逐条说明 **ReKart Arena** 的**双通道提交隔离架构**（`standard` 标准即时通道 vs `confidential` 机密硬件加密通道），以及在开启硬件加密时，如何在技术上做到“不仅同场选手看不到、运维看不到，连主办方云账号管理员也无法接触明文权重”，并允许**参赛者亲手验证每一环**。

---

## 0. 双通道严格隔离边界（`standard` vs `confidential`）

为在保持硬件级零信任保密能力的同时压降高配多核 AMD SEV-SNP 机密 VM 的常驻成本（开机时长缩减约 90%+），平台提供由选手在上传时**显式二选一（无默认值）**的双通道：

| 维度 | `standard`（标准即时通道） | `confidential`（机密硬件加密通道） |
|---|---|---|
| **激活门槛（严禁静默降级）** | 必须显式传 CLI `--privacy standard` 且请求体显式携带 `privacyMode: "standard"` + 布尔 `standardPrivacyAcknowledged: true` | 必须显式传 CLI `--privacy confidential`（旧版省略 `privacyMode` 的客户端亦**强制按 `confidential` 处理**，绝不静默当明文接收） |
| **网关与存储隔离** | 校验合法 `.zip` 头（`PK\x03\x04`）与 `packageSha256`，落盘至独立前缀 `standard/<submissionId>/submission.zip` 或 `pkg_bin:<id>:<idx>` | 100% fail-closed 拒收任何明文 ZIP（含 JSON 载荷、分块 Part 0 与 R2 前 4 字节范围校验），落盘至独立前缀 `cipher/<submissionId>/payload.bin` 或 `cipher_bin:<id>:<idx>` |
| **执行硬件与出分时效** | 普通标准 CPU 评测机，**提交即排队跑分**（`queueTier: standard_instant`）；主办方服务器可接触模型（承诺不外泄、不二次分发，但无硬件级防窥证明） | 按需拉起多核 AMD SEV-SNP 机密 VM，**每 8 小时定时批处理**（每日 3 批：`04:00` / `12:00` / `20:00 UTC+8`，`queueTier: confidential_batch_8h`）；向不可变 Season Key Vault / Managed HSM 提交硬件证明按需解封，仅在加密内存中解密运行，批次结束立即内存清零并销毁机密 VM |
| **8 车对抗赛与公平性** | 与机密通道共用**同一榜单、同一开源 Judge 镜像、同一 `rekart_phys.wasm` 与锁定版 `onnxruntime-node`（`intraOpNumThreads=1`）**，同榜同分；8 车对抗赛合并至每日 3 个 8 小时窗口（每次连跑 2 轮 × 3 批 = 每日 6 轮） | 只要同场 8 车中含 **≥ 1 辆** `confidential` 模型，**整局自动在 SEV-SNP 机密批次内运行**（同场未加密模型一并进入隔离单车沙箱参赛），严禁将机密模型拉出加密内存 |
| **删除与清零** | 随时支持 `DELETE /v1/submissions/:id` 或 `POST /v1/teams/:team/purge` 一键彻底删除 | 随时支持 `DELETE /v1/submissions/:id` 或 `POST /v1/teams/:team/purge` 一键永久销毁密文包 |

> **AI 助手防误传护栏**：`rekart-arena upload` 严禁设置 `--privacy` 默认值或环境变量隐式回退；省略时必以 `PRIVACY_MODE_REQUIRED` 报错退出，强制提示 AI 助手先征求参赛者确认。

---

## 1. 机密通道核心威胁模型（覆盖 4 类真实风险）

1. **同场对手窃密**：8 车同场对抗时，恶意采样程序试图读取其他 7 辆车的文件、内存或进程。
2. **宿主机与存储泄漏**：云存储桶被拖库、宿主机被入侵、崩溃转储（core dump）或日志把权重打到磁盘。
3. **主办方自身零信任难题**：
   - *攻击 A*：主办方偷偷修改云端评测机代码，塞入一行导出/打印权重的代码。
   - *攻击 B*：在跨日留存密文打 8 车对抗赛时，主办方以云账号超级管理员身份事后把云端 KMS 解密策略改松，让带后门的容器解开历史密文。
4. **回放蒸馏窃取**：对手批量抓取公开对局的内部特征与输出概率分布（logits），反向蒸馏模型。

---

## 2. 参赛者 3 步独立自证流程

整个信任链不依赖口头承诺，全部由**开源代码 + CPU 硬件签名 + 不可变 HSM 策略**闭环证明：

### 第 1 步：审计开源评测机并独立复现镜像指纹
1. 拉取本仓库 `arena/judge/` 全部源码与 `arena/judge/Dockerfile.judge`，人工或借助工具审计：
   - 出口模块 `arena/judge/whitelist-egress.mjs` 写死仅允许输出 `{ runId, engineId, engineSha256, leaderboardId, finishTimesMs, standings, ratingDeltas, tasClassification, ksvBytes }`，结构性剥离任何权重、观测、logits 或堆栈字段；
   - `arena/judge/tee-enclave.mjs` 解密全程仅在内存 `Buffer` 中完成（`diskWrites = 0`），运行后立即调用 `.fill(0)` 覆写清零；
   - `arena/judge/sandbox-spec.mjs` 强制 `--network=none --read-only --tmpfs /run/submission:ro,noexec,size=128m --cap-drop=ALL --ulimit core=0 --cpus=1 --memory=1024m`。
2. 按 `Dockerfile.judge` 在自己电脑上执行可复现构建，得到该开源代码对应的唯一预期度量值：
   - 容器镜像摘要（64 位 `SHA-256`）
   - 机密计算启动度量值（AMD SEV-SNP 96 位 `SHA-384` Launch Digest）

### 第 2 步：核验 CPU 硬件芯片远程证明 + 不可变 HSM 密钥属性证明
在 `--privacy confidential`（或离线 `--attestation`）模式下上传前，本地提交工具 `arena/cli/rekart-arena.mjs upload` / `submit` 强制执行两项硬件密码学核验（任意一项不通过即 fail-closed 拒传）：

1. **CPU 硬件远程证明（防攻击 A：防主办方改评测机代码）**
   - 云端机密计算节点（AMD SEV-SNP CVM）向 CPU 内置的 AMD 安全处理器请求硬件签名报告（由 AMD ARK → ASK → VCEK 根证书链签发，宿主机与云厂商均无法伪造）。
   - 报告直接绑定：`measurement`（机密内存中实际加载的镜像指纹）、`policyFlags.debugDisabled === true`（硬件调试口永久关闭）、随机 `nonce`（防重放）以及加密内存内公钥指纹。
   - 只要主办方修改了评测机哪怕 1 个字节，芯片签出的 `measurement` 立即变化，本地验证直接失败。

2. **不可变 HSM 密钥释放策略证明（防攻击 B：防主办方事后改 KMS 策略解历史密文）**
   - 机密通道采用**每 8 小时定时批处理**（每日 `04:00` / `12:00` / `20:00 UTC+8`）按需拉起多核 AMD SEV-SNP 机密 VM，统一跑完该批次的机密计时赛与 2 轮 8 车对抗赛（每日 3 批 × 2 轮 = 6 轮）后立即内存清零并销毁机密 VM；平时对象存储（R2）仅保留各队纯密文包。
   - 赛季密钥对 `(PK_season, SK_season)` 生成于轻量常驻密钥服务 / 云端硬件安全模块（Season Key Vault / Azure Managed HSM），并在创建时设置**不可导出 + 不可变释放策略**：
     - `exportable = false`（私钥永不离开 HSM 硬件）
     - `releasePolicy.immutable = true`（策略一旦锁定，连云账号超级管理员也无法放宽或修改）
     - `releasePolicy.allowedMeasurement == 第 1 步算出的开源评测机官方指纹`
   - 每次 8 小时批处理拉起的新机密 VM 都必须向 HSM / Season Key Vault 出示新鲜的 AMD SEV-SNP 硬件芯片证明，校验度量值一致且关闭调试后才按需解封会话密钥；每季讨论期结束、开源镜像指纹冻结后，主办方公开由 HSM 硬件签发的密钥属性证明（Key Attestation），参赛者核对 `immutable === true` 且绑定指纹与自己构建的指纹一致后，才使用 `PK_season` 在本地加密上传。

### 第 3 步：本地零知识加密封装与随时销毁
- 本地命令行先生成一次性随机 256 位 AES-256-GCM 会话密钥加密 `submission.zip`，并用已验证的公钥（RSA-OAEP-SHA256）封装会话密钥，随后立即清零本地临时对称密钥。
- 对象存储永远只有密文包；参赛者可随时提交新密文覆盖本队下一轮活跃模型，也可在控制台一键触发永久销毁（服务端清零并删除全部历史密文）。

---

## 3. 本地可运行的协议与攻击拦截验证

本仓库已内置完整的协议与越权拒绝测试套件，任何人可直接运行核对：

```sh
# 运行全部 10 项评测机安全套件（含 SHA-256/SHA-384 证明、跨日重启 KMS 解密、7 类伪造/未证明节点拒解、6 类恶意沙盒击杀）
node arena/judge/test-judge.mjs
```

> **开发态与线上态透明说明**：当前仓库内的 `createSimulatedSevSnpSigner()` 与 `createAttestedSeasonKeyVault()` 用于本地离线可复现测试与协议回归；阶段 1 正式云端上线时，将切换为真实云端 AMD SEV-SNP `/dev/sev-guest` VCEK 证书链与不可变 Managed HSM 密钥释放端点，并公开实机证明端点与密钥属性证明供全体参赛者独立核验。
