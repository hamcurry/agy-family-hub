# 参与贡献 (`CONTRIBUTING.md`)

欢迎提交 Issue 和 Pull Request。为保障家庭组管理员与成员的设备安全与隐私边界，提交更改前请确认符合以下约定。

## 必须遵守

1. **严守凭证与本地读取边界**：不得读取系统钥匙串 / 凭据管理器（Keychain / Credential Manager / Secret Service），不得提取、保存或传输任何 OAuth 令牌或 API Key（仅允许按 [SECURITY.md](SECURITY.md#1-本地读取的数据与精确边界) 所述只读提取本地登录状态中的邮箱字符串用于本地 SHA-256 切号免计比对）。
2. **不引入第三方外部通信**：插件仅可与用户配置的 Google Apps Script（`https://script.google.com`）、管理员自行配置的 Telegram / Webhook 以及 GitHub HTTPS 发布源通信，不添加遥测或第三方中转服务。
3. **写工具与大模型隔离**：任何涉及修改配置、配对、导出文件或触发更新的 MCP 工具必须设置 `_meta.ui.visibility = ['app']`，不得暴露给大模型调用；对大模型可见的只读工具必须经过 `redactStateForModelToolResult` 深度脱敏。
4. **不上传对话内容，不提交个人配置**：只允许上传 [SECURITY.md](SECURITY.md#2-上传的数据与可见范围隔离) 中列出的字段；切勿提交 `config.json`、`bundled-config.json`、`usage-store.json`、`*signing-key*.json`，或包含真实邮箱、网址、密钥的测试数据与截图。

## 开发、构建与测试（外部 PR 无需拥有官方发版私钥）

运行与构建要求 Node.js `>= 20.0.0`。

| 位置 | 内容 |
| :--- | :--- |
| `src/app.js` | 侧边栏界面未压缩源码 |
| `src/server.js` | MCP Server 未压缩源码 |
| `lib/core.cjs` | 核心统计、配对、10 文件官方签名校验与同步逻辑 |
| `scripts/hook.cjs` | 生命周期钩子与 `/family` 快捷指令 |
| `scripts/build.cjs` | 纯净可复现构建脚本（不读取或触发发版私钥签名） |
| `scripts/sign-release.cjs` | 离线口令加密 `Ed25519` 发版签名工具（仅在正式发版打标签前运行） |
| `scripts/package.cjs` | 生成各平台安装包（`npm run package`） |
| `setup/` | 安装管理脚本：`agy-setup.ps1`（Windows）、`agy-setup.sh`（macOS / Linux） |
| `cloud/google-apps-script.gs` | 部署在管理员 Google Drive 的云端脚本 (`v5.23`) |
| `test/repo-verify.cjs` | 自动化安全与核心业务自检套件 |

修改代码后请依次执行：

```bash
npm ci
npm run build
npm test
```

- **外部贡献者友好 CI**：`npm run build` 不会调用维护者私钥；在 Pull Request 分支修改核心源码后，`npm test` 会使用临时 `Ed25519` 密钥对完整校验 10 文件签名与篡改拦截算法，跳过维护者正式发版签名核对，确保外部 PR 可顺利通过 CI。请一并提交重新构建后的 `ui/app.html` 与 `scripts/server.cjs`（CI 会校验构建产物与源码逐字节一致）。

## 跨平台脚本与可执行位约定

- Windows 脚本（`*.ps1`）：UTF-8 带 BOM，CRLF 换行（兼容 Windows PowerShell 5.1）；`*.cmd` 为 CRLF。
- macOS / Linux 脚本（`*.command`、`*.sh`）：UTF-8 不带 BOM，LF 换行。若在 Windows 环境初始化 Git 仓库，提交前请为 Unix 脚本添加可执行权限位：
  ```bash
  git update-index --chmod=+x setup/agy-setup.sh "AGY Family Hub (macOS).command"
  ```

## 版本发布与官方签名（供项目维护者及 Fork 维护者参考）

1. 同步更新版本号：`package.json`、`plugin.json`、`lib/core.cjs`（`CLIENT_VERSION`）、`src/app.js`、`scripts/build.cjs`（页面标题）、`README.md` 与 `README.en.md` 版本徽章、`SECURITY.md`、两个 `SKILL.md` 标题，并在 `CHANGELOG.md` 写明本版改动；若改动了 `cloud/google-apps-script.gs`，在升级提示中提醒管理员重新部署云端脚本。
2. 执行 `npm run build` 重新生成构建产物后，显式运行 `npm run sign-release`（即 `node scripts/sign-release.cjs .`）并输入离线私钥加密口令，对全部 10 个可分发文件更新 `release-signature.json`。
   - 如果是您自己的 Fork 仓库，可先运行 `node scripts/sign-release.cjs --init-key` 生成口令加密的离线密钥对，同步替换 `lib/core.cjs`（`OFFICIAL_RELEASE_PUBLIC_KEY_PEM`）、`setup/agy-setup.ps1`（`$OfficialPubPem`）与 `setup/agy-setup.sh`（`OFFICIAL_PUB_PEM`）三处的内置公钥后再编译与签名（自动化测试会强制校验三处公钥完全一致）。
3. 运行 `REQUIRE_OFFICIAL_RELEASE_SIG=1 npm test` 确认正式发版签名通过，再运行 `npm run package` 在 `dist/` 生成 `AGY-Family-Hub-v<版本>-Windows.zip`、`-macOS.zip`、`-Linux.tar.gz` 与 `SHA256SUMS.txt`（未通过官方签名时拒绝打包），上传到 Release 附件；推送代码并创建对应的 GitHub Release 标签（如 `v5.2.3`，CI 在 `v*` 标签上会强制执行官方发布公钥验签）。
