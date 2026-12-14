## 变更摘要 (Summary)

- 简述本次 PR 解决的问题或新增的改进：

## 自检清单 (Checklist)

- [ ] 已运行 `npm run build`，确保 `src/` 源码与预编译产物 (`ui/app.html`、`scripts/server.cjs`) 逐字节同步（请勿手工修改 `release-signature.json`，正式发版签名由维护者在发版时离线生成）
- [ ] 已运行 `npm test`，全部自动化安全与核心业务测试通过
- [ ] 提交的代码、截图、日志与测试数据中**不包含**任何真实邮箱、`AGYCAR-...` 配对码、`AGYADM2-...` 恢复码、Apps Script 部署网址或 Telegram Token
- [ ] 若修改了 `setup/` 安装脚本：`.ps1` 保持 UTF-8 带 BOM + CRLF，`.sh` / `.command` 保持 LF
- [ ] 若改动涉及数据采集、网络请求或权限边界，已同步更新 `SECURITY.md`、`README.md` 与英文版 `README.en.md`
