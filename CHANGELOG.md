# 更新日志 (`CHANGELOG.md`)

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [5.3.0] - 2026-12-25

> **升级提示**：本版本同步升级了 `cloud/google-apps-script.gs`（`v5.3`，新增零明文隐私哈希席位支持与同账号预绑定脚本重部署平滑接管能力）。建议管理员升级插件后，在「⚙️ 部署 → 📋 复制云端脚本」覆盖部署一次云端脚本（「管理部署 → 编辑 → 新版本」，网址不变，成员无需重新配对）。

### 第三方客户端（Orca / T3 Code / ACP）双轨全扫与多端独立验号

- **JSONL + SQLite (`.db` / `.db-wal`) 双轨采集与跨会话步指纹去重**：
  - 主动扫描范围从官方三端（Desktop / IDE / CLI）与 `cc-switch` 扩展至 **Orca**（`agy-sessions/<32位槽位>`、Windows 跨盘 `~/.gemini/sessions/<32位槽位>` 及旧版 `antigravity-chat` ACP 目录）、**T3 Code**（`~/.t3/{userdata,dev}/providers/antigravity/<64位槽位>/antigravity-acp`）与 **独立 ACP**（`~/.gemini/antigravity-acp`）；
  - 新增基于内置 `node:sqlite` 的 `conversations/*.db`（自动合并 `.db-wal` 实时未落盘帧）纯数值 `steps.metadata` 解析（覆盖主回复步 `15`、上下文自动压缩步 `23` 及压缩归档步 `status=5`，绝不读取 `step_payload` 对话正文），解决 T3 Code 与 ACP 模式不生成 `transcript_full.jsonl` 导致 0 捕获的问题；
  - 新增同会话 `convKey:idx` 合并与跨会话克隆/Fork/导入步指纹（`stepFingerprints`）双重去重，原生端优先归属，不漏算也不双倍计费；新增管理员托管客户端策略开关（默认计入未显式异号槽位防换壳漏算，可选仅已核验同号槽位计入）。
- **多端 / 托管槽位独立验号（根治全机单轴 `mtime` 跨端串号）**：
  - 将账号状态核验由「全机取最新状态文件 `mtime` 一刀切」重构为按会话路径所属表面（`desktop` / `ide` / `cli` / `orca` / `t3code` / `acp`）独立验号，并补齐 Antigravity 2.x IDE `state.vscdb` 的 `google.google-antigravity` 状态键及槽位本地只读令牌元数据识别（零系统钥匙串调用）；
  - 桌面端切换非家庭备用号时，仅豁免桌面端自身新对话，绝不再误将同时运行的终端 `agy` CLI 或 Orca 家庭组主号判为免计，也不会跨端绕过 `auto_lock` 配额拦截。

### 零明文隐私哈希席位与云端重绑平滑接管

- **零明文隐私哈希席位（适配非熟人共享组）**：
  - 「👥 成员」添加席位时支持将 Google 邮箱留空，直接创建 `seat_*@privacy.local` 零明文隐私席位（同时在「⚙️ 部署」提供全局「🔒 零明文隐私模式」开关，并在花名册提供单机「🕵️ 隐藏本机电脑名」一键切换）；
  - 隐私席位成员入组及日常同步时，本机家庭号邮箱仅在本地计算不可逆 `SHA-256` 摘要（用于锁定席位防串号与本地切号免计比对），设备主机名自动匿名化为 `PC-xxxx`，云端 Google Drive 数据库中不落盘任何成员邮箱明文与真实电脑名。
- **管理员重装/重置后的预绑定平滑接管与多账号网址规范化**：
  - 管理员重装电脑或重置本地配置后，在 `script.google.com` 覆盖部署含本机新 `PREBOUND_ADMIN_KEY_HASH` 的云端脚本时，自动平滑接管 Google Drive 已有数据库并完整保留原花名册、成员设备凭证与历史账本；
  - 自动剥离从多 Google 账号浏览器复制出的 `/macros/u/<序号>/s/` 会话前缀，统一规范化为标准 `/macros/s/<ID>/exec` 地址。

## [5.2.3] - 2026-12-14

> **升级提示**：本版本同步更新了 `cloud/google-apps-script.gs`（`v5.23`，支持向管理员配对副机下发 `isQuotaAuthority` 权限标记，并支持可选的已核验成员 `agy` CLI 辅助补采策略）。建议管理员升级插件后，在「⚙️ 部署 → 📋 复制云端脚本」覆盖更新一次云端脚本（「管理部署 → 编辑 → 新版本」，网址不变）。

### 官方 `agy` CLI 多设备采集修复与长对话心跳保活

- **修复 `agy` CLI 读数解析成功后的落盘报错与管理员副机停采问题**：
  - 修复 `v5.2.0` 起在 `syncAll` 保存 `agy` CLI 官方配额快照时调用未定义辅助函数 `emailLocalPart` 导致 `agy --print /usage` 解析成功后中断写盘与上报的关键缺陷；
  - 修复管理员通过 `AGYCAR-...` 配对码接入自己名下第 2、第 3 台电脑（`isFromFamilyBundle: true`、持有 `deviceToken`）时，因云端对非 `adminKey` 请求统一隐藏 `adminEmail` 且客户端本地排除 `isFromFamilyBundle`，导致管理员副机停止轮询 `agy` CLI、5 小时池在旧快照到期后长期停留于「CLI离线推算中」的问题；
  - 云端新增向管理员本人邮箱已验证凭证设备返回 `isQuotaAuthority: true`（对其他成员仍严格隐藏管理员邮箱），客户端同时支持通过本人花名册 `role === 'admin'` 识别配额采集权限（兼容未重部署的 `v5.2` 云端），并将 `soloSamples` / `learnedBaselines` 严格限制在拥有完整非脱敏数据的管理员主机计算；
  - 扩展 Windows 下 `agy` CLI 自动探测候选路径（补充 `%APPDATA%\npm\agy.cmd` 与 `~\scoop\shims\agy.exe`）。
- **新增「允许已核验家庭号成员 `agy` CLI 辅助补采官方余量」可选策略与安装引导**：
  - 在管理员「⚙️ 部署」新增默认关闭的可选开关 `allowMemberCliQuotaFallback`：开启后，仅当管理员自身超过 15 分钟无最新 CLI 读数时，允许持有有效独立设备凭证且本机账号校验为 `verified`（家庭组绑定邮箱一致）的成员设备辅助上报经范围清洗的 `agy` CLI 官方余量（管理员读数恢复后自动优先采用管理员读数）；
  - 当管理员本机未检测到 `agy` CLI 时，在「⚙️ 部署」面板与 `README.md` / `docs/ADMIN_GUIDE.md` 展示官方一行安装命令与图文引导（同时在 `docs/ADMIN_GUIDE.md` 增补本地一键安装、AGY App 侧边栏入口位置、Google Apps Script 部署与电脑端 Telegram Desktop 群简报四张高清实景图解）。
- **长对话后台心跳同步、在线状态窗口与 48h 时间桶跨起点误报修复**：
  - 修复历史记录满 48 小时合并为 15 分钟时间桶（`b15_`）时，因时间戳向下取整到 15 分钟整点（如 `18:00:00`），早于非整点激活的共享池周期起点（如 `18:02:47`）而被排除出当前周池并误触发「在线零上报 / 隐形掉电缺口」的问题；现保留桶内真实最大事件时间戳，对 `b15_` 采用 15 分钟区间重叠对账，并在当前周期实时对账恢复正常后自动清除已消除的历史假阳性缓存；
  - `PostInvocation` 钩子补充带 5 分钟节流与防重入锁的非阻塞后台同步触发，避免多轮长代理任务运行期间因未触发 `Stop` 而长时间不刷新心跳；
  - 设备在线活跃判定阈值由 `15 分钟` 调整为更贴合实际编码阅读节奏的 `30 分钟`，减少成员写代码间隙频繁跳变为「离线」的困扰。

## [5.2.2] - 2026-12-13

> **升级提示**：本版本更新了 `cloud/google-apps-script.gs`（移除旧版共享密钥兼容通道、新增官方同版哈希白名单、支持同组换人时分配新设备标识）。从 `v5.2.0` 或更早版本升级的家庭组管理员，请在「⚙️ 部署 → 📋 复制云端脚本」覆盖部署一次云端脚本（「管理部署 → 编辑 → 新版本」，网址不变）。若组内仍有未换发独立 `deviceToken` 凭证的早期设备，需由管理员在「👥 成员」复制新的 `AGYCAR-...` 配对码重新配对。

### 同机换人与配对中断防串账

- **同一台电脑换成另一位成员时隔离历史**：
  - 同组重新配对时，客户端先以不上传记录的握手向云端确认配对码所属成员：仍为同一成员则保留本机记录并续传；换成其他成员则清空上一位成员的本机记录并换发新设备标识（云端 `pair_invite` 新增 `previousPairedEmail` / `freshCandidateDeviceSlug`，响应返回 `assignedDeviceSlug`），防止上一位成员未同步的用量记到新成员名下。
- **配对过程中断的自恢复**：
  - 配置中新增本机历史归属人标记 `pendingHistoryOwnerEmail`，只有云端确认身份后才解除。配对途中出现磁盘写入失败、程序退出或断网时，下次同步会先补做身份确认与历史清理；清理未完成前只发送心跳，不上传任何旧记录。
  - 云端配对响应缺少已确认的成员邮箱时，客户端拒绝写入新凭证。
- **首次配对入组时间起算线**：
  - 新成员首次通过 `AGYCAR-...` 配对码加入家庭组时，自动清空入组前本机既有历史事件并设立入组时间起算线（`memberCutoffSec`），仅统计入组之后新产生的 Token 消耗，防止把入组前使用个人号或其他订阅产生的日志算进家庭组共享池。

### 安装器与面板操作加固

- **修复失败不再误报成功**：安装菜单的「修复」在官方签名校验失败、缺少或损坏 `mcp_config.json`、`hooks.json` 写入失败时均明确报错并以非零状态退出（Windows 与 macOS / Linux 一致）。
- **面板操作参数白名单**：面板动作只接受各自需要的字段（例如 `publish_ota` 仅接受 `releaseNotes`，`push_briefing` 仅接受推送地址与 `chat_id`）；配对动作不再从请求中读取任何内部选项，验签公钥、插件目录等测试参数无法从面板或 MCP 调用透传。
- **旧版明文备份清理必须带清单**：清理旧版 `*.backup.json` 时只删除面板确认弹窗中列出的文件；请求未携带清单时不删除任何文件。

### 校准防旧账虚高、Telegram 移动端简报与同版重签免误报

- **满池基准校准防历史虚高与去循环推算**：
  - `impliedPool100Usd` 严格使用截至最近一次真实官方 `agy /usage` 快照时刻的实际累计金额与真实官方已耗百分比，消除 CLI 离线期间叠加 `postObsPct` 造成的循环自证；
  - 新增上向历史污染检测：当周期初混有装插件前的非家庭旧日志导致整周期累计反推高于纯增量长窗口中位数 `25%` 以上时，校准自动回退采用纯增量长窗口中位数（`cleanBenchmarkUsd`）。
- **Telegram 移动端窄屏三行防折行简报与界面精简**：
  - 针对手机端聊天气泡宽度（Unicode 方块进度格在移动端占双字符宽）重构 Telegram 简报与配额满血重置卡片：每个活跃子池采用不折行三行结构（第 1 行 8 格进度条 + 余量百分比、第 2 行重置倒计时、第 3 行燃速预测），空闲满血池与成员占池（每人 2～3 行合并明细）紧凑展示，彻底消除手机端折行错位；移除顶栏重复的「✈️ 推简报」按钮（保留规则面板内的「✈️ 立即测试推简报」），并将定时自动简报最短间隔由 5 分钟上调为 15 分钟。
- **同版本号官方重签免误报**：
  - 云端新增历史已发布官方 `codeHash` 白名单（`officialCodeHashes`），客户端对已通过项目官方 `Ed25519` 公钥验签的同版本热修包执行无感静默刷新且不再误发 `code.tamper` 告警。
- **沙箱 iframe 内置确认模态框与彻底移除旧版共享密钥兼容通道**：
  - 将面板内全部浏览器原生 `window.confirm`（移除成员、拉取 GitHub 更新、成员退组、清理旧版明文备份）替换为应用内置模态确认框，修复在 MCP 沙箱 Webview 中点击无响应的问题；
  - 彻底删除客户端与云端的旧版共享密钥成员兼容鉴权通道、v1 配对码回退逻辑及面板开关入口，全链路仅接受一次性邀请配对码与每设备独立哈希凭证。

## [5.2.1] - 2026-12-13

### 配对容错、再分发许可证与开源工程规范完善

- **跨批次首次配对中途断网防配对码作废**：
  - 修复历史记录超过 `2,000` 条的新成员在首次配对时，若第 0 批已消费一次性配对码并换发落盘 `deviceToken`、但后续批次因网络波动中断，错误触发全量回滚抹掉新凭证的问题；现仅在未换发新凭证时执行原组回滚（并明确提示如配对码已在云端消费可联系管理员重新生成），已取得新凭证时保留凭证并支持点击「🔄 同步」无缝续传剩余批次。
- **分平台安装包与统一安装管理入口**：
  - 原先的 10 个安装 / 卸载脚本（中英文双入口）合并为每个平台一个入口：`AGY Family Hub (Windows).cmd`、`AGY Family Hub (macOS).command`、Linux `bash agy-setup.sh`，打开后以菜单显示本机已安装版本与安装包版本，提供安装 / 更新 / 降级确认、修复（重新绑定 Node.js 与钩子配置）与卸载；实现脚本移至 `setup/agy-setup.ps1` 与 `setup/agy-setup.sh`，支持 `install` / `repair` / `uninstall` 参数；
  - 新增 `npm run package`（`scripts/package.cjs`），按平台生成带版本号的 `AGY-Family-Hub-v<版本>-Windows.zip` / `-macOS.zip` / `-Linux.tar.gz` 与 `SHA256SUMS.txt`，每个包只含本平台入口，macOS / Linux 包保留可执行权限，未通过官方发布签名时拒绝打包。
- **移除本机导出安装包功能**：
  - 删除面板「📦 导出通用安装包 (.zip)」按钮、`app_export_bundle` 工具及 `exportFamilyBundle` / `generateInstallerScriptsInto` / `createCrossPlatformZip` 等导出代码，安装包统一从官方 GitHub Releases 下载。
- **再分发许可证完整随包附带**：
  - 三端安装脚本复制列表统一纳入 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`，并在 `esbuild` 构建配置中启用 `legalComments: 'eof'` 保留第三方开源依赖许可证声明。
- **卸载与恢复边界加固**：
  - Windows 卸载脚本二次口令确认由不区分大小写的 `-ne` 修正为严格区分大小写的 `-cne`；
  - Windows 与 macOS / Linux 卸载脚本在仅检测到孤立 `ota-signing-key.json` 而无 `adminKey` 时不再误生成无法导入的空口令备份，改为清晰提示无需备份；
  - `restoreAdminRecoveryCode` 调整为优先写 `config.json` 再替换 OTA 密钥与清理旧组历史，且三文件回滚各自独立 `try/catch` 汇总报错；
  - 清理旧版明文 `*.backup.json` 确认弹窗列出待擦除文件数量与完整文件名清单；移除已废弃的内置旧版开源目录导出函数 `exportOpenSourceGithubRepo`。
- **GitHub 开源治理与 CI 加固**：
  - `.github/workflows/ci.yml` 增加最小权限声明 `permissions: contents: read` 并按提交 SHA 锁定 Actions 版本；新增 Dependabot 自动安全更新配置、行为准则 `CODE_OF_CONDUCT.md`、PR 模板与功能建议模板；补充 `README.md` 顶部英文概览并刷新演示截图。

## [5.2.0] - 2026-12-13

> **升级提示**：`v5.2.0` 正式上传 GitHub 前已完成离线维护者 `Ed25519` 发版签名密钥轮换，此前安装过早期内部测试版（`< 5.2.0`）的设备需使用新版安装包手动覆盖重装一次。

### 第三轮深度安全审计闭环加固（正式候选版）

- **全链路零明文管理员加密备份与恢复隔离**：
  - 移除退组与跨平台卸载脚本中的明文 JSON 自动备份，统一升级为至少 8 位口令的 `AES-256-GCM + scrypt (N=32768)` 加密备份（`.enc.json`，权限 `0600`，按家庭组指纹分桶保留最近 5 份 / 90 天且不静默删除既有旧文件，Windows/Unix 卸载口令隐藏不回显，已保存恢复码时可显式跳过）；同时修复 macOS/Linux 卸载脚本 `grep -Eq` 引号表达式与 Windows 卸载备份返回码校验；
  - `restoreAdminRecoveryCode` 新增跨来源本地历史数据隔离（恢复至新环境或不同家庭组时自动清空本机既有 `localEvents`）与 `config.json` / `ota-signing-key.json` / `usage-store.json` 三文件失败原子回滚，并恢复对旧版 `AGYADM-...` 恢复码的兼容导入；
  - 修复配置 `upstreamRepo` 后管理员退出家庭组时自动重新生成本地管理员密钥的问题，退组时一并重置上游配置并轮换本机随机盐 `deviceSalt`。
- **本地模式严格隔离与精确文件级无损安装包导出**：
  - 移除 `loadConfig` 对本机 Google Drive 共享目录的静默自动探测回退，并在全部同步入口强制拦截 `local_only` 模式，确保本机模式或退组后不会自动写入本地 Google Drive 目录；
  - `exportFamilyBundle` 移除对 `family-usage` 子目录的递归 `fs.rmSync`，改为递归白名单安全核查 + 14 个精确文件白名单复制 + 纯净默认策略 + `.zip.tmp` 原子重命名。
- **安装验签顺序修正与独立离线密钥管理**：
  - Windows 与 macOS/Linux 安装脚本改为零模块加载前置验签（仅调用 Node 内置 `fs`/`crypto` 与硬编码公钥校验 10 个文件，不在验签前 `require` 待验证包内的 `core.cjs`），并在文档中如实说明首次安装的信任边界；移除 `sign-release.cjs` 中的初始口令文件与环境变量口令回退引用。
- **云端 `v5.2` 强制预绑定/`setupAdmin()` 口令、属性分片与深度脱敏**：
  - 直接从 GitHub 手动复制未预绑定原始云端脚本部署时，云端不再接受客户端自报邮箱直接抢注，强制要求部署者先在 Apps Script 编辑器运行 `setupAdmin()` 生成一次性 `SETUP-...` 初始化口令后方可绑定；
  - `PropertiesService` 已吊销凭证列表拆分为 4 个分片键（每键 `<= 80` 条约 `5.4 KB < 9 KB` 单键配额上限，支持 320 条持久吊销哈希），并记录属性写入异常审计；
  - 补齐云端非管理员响应中 `anchors.officialQuota.capturedBy` 的管理员邮箱脱敏，清空 `redactStateForModelToolResult` 中其他成员的 `roster[*].devices` 设备明细，并修复只读 `get` 请求误清空本地 `pendingTamperSignals` 告警队列的问题。

## [5.1.0] - 2026-12-13

### 安全、供应链与数据准确性深度加固

- **全文件范围官方 `Ed25519` 发布签名与首次安装前置验签**：
  - 官方发布签名（`release-signature.json`）扩展覆盖全部 **10 个**允许 OTA 分发的文件（新增 `plugin.json`、`README.md`、`assets/logo.svg`、`skills/family/SKILL.md` 与 `skills/family-usage/SKILL.md`），并移除开放式目录通配正则，防止借未签名的 `SKILL.md` 注入模型指令；
  - Windows 与 macOS/Linux 安装脚本在复制激活插件前新增官方 `Ed25519` 发布签名核验（macOS 脚本改为仅对下载的便携版 Node 目录清理隔离属性），导出成员安装包前同步强制验签并仅按精确白名单打包 `.zip`；
  - 维护者发版私钥移出 `~/.gemini` 目录并启用 `scrypt + AES-256-GCM` 口令加密，`npm run build` 与 `npm run sign-release` 解耦，同时支持外部贡献者无私钥提交 PR 通过 CI。
- **跨批次配对与历史聚合零漏算修复**：
  - 修复历史记录超过 `2,000` 条的新成员在首次配对时第 0 批消费邀请码后未即时落盘 `deviceToken` 导致后续批次鉴权失败的问题；
  - 修复 `> 48h` 历史记录先分批再按 15 分钟时间桶 `MAX()` 合并导致的跨批边界漏算问题，改为本地先完成全量 15 分钟时间桶原子聚合后再分批上传；
  - 云端单次防作弊信号处理上限由 3 条提升至 50 条，客户端按实际接收条数出队，防止多条信号丢失。
- **云端 `v5.1` 预绑定防抢注、吊销防回滚与白名单兼容脱敏**：
  - 从插件复制云端脚本时自动嵌入本机管理员密钥 SHA-256 摘要（`PREBOUND_ADMIN_KEY_HASH`），并在绑定后锁入 Apps Script `PropertiesService`，防止未初始化空库或误删 Drive 文件后被他人抢注（手动复制原始脚本时禁止空邮箱跳过部署者校验，支持 `setupAdmin()`）；
  - 已吊销设备凭证哈希与旧密钥通道开关同步持久化至 `PropertiesService`，滚动备份间隔缩短至 15 分钟，主库解析损坏时先另存 `.corrupted-*.txt` 留证并在恢复备份后强制叠加最新吊销列表，防止旧凭证因备份回退而复活；
  - 云端对非管理员脱敏 `policy.updatedBy`、`anchors.updatedBy` 与 `quotaHistory[*].reportedBy`，同时在 `policy.exemptEmails` 中保留调用者本人白名单项，确保普通成员免熔断功能正常生效。
- **退组/切组历史数据隔离、自动时间戳备份与强制加密恢复码**：
  - 退出或切换家庭组时自动清空旧组 `localEvents`、原绑定邮箱与旧策略并写入新入组时间水位线，避免 A 家庭组的历史消耗与邮箱上传至 B 家庭组；修复退组动作返回完整看板状态对象；
  - 管理员断开重置及跨平台卸载脚本（覆盖 `antigravity` / `antigravity-cli` / `antigravity-ide` 三套目录）均按时间戳自动执行管理员密钥备份，避免覆盖历史备份；
  - 管理员恢复码升级为 `AGYADM2-...` 格式，强制要求至少 8 位口令并以 `AES-256-GCM + scrypt` 加密，恢复失败时自动原子回滚本机原配置与密钥。
- **模型上下文深度递归脱敏与网络重定向加固**：
  - `redactStateForModelToolResult` 与 `/family` 报表对 `buckets`、`fiveHour`、`weekly`、`analytics`、`antiCheat` 等全部嵌套结构执行递归脱敏，隐去非本人邮箱与设备主机名；
  - 所有 `curl` 调用新增 `--proto-redir =https`，收紧 Google Apps Script 域名校验，并同步修订全套开源文档以准确反映实现边界。

## [5.0.0] - 2026-12-13

- 引入离线项目官方 `Ed25519` 发布签名、`AGYCAR-...` v2 一次性邀请配对码与每设备独立 SHA-256 凭证、MCP 写工具 `visibility: ['app']` 隔离、导出目录 `.git` 防误删保护、增量字节偏移日志解析及 `Node.js v22.24.0` 固定 SHA-256 指纹校验。
