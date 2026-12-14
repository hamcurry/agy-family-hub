#!/usr/bin/env bash
# AGY Family Hub · macOS / Linux 安装管理（安装 / 更新 / 修复 / 卸载）
#
# 用法：
#   macOS：双击安装包根目录的「AGY Family Hub (macOS).command」打开菜单；
#   Linux：在终端执行 bash agy-setup.sh（源码仓库内为 bash setup/agy-setup.sh）；
#   也可带参数跳过菜单：install | repair | uninstall。
#
# 安全说明：
#   - 安装前只用 Node.js 内置 fs/crypto 与本脚本内置的官方公钥校验 10 个受保护文件的 Ed25519 签名，
#     不会在验签前加载安装包内的任何代码；
#   - 自动下载的便携版 Node.js 会先比对内置的官方 SHA-256 指纹；
#   - 卸载时若本机有管理员密钥，可用口令生成 AES-256-GCM 加密备份（口令两次输入）。

set -u
: "${HOME:?HOME is not set}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.gemini/runtime/node/bin:$HOME/.local/bin:$PATH"

# ---------------------------------------------------------------- 常量
SETUP_DIR="$(cd "$(dirname "$0")" && pwd)"
PKG_ROOT="$(cd "$SETUP_DIR/.." && pwd)"
NODE_VER="v22.24.0"
NODE_BIN=""
TARGET="$HOME/.gemini/config/plugins/family-usage"
DATA_VARIANTS="antigravity antigravity-cli antigravity-ide"
BACKUP_DIR="$HOME/.gemini/family-usage-admin-backup"
PLUGIN_ITEMS="plugin.json release-signature.json mcp_config.json hooks.json README.md README.en.md LICENSE THIRD_PARTY_NOTICES.md assets scripts lib ui skills cloud"
OFFICIAL_PUB_PEM="-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAaTJ7CIVRIDWEvrQzjR2Z3vIsYKnI5aSisVlVPODtoqY=
-----END PUBLIC KEY-----"
# 首次安装零模块加载前置验签：仅调用 Node 内置 fs/crypto 与上方硬编码公钥校验 10 个文件
VERIFY_JS="const fs=require('fs'),p=require('path'),c=require('crypto'),r=process.argv[1],k=process.argv[2];const s=JSON.parse(fs.readFileSync(p.join(r,'release-signature.json'),'utf8')),m=JSON.parse(fs.readFileSync(p.join(r,'plugin.json'),'utf8'));if(!s||s.version!==m.version)process.exit(2);const f=['plugin.json','README.md','assets/logo.svg','lib/core.cjs','scripts/hook.cjs','scripts/server.cjs','ui/app.html','skills/family/SKILL.md','skills/family-usage/SKILL.md','cloud/google-apps-script.gs'];const e=f.map(x=>x+':'+c.createHash('sha256').update(fs.readFileSync(p.join(r,x),'utf8').replace(/\r\n/g,'\n'),'utf8').digest('hex')).join('|');const ok=c.verify(null,Buffer.from('agy-official-release-v5.1|'+m.version+'|'+e,'utf8'),k,Buffer.from(s.signatureBase64,'base64'));process.exit(ok?0:2);"

case "$(uname -s)" in
  Darwin) OS_LABEL="macOS" ;;
  *) OS_LABEL="Linux" ;;
esac

# ---------------------------------------------------------------- 界面
if [ -t 1 ]; then
  C_RESET=$'\033[0m'; C_DIM=$'\033[2m'; C_CYAN=$'\033[36m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_RED=$'\033[31m'; C_BOLD=$'\033[1m'
else
  C_RESET=''; C_DIM=''; C_CYAN=''; C_GREEN=''; C_YELLOW=''; C_RED=''; C_BOLD=''
fi
rule() { printf '  %s════════════════════════════════════════════════%s\n' "$C_CYAN" "$C_RESET"; }
header() {
  echo ""
  rule
  if [ -n "$PKG_VERSION" ]; then
    printf '    %sAGY Family Hub%s · 家庭用量面板    %sv%s%s\n' "$C_BOLD$C_CYAN" "$C_RESET" "$C_DIM" "$PKG_VERSION" "$C_RESET"
  else
    printf '    %sAGY Family Hub%s · 家庭用量面板\n' "$C_BOLD$C_CYAN" "$C_RESET"
  fi
  printf '    %s%s%s\n' "$C_DIM" "$1" "$C_RESET"
  rule
  echo ""
}
step() { printf '  %s[%s/%s]%s %s\n' "$C_CYAN" "$1" "$2" "$C_RESET" "$3"; }
ok() { printf '        %s√ %s%s\n' "$C_GREEN" "$1" "$C_RESET"; }
note() { printf '        %s%s%s\n' "$C_DIM" "$1" "$C_RESET"; }
caution() { printf '        %s! %s%s\n' "$C_YELLOW" "$1" "$C_RESET"; }
field() { printf '    %s%s%s%s%s%s\n' "$C_DIM" "$1" "$C_RESET" "$3" "$2" "$C_RESET"; }
fail() { echo ""; printf '  %s× %s%s\n' "$C_RED" "$1" "$C_RESET"; return 1; }
wait_exit() { echo ""; read -r -p "  按回车键关闭窗口 " _ || true; }

# ---------------------------------------------------------------- 工具函数
json_version() {
  [ -f "$1" ] || { echo ""; return; }
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}
# 比较两个 x.y.z 版本：输出 -1 / 0 / 1
semver_cmp() {
  local a1="" a2="" a3="" b1="" b2="" b3="" pair="" x="" y=""
  IFS=. read -r a1 a2 a3 <<EOF
$1
EOF
  IFS=. read -r b1 b2 b3 <<EOF
$2
EOF
  for pair in "${a1:-0}:${b1:-0}" "${a2:-0}:${b2:-0}" "${a3:-0}:${b3:-0}"; do
    x="${pair%%:*}"; y="${pair##*:}"
    x="${x%%[!0-9]*}"; y="${y%%[!0-9]*}"
    if [ "${x:-0}" -lt "${y:-0}" ]; then echo -1; return; fi
    if [ "${x:-0}" -gt "${y:-0}" ]; then echo 1; return; fi
  done
  echo 0
}
find_node() {
  if command -v node >/dev/null 2>&1; then
    local major=""
    major="$(node -v 2>/dev/null | sed 's/^v//;s/\..*//')"
    if [ -n "$major" ] && [ "$major" -ge 20 ] 2>/dev/null; then command -v node; return 0; fi
  fi
  return 1
}
pinned_node_sha() {
  case "$1" in
    "node-v22.24.0-darwin-arm64.tar.gz") echo "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b" ;;
    "node-v22.24.0-darwin-x64.tar.gz") echo "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741" ;;
    "node-v22.24.0-linux-x64.tar.gz") echo "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463" ;;
    "node-v22.24.0-linux-arm64.tar.gz") echo "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85" ;;
    *) echo "" ;;
  esac
}
# 下载并校验便携版 Node.js，成功后写入全局变量 NODE_BIN
install_portable_node() {
  local os="" arch="" pkg="" tmp="" exp="" act="" runtime=""
  os="$(uname -s | tr '[:upper:]' '[:lower:]')"
  case "$(uname -m)" in arm64|aarch64) arch="arm64" ;; *) arch="x64" ;; esac
  pkg="node-${NODE_VER}-${os}-${arch}"
  runtime="$HOME/.gemini/runtime"
  tmp="$(mktemp -d)/${pkg}.tar.gz"
  mkdir -p "$runtime"
  note "下载 https://nodejs.org/dist/${NODE_VER}/${pkg}.tar.gz"
  if ! curl --proto =https --proto-redir =https -fL --progress-bar --max-time 180 -o "$tmp" "https://nodejs.org/dist/${NODE_VER}/${pkg}.tar.gz"; then
    note "官方源失败，改用镜像 npmmirror.com"
    curl --proto =https --proto-redir =https -fL --progress-bar --max-time 240 -o "$tmp" "https://npmmirror.com/mirrors/node/${NODE_VER}/${pkg}.tar.gz" \
      || { rm -f "$tmp"; fail "未能下载 Node.js。请检查网络，或从 https://nodejs.org/ 安装 Node.js 20 以上版本后重试。"; return 1; }
  fi
  exp="$(pinned_node_sha "${pkg}.tar.gz")"
  if command -v sha256sum >/dev/null 2>&1; then act="$(sha256sum "$tmp" | cut -d ' ' -f 1)"; else act="$(shasum -a 256 "$tmp" | cut -d ' ' -f 1)"; fi
  if [ -z "$exp" ] || [ "$exp" != "$act" ]; then
    rm -f "$tmp"
    fail "Node.js 安装包的 SHA-256 指纹与内置官方值不一致，已中止。"; return 1
  fi
  rm -rf "$runtime/$pkg" "$runtime/node"
  tar -xzf "$tmp" -C "$runtime" && mv "$runtime/$pkg" "$runtime/node"
  rm -f "$tmp"
  if command -v xattr >/dev/null 2>&1; then xattr -dr com.apple.quarantine "$runtime/node" 2>/dev/null || true; fi
  [ -x "$runtime/node/bin/node" ] || { fail "Node.js 解压后未找到可执行文件。"; return 1; }
  NODE_BIN="$runtime/node/bin/node"
}
# 结果写入全局变量 NODE_BIN
get_or_install_node() {
  if NODE_BIN="$(find_node)"; then
    ok "已检测到 Node.js $("$NODE_BIN" -v)"
    return 0
  fi
  note "未检测到 Node.js 20+，正在配置免安装便携版 ${NODE_VER}（不需要管理员权限）"
  install_portable_node || return 1
  ok "便携版 Node.js 已就绪：$NODE_BIN"
}
verify_signature() {
  "$1" -e "$VERIFY_JS" "$2" "$OFFICIAL_PUB_PEM" >/dev/null 2>&1
}
stop_plugin_server() { pkill -f "family-usage/scripts/server.cjs" 2>/dev/null || true; }
bind_node() {
  "$NODE_BIN" -e "const fs=require('fs'),p=require('path'),t=process.argv[1],n=process.argv[2];const mf=p.join(t,'mcp_config.json');const m=JSON.parse(fs.readFileSync(mf,'utf8'));if(!m||!m.mcpServers||!m.mcpServers.tracker){throw new Error('invalid mcp_config.json');}m.mcpServers.tracker.command=n;fs.writeFileSync(mf,JSON.stringify(m,null,2));const r=require(p.join(t,'lib','core.cjs')).repairHooksJsonIfNeeded(t,n);if(!r||r.error){throw new Error((r&&r.error)||'hooks repair failed');}" "$TARGET" "$NODE_BIN"
}

# ---------------------------------------------------------------- 安装 / 更新
do_install() {
  if [ ! -f "$PKG_ROOT/plugin.json" ] || [ ! -f "$PKG_ROOT/release-signature.json" ]; then
    fail "安装包不完整：请先把压缩包完整解压（需保留 release-signature.json），再运行本程序。"; return 1
  fi
  local installed="" ans="" it=""
  installed="$(json_version "$TARGET/plugin.json")"
  if [ -n "$installed" ] && [ "$(semver_cmp "$installed" "$PKG_VERSION")" = "1" ]; then
    caution "本机已安装更新的 v$installed，继续将降级到 v$PKG_VERSION。"
    read -r -p "  确认降级吗？输入 y 继续: " ans || true
    case "$ans" in y|Y) echo "" ;; *) note "已取消。"; return 0 ;; esac
  fi

  step 1 4 "检查 Node.js 运行环境"
  get_or_install_node || return 1

  step 2 4 "校验安装包官方签名"
  verify_signature "$NODE_BIN" "$PKG_ROOT" || { fail "安装包未通过官方 Ed25519 签名校验（文件可能损坏或被改动），已中止。请从官方 GitHub Releases 重新下载。"; return 1; }
  ok "10 个受保护文件完整，官方签名有效"

  step 3 4 "复制插件文件"
  stop_plugin_server
  mkdir -p "$HOME/.gemini/config/plugins"
  rm -rf "$TARGET"
  mkdir -p "$TARGET"
  for it in $PLUGIN_ITEMS; do
    if [ -e "$PKG_ROOT/$it" ]; then cp -R "$PKG_ROOT/$it" "$TARGET/" || { fail "复制 $it 失败。"; return 1; }; fi
  done
  rm -f "$TARGET/bundled-config.json"
  ok "已安装到 $TARGET"

  step 4 4 "配置插件运行环境"
  bind_node || { fail "写入插件运行配置失败。"; return 1; }
  ok "运行环境与钩子配置完成"

  echo ""
  if [ -n "$installed" ]; then
    printf '  %s√ 已从 v%s 更新到 v%s%s\n' "$C_GREEN" "$installed" "$PKG_VERSION" "$C_RESET"
  else
    printf '  %s√ v%s 安装完成%s\n' "$C_GREEN" "$PKG_VERSION" "$C_RESET"
  fi
  echo ""
  if [ "$OS_LABEL" = "macOS" ]; then
    echo "  下一步：按 Cmd+Q 完全退出 Antigravity 后重新打开，在左侧栏打开「AGY 家庭用量面板」"
  else
    echo "  下一步：重启 Antigravity，在左侧栏打开「AGY 家庭用量面板」"
  fi
  note "· 家庭成员：选择「我是成员 · 加入家庭组」，粘贴管理员发来的 AGYCAR-... 配对码"
  note "· 管理员：选择「我是管理员 · 创建家庭组」，按提示部署到自己的 Google Drive"
}

# ---------------------------------------------------------------- 修复
do_repair() {
  [ -f "$TARGET/plugin.json" ] || { fail "本机尚未安装插件，请先选择「安装」。"; return 1; }
  step 1 3 "检查 Node.js 运行环境"
  get_or_install_node || return 1

  step 2 3 "检查已安装文件的官方签名"
  if ! verify_signature "$NODE_BIN" "$TARGET"; then
    fail "已安装文件未通过官方 Ed25519 签名校验（文件可能损坏或被改动），已中止修复。请选择「安装 / 更新」重新安装官方版本。"
    return 1
  fi
  ok "已安装文件完整，官方签名有效"

  step 3 3 "重新绑定 Node.js 并修复钩子配置"
  stop_plugin_server
  bind_node || { fail "写入插件运行配置失败。"; return 1; }
  ok "修复完成"
  echo ""
  printf '  %s√ 请重启 Antigravity 使修复生效%s\n' "$C_GREEN" "$C_RESET"
}

# ---------------------------------------------------------------- 卸载
do_uninstall() {
  local HAS_ADMIN=0 HAS_ORPHAN_OTA=0 VARIANT="" D="" ENTRY_ADMIN=0 ans="" BAK_PASS="" BAK_PASS2="" TS="" node_bin=""
  for VARIANT in $DATA_VARIANTS; do
    D="$HOME/.gemini/$VARIANT/plugin_data/family-usage"
    ENTRY_ADMIN=0
    if [ -f "$D/config.json" ] && grep -Eq '"adminKey"[[:space:]]*:[[:space:]]*"[^"]+"' "$D/config.json" 2>/dev/null; then HAS_ADMIN=1; ENTRY_ADMIN=1; fi
    if [ "$ENTRY_ADMIN" = "0" ] && [ -f "$D/ota-signing-key.json" ]; then HAS_ORPHAN_OTA=1; fi
  done

  echo "  将删除以下内容："
  note "· 插件程序（~/.gemini/.../config/plugins/family-usage）"
  note "· 本机用量缓存与配置（~/.gemini/.../plugin_data/family-usage）"
  if [ "$HAS_ADMIN" = "1" ]; then
    caution "本机存有家庭组管理员密钥。卸载前建议设置口令，生成 AES-256-GCM 加密备份。"
  elif [ "$HAS_ORPHAN_OTA" = "1" ]; then
    note "只找到 OTA 密钥，没有管理员口令，无需备份。"
  fi
  echo ""
  read -r -p "  确认卸载吗？输入 y 继续: " ans || true
  case "$ans" in y|Y) ;; *) note "已取消卸载。"; return 0 ;; esac

  if [ "$HAS_ADMIN" = "1" ]; then
    echo ""
    read -r -s -p "  设置至少 8 位备份口令（已保存过 AGYADM2 恢复码可输入 skip 跳过）: " BAK_PASS || true
    echo ""
    if [ "$BAK_PASS" != "skip" ]; then
      if [ "${#BAK_PASS}" -lt 8 ]; then unset BAK_PASS; fail "口令不足 8 位，已取消卸载以保护管理员密钥。"; return 1; fi
      read -r -s -p "  请再次输入备份口令以确认: " BAK_PASS2 || true
      echo ""
      if [ "$BAK_PASS" != "$BAK_PASS2" ]; then unset BAK_PASS BAK_PASS2; fail "两次输入的备份口令不一致，已取消卸载以保护管理员密钥。"; return 1; fi
      unset BAK_PASS2
      if ! node_bin="$(find_node)"; then unset BAK_PASS; fail "未找到 Node.js，无法生成加密备份。请先在插件面板导出 AGYADM2 恢复码，再卸载并输入 skip。"; return 1; fi
      mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
      TS="$(date +%Y%m%d-%H%M%S)"
      for VARIANT in $DATA_VARIANTS; do
        D="$HOME/.gemini/$VARIANT/plugin_data/family-usage"
        if [ -d "$D" ]; then
          AGY_UNINSTALL_PASS="$BAK_PASS" "$node_bin" -e "const fs=require('fs'),p=require('path'),c=require('crypto'),z=require('zlib'),d=process.argv[1],bd=process.argv[2],lb=process.argv[3],ts=process.argv[4],pw=process.env.AGY_UNINSTALL_PASS;const cfg=fs.existsSync(d+'/config.json')?JSON.parse(fs.readFileSync(d+'/config.json','utf8')):{};const kp=fs.existsSync(d+'/ota-signing-key.json')?JSON.parse(fs.readFileSync(d+'/ota-signing-key.json','utf8')):{};if(!cfg.adminKey)process.exit(0);const gt=c.createHash('sha256').update(String(cfg.endpointUrl||cfg.sharedDir||cfg.adminKey||'default')).digest('hex').slice(0,8);const raw=z.deflateRawSync(Buffer.from(JSON.stringify({v:3,u:cfg.endpointUrl||'',d:cfg.sharedDir||'',k:cfg.familyKey||'',a:cfg.adminKey||'',e:cfg.memberEmail||'',pk:kp.publicKeyPem||'',sk:kp.privateKeyPem||''})));const s=c.randomBytes(16),iv=c.randomBytes(12),k=c.scryptSync(pw,s,32,{N:32768,r:8,p:1,maxmem:67108864});const ci=c.createCipheriv('aes-256-gcm',k,iv),en=Buffer.concat([ci.update(raw),ci.final()]),tg=ci.getAuthTag();const code='AGYADM2-'+Buffer.concat([Buffer.from([3]),s,iv,tg,en]).toString('base64url');const o=p.join(bd,'admin-'+gt+'-'+lb+'-'+ts+'.enc.json');fs.writeFileSync(o,JSON.stringify({format:'agy-admin-encrypted-backup-v2',groupTag:gt,backedUpAt:new Date().toISOString(),cipher:'aes-256-gcm-scrypt-N32768',recoveryCode:code},null,2),{mode:0o600});const now=Date.now(),lim=90*86400*1000,gc={};fs.readdirSync(bd).filter(f=>f.endsWith('.enc.json')).map(f=>({f,a:p.join(bd,f),m:fs.statSync(p.join(bd,f)).mtimeMs,g:(f.match(/^admin-([0-9a-f]{8})-/)||[])[1]||'legacy'})).sort((a,b)=>b.m-a.m).forEach(x=>{const n=gc[x.g]||0;gc[x.g]=n+1;if(n>=5||(n>=1&&now-x.m>lim)){try{fs.unlinkSync(x.a);}catch(_){}}});" "$D" "$BACKUP_DIR" "$VARIANT" "$TS" \
            || { unset BAK_PASS; fail "生成加密备份失败，已中止卸载。"; return 1; }
        fi
      done
      unset BAK_PASS
      ok "已生成加密备份（AES-256-GCM，scrypt N=32768）：$BACKUP_DIR"
    fi
  fi

  stop_plugin_server
  rm -rf "$TARGET" "$HOME/.gemini/antigravity-cli/config/plugins/family-usage" "$HOME/.gemini/antigravity-ide/config/plugins/family-usage"
  for VARIANT in $DATA_VARIANTS; do rm -rf "$HOME/.gemini/$VARIANT/plugin_data/family-usage"; done
  echo ""
  printf '  %s√ 已卸载插件和本机缓存，重启 Antigravity 后生效%s\n' "$C_GREEN" "$C_RESET"
}

# ---------------------------------------------------------------- 菜单
show_menu() {
  local installed="" has_any=0 d="" VARIANT="" install_label="" cmp="" node_bin="" choice=""
  installed="$(json_version "$TARGET/plugin.json")"
  [ -n "$installed" ] && has_any=1
  for d in "$TARGET" "$HOME/.gemini/antigravity-cli/config/plugins/family-usage" "$HOME/.gemini/antigravity-ide/config/plugins/family-usage"; do [ -e "$d" ] && has_any=1; done
  for VARIANT in $DATA_VARIANTS; do [ -e "$HOME/.gemini/$VARIANT/plugin_data/family-usage" ] && has_any=1; done

  header "$OS_LABEL 安装管理"
  if [ -n "$installed" ]; then
    cmp="$(semver_cmp "$installed" "$PKG_VERSION")"
    if [ "$cmp" = "-1" ]; then field "本机状态    " "已安装 v$installed，可更新到 v$PKG_VERSION" "$C_YELLOW"; install_label="更新到 v$PKG_VERSION"
    elif [ "$cmp" = "0" ]; then field "本机状态    " "已安装 v$installed（与安装包相同）" "$C_GREEN"; install_label="重新安装"
    else field "本机状态    " "已安装 v$installed（比安装包新）" "$C_CYAN"; install_label="降级到 v$PKG_VERSION"; fi
  else
    field "本机状态    " "未安装" "$C_DIM"
    install_label="安装 v$PKG_VERSION"
  fi
  if node_bin="$(find_node)"; then field "Node.js     " "$("$node_bin" -v)" "$C_GREEN"; else field "Node.js     " "未检测到（安装时会自动配置）" "$C_YELLOW"; fi
  echo ""
  printf '    %s[1]%s %s\n' "$C_CYAN" "$C_RESET" "$install_label"
  if [ -n "$installed" ]; then printf '    %s[2]%s 修复（重新绑定 Node.js、修复钩子配置）\n' "$C_CYAN" "$C_RESET"; else printf '    %s[2] 修复（未安装，不可用）%s\n' "$C_DIM" "$C_RESET"; fi
  if [ "$has_any" = "1" ]; then printf '    %s[3]%s 卸载\n' "$C_CYAN" "$C_RESET"; else printf '    %s[3] 卸载（未安装，不可用）%s\n' "$C_DIM" "$C_RESET"; fi
  printf '    %s[0]%s 退出\n' "$C_CYAN" "$C_RESET"
  echo ""
  while true; do
    read -r -p "  请选择: " choice || { ACTION="exit"; return; }
    case "$choice" in
      1) ACTION="install"; return ;;
      2) if [ -n "$installed" ]; then ACTION="repair"; return; fi ;;
      3) if [ "$has_any" = "1" ]; then ACTION="uninstall"; return; fi ;;
      0|q|Q) ACTION="exit"; return ;;
    esac
    printf '  %s请输入菜单中可用的数字。%s\n' "$C_DIM" "$C_RESET"
  done
}

# ---------------------------------------------------------------- 入口
PKG_VERSION="$(json_version "$PKG_ROOT/plugin.json")"
ACTION="menu"
case "${1:-}" in
  "") ;;
  install|-install|--install) ACTION="install" ;;
  repair|fix|-repair|--repair) ACTION="repair" ;;
  uninstall|remove|-uninstall|--uninstall) ACTION="uninstall" ;;
  *) echo "  未知参数：$1。可用参数：install / repair / uninstall"; exit 2 ;;
esac

INTERACTIVE_MENU=0
if [ "$ACTION" = "menu" ]; then
  INTERACTIVE_MENU=1
  show_menu
  [ "$ACTION" = "exit" ] && exit 0
  echo ""
else
  case "$ACTION" in
    install) header "安装 / 更新" ;;
    repair) header "修复" ;;
    uninstall) header "卸载" ;;
  esac
fi

STATUS=0
case "$ACTION" in
  install) do_install || STATUS=1 ;;
  repair) do_repair || STATUS=1 ;;
  uninstall) do_uninstall || STATUS=1 ;;
esac
[ "$INTERACTIVE_MENU" = "1" ] && wait_exit
exit $STATUS
