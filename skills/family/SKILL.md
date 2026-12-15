---
name: family
description: >-
  零 Token 毫秒级查看家庭组双池额度排行、重置倒计时、近7天趋势 (/family, /family 7d, /family sync)、一次性配对码加入家庭组 (/family pair) 及上传报文隐私透明自查 (/family audit)。
---

# `/family` 家庭组零 Token 快捷指令 (`v5.2.3`)

用户在聊天输入框输入 `/family` 时，本插件的 `PreInvocation` 钩子会在调用大模型前直接以 **0 Token 消耗、`< 50ms`** 返回本地热缓存看板（内置 12 秒安全超时兜底，避免配对码进入大模型上下文）：

- `/family`：查看 Gemini 与 Claude/第三方 5h & 每周共享池排行、燃速预测与重置倒计时
- `/family 7d`：附带近 7 天全组每日消耗趋势
- `/family sync`：立即与家庭组 Google Drive 云端双向同步后输出最新报表
- `/family pair AGYCAR-...`：纯 CLI 或终端下粘贴一次性配对码加入家庭组
- `/family audit`：查看最近一次发送至云端的脱敏 JSON 请求结构样本

若钩子未拦截（例如用户在普通句子中询问家庭组当前余量），请调用只读工具 `get_family_usage_report` 或面板入口 `open_family_usage` 展示脱敏报表。
