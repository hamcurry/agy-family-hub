# agy-family-hub · AGY 家庭用量面板

面向 Google One 家庭组成员协作管理共享额度的 Antigravity 插件：清晰查看每位家庭成员在共享池中的消耗比例，支持可选提醒或配额上限，数据保存在家庭组管理员自己的 Google Drive。

![Version](https://img.shields.io/badge/version-5.2.0-3B82F6?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-10B981?style=flat-square)
![Backend](https://img.shields.io/badge/backend-your%20own%20Google%20Drive-F59E0B?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-64748B?style=flat-square)

*English summary — **agy-family-hub** ("AGY 家庭用量面板") is an Antigravity plugin for Google One family groups. It tracks per-member usage across the shared Gemini and Claude quota pools (5-hour and weekly windows), supports optional per-member quota caps, Telegram briefings, and usage reconciliation, and syncs via a Google Apps Script deployed in the family group administrator's own Google Drive. No third-party server is involved. All 10 OTA-updatable plugin files (including executable scripts, UI bundle, manifest, and skill instructions) are signed with an offline passphrase-encrypted maintainer `Ed25519` key and verified both during installation and before applying any OTA update.*

> [!NOTE]
> 本项目为社区开源工具，与 Google 及 Antigravity 官方无关联。请遵守 Google One 家庭组官方服务条款，仅在合规的家庭组成员间使用。界面中的「API 等效金额」是按公开 API 价格表估算的参考权重，并非官方账单，模型单价随官方调价可能需要后续版本更新维护。

## 目录

- [功能概览](#功能概览)
- [界面预览](#界面预览)
- [快速开始](#快速开始)
- [`/family` 快捷指令](#family-快捷指令)
- [工作原理与安全边界](#工作原理与安全边界)
- [常见问题](#常见问题)
- [从源码构建与验证](#从源码构建与验证)
- [许可证](#许可证)

## 功能概览

**额度监控**
- 分别统计 Gemini 与 Claude/第三方两个共享池的 5 小时窗口和 7 天窗口，可在「`$` 等效金额」与「`Token量`」两种口径间切换。
- 管理员设备装有官方 `agy` CLI 时，自动读取官方剩余比例与重置时间；CLI 离线时按已上报消耗动态推算。
- 实时燃速预测：按近期速率估算能否平稳撑到重置时间。
- 近 7 天消耗趋势、24 小时活跃时段分布，支持按成员筛选与翻看历史周期。

**成员与接入**
- 管理员和成员使用同一份通用安装包（请从官方 GitHub Releases 获取；安装脚本在复制前仅使用 Node 内置 `crypto` 校验 10 个文件的完整度与 `Ed25519` 签名，不预先加载包内模块，而首次安装的来源信任依托于官方 GitHub 下载渠道）；首次打开时选择「🔗 我是成员 · 加入家庭组」或「🔑 我是管理员 · 创建家庭组」。
- 成员粘贴管理员生成的一次性 `AGYCAR-...` 配对码即可接入（v2 配对码不含共享密钥，单次消费即作废并换发每设备独立凭证，支持超过 2,000 条历史记录的跨批次平滑绑定）；纯 CLI 设备可用 `/family pair`。
- 最多 6 个固定席位，每人固定一种高辨识度配色，所有视图顺序一致；普通成员端仅接收同伴昵称、本人白名单状态与 15 分钟聚合用量，隐藏其他成员邮箱、主机名及审计明细。
- 在同一台电脑切换到非家庭组账号或自费 API Key 模式时，新产生的用量自动不计入家庭池，且不受家庭组限额拦截。
- 成员可随时在「👥 成员」面板点击 **「🚪 退出家庭组」** 断开云端同步，并自动清空旧组本地历史记录与原绑定邮箱，防止切换至新家庭组时串入旧数据。

**规则与通知**
- 三种处置模式：仅提醒（不阻断对话）/ 仅拦截手动锁定的成员 / 超额自动暂停。
- 每人可单独设置 `0%–100%` 的额度上限（`0%` 适合仅使用网页端 Gemini 的家庭成员）。
- 自动暂停时允许当前这轮对话的步骤收尾（最多 12 步内完成当前修改），下一次新提问时再拦截；共享池余量偏低时，启动多代理并发任务前会温和提醒一次。
- Telegram 机器人：手动推送简报、额度重置后自动推送、按自定义间隔定时推送（群消息与安全通知自动隐去邮箱域名）；也可启用 Google 邮件通知。

**项目官方全文件签名与对账核查**
- **离线官方 `Ed25519` 发布签名（覆盖全部 10 个可分发文件）**：每次正式版本发布均包含由项目离线加密私钥签发的 `release-signature.json`，覆盖核心脚本、前端界面、`plugin.json`、`README.md`、图标与两个 `SKILL.md` 技能文件，禁止写入白名单之外的任何未签名文件。管理员仅可将未修改的官方签名包中转至本组 Google Drive，无法通过 OTA 向成员电脑下发自定义代码或篡改的 `SKILL.md` 提示词。
- 对账核查中心：支持会话日志高水位保留、限额后异常上报记录、单人使用时段掉电比例核对及未上报缺口交集排查。

完整功能清单见 [docs/FEATURES.md](docs/FEATURES.md)。

## 界面预览

**首次打开：选择角色（含数据与更新透明告知）**

![首次打开选择身份](docs/screenshots/01-first-open-onboarding.png)

**主看板（管理员视角，6 人示例数据）**

![主看板](docs/screenshots/02-dashboard-6members.png)

**成员管理：专属限额、独立设备凭证状态、复制一次性配对码**

![成员管理](docs/screenshots/03-roster-pairing-codes.png)

<details>
<summary>更多截图：趋势、对账核查、规则与推送、成员隐私隔离视角</summary>

**近 7 天趋势与 24 小时分布**

![趋势](docs/screenshots/04-trends-7d-24h.png)

**用量对账与完整性核查中心**

![对账核查](docs/screenshots/05-anticheat-audit.png)

**规则、满池校准与 Telegram 推送**

![规则与推送](docs/screenshots/06-rules-telegram-bot.png)

**普通成员视角（隐藏部署与推送入口，隐去其他成员邮箱与设备主机名）**

![成员视角](docs/screenshots/07-member-readonly-view.png)

</details>

截图均由插件真实界面渲染，数据为虚构示例。

## 快速开始

### 1. 安装（所有人相同）

1. 从本仓库官方 Releases 下载发行版压缩包并**完整解压**（保留目录内的 `release-signature.json`）。
2. 运行安装脚本（同时提供纯英文文件名脚本以兼容不同解压工具）：
   - **Windows**：双击 `双击安装-Windows.cmd`（或 `install-windows.cmd`）
   - **macOS / Linux**：在终端进入解压目录执行 `bash ./install-mac-linux.sh`（或双击 `一键安装-Mac或Linux.command`；若 macOS Gatekeeper 拦截下载的 `.command` 文件，可在终端对脚本执行 `xattr -d com.apple.quarantine ./install-mac-linux.sh && bash ./install-mac-linux.sh`）
3. 安装脚本会在复制插件前使用内置公钥独立校验 10 个受保护文件完整性（不预先执行包内模块）；完成后重启 Antigravity（macOS 请 `Cmd + Q` 完全退出后重开），在侧边栏打开「AGY 家庭用量面板」。

如果电脑上未检测到 Node.js `20+`，安装脚本会自动下载固定版本 Node.js LTS（`v22.24.0`）便携版到 `~/.gemini/runtime/node`，并比对脚本内置的官方固定 SHA-256 指纹，校验通过后才解压绑定；不需要系统管理员权限，也不修改系统 `PATH`。

### 2a. 成员：加入家庭组

在首次打开的页面左侧粘贴家庭组管理员发来的一次性 `AGYCAR-...` 配对码，点击「🔗 加入家庭组」。

没有图形界面的 `agy` CLI 设备，在对话框输入：

```text
/family pair AGYCAR-你的配对码
```

### 2b. 管理员：创建家庭组

1. 点击「🛠️ 创建家庭组并配置 Google Drive →」（如重装系统需恢复原管理员身份，可点击旁边的「📥 恢复已有管理员密钥」输入 `AGYADM2-...` 加密恢复码及口令解密恢复，同时向下兼容导入旧版 `AGYADM-...` 恢复码）。
2. 点击「📋 复制云端脚本 (v5.2 预绑定加固版)」（复制出的脚本会自动嵌入本机管理员密钥的 SHA-256 预绑定摘要），打开 [script.google.com](https://script.google.com/) 新建项目，粘贴并保存。
3. 选择「部署 → 新建部署 → Web 应用」，执行身份选「我」，访问权限选「所有人」，完成授权后复制 Web 应用网址（格式为 `https://script.google.com/macros/s/.../exec`）。
4. 回到插件，粘贴网址、填写与部署该脚本一致的管理员 Google 邮箱，点击「💾 保存并创建家庭组」（建议随后在部署页点击「🔑 导出加密恢复码」设置口令备份保存）。
5. 在「👥 成员」中添加家庭成员，点击「📋 复制配对码」发给对方。

> [!NOTE]
> 通过插件按钮复制的 `v5.2` 云端脚本内置了本机管理员密钥哈希预绑定，且首次绑定后会将管理员密钥指纹与分片吊销列表持久化写入 Apps Script `PropertiesService`，防止未初始化阶段被他人抢先绑定，即使误删 Google Drive 数据库文件也无法被重新抢注。若直接从 GitHub 手动复制原始脚本部署，云端强制要求先在 Apps Script 编辑器运行一次 `setupAdmin()` 生成一次性 `SETUP-...` 初始化口令后方可绑定（不依赖客户端自报邮箱）。

详细图文步骤与 Telegram 机器人配置见 [docs/ADMIN_GUIDE.md](docs/ADMIN_GUIDE.md)。

### 3. 后续更新

管理员可在「⚙️ 部署」填写上游 GitHub 仓库地址（如 `owner/repo`）：当 GitHub Releases 发布新版本时，顶栏会提示「`vX.Y.Z 待更新`」。管理员确认后，插件会拉取发布文件并校验全部 10 个分发文件的项目官方 `Ed25519` 发布签名（`release-signature.json`），支持写入失败自动原子回滚，随后同步至本组 Google Drive；成员设备在后台同步时再次校验官方发布公钥签名后完成升级。

## `/family` 快捷指令

在 Antigravity 对话框发送以下指令，由本地 `PreInvocation` 钩子直接返回结果（内置 12 秒超时兜底保护，避免配对码落入大模型上下文），不消耗模型 Token：

| 指令 | 说明 |
| :--- | :--- |
| `/family` | 两个共享池的余量、燃速、成员排行与重置倒计时 |
| `/family 7d` | 额外附带近 7 天每日消耗 |
| `/family sync` | 立即与云端同步一次后显示 |
| `/family pair AGYCAR-...` | 用一次性配对码加入家庭组（适合纯 CLI 设备） |
| `/family audit` | 查看本机最近一次发送到云端的请求结构样本 |
| `/family help` | 指令帮助 |

## 工作原理与安全边界

```mermaid
flowchart LR
  GH["GitHub Releases (含 10 文件官方 Ed25519 签名)"]
  Admin["家庭组管理员电脑"]
  Cloud["管理员的 Google Drive / Apps Script v5.2"]
  M1["成员电脑"]
  M2["成员 CLI 设备"]

  GH -- "校验官方发布签名后拉取" --> Admin
  Admin -- "原样中转官方签名更新包" --> Cloud
  Admin -. "发送一次性 AGYCAR 配对码" .-> M1
  M1 <-- "独立设备凭证上报 Token 计数 / 校验官方公钥更新" --> Cloud
  M2 <-- "独立设备凭证上报 Token 计数 / 校验官方公钥更新" --> Cloud
```

请在使用前阅读 [SECURITY.md](SECURITY.md)，其中详细披露了插件读取的全部本地文件、上传的数据格式、本地自动维护行为与已知局限：

- **只读解析与不提取令牌**：按字节偏移增量只读解析会话日志中的 Token 计数与模型标识，不上传对话提问、AI 回复、代码正文或工作区路径；仅只读提取本地登录状态中的邮箱字段在本地计算哈希做切号免计比对，不提取、不存储或上传 OAuth 令牌。
- **MCP 写工具隔离与模型脱敏**：写操作工具均设为仅面板 UI 可调用（`visibility: ['app']`，依赖宿主对 MCP Apps 可见性规范的执行）；对大模型可见的只读工具返回结果经递归脱敏，剥离管理员密钥、部署地址、配对码以及各池排行、趋势与花名册中的非本人邮箱、主机名与其他成员设备列表。
- **全文件范围官方签名校验**：全部 10 个允许 OTA 写入的文件（包括可执行脚本、UI、`plugin.json` 与 `SKILL.md`）均受 `OFFICIAL_RELEASE_PUBLIC_KEY_PEM` 签名保护，不允许写入白名单外的额外文件，防止家庭组管理员借热更渠道下发修改后的代码或技能提示词。
- **客户端本地守护、本地模式隔离与退组清理**：`local_only` 本机模式严格不探测、不写入本地 Google Drive 共享目录；点击「👥 成员 → 🚪 退出家庭组」（或恢复其他家庭组管理员身份）会立即停止同步、清空本地旧组历史记录与上游配置，并轮换设备随机盐。
- **对账核查定位**：客户端侧对账机制用于帮助家庭成员透明核对共享池消耗，运行在成员本机的数据采集无法阻止断网、卸载或修改宿主运行时的蓄意绕过。

## 常见问题

<details>
<summary><b>管理员或其他成员能看到我的聊天内容或邮箱吗？</b></summary>

任何人都看不到你的聊天提问、AI 回复或代码片段（不会上传）。在 `v5.2` 云端中，普通成员端仅接收其他成员的显示昵称与 15 分钟聚合用量，不返回其他成员或管理员的真实邮箱地址（包括配额快照 `capturedBy` 等元数据）、电脑主机名或设备列表；只有家庭组管理员在管理花名册时能看到成员绑定的邮箱。
</details>

<details>
<summary><b>如果家庭组管理员自己电脑中了病毒，或者恶意修改代码/SKILL.md 点推送，会植入成员电脑吗？</b></summary>

通过 OTA 更新渠道不会植入。`v5.2.0` 对全部 10 个允许 OTA 分发的文件（含 `core.cjs`、`hook.cjs`、`server.cjs`、`app.html`、`google-apps-script.gs`、`plugin.json`、`README.md`、图标及两个 `SKILL.md`）强制校验离线项目官方发布公钥签名，并拒绝任何白名单外的文件。一旦任意受保护文件被改动，管理员端打包与成员端验签都会拒绝应用。首次安装的信任根建立在从官方 GitHub Releases 下载安装包之上。
</details>

<details>
<summary><b>我退出当前家庭组后加入另一个家庭组，以前的消耗会带过去吗？</b></summary>

不会。退出或切换家庭组时，插件会自动清空旧组的本地历史事件、旧绑定邮箱和旧策略，并记录新的入组起始时间点，仅统计和上传加入新家庭组之后产生的用量。
</details>

<details>
<summary><b>如何退出家庭组或彻底卸载？</b></summary>

- **仅断开退出家庭组**：普通成员打开「👥 成员」点击右上角 `🚪 退出家庭组`；管理员在「⚙️ 部署」点击 `🚪 断开/重置本机家庭组`（为防止管理员密钥明文落盘，系统要求设置至少 8 位口令生成 `AES-256-GCM` 加密备份至 `~/.gemini/family-usage-admin-backup/*.enc.json`，自动保留最近 5 份 / 90 天，或确认已自行保存 `AGYADM2-...` 恢复码后跳过）。
- **彻底卸载**：运行 `双击卸载-Windows.cmd`（`uninstall-windows.cmd`）或 `bash ./uninstall-mac-linux.sh`，输入 `y` 确认后重启 Antigravity（若检测到管理员密钥，卸载脚本同样支持输入口令生成 `AES-256-GCM` 加密备份或输入 `skip` 跳过，绝不保存明文密钥副本）。
</details>

## 从源码构建与验证

仓库同时包含免安装依赖即可运行的构建产物与完整未压缩源码：

```text
├── src/                         # 前端界面 (app.js) 与 MCP Server (server.js) 完整源码
├── lib/core.cjs                 # 核心统计、同步、配对、10 文件官方签名校验与对账逻辑
├── scripts/
│   ├── hook.cjs                 # 生命周期钩子与 /family 零 Token 指令
│   ├── server.cjs               # 预打包 MCP Server（第三方依赖许可证见 THIRD_PARTY_NOTICES.md）
│   ├── build.cjs                # 纯净可复现构建脚本 (npm run build，不自动触发私钥签名)
│   └── sign-release.cjs         # 离线口令加密 Ed25519 发版签名工具 (npm run sign-release)
├── ui/app.html                  # 预编译单文件侧边栏界面
├── release-signature.json       # 当前版本全部 10 个可分发文件的官方 Ed25519 数字签名清单
├── cloud/google-apps-script.gs  # 部署到管理员 Google Drive 的云端脚本 (v5.2)
├── test/repo-verify.cjs         # 自动化安全与核心业务自检套件 (npm test)
├── docs/                        # 管理员指南、功能清单与真实渲染截图
└── 安装与卸载脚本 (中英文双入口，含零模块加载前置完整性验签与加密卸载备份)
```

需要 Node.js `>= 20.0.0`。验证源码与预编译产物逐字节一致并运行自动化安全自检：

```bash
npm ci
npm run build
npm test
```

（外部贡献者提交 PR 时无需拥有维护者发版私钥即可通过 `npm run build` 与 `npm test`；GitHub Actions 工作流 `.github/workflows/ci.yml` 会在每次提交时校验构建产物逐字节一致，并在 `v*` 发版标签上强制核验官方发布签名。贡献说明见 [CONTRIBUTING.md](CONTRIBUTING.md)。）

## 许可证

- 项目源码：[MIT License](LICENSE)
- 预打包产物中包含的第三方开源依赖声明：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

Google、Gemini、Antigravity 为 Google LLC 的商标；Claude 为 Anthropic 的商标。本项目与上述公司均无关联。
