# 双通道隐私隔离与“主办方也看不到明文”技术自证说明

本文面向参赛开发者与安全审计者，逐条说明 **睿卡公开赛（ReKart Arena）** 的**双通道提交隔离架构**（`standard` 标准即时通道 vs `confidential` 机密硬件加密通道），以及在开启硬件加密时，如何在技术上做到“不仅同场选手看不到、运维看不到，连主办方云账号管理员也无法接触明文权重”，并允许**参赛者亲手验证每一环**。

---

## 0. 双通道严格隔离边界（`standard` vs `confidential`）

为在保持硬件级零信任保密能力的同时压降高配多核 AMD SEV-SNP 机密 VM 的常驻成本（开机时长缩减约 90%+），平台提供由选手在上传时**显式二选一（无默认值）**的双通道：

| 维度 | `standard`（标准即时通道） | `confidential`（机密硬件加密通道） |
|---|---|---|
| **激活门槛（严禁静默降级）** | 必须显式传 CLI `--privacy standard` 且请求体显式携带 `privacyMode: "standard"` + 布尔 `standardPrivacyAcknowledged: true` | 必须显式传 CLI `--privacy confidential`（旧版省略 `privacyMode` 的客户端亦**强制按 `confidential` 处理**，绝不静默当明文接收） |
| **网关与存储隔离** | 校验合法 `.zip` 头（`PK\x03\x04`）与 `packageSha256`，落盘至独立前缀 `standard/<submissionId>/submission.zip` 或 `pkg_bin:<id>:<idx>` | 100% fail-closed 拒收任何明文 ZIP（含 JSON 载荷、分块 Part 0 与 R2 前 4 字节范围校验），落盘至独立前缀 `cipher/<submissionId>/payload.bin` 或 `cipher_bin:<id>:<idx>` |
| **执行硬件与出分时效** | 普通标准 CPU 评测机，**提交即排队跑分**（`queueTier: standard_instant`）；主办方服务器可接触模型（承诺不外泄、不二次分发，但无硬件级防窥证明） | 按需拉起多核 AMD SEV-SNP 机密 VM，**每 24 小时定时批处理**（每日 1 批：`20:00 UTC+8`，`queueTier: confidential_batch_24h`）；向不可变 Season Key Vault / Managed HSM 提交硬件证明按需解封，仅在加密内存中解密运行，批次结束立即内存清零并销毁机密 VM |
| **8 车对抗赛与公平性** | 两条通道使用**同一榜单、同一评分规则、同一 `rekart_phys.wasm` 与锁定版 `onnxruntime-node`（`intraOpNumThreads=1`）**；标准通道由普通 CPU 即时队列评测。8 车对抗赛统一在每日 `20:00 UTC+8` 批次连跑 4 轮，不含加密模型时不启动 SEV-SNP 评测机 | 同场 8 车中含 **≥ 1 辆** `confidential` 模型时，**整局自动在每日 `20:00 UTC+8` 定时启动的 AMD SEV-SNP 开源评测机内运行**（同场未加密模型一并进入隔离单车沙箱参赛），严禁将机密模型拉出加密内存 |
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
   - 机密通道采用**每 24 小时定时批处理**（每日 `20:00 UTC+8`）按需拉起多核 AMD SEV-SNP 机密 VM，统一跑完该批次的机密计时赛与全部 4 轮 8 车对抗赛后立即内存清零并销毁机密 VM；平时对象存储（R2）仅保留各队纯密文包。
   - 赛季密钥对 `(PK_season, SK_season)` 生成于轻量常驻密钥服务 / 云端硬件安全模块（Season Key Vault / Azure Managed HSM），并在创建时设置**不可导出 + 不可变释放策略**：
     - `exportable = false`（私钥永不离开 HSM 硬件）
     - `releasePolicy.immutable = true`（策略一旦锁定，连云账号超级管理员也无法放宽或修改）
     - `releasePolicy.allowedMeasurement == 第 1 步算出的开源评测机官方指纹`
   - 每次 24 小时批处理拉起的新机密 VM 都必须向 HSM / Season Key Vault 出示新鲜的 AMD SEV-SNP 硬件芯片证明，校验度量值一致且关闭调试后才按需解封会话密钥；每季讨论期结束、开源镜像指纹冻结后，主办方公开由 HSM 硬件签发的密钥属性证明（Key Attestation），参赛者核对 `immutable === true` 且绑定指纹与自己构建的指纹一致后，才使用 `PK_season` 在本地加密上传。
   - **跨日 8 车对抗池赛季内官方开源镜像升版兼容（`arena/judge/historical-tee-measurements.json`）**：当赛季内对开源评测机（`Dockerfile.judge`）进行公开透明修复升版时，Cloud KMS WIP 解密权限立即切换并仅授权最新单一定版开源镜像摘要（旧镜像摘要从 KMS IAM 移除，单车机密队列 `judge_queue:confidential` 仍严格只接受当前最新镜像指纹）；对于升版前已入池跨日留存的 `battle_pool` 机密模型，新定版开源容器仅在同时校验通过 **Cloud KMS 当前赛季公钥摘要**、**外层信封与 AES-256-GCM 认证头（AAD）度量值严格一致** 且 **AAD 度量值命中开源仓库内显式固化审计的历史官方 GHCR Judge 镜像指纹白名单（`historical-tee-measurements.json`）** 时允许在加密内存中解封参战（`diskWrites = 0`），既保证任何历史许可指纹在公开 Git/GHCR 构建记录中 100% 可复现审计，又避免在池选手因平台补丁被迫重传模型。

### 第 3 步：本地零知识加密封装与随时销毁
- 本地命令行先生成一次性随机 256 位 AES-256-GCM 会话密钥加密 `submission.zip`，并用已验证的公钥（RSA-OAEP-SHA256）封装会话密钥，随后立即清零本地临时对称密钥。
- 对象存储永远只有密文包；参赛者可随时提交新密文覆盖本队下一批次活跃模型，也可在控制台一键触发永久销毁（服务端清零并删除全部历史密文）。

---

## 3. GCP AMD SEV-SNP 定时批处理架构与 `/v1/judge/confidential/*` 隔离通道

阶段 1 开启机密通道后，云端批处理运行栈由以下开源组件组成，与标准通道在密钥、队列和接口上完全物理隔离：

1. **独立网关端点与双密钥隔离（`arena/api/worker.mjs`）**
   - 机密队列使用独立 KV 键 `judge_queue:confidential`，认证强制使用独立密钥 `CONFIDENTIAL_JUDGE_SECRET`（未配置或与 `JUDGE_RUNNER_SECRET` 相同均直接 fail-closed 返回 `503`，被入侵的标准评测机无法读取任何密文或写入机密结果）。
   - 端点严格跨通道拒止与度量值双锚定：
     - `POST /v1/judge/confidential/claim`：仅认领 `confidential` 密文任务（有界租约与重试上限）。
     - `GET /v1/judge/confidential/submissions/:id/envelope`：拒绝标准包（`403 STANDARD_PACKAGE_FORBIDDEN`），原生支持 `kv-json`、`kv-binary` 与 `r2` 三种后端零内存放大流式拉取（二进制后端仅持久化白名单精简加密头 `<= 6 KiB`，通过 `X-Envelope-Header-Base64` + `application/octet-stream` 传输）。
     - `POST /v1/judge/confidential/submissions/:id/result`：拒绝标准包（`403`）、校验租约归属（`409 JUDGE_LEASE_LOST`）并直接写入同一公平排行榜与对抗池。
     - `POST /v1/judge/confidential/attestation/publish`：强制解码并校验原始 `>= 1184` 字节 AMD SEV-SNP 硬件报告（校验策略位 `debugDisabled` 与字节 144..192 `launchMeasurementSha384` 一致性）后写入 `confidential:active_attestation`；当网关处于 `ENCLAVE_MODE=sev_snp_live` 时，未发布实机证明即 fail-closed 返回 `503 LIVE_ATTESTATION_NOT_PUBLISHED`（绝不静默回退静态公钥），发布后 `GET /v1/attestation` 原样透传硬件报告与公钥并叠加新鲜客户端 `nonce` 与网关 Ed25519 签名。
   - 信封上传与评测端均独立强校验 `SHA-256` 与 `SHA-384` 双度量（AND 逻辑，任一不匹配即拒绝），并在解封前对 GCM 认证头（AAD）内的度量值与公钥指纹做二次核验，杜绝网关篡改外层明文头绕过校验。
2. **机密批处理消费端（`arena/judge/judge-confidential-cli.mjs`）**
   - `--mode gcp-sev-snp`：强制要求 Cloud KMS 密钥为 `protectionLevel === "HSM"` 的 `RSA_DECRYPT_OAEP_{2048,3072,4096}_SHA256` 密钥；阶段 1 正式“对主办方盲解”生产模式通过 **GCP Confidential Space + Workload Identity Pool（`GCP_WIP_AUDIENCE`）** 经 STS 交换硬件签名令牌，由 Cloud KMS IAM 条件强制锁定 `hwmodel == "GCP_AMD_SEV_SNP" && dbgstat == "disabled-since-boot" && image_digest == <pinned>` 后仅在加密内存解封 32 字节会话密钥（纯 GCE 服务账号模式仅限私有联调，不宣称防主办方）；密文解包前内置防 ZIP 炸弹预过滤器，静态/ONNX 审计与 `runTimeTrialEvent` 全程在内存（及纯内存 `tmpfs /run/submission`）完成，`finally` 无条件覆写清零全部明文/密文缓冲（`diskWrites = 0`）。
   - `--mode local-sim`：在 CI 与本地以模拟 SEV-SNP 签名器 + Season Key Vault 完整跑通“加密上传 → 机密队列 → 内存解封评测 → 榜单更新”闭环。
3. **每日 20:00 UTC+8 按需即焚 CVM（`arena/judge/gcp-sev-snp/`）**
   - `launch-daily-batch.sh` + `cvm-bootstrap.sh` + `judge-confidential-gcp.yml`：每日 `20:00 UTC+8`（`cron: 0 12 * * *`）经 OIDC Workload Identity 拉起临时 `c3d-standard-16` / `n2d-standard-16`（`--confidential-compute-type=SEV_SNP --shielded-secure-boot --shielded-vtpm --maintenance-policy=TERMINATE`），全部元数据进行严格正则白名单与自定义分隔符校验，所有业务逻辑均在按 `@sha256:` 固定摘要拉取并二次校验的开源容器内运行（宿主机零 `node`/`gcloud`/`gsutil` 依赖，令牌通过 `curl -K -` 标准输入传递），退出时由 `trap ... EXIT` 清零 tmpfs、关机并带 3 次重试无条件销毁实例（空闲成本 `$0`）。详见 `arena/judge/gcp-sev-snp/README.md`。

---

## 4. 本地可运行的协议与攻击拦截验证

本仓库已内置完整的协议、跨通道越权拒绝与机密全链路闭环测试套件，任何人可直接运行核对：

```sh
# 1. 运行评测机安全与机密通道全链路套件（含 SHA-256/SHA-384 证明、跨日 KMS、7 类伪造节点拒解、6 类恶意沙盒击杀、local-sim 机密上传->解封->出分->榜单闭环）
node arena/judge/test-judge.mjs

# 2. 运行双通道网关隔离测试套件（含标准/机密密钥隔离、跨通道 403、kv-json/kv-binary/r2 信封流式拉取、attestation/publish、KV 操作上限校验）
node arena/api/test-api.mjs
```

> **开发态与线上态透明说明**：本地回归套件使用 `createSimulatedSevSnpSigner()` 与 `createAttestedSeasonKeyVault()` 离线复现协议闭环；阶段 1 正式云端上线时，通过 `arena/judge/gcp-sev-snp/` 运行真实 GCP AMD SEV-SNP `/dev/sev-guest` VCEK 证书链与不可导出 Cloud KMS HSM 密钥释放，并切换 `ENCLAVE_MODE = "sev_snp_live"` 公开实机证明端点与密钥属性证明供全体参赛者独立核验。
