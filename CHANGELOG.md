# 更新日志 (`CHANGELOG.md`)

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [5.2.0] - 2026-12-13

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
