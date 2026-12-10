# 模型防盗与“主办方也看不到明文”技术自证说明

本文面向对模型安全高度敏感的参赛者，逐条说明 **ReKart Arena** 如何在技术上做到“不仅同场选手看不到、运维看不到，连主办方云账号管理员也无法接触明文权重”，以及**参赛者如何亲手验证每一环**。

---

## 1. 核心威胁模型（覆盖 4 类真实风险）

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
上传前，本地提交工具 `arena/cli/rekart-arena.mjs submit` 强制执行两项硬件密码学核验（任意一项不通过即 fail-closed 拒传）：

1. **CPU 硬件远程证明（防攻击 A：防主办方改评测机代码）**
   - 云端机密计算节点（AMD SEV-SNP CVM）向 CPU 内置的 AMD 安全处理器请求硬件签名报告（由 AMD ARK → ASK → VCEK 根证书链签发，宿主机与云厂商均无法伪造）。
   - 报告直接绑定：`measurement`（机密内存中实际加载的镜像指纹）、`policyFlags.debugDisabled === true`（硬件调试口永久关闭）、随机 `nonce`（防重放）以及加密内存内公钥指纹。
   - 只要主办方修改了评测机哪怕 1 个字节，芯片签出的 `measurement` 立即变化，本地验证直接失败。

2. **不可变 HSM 密钥释放策略证明（防攻击 B：防主办方事后改 KMS 策略解历史密文）**
   - 跨日异步 8 车对抗赛需要对象存储（R2）保留各队纯密文包，每天 6 轮拉起评测机统一解密对战。
   - 赛季密钥对 `(PK_season, SK_season)` 生成于云端硬件安全模块（如 Azure Managed HSM），并在创建时设置**不可导出 + 不可变释放策略**：
     - `exportable = false`（私钥永不离开 HSM 硬件）
     - `releasePolicy.immutable = true`（策略一旦锁定，连云账号超级管理员也无法放宽或修改）
     - `releasePolicy.allowedMeasurement == 第 1 步算出的开源评测机官方指纹`
   - 每季 10 天公开讨论期结束、开源镜像指纹冻结后，主办方公开由 HSM 硬件签发的密钥属性证明（Key Attestation）；参赛者核对 `immutable === true` 且绑定指纹与自己构建的指纹一致后，才使用 `PK_season` 在本地加密上传。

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
