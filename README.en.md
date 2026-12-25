<div align="center">

<img src="assets/logo.svg" width="112" alt="AGY Family Hub" />

# AGY Family Hub

**Sharing one Google One AI plan? See who used what, right in your sidebar.**

Native Antigravity plugin · No server · **Track a member's usage with just one pairing code**

[简体中文](README.md) · **English** · [Download](https://github.com/hamcurry/agy-family-hub/releases) · [Admin guide](docs/ADMIN_GUIDE.md) · [Features](docs/FEATURES.md) · [Changelog](CHANGELOG.md)

[![Version](https://img.shields.io/badge/version-5.3.0-3B82F6?style=flat-square&labelColor=black)](https://github.com/hamcurry/agy-family-hub/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-10B981?style=flat-square&labelColor=black)](#-get-started-in-3-steps)
[![Plugin](https://img.shields.io/badge/Antigravity-Native%20Plugin-8B5CF6?style=flat-square&labelColor=black)](#-why-agy-family-hub)
[![Backend](https://img.shields.io/badge/backend-Google%20Drive-F59E0B?style=flat-square&labelColor=black)](docs/ADMIN_GUIDE.md)
[![License](https://img.shields.io/badge/license-MIT-64748B?style=flat-square&labelColor=black)](LICENSE)

<img src="docs/screenshots/02-dashboard-6members.png" width="760" alt="Dashboard" />

</div>

> [!NOTE]
> The plugin UI and the guides under `docs/` are in Chinese. Button names below are quoted in Chinese with an English translation.

## ✨ Why AGY Family Hub

<table>
<tr>
<td width="50%" valign="top">

**🧩 Native sidebar plugin, one click away**<br/>
The panel lives right inside Antigravity's `Plugins` sidebar — check live shared pool quotas and rankings without running a separate monitoring website.

</td>
<td width="50%" valign="top">

**⚡ No server, 5-minute setup**<br/>
The admin pastes one script into their own free Google Apps Script. No server, domain, database or proxy.

</td>
</tr>
<tr>
<td width="50%" valign="top">

**🔗 One pairing code, usage reported automatically**<br/>
Members install the plugin and paste one pairing code. Their usage then shows up on the family dashboard automatically, with nothing else to configure. Node.js is set up automatically, no admin rights needed.

</td>
<td width="50%" valign="top">

**🔒 Your data stays yours (with zero-plaintext hash mode)**<br/>
Only token counts are tracked, never chat content. Optional zero-plaintext privacy seats keep member emails and hostnames off Google Drive; every update must be officially signed.

</td>
</tr>
</table>

## 🚀 Get started in 3 steps

### 1️⃣ Install (same for admin and members)

Download the package from [Releases](https://github.com/hamcurry/agy-family-hub/releases), **extract the whole archive**, open the launcher, choose **[1] Install**, then restart Antigravity.

| System | Open this file |
| :--- | :--- |
| 🪟 Windows | Double-click `AGY Family Hub (Windows).cmd` |
| 🍎 macOS | Double-click `AGY Family Hub (macOS).command` |
| 🐧 Linux | Run `bash agy-setup.sh` in a terminal |

> [!TIP]
> If macOS says the developer can't be verified, right-click the launcher and choose "Open". On macOS 15+, go to "System Settings → Privacy & Security" and click "Open Anyway".

<details>
<summary>📸 Visual guide: running the setup script &amp; finding the plugin in Antigravity App</summary>
<br/>
<p align="center">
  <img src="docs/screenshots/08-local-script-install.png" width="820" alt="Local script installation guide" />
</p>
<p align="center">
  <img src="docs/screenshots/09-agy-app-plugin-location.png" width="820" alt="Where to open the plugin in Antigravity App" />
</p>
</details>

### 2️⃣ Admin: create the family group

1. Open "AGY 家庭用量面板" (AGY Family Usage Panel) in the sidebar, click "🛠️ 创建家庭组并配置 Google Drive →" (Create family group and configure Google Drive) → "📋 复制云端脚本" (Copy cloud script).
2. Open [script.google.com](https://script.google.com/), create a new project, paste and save.
3. "Deploy → New deployment → Web app", set "Execute as" to "Me" and "Who has access" to "Anyone", then copy the URL.
4. Back in the panel, paste the URL and your email, then click "💾 保存并创建家庭组" (Save and create).
5. In "👥 成员" (Members), add your family and click "📋 复制配对码" (Copy pairing code) to send each person their code.

Detailed guide with Telegram setup (Chinese): [docs/ADMIN_GUIDE.md](docs/ADMIN_GUIDE.md).

> [!TIP]
> **Recommended for the admin: install the official `agy` CLI once (members don't need it)**: Per-member token and `$` tracking works without any CLI, because it reads local session logs. Installing the official `agy` CLI and running `agy` to sign in once on any admin machine (no need to keep a terminal open afterwards) unlocks **live official remaining `%`, exact reset countdowns, and one-click pool calibration**:
> - Windows (PowerShell): `irm https://antigravity.google/cli/install.ps1 | iex`
> - macOS / Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`

<details>
<summary>📸 Visual guide: deploying the Google Apps Script &amp; Telegram Desktop briefing preview</summary>
<br/>
<p align="center">
  <img src="docs/screenshots/10-gas-cloud-script-guide.png" width="820" alt="Google Apps Script deployment guide" />
</p>
<p align="center">
  <img src="docs/screenshots/11-telegram-desktop-push.png" width="820" alt="Telegram Desktop family quota briefing" />
</p>
</details>

### 3️⃣ Members: one pairing code, done

Open the panel, paste the pairing code from your admin and click "🔗 加入家庭组" (Join family group). On a CLI-only device, type in the chat box:

```text
/family pair AGYCAR-your-code
```

From then on, the member's usage syncs to the family dashboard automatically. Nothing else to set up.

## 📊 What it does

| | Feature | Description |
| :---: | :--- | :--- |
| 📈 | Full-client quota | Tracks official Desktop / IDE / CLI, `cc-switch`, and **Orca / T3 Code / standalone ACP** (dual-track JSONL + SQLite with dedup & per-surface account isolation) |
| 🔥 | Trends & forecast | 7-day trends, 24-hour activity, and whether the current pace will last until reset |
| 🛡️ | Alerts & limits | Per-person caps, with remind-only, manual lock or per-pool auto-pause (with mid-turn finish grace) |
| ✈️ | Telegram briefings | Push mobile-friendly quota briefings to your group manually, on pool reset, or on a schedule |
| 🔒 | Zero-plaintext seats | Leave email blank when adding a seat so only irreversible `SHA-256` hashes and anonymous device IDs are stored |
| 🔄 | Auto-update | The admin confirms once and the whole group updates to the officially signed release |

Full list (Chinese): [docs/FEATURES.md](docs/FEATURES.md).

## 🖼️ Screenshots

<table>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/01-first-open-onboarding.png" width="420" alt="First launch" /><br/><sub>First launch: choose your role</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/03-roster-pairing-codes.png" width="420" alt="Members" /><br/><sub>Members and pairing codes</sub></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/04-trends-7d-24h.png" width="420" alt="Trends" /><br/><sub>7-day trends and 24-hour activity</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/05-anticheat-audit.png" width="420" alt="Audit" /><br/><sub>Usage audit</sub></td>
</tr>
<tr>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/06-rules-telegram-bot.png" width="420" alt="Rules" /><br/><sub>Rules and Telegram reports</sub></td>
<td width="50%" align="center" valign="top"><img src="docs/screenshots/07-member-readonly-view.png" width="420" alt="Member view" /><br/><sub>Regular member view</sub></td>
</tr>
</table>

<div align="center"><sub>Real plugin UI with made-up data</sub></div>

## ⌨️ `/family` commands

Type these in the Antigravity chat. They're answered locally and **use no tokens**.

| Command | What it does |
| :--- | :--- |
| `/family` | Remaining quota, ranking and reset countdown |
| `/family 7d` | Adds daily usage for the last 7 days |
| `/family sync` | Sync first, then show |
| `/family pair AGYCAR-...` | Join the family group with a pairing code |
| `/family audit` | Inspect the latest payload sent to the cloud |
| `/family help` | All commands |

## 🔐 How it works & privacy

```mermaid
flowchart LR
  M["Member's Antigravity"] -- "token counts + heartbeat" --> C["Admin's Google Drive (free Apps Script)"]
  A["Admin's Antigravity"] -- "token counts + official quota + management" --> C
```

- **No proxy**: the plugin only reads token counts from local session logs. Antigravity keeps talking to Google directly.
- **No content**: prompts, replies, code and file paths are never uploaded. Regular members can't see others' emails or devices.
- **Out of AI's reach**: pairing and settings can only be changed by hand in the panel; AI models can't trigger them.
- **Officially signed**: every update must carry the project's signature, so not even the admin can push custom code to members.

Technical details: [SECURITY.md](SECURITY.md).

## 🔄 Updates

When the admin's top bar shows "`vX.Y.Z 待更新`" (update available), click to confirm and members follow automatically. Or download a newer package and run **[1] Install** again.

> [!IMPORTANT]
> When upgrading from `v5.2.3` or earlier, the admin should redeploy the cloud script once (`v5.3`, unlocking zero-plaintext privacy seats and seamless pre-bound admin takeover; the URL stays the same and members don't need to pair again). See the [admin guide](docs/ADMIN_GUIDE.md#四日常维护) (Chinese).

## ❓ FAQ

<details>
<summary><b>Can the admin see my chats?</b></summary>
<br/>
No. Chat content, code and file paths are never uploaded — only token counts, times, model names, plus your bound email and basic device info to identify your seat (see <a href="SECURITY.md">SECURITY.md</a>).
</details>

<details>
<summary><b>Why does the panel say "CLI离线推算中" (CLI offline estimation) or show a device offline?</b></summary>
<br/>
Per-member token and <code>$</code> stats still work normally. The desktop app alone does not expose Google's official remaining pool percentage, so without the CLI the panel estimates from reported usage. Install the official <code>agy</code> CLI and sign in once on any admin machine (primary or paired secondary PC) to sync live official remaining <code>%</code> and reset times automatically. Devices appear online whenever they have chat activity or a background heartbeat within the last 30 minutes.
</details>

<details>
<summary><b>Several people share one computer. What do we do?</b></summary>
<br/>
When switching people, have the admin send the new member a pairing code and pair again on that computer. Usage won't be credited to the wrong person. Ask the previous person to click "🔄 同步" (Sync) first, or their last unsynced usage will be lost.
</details>

<details>
<summary><b>The panel won't open or <code>/family</code> doesn't respond?</b></summary>
<br/>
Open the launcher again, choose <b>[2] Repair</b>, then restart Antigravity.
</details>

<details>
<summary><b>How do I leave the family group or uninstall?</b></summary>
<br/>
Leave: members click "🚪 退出家庭组" (Leave) in "👥 成员" (Members); the admin clicks "🚪 断开/重置本机家庭组" (Disconnect) in "⚙️ 部署" (Deploy).<br/>
Uninstall: open the launcher, choose <b>[3] Uninstall</b>, then restart Antigravity.
</details>

## 🛠️ For developers

```bash
npm ci          # requires Node.js 20+
npm run build   # reproducible build from src/
npm test        # automated tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to contribute and [SECURITY.md](SECURITY.md) for security issues.

---

<div align="center">
<sub>

[MIT License](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

A community open-source tool, not affiliated with Google, Antigravity or Anthropic. Follow the Google One family group terms and use it only among family group members.<br/>
The "`$` equivalent" in the panel is an estimate based on public API prices, for reference only. It is not an official bill.

</sub>
</div>
