<div align="center">

<img src="assets/logo.svg" width="112" alt="AGY Family Hub" />

# AGY Family Hub

**一家人共用 Google One AI 额度，谁用了多少，侧边栏点开就知道**

Antigravity 原生插件 · 免服务器 · **只需一行配对码，即可监控成员用量**

**简体中文** · [English](README.en.md) · [下载](https://github.com/hamcurry/agy-family-hub/releases) · [管理员指南](docs/ADMIN_GUIDE.md) · [功能清单](docs/FEATURES.md) · [更新日志](CHANGELOG.md)

[![Version](https://img.shields.io/badge/version-5.3.0-3B82F6?style=flat-square&labelColor=black)](https://github.com/hamcurry/agy-family-hub/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-10B981?style=flat-square&labelColor=black)](#-三步上手)
[![Plugin](https://img.shields.io/badge/Antigravity-Native%20Plugin-8B5CF6?style=flat-square&labelColor=black)](#-为什么选它)
[![Backend](https://img.shields.io/badge/backend-Google%20Drive-F59E0B?style=flat-square&labelColor=black)](docs/ADMIN_GUIDE.md)
[![License](https://img.shields.io/badge/license-MIT-64748B?style=flat-square&labelColor=black)](LICENSE)

<img src="docs/screenshots/02-dashboard-6members.png" width="760" alt="主看板" />

</div>

## ✨ 为什么选它

<table>
<tr>
<td width="50%" valign="top">

**🧩 原生插件，点开即查**<br/>
面板直接嵌在 Antigravity 左侧 `Plugins` 里，点一下就能看全组双池余量与排行，无需另外搭建监控网站。

</td>
<td width="50%" valign="top">

**⚡ 免服务器，5 分钟部署**<br/>
管理员把一段脚本粘贴到自己的免费 Google Apps Script。没有服务器、域名、数据库，也不用改代理。

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🔗 一行配对码，成员用量自动上报**<br/>
成员装好插件后粘贴一行配对码，用量就会自动出现在家庭看板上，无需其他设置。缺 Node.js 时自动配好，不需要管理员权限。

</td>
<td width="50%" valign="top">

**🔒 数据在自己手里（支持零明文隐私模式）**<br/>
只统计 Token 数量，不上传聊天内容；可选零明文哈希席位（云端不存邮箱与电脑名），更新强制校验官方签名。

</td>
</tr>
</table>

## 🚀 三步上手

### 1️⃣ 安装（管理员和成员相同）

从 [Releases](https://github.com/hamcurry/agy-family-hub/releases) 下载安装包，**完整解压**后打开入口，选 **[1] 安装**，然后重启 Antigravity。

| 系统 | 打开这个文件 |
| :--- | :--- |
| 🪟 Windows | 双击 `AGY Family Hub (Windows).cmd` |
| 🍎 macOS | 双击 `AGY Family Hub (macOS).command` |
| 🐧 Linux | 终端执行 `bash agy-setup.sh` |

> [!TIP]
> macOS 提示「无法验证开发者」时，右键入口文件选「打开」；macOS 15 及以上到「系统设置 → 隐私与安全性」点「仍要打开」。

<details>
<summary>📸 图文引导：本地脚本一键安装 &amp; 在 Antigravity App 中找到插件面板</summary>
<br/>
<p align="center">
  <img src="docs/screenshots/08-local-script-install.png" width="820" alt="第一步：本地脚本一键安装引导" />
</p>
<p align="center">
  <img src="docs/screenshots/09-agy-app-plugin-location.png" width="820" alt="第二步：在 Antigravity App 首页找到并打开插件面板" />
</p>
</details>

### 2️⃣ 管理员：创建家庭组

1. 在侧边栏打开「AGY 家庭用量面板」，点「🛠️ 创建家庭组并配置 Google Drive →」→「📋 复制云端脚本」。
2. 打开 [script.google.com](https://script.google.com/)，新建项目，粘贴并保存。
3. 「部署 → 新建部署 → Web 应用」，执行身份选「我」，访问权限选「所有人」，复制网址。
4. 回到面板粘贴网址和邮箱，点「💾 保存并创建家庭组」。
5. 在「👥 成员」添加家人，「📋 复制配对码」发给他们。

图文详解与 Telegram 推送配置见 [管理员指南](docs/ADMIN_GUIDE.md)。

> [!TIP]
> **建议管理员安装一次官方 `agy` CLI（普通成员无需安装）**：桌面版 App 本身不暴露官方总池余量，不装 CLI 也能正常统计每人 Token 与金额；在管理员任一电脑装一次官方 `agy` CLI 并运行 `agy` 登录同账号（之后无需开着终端），即可自动同步**官方精确剩余 `%`、重置倒计时与一键满池校准**：
> - Windows (PowerShell)：`irm https://antigravity.google/cli/install.ps1 | iex`
> - macOS / Linux：`curl -fsSL https://antigravity.google/cli/install.sh | bash`

<details>
<summary>📸 图文引导：5 分钟部署 Google Apps Script 云端 &amp; Telegram 桌面端简报实景</summary>
<br/>
<p align="center">
  <img src="docs/screenshots/10-gas-cloud-script-guide.png" width="820" alt="家庭组管理员：Google Apps Script 云端脚本 5 分钟部署图解" />
</p>
<p align="center">
  <img src="docs/screenshots/11-telegram-desktop-push.png" width="820" alt="Telegram 桌面端家庭群额度简报与重置通知实景" />
</p>
</details>

### 3️⃣ 成员：一行配对码，完成

打开面板，粘贴管理员发来的配对码，点「🔗 加入家庭组」。纯命令行设备在对话框输入：

```text
/family pair AGYCAR-你的配对码
```

之后成员的用量会自动同步到家庭看板，不需要再做任何设置。

## 📊 能做什么

| | 功能 | 说明 |
| :---: | :--- | :--- |
| 📈 | 全端实时额度 | 覆盖官方 Desktop / IDE / CLI、`cc-switch` 及 **Orca / T3 Code / 独立 ACP**（JSONL + SQLite 双轨去重），多端切号互不串号 |
| 🔥 | 趋势预测 | 近 7 天趋势、24 小时分布，按当前速度预测能否撑到重置 |
| 🛡️ | 提醒限额 | 每人单独设上限，可选仅提醒、手动锁定或按池超额自动暂停（带改代码收尾保护） |
| ✈️ | Telegram 推送 | 手动、额度重置后自动、或定时将手机自适应简报推送到家庭群 |
| 🔒 | 零明文隐私席位 | 添加成员时邮箱可留空，云端仅保存不可逆 `SHA-256` 哈希与匿名设备号，适配非熟人共享组 |
| 🔄 | 自动更新 | 管理员确认一次，全组自动更新到项目官方签名版本 |

完整清单见 [功能清单](docs/FEATURES.md)。

## 🖼️ 界面预览

<table>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/01-first-open-onboarding.png" width="420" alt="首次打开" /><br/><sub>首次打开：选择身份</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/03-roster-pairing-codes.png" width="420" alt="成员管理" /><br/><sub>成员管理与配对码</sub></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/04-trends-7d-24h.png" width="420" alt="趋势" /><br/><sub>近 7 天趋势与 24 小时分布</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/05-anticheat-audit.png" width="420" alt="对账核查" /><br/><sub>用量对账核查</sub></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/06-rules-telegram-bot.png" width="420" alt="规则与推送" /><br/><sub>规则与 Telegram 推送</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/07-member-readonly-view.png" width="420" alt="成员视角" /><br/><sub>普通成员视角</sub></td>
</tr>
</table>

<div align="center"><sub>截图为插件真实界面，数据为虚构示例</sub></div>

## ⌨️ `/family` 指令

在 Antigravity 对话框输入，由本地直接回复，**不消耗 Token**。

| 指令 | 作用 |
| :--- | :--- |
| `/family` | 余量、排行和重置倒计时 |
| `/family 7d` | 加看近 7 天每日用量 |
| `/family sync` | 先同步再显示 |
| `/family pair AGYCAR-...` | 用配对码加入家庭组 |
| `/family audit` | 查看本机最近一次上传到云端的报文样本 |
| `/family help` | 全部指令 |

## 🔐 工作原理与隐私

```mermaid
flowchart LR
  M["成员的 Antigravity"] -- "Token 计数 + 设备心跳" --> C["管理员的 Google Drive（免费 Apps Script）"]
  A["管理员的 Antigravity"] -- "Token 计数 + 官方余量 + 管理" --> C
```

- **不挂反代**：插件只在本机读取会话日志里的 Token 数量，Antigravity 照常直连官方。
- **不传内容**：提问、回复、代码和文件路径都不上传；普通成员看不到他人的邮箱和设备。
- **AI 碰不到**：配对、改设置只能在面板里手动操作，AI 模型无权调用。
- **官方签名**：所有更新必须带项目官方签名，管理员也无法向成员推送自定义代码。

技术细节见 [SECURITY.md](SECURITY.md)。

## 🔄 更新

管理员顶栏出现「`vX.Y.Z 待更新`」时点确认，成员会自动跟进；也可以下载新安装包再选一次 **[1] 安装**。

> [!IMPORTANT]
> 从 `v5.2.3` 或更早版本升级时，管理员建议重新部署一次云端脚本（`v5.3`，启用零明文隐私席位与预绑定平滑接管；网址不变，成员无需重新配对），见 [管理员指南](docs/ADMIN_GUIDE.md#四日常维护)。

## ❓ 常见问题

<details>
<summary><b>管理员能看到我的聊天内容吗？非熟人组能隐藏我的邮箱和电脑名吗？</b></summary>
<br/>
聊天内容、代码和文件路径从不上传。若管理员在「👥 成员」将邮箱留空创建<b>零明文隐私席位</b>（或在「⚙️ 部署」开启零明文隐私模式，成员也可单独点「🕵️ 隐藏本机电脑名」），本机仅上传不可逆 <code>SHA-256</code> 哈希与匿名设备号 <code>PC-xxxx</code>，管理员的 Google Drive 中也不会存有你的真实邮箱或电脑名（详见 <a href="SECURITY.md">SECURITY.md</a>）。
</details>

<details>
<summary><b>面板提示「CLI离线推算中」或设备显示离线是怎么回事？</b></summary>
<br/>
不影响每人 Token 与金额统计。桌面版 App 本身不读取官方总池剩余百分比，未装命令行时默认按已上报用量推算；建议管理员在自己任一电脑（主机或配对副机）按上方命令装一次官方 <code>agy</code> CLI 并登录同账号（或在「⚙️ 部署」开启已核验成员 CLI 辅助补采），即可自动同步官方真实剩余 <code>%</code> 与重置倒计时。设备在 30 分钟内有对话或后台心跳即显示在线。
</details>

<details>
<summary><b>一台电脑几个人轮流用怎么办？</b></summary>
<br/>
换人时让管理员给新成员发配对码，在这台电脑上重新配对即可，用量不会记错人。换人前请上一位先点一次「🔄 同步」，否则他最后一段未同步的用量会丢失。
</details>

<details>
<summary><b>面板打不开或 <code>/family</code> 没反应？</b></summary>
<br/>
再次打开安装入口，选 <b>[2] 修复</b>，然后重启 Antigravity。
</details>

<details>
<summary><b>怎么退出家庭组或卸载？</b></summary>
<br/>
退出：成员在「👥 成员」点「🚪 退出家庭组」，管理员在「⚙️ 部署」点「🚪 断开/重置本机家庭组」。<br/>
卸载：打开安装入口，选 <b>[3] 卸载</b>，重启 Antigravity。
</details>

## 🛠️ 开发者

```bash
npm ci          # 需要 Node.js 20+
npm run build   # 从 src/ 可复现构建
npm test        # 自动化测试
```

参与贡献见 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题见 [SECURITY.md](SECURITY.md)。

---

<div align="center">
<sub>

[MIT License](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)

社区开源工具，与 Google、Antigravity、Anthropic 官方无关联。请遵守 Google One 家庭组条款，仅在家庭组成员之间使用。<br/>
面板中的「`$` 等效金额」按公开 API 价格估算，仅供参考，不是官方账单。

</sub>
</div>
