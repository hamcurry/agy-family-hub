#!/usr/bin/env bash
set -e
: "${HOME:?HOME is not set}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.gemini/runtime/node/bin:$HOME/.local/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_PLUGIN_DIR="$SCRIPT_DIR"
TARGET="$HOME/.gemini/config/plugins/family-usage"
echo "========================================================"
echo "  AGY 家庭用量面板 (agy-family-hub v5.2.0) - 安装向导"
echo "========================================================"
if [ ! -f "$SCRIPT_DIR/plugin.json" ] || [ ! -f "$SRC_PLUGIN_DIR/release-signature.json" ]; then
  echo "❌ 请先完整解压压缩包（保留 release-signature.json 签名文件）后再运行本脚本。"
  exit 1
fi

pinned_node_sha() {
  case "$1" in
    "node-v22.24.0-darwin-arm64.tar.gz") echo "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b" ;;
    "node-v22.24.0-darwin-x64.tar.gz") echo "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741" ;;
    "node-v22.24.0-linux-x64.tar.gz") echo "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463" ;;
    "node-v22.24.0-linux-arm64.tar.gz") echo "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85" ;;
    *) echo "" ;;
  esac
}
verify_node_sha() {
  EXP="$(pinned_node_sha "$2")"
  if command -v sha256sum >/dev/null 2>&1; then ACT="$(sha256sum "$1" | cut -d " " -f 1)"; else ACT="$(shasum -a 256 "$1" | cut -d " " -f 1)"; fi
  [ -n "$EXP" ] && [ "$EXP" = "$ACT" ]
}
FOUND_NODE=""
if command -v node >/dev/null 2>&1; then
  NVER="$(node -v 2>/dev/null | sed 's/^v//;s/\..*//')"
  if [ -n "$NVER" ] && [ "$NVER" -ge 20 ] 2>/dev/null; then FOUND_NODE="$(command -v node)"; fi
fi
if [ -n "$FOUND_NODE" ]; then
  echo "✅ 已检测到本机 Node.js 环境 ($( "$FOUND_NODE" -v )): $FOUND_NODE"
else
  echo "正在自动配置免权限便携版官方 Node.js LTS 运行环境..."
  NODE_VER="v22.24.0"
  OS_NAME="$(uname -s | tr "[:upper:]" "[:lower:]")"
  ARCH_RAW="$(uname -m)"
  case "$ARCH_RAW" in arm64|aarch64) ARCH="arm64" ;; *) ARCH="x64" ;; esac
  PKG="node-${NODE_VER}-${OS_NAME}-${ARCH}"
  OFFICIAL_URL="https://nodejs.org/dist/${NODE_VER}/${PKG}.tar.gz"
  MIRROR_URL="https://npmmirror.com/mirrors/node/${NODE_VER}/${PKG}.tar.gz"
  RUNTIME_DIR="$HOME/.gemini/runtime"
  TMP_TAR="/tmp/${PKG}.tar.gz"
  mkdir -p "$RUNTIME_DIR"
  if ! curl --proto =https --proto-redir =https -fL --progress-bar --max-time 180 -o "$TMP_TAR" "$OFFICIAL_URL"; then
    if ! curl --proto =https --proto-redir =https -fL --progress-bar --max-time 240 -o "$TMP_TAR" "$MIRROR_URL"; then
      echo "❌ 下载 Node.js ($PKG) 失败，请检查网络或从 https://nodejs.org/ 手动安装 Node.js (v20+) 后重试。"
      rm -f "$TMP_TAR"
      exit 1
    fi
  fi
  if ! verify_node_sha "$TMP_TAR" "${PKG}.tar.gz"; then
    echo "❌ Node.js 安装包内置官方 SHA-256 指纹校验未通过，已中止自动安装。"
    rm -f "$TMP_TAR"
    exit 1
  fi
  rm -rf "$RUNTIME_DIR/$PKG" "$RUNTIME_DIR/node"
  tar -xzf "$TMP_TAR" -C "$RUNTIME_DIR"
  mv "$RUNTIME_DIR/$PKG" "$RUNTIME_DIR/node"
  rm -f "$TMP_TAR"
  if command -v xattr >/dev/null 2>&1; then xattr -dr com.apple.quarantine "$RUNTIME_DIR/node" 2>/dev/null || true; fi
  FOUND_NODE="$RUNTIME_DIR/node/bin/node"
  echo "✅ Node.js LTS 已自动配置完成！"
fi

# 首次安装零模块加载前置验签：仅调用 Node 内置 fs/crypto 与硬编码公钥校验 10 个文件，不预先加载待验证包内的 core.cjs
OFFICIAL_PUB_PEM="-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAaTJ7CIVRIDWEvrQzjR2Z3vIsYKnI5aSisVlVPODtoqY=
-----END PUBLIC KEY-----"
if ! "$FOUND_NODE" -e "const fs=require('fs'),p=require('path'),c=require('crypto'),r=process.argv[1],k=process.argv[2];const s=JSON.parse(fs.readFileSync(p.join(r,'release-signature.json'),'utf8')),m=JSON.parse(fs.readFileSync(p.join(r,'plugin.json'),'utf8'));if(!s||s.version!==m.version)process.exit(2);const f=['plugin.json','README.md','assets/logo.svg','lib/core.cjs','scripts/hook.cjs','scripts/server.cjs','ui/app.html','skills/family/SKILL.md','skills/family-usage/SKILL.md','cloud/google-apps-script.gs'];const e=f.map(x=>x+':'+c.createHash('sha256').update(fs.readFileSync(p.join(r,x),'utf8').replace(/\r\n/g,'\n'),'utf8').digest('hex')).join('|');const ok=c.verify(null,Buffer.from('agy-official-release-v5.1|'+m.version+'|'+e,'utf8'),k,Buffer.from(s.signatureBase64,'base64'));process.exit(ok?0:2);" "$SRC_PLUGIN_DIR" "$OFFICIAL_PUB_PEM"; then
  echo "❌ 安装包完整性与官方 Ed25519 签名校验未通过（文件可能损坏或被改动），已中止安装！请从官方 GitHub Releases 重新下载。"
  exit 1
fi
echo "✅ 安装包 10 文件完整性与官方 Ed25519 签名核验通过"

pkill -f "family-usage/scripts/server.cjs" 2>/dev/null || true
mkdir -p "$HOME/.gemini/config/plugins"
rm -rf "$TARGET"
mkdir -p "$TARGET"
for IT in plugin.json release-signature.json mcp_config.json hooks.json README.md assets scripts lib ui skills cloud; do
  if [ -e "$SCRIPT_DIR/$IT" ]; then cp -R "$SCRIPT_DIR/$IT" "$TARGET/"; fi
done
rm -f "$TARGET/bundled-config.json"
bind_node_to_plugin() {
  NODE_BIN="$1"
  "$NODE_BIN" -e "const fs=require('fs'),p=require('path'),t=process.argv[1],n=process.argv[2];const mf=p.join(t,'mcp_config.json');const m=JSON.parse(fs.readFileSync(mf,'utf8'));m.mcpServers.tracker.command=n;fs.writeFileSync(mf,JSON.stringify(m,null,2));require(p.join(t,'lib','core.cjs')).repairHooksJsonIfNeeded(t,n);" "$TARGET" "$NODE_BIN"
}
bind_node_to_plugin "$FOUND_NODE"
echo "✅ 插件文件已安装并完成配置: $TARGET"
echo ""
echo "🎉 安装完成！请重启一次 Antigravity（Mac 请按 Cmd+Q 完全退出再打开），在左侧栏打开「AGY 家庭用量面板」选择「加入家庭组 / 创建家庭组」即可！"