# 管理员指南

整个过程只用到你自己的 Google 账号和免费的 Google Apps Script，不需要服务器或域名，大约 5 分钟。

开始前请先按 [README](../README.md#-三步上手) 装好插件，并在 Antigravity 侧边栏打开「AGY 家庭用量面板」：

<p align="center">
  <img src="screenshots/08-local-script-install.png" width="860" alt="第一步：本地脚本一键安装引导" />
</p>

<p align="center">
  <img src="screenshots/09-agy-app-plugin-location.png" width="860" alt="第二步：在 Antigravity App 首页找到并打开插件面板" />
</p>

## 一、部署云端脚本

<p align="center">
  <img src="screenshots/10-gas-cloud-script-guide.png" width="860" alt="家庭组管理员：Google Apps Script 云端脚本 5 分钟部署图解" />
</p>

1. 在面板点「🛠️ 创建家庭组并配置 Google Drive →」，再点「📋 复制云端脚本 (v5.3 隐私席位加固版)」。
2. 打开 [script.google.com](https://script.google.com/)，用你的 Google 账号登录：
   1. 点「新建项目」，删掉默认代码，粘贴脚本，按 `Ctrl + S`（macOS 为 `Cmd + S`）保存。
   2. 点右上角「部署 → 新建部署」，类型选「Web 应用」。
   3. 「执行身份」选「我」，「谁可以访问」选「所有人」，点「部署」。
   4. 按提示授权。因为这是你自己的个人脚本，Google 会显示安全提示，依次点「高级 → 转至项目（不安全）→ 允许」即可。
3. 复制生成的网址（以 `/exec` 结尾）。
4. 回到面板，粘贴网址，填写刚才登录的 Google 邮箱，点「💾 保存并创建家庭组」。
5. **建议**：在「⚙️ 部署」点「🔑 导出加密恢复码」，设置口令，把恢复码和口令分开保存。换电脑时用它恢复管理员身份，成员不用重新配对。
6. **建议安装一次官方 `agy` CLI（仅管理员需要，普通成员无需安装）**：桌面版 App 默认不含命令行，不装也能正常统计每人 Token 与金额；建议在管理员的**任意一台电脑**终端安装一次官方 `agy` CLI 并执行 `agy` 登录同一个家庭组账号（之后无需开着终端，插件后台每 5 分钟自动静默读取**官方真实剩余 `%`、精确重置时间与满池校准基准**；若管理员本人不便安装，也可在「⚙️ 部署」勾选「允许已核验家庭号成员的 `agy` CLI 辅助补采官方余量」）：
   - Windows (PowerShell)：`irm https://antigravity.google/cli/install.ps1 | iex`
   - macOS / Linux：`curl -fsSL https://antigravity.google/cli/install.sh | bash`

> [!NOTE]
> 从面板复制的脚本已经和你的电脑绑定，别人拿到网址也无法抢先接管。如果你是直接从仓库复制 `cloud/google-apps-script.gs`，需要先在 Apps Script 编辑器里运行一次 `setupAdmin`，把日志里的 `SETUP-...` 口令填进面板。

## 二、添加家庭成员

1. 在「👥 成员」填写家人的昵称和 Google 邮箱（**如果是陌生人共享组不想收集对方邮箱，邮箱可直接留空**，系统会创建仅存 `SHA-256` 指纹的「🔒 零明文隐私席位」），可选设置个人额度上限（只用网页版 Gemini 的家人可以填 `0`），点「➕ 添加成员」。
2. 点该成员右侧的「📋 复制配对码」，把 `AGYCAR-...` 发给对方。
3. 对方安装插件后粘贴配对码即可加入。

配对码只能用一次。发错人时点成员右侧的 🔄 让旧码作废；要收回某台设备或某个成员的权限，点「吊销 / 移除设备」或「移除」，立即生效。

## 三、Telegram 家庭群推送（可选）

可以把用量简报推送到家庭群——手动推送、额度重置后自动推送，或定时推送（最短 15 分钟）。

<p align="center">
  <img src="screenshots/11-telegram-desktop-push.png" width="860" alt="Telegram 桌面端家庭群额度简报与重置通知实景" />
</p>

1. **创建机器人**：在 Telegram 找 [@BotFather](https://t.me/BotFather)，发送 `/newbot`，得到 `1234567890:AAH...` 形式的 Token。
2. **拉进群**：把机器人加入家庭群。如果是频道或全员禁言的群，把它设为管理员，只开「发布消息」权限。
3. **获取 `chat_id`**：在群里随便发一条消息，然后在浏览器打开 `https://api.telegram.org/bot<你的Token>/getUpdates`，找到 `"chat":{"id":-100...`，复制包括负号在内的数字。
4. **启用**：在面板「🛡️ 规则与推送」填入 Token 和 `chat_id`，点「💾 保存并同步全组策略」，再点「✈️ 立即测试推简报」确认能收到。

Bot Token 只保存在你的电脑和你的 Google Drive 里，成员和 AI 模型都拿不到。

## 四、日常维护

- **版本更新**：有新版本时顶栏会出现「`vX.Y.Z 待更新`」，点确认后你的电脑和全组成员会自动更新。
- **更新云端脚本**：如果 [CHANGELOG](../CHANGELOG.md) 提示云端脚本有改动（例如从 `v5.2.3` 或更早版本升级到 `v5.3.0`），在面板「⚙️ 部署」重新点「📋 复制云端脚本」，到 script.google.com 覆盖粘贴并保存，然后点「部署 → 管理部署 → ✏️ 编辑 → 版本：新版本 → 部署」。网址不变，成员无需重新配对。
- **校准额度**：全家用过一段时间后，可在「🛡️ 规则与推送 → 100% 满池基准」点「🔒 一键精准校准」，让金额估算和官方剩余比例对齐。
- **一台电脑多人轮流用**：给新成员发配对码，在这台电脑上重新配对即可。换人前请上一位先点「🔄 同步」，否则他最后一段未同步的用量会丢失。
- **移除成员**：在面板里「移除」只撤销插件权限。如果同时在 Google One 家庭组里移除对方，可能触发 Google 的 12 个月换组冷却期。
