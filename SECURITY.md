# 安全与隐私说明 (`SECURITY.md` · v5.3.0)

本文档如实披露 AGY 家庭用量面板（`agy-family-hub`）插件在本地读取哪些文件、向云端发送哪些字段、密钥与代码的信任边界如何划分，以及客户端对账机制的已知局限。欢迎直接对照源码审阅。

## 报告安全问题

请通过 GitHub 仓库的 **Security → Report a vulnerability**（私密漏洞报告；仓库管理员需在 GitHub `Settings → Code security → Private vulnerability reporting` 开启）提交，请勿在公开 Issue 中贴出可被直接利用的攻击细节。

提交 Issue 或截图时，请勿包含：`AGYCAR-...` 配对码、`AGYADM2-...` 管理员加密恢复码、Apps Script 网址、`familyKey`、`adminKey`（`adm_...`）、`deviceToken`（`dtok_...`）、Telegram Bot Token、本地 `config.json` 或 `ota-signing-key.json`。

## 支持的版本

仅对最新发布版本（`v5.3.0`）提供安全更新。运行环境要求 Node.js `>= 20.0.0`（推荐 `v22.24.0` LTS；`node:sqlite` 会话库双轨读取与账号状态辅助核验在 Node.js `22.5+` 下启用）。

## 1. 本地读取的数据与精确边界

| 读取对象 | 用途 | 实际代码行为说明 |
| :--- | :--- | :--- |
| 会话日志 `transcript_full.jsonl` / `transcript.jsonl` 与会话库 `conversations/*.db`（含 `.db-wal`） | 统计官方三端（Desktop / IDE / CLI）、`cc-switch` 及第三方托管客户端（**Orca / T3 Code / 独立 ACP**）的步骤 Token 消耗 | JSONL 按字节偏移增量解析；SQLite 会话库通过内置 `node:sqlite` 只读读取 `steps` 表（`step_type IN (15, 23)` 且 `status IN (3, 5, 6, 7)`）的 `metadata` 纯数值字段（时间戳、模型枚举号、Token 计数），**绝不读取 `step_payload` 对话正文、AI 回复或代码片段**，并通过同会话步索引与跨会话步指纹双重去重 |
| `app_storage.json`、`state.vscdb` 及各槽位 `settings.json` / 本地令牌元数据文件（只读模式） | **按端 / 按槽位独立识别**是否切换到了非家庭组账号（`⏸️切号免计`） | Desktop、IDE（含 `google.google-antigravity` 与 `antigravityAuthStatus`）、CLI 与 Orca / T3 / ACP 各槽位**严格按会话路径归属端独立验号，互不跨端串号**；**仅提取邮箱字符串**在本地计算 `SHA-256` 哈希比对，**绝不调用系统钥匙串（Keychain / Credential Manager），不提取、不存储、不传输任何 OAuth 访问令牌或刷新令牌** |
| Antigravity CLI `settings.json` | 判断是否处于自费 API Key / Vertex AI 模式 | 只读检查认证模式枚举字段 |
| `git config --global user.email` | 首次打开绑定弹窗时的邮箱候选预填 | 仅作为本地输入框默认候选，未确认前不写入配置 |
| `agy --print /usage --output-format json` | 读取官方剩余额度百分比与重置倒计时 | 默认仅在管理员本人设备（含管理员主机及通过配对码接入的管理员副机）上运行，间隔不少于 5 分钟；普通成员默认不调用（仅当管理员在「⚙️ 部署」主动开启 `allowMemberCliQuotaFallback` 且管理员超 15 分钟无最新读数时，允许本机账号校验为 `verified` 的已配对成员设备辅助补采） |
| 系统代理配置（Windows 注册表 / macOS `scutil --proxy`） | 使 HTTPS 云同步兼容本地代理网络 | 只读读取本地代理地址；所有 `curl` 请求强制附带 `--proto =https --proto-redir =https` |

插件**不会**访问 macOS Keychain、Windows Credential Manager 或 Linux Secret Service。

## 2. 上传的数据与可见范围隔离

所有云端同步请求仅允许发往 `https://script.google.com/macros/s/.../exec`（以及 HTTPS 重定向目标 `script.googleusercontent.com`、管理员可选配置的 Telegram / Webhook 通知地址与 GitHub HTTPS 更新源；本地或明文 HTTP 地址在生产环境下均拒绝）。

### 单条用量记录格式

```json
["h_9f81c2e4a01b:3", 1797088200, "gemini-4-neon-high", 18420, 92100, 1450, 0, 1, "dev-8f2a1c90e4"]
```

- `[0]`：会话步骤匿名标识——使用本机独有随机密钥经 `HMAC-SHA256` 单向散列（`h_<hmac>:step`）；超过 48 小时的历史记录在分批上传前先于本地按 `b15_<15分钟整点秒>_<模型>_<设备哈希>` 聚合为原子时间桶，既避免暴露会话粒度，也消除跨批次聚合误差。
- `[1]`：秒级 Unix 时间戳（超过 48 小时的 `b15_` 15 分钟聚合桶保留该桶内最后一条事件的真实时间戳，对账时按 15 分钟区间重叠归入对应周期）。
- `[2]`：模型名称。
- `[3..6]`：输入 / 缓存读取 / 输出 / 缓存写入 Token 纯数字计数。
- `[7]`：调用步数。
- `[8]`：匿名设备标识 `deviceSlug`（格式为 `dev-<SHA256前10位十六进制>`，由机器主机名、平台架构与本机 `config.json` 中独立生成的 16 字节随机盐 `deviceSalt` 单向哈希生成，不包含操作系统登录用户名明文；退出或切换家庭组时自动轮换随机盐以阻断跨家庭组关联）。

除上述事件数组外，常规模式下请求包含：成员绑定邮箱、设备主机名与系统平台、插件版本号、受保护文件哈希 `codeHash`、账号状态枚举（`verified` / `mismatch` / `api_key` / `unverified`）。**零明文隐私模式（`privacyHashMode` 或邮箱留空创建的 `seat_*@privacy.local` 隐私席位）**：成员本机绝不向云端发送真实邮箱明文或真实电脑主机名，仅发送本机家庭组账号的不可逆 `SHA-256` 摘要（`memberEmailHash`，用于在席位上一次性锁定防串号）及匿名设备名 `PC-xxxx`（成员也可随时在面板单独开启「🕵️ 隐藏本机电脑名」）。非家庭组账号的邮箱明文在任何模式下均不会上传。处于 `local_only` 本机模式时，插件严格不自动探测、不写入本机 Google Drive 共享文件夹；退出家庭组、切换家庭组或通过管理员恢复码恢复至新家庭组时，插件均会清空本机原有其他来源的 `localEvents`、旧绑定邮箱、本地账号哈希、旧策略与上游配置，并设立新的入组时间水位线，避免其他来源的历史消耗上传至目标家庭组。

**同一台电脑换人与配对中断**：同组重新配对时，客户端先以不上传任何记录的握手向云端确认配对码所属成员，再决定保留或清空本机记录：仍为同一成员则保留并续传；换成其他成员则清空上一位成员的本机记录并换发新设备标识。配对开始前会在 `config.json` 中写入本机历史归属人（`pendingHistoryOwnerEmail`），只有云端确认身份后才解除；若配对途中出现磁盘写入失败、程序退出或断网，下次同步会先补做身份确认与清理，完成前只发送心跳、不上传旧记录。代价是：换人时上一位成员尚未同步的用量会被丢弃，不会计入任何人。

任何成员均可随时执行 `/family audit`（或在「🔍 审计 → 🔒 隐私报文自查」）查看本机最近一次实际发往云端的顶层字段列表与报文样本。

### 管理员、普通成员与 AI 模型的数据可见性分级（`cloud v5.3`）

| 数据项 | 家庭组管理员可见 | 普通已配对成员可见 | AI 大模型上下文 (`open_family_usage`) |
| :--- | :--- | :--- | :--- |
| 本人绑定邮箱与本人免熔断白名单状态 | ✅ | ✅（仅保留本人项） | ✅（仅本人邮箱） |
| 其他成员及管理员邮箱地址（含 `buckets` / `analytics` / `updatedBy` / `reportedBy` / `officialQuota.capturedBy`） | ✅（用于花名册管理） | ❌ **已脱敏隐藏**（替换为昵称与匿名席位号 `member_seat_N` 或 `admin`） | ❌ **深度递归脱敏隐藏** |
| 其他成员电脑主机名与设备明细（含 `roster[*].devices`） | ✅（用于吊销管理） | ❌ **已隐藏**（仅下发在线/总设备数量） | ❌ **已清空其他成员设备数组**（本人设备仅保留 `{ hostname: 'my-device', online }`） |
| 全组成员 5h / 7d 用量与 7 天趋势 | ✅ | ✅（同伴数据按 15 分钟聚合桶下发） | ✅（仅昵称与数值） |
| 防作弊审计日志与单人采样明细 | ✅ | ❌ **已隐藏** | ❌ **已隐藏** |
| `adminKey` / `familyKey` / 配对码 / Webhook Token / 部署 URL | ✅（仅本机 UI 专属通道） | ❌ **不下发** | ❌ **剥离 (`redactStateForModelToolResult`)** |

### 数据存储、滚动备份与故障恢复机制

1. **云端主存储（管理员 Google Drive 与 `PropertiesService`）**：
   - 主数据库 `family-usage-db.json` 保存在管理员自己的 Google Drive 中；序列化体积超过 `8.5 MB`（或事件数超过 `18,000` 条）时自动将早期明细聚合为 15 分钟时间桶，避免触碰 Google Drive `File.setContent()` 的 10 MB 单文件接口上限。
   - 每 15 分钟在写入时自动滚动更新备份文件 `family-usage-db.backup.json`。同时，管理员密钥指纹（`BOUND_ADMIN_KEY_HASH`）与分片存储的已吊销设备凭证哈希列表（拆分为 `SECURITY_REVOKED_TOK_0..3` 共 4 个分片键、每键上限 80 条约 `5.4 KB`，严格低于 Apps Script `PropertiesService` 单键 `9 KB` 配额限制，支持最多 320 条持久吊销指纹，且持久化异常会记录至 `db.lastSecurityPropsError` 与审计日志）同步持久化在 `PropertiesService` 中。
   - **损坏处理边界**：当主数据库读取或 JSON 解析失败时，若存在有效的 15 分钟滚动备份，系统会先将损坏原文件另存为 `family-usage-db.corrupted-<timestamp>.txt` 留证，再从备份恢复、强制叠加 `PropertiesService` 中的最新吊销列表（防止已吊销凭证因回退备份而复活），并自动为全组成员标记新的 `resyncEpoch` 通知在线客户端在下次同步时自动补传最近增量用量，同时写入 `db.backup_recovered` 审计提示；若主数据库与备份均不可解析，则触发 `DB_CORRUPTED_PROTECTED` 写保护，拒绝用空库覆盖原文件。
2. **本机缓存**：每台设备本地 `~/.gemini/antigravity/plugin_data/family-usage/` 目录下的 `config.json`、`usage-store.json` 与管理员本机的 `ota-signing-key.json`。在 macOS / Linux 上以 `0600` 权限原子写入；在 Windows 上依赖当前系统用户主目录 (`%USERPROFILE%`) 的 NTFS 用户隔离 ACL。
3. **可选外部通知**：仅当管理员主动开启 Telegram / Webhook 或 Google 邮件推送时，简报与告警摘要才会发往对应渠道（Telegram 简报与云端安全通知自动遮蔽邮箱域名）。

## 3. MCP 提示注入防护与权限隔离

- **写操作工具隔离于面板 UI**：配对、修改云端网址、花名册增删、策略变更与同步更新等写操作工具均设置了 `_meta.ui.visibility = ['app']`（依赖宿主按 MCP Apps 规范仅向侧边栏 UI 暴露而不暴露给大模型），降低网页或文档提示注入诱导模型改配置的风险。
- **不在本机生成安装包**：v5.2.1 起移除面板内「导出通用安装包」与旧版开源目录导出功能，插件不再向本机任意目录写入或打包文件；各平台安装包只由维护者在源码仓库运行 `npm run package` 生成，且未通过官方发布签名校验时拒绝打包。
- **面板操作参数白名单**：MCP 写工具与面板动作只接受各自需要的字段，验签公钥、插件目录、模拟下载等内部测试参数无法通过面板或 MCP 调用传入。
- **钩子超时兜底保护**：`hooks.json` 的 `PreInvocation` 超时设为 20 秒，`hook.cjs` 对 `/family pair` 与 `/family sync` 内置 12 秒超时捕获并终止传递（`terminate`），避免超时后配对码进入大模型上下文；`SessionStart` 不注入引导模型调用配置工具的提示词。

## 4. 信任模型与全文件离线官方 `Ed25519` 发布签名

### 为什么家庭组管理员无法通过 OTA 向成员电脑下发自定义代码或篡改的 `SKILL.md`？

1. **离线口令加密的维护者私钥与全文件签名（`release-signature.json`）**：
   - 项目维护者的发版私钥使用 `scrypt (N=32768, r=8, p=1) + AES-256-GCM` 口令加密后保存在 `~/.agy-maintainer-keys/`（独立于 `~/.gemini` 目录之外），且 `npm run build` 不会自动触发签名，仅在正式发版时由维护者显式执行 `npm run sign-release` 输入口令签发。
   - 官方签名覆盖 **全部 10 个允许 OTA 分发的文件**：`plugin.json`、`README.md`、`assets/logo.svg`、`lib/core.cjs`、`scripts/hook.cjs`、`scripts/server.cjs`、`ui/app.html`、`skills/family/SKILL.md`、`skills/family-usage/SKILL.md`、`cloud/google-apps-script.gs`（已移除开放式目录通配正则，禁止 OTA 写入上述固定清单之外的任何文件）。
2. **首次安装完整性校验边界 + OTA 双重验签**：
   - **首次安装（信任边界如实说明）**：Windows 与 macOS/Linux 安装脚本在复制插件前，仅调用 Node.js 内置 `fs`/`crypto` 模块与脚本内硬编码公钥独立核验解压包内 10 个文件的官方 `Ed25519` 签名，**不会在验签前 `require` 执行待验证包内的任何代码**。需注意：由于安装脚本本身与插件位于同一压缩包内，该步骤用于发现下载损坏或局部文件改动，无法防御攻击者同时篡改安装脚本与包内公钥；**首次安装的信任根建立在直接从官方 GitHub Releases（HTTPS）获取安装包之上**。
   - **OTA 更新**：安装完成后，本地硬编码的 `OFFICIAL_RELEASE_PUBLIC_KEY_PEM` 即成为固定信任锚。管理员打包与成员端 `verifyAndApplyOtaRelease` 均强制核验全部 10 个文件的归一化 SHA-256 与官方签名；无论修改脚本代码还是修改 `SKILL.md` 技能提示词，均无法通过已安装客户端的 OTA 验签。
   - 若第三方开发者 Fork 本项目自行维护发行，可运行 `node scripts/sign-release.cjs --init-key` 生成口令加密的离线密钥对，并同步替换 `lib/core.cjs`（`OFFICIAL_RELEASE_PUBLIC_KEY_PEM`）、`setup/agy-setup.ps1`（`$OfficialPubPem`）与 `setup/agy-setup.sh`（`OFFICIAL_PUB_PEM`）中的内置官方发布公钥。
3. **原子写入与失败回滚**：
   - 更新文件先在内存完成语法预检与官方签名验证，再通过 `writeFilesWithAtomicRollback` 备份并原子替换；任一文件写入失败立即回滚。若成员已自行安装了更高版本的官方签名包，云端不会将其回退降级。

### 家庭组初始化预绑定、配对与恢复安全

- **首次管理员强制预绑定或 `setupAdmin()` 一次性口令防抢注**：管理员从插件点击「📋 复制云端脚本」时，剪贴板代码会自动注入本机管理员密钥的 SHA-256 摘要（`PREBOUND_ADMIN_KEY_HASH`），部署后仅持有对应本地管理员密钥的实例可完成初始化绑定；绑定后指纹同步锁入 Apps Script `PropertiesService`，即使误删 Google Drive 中的数据库文件也无法被他人重新抢注。若用户未通过插件按钮、而是直接从 GitHub 手动复制原始脚本（`PREBOUND_ADMIN_KEY_HASH` 为空）部署，`v5.2` 云端**不再信任客户端自报邮箱**，而是直接拒绝远程 `claim_admin`，强制要求部署者先在 Apps Script 编辑器运行一次 `setupAdmin()` 生成一次性 `SETUP-...` 初始化口令后方可完成首次绑定。
- **一次性邀请配对码、零共享密钥通道与跨批次即时落盘凭证**：云端与客户端全面移除旧版共享密钥兼容通道，非管理员请求强制校验一次性邀请配对码或每设备独立 `deviceToken`（云端仅存 SHA-256 哈希）。`AGYCAR-...`（v2 格式）绝不含共享 `familyKey`，首次配对消费后即作废并签发每设备独立 `deviceToken`；客户端在第 0 批收到 `deviceToken` 后立即落盘并用其完成后续批次历史上传，保障超过 2,000 条历史记录的成员也能一次配对成功。待上报的完整性告警仅在写操作/心跳请求中发送并按云端明确返回的 `acceptedTamperSignals` 数量出队，只读 `get` 请求不会误清空本地待上报告警队列。
- **全链路零明文口令加密恢复码 (`AGYADM2-...`) 与分组加密自动备份**：手动导出恢复码、管理员「断开/重置」本地备份以及跨平台卸载脚本备份均统一使用 `AES-256-GCM + scrypt (N=32768, r=8, p=1)` 口令加密（口令至少 8 位，Windows/macOS/Linux 卸载时口令全程隐藏输入并需二次输入核对一致，文件权限 `0600`，`~/.gemini/family-usage-admin-backup/*.enc.json` 按家庭组指纹分桶独立保留最近 5 份且每组最新 1 份不受 90 天过期清理限制；若检测到早期遗留的 `*.backup.json` 明文文件不会静默误删，而是在管理员面板温和提示自行转存或手动确认擦除）。恢复导入同时向下兼容旧版 `N=16384` 及 `AGYADM-...` 恢复码，恢复至不同家庭组时自动隔离清空本机原有历史记录、重置上游配置并轮换随机盐，且写盘或云端核验失败时对 `config.json`、`ota-signing-key.json` 与 `usage-store.json` 执行三文件完整原子回滚。

## 5. 客户端本地维护行为与对账核查局限说明

1. **本地守护行为**：在已配对加入家庭组的状态下，插件后台同步会检查 `hooks.json` 与受保护文件是否与官方发布签名一致；若检测到未签名的本地改动，会自动恢复为官方签名版本以维持家庭组统计规则一致性。
2. **随时自主退出**：成员若不希望继续同步或受家庭组配额规则限制，随时可在面板点击 **「👥 成员 → 🚪 退出家庭组」** 立即断开云端并清空本地历史与凭据，或执行卸载脚本移除插件。
3. **对账核查的能力边界**：
   - 云端强约束项：预绑定管理员防抢注、每设备独立哈希凭证鉴权与 `PropertiesService` 防回滚吊销、跨成员历史数据隔离、默认仅接受管理员本人设备上报官方额度快照（管理员显式开启辅助补采时，仅在管理员读数超 15 分钟陈旧后接受已核验成员经范围清洗的快照）、基于官方总掉电与已上报总账差额的缺口检测。
   - 客户端侧威慑项：会话日志高水位保留、配额暂停钩子拦截与单人时段掉电比例对比均运行在成员本机环境；若成员主动断网、卸载插件或修改宿主运行时，客户端检测无法强制阻止，其设计定位是帮助普通家庭成员透明对账。

## 6. 安装与卸载脚本行为清单

- 在配置或定位 Node.js `>= 20` 后，先通过零外部 `require` 的内置 `crypto.verify` 校验源安装包内 10 个文件的官方 `Ed25519` 签名，通过后再复制到 `~/.gemini/config/plugins/family-usage/`，统一入口为 `AGY Family Hub (Windows).cmd` → `setup/agy-setup.ps1` 与 `AGY Family Hub (macOS).command` / `bash agy-setup.sh` → `setup/agy-setup.sh`（安装、更新、修复、卸载同一菜单）；仅精确结束 `family-usage/scripts/server.cjs` 旧进程并校验 `robocopy` 返回码（macOS 安装脚本仅对下载的便携版 Node 运行时清理隔离属性，不修改用户解压目录其他文件的系统属性）。
- **修复**：先重新校验已安装插件的官方签名，校验失败即中止；随后重写 `mcp_config.json` 与 `hooks.json` 中的 Node.js 路径，配置文件缺失、损坏或写入失败时均报错并以非零状态退出，不会误报修复成功。
- 若本机无 Node.js `>= 20`：自动下载 `Node.js v22.24.0` 官方便携包至 `~/.gemini/runtime/node`，**强制校验脚本内硬编码的 6 平台官方 SHA-256 哈希值**，并将该 Node 绝对路径写入插件 `mcp_config.json` 与 `hooks.json`。
- 不需要系统管理员 / `sudo` 权限，不修改系统 `PATH` 或 shell 配置文件。
- 卸载脚本在确认后扫描 `antigravity`、`antigravity-cli`、`antigravity-ide` 三个数据目录；若检测到管理员密钥，提示输入至少 8 位口令生成 `AES-256-GCM` 加密备份（`0600`）或输入 `skip` 跳过，绝不写入明文备份文件，随后清理插件目录与本地缓存。
