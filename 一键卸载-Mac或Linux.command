#!/usr/bin/env bash
set -e
: "${HOME:?HOME is not set}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.gemini/runtime/node/bin:$HOME/.local/bin:$PATH"
HAS_ADMIN=0
for VARIANT in antigravity antigravity-cli antigravity-ide; do
  D="$HOME/.gemini/$VARIANT/plugin_data/family-usage"
  if [ -f "$D/ota-signing-key.json" ]; then HAS_ADMIN=1; fi
  if [ -f "$D/config.json" ] && grep -Eq '"adminKey"[[:space:]]*:[[:space:]]*"[^"]+"' "$D/config.json" 2>/dev/null; then HAS_ADMIN=1; fi
done
if [ "$HAS_ADMIN" = "1" ]; then
  echo "⚠️ 检测到本机存有家庭组管理员密钥！为防止明文落盘，卸载前可设置口令生成 AES-256-GCM 加密备份。"
fi
read -r -p "确认卸载「AGY 家庭用量面板」插件吗？输入 y 确认: " ANS || true
case "$ANS" in
  y|Y)
    if [ "$HAS_ADMIN" = "1" ]; then
      read -r -s -p "请设置至少 8 位备份加密口令（若已保存 AGYADM2 恢复码无需备份，请输入 skip）: " BAK_PASS || true
      echo ""
      if [ "$BAK_PASS" != "skip" ]; then
        if [ "${#BAK_PASS}" -lt 8 ]; then unset BAK_PASS; echo "❌ 口令不足 8 位，已取消卸载以保护管理员密钥。"; exit 1; fi
        read -r -s -p "请再次输入备份加密口令以确认: " BAK_PASS2 || true
        echo ""
        if [ "$BAK_PASS" != "$BAK_PASS2" ]; then unset BAK_PASS BAK_PASS2; echo "❌ 两次输入的备份加密口令不一致，已取消卸载以保护管理员密钥。"; exit 1; fi
        unset BAK_PASS2
        if ! command -v node >/dev/null 2>&1; then unset BAK_PASS; echo "❌ 未找到 Node 运行时执行加密备份，请先在插件面板导出 AGYADM2 恢复码后再输入 skip 卸载。"; exit 1; fi
        BAK_DIR="$HOME/.gemini/family-usage-admin-backup"
        mkdir -p "$BAK_DIR" && chmod 700 "$BAK_DIR"
        TS="$(date +%Y%m%d-%H%M%S)"
        for VARIANT in antigravity antigravity-cli antigravity-ide; do
          D="$HOME/.gemini/$VARIANT/plugin_data/family-usage"
          if [ -d "$D" ]; then
            AGY_UNINSTALL_PASS="$BAK_PASS" node -e "const fs=require('fs'),p=require('path'),c=require('crypto'),z=require('zlib'),d=process.argv[1],bd=process.argv[2],lb=process.argv[3],ts=process.argv[4],pw=process.env.AGY_UNINSTALL_PASS;const cfg=fs.existsSync(d+'/config.json')?JSON.parse(fs.readFileSync(d+'/config.json','utf8')):{};const kp=fs.existsSync(d+'/ota-signing-key.json')?JSON.parse(fs.readFileSync(d+'/ota-signing-key.json','utf8')):{};if(!cfg.adminKey&&!kp.privateKeyPem)process.exit(0);const gt=c.createHash('sha256').update(String(cfg.endpointUrl||cfg.sharedDir||cfg.adminKey||'default')).digest('hex').slice(0,8);const raw=z.deflateRawSync(Buffer.from(JSON.stringify({v:3,u:cfg.endpointUrl||'',d:cfg.sharedDir||'',k:cfg.familyKey||'',a:cfg.adminKey||'',e:cfg.memberEmail||'',pk:kp.publicKeyPem||'',sk:kp.privateKeyPem||''})));const s=c.randomBytes(16),iv=c.randomBytes(12),k=c.scryptSync(pw,s,32,{N:32768,r:8,p:1,maxmem:67108864});const ci=c.createCipheriv('aes-256-gcm',k,iv),en=Buffer.concat([ci.update(raw),ci.final()]),tg=ci.getAuthTag();const code='AGYADM2-'+Buffer.concat([Buffer.from([3]),s,iv,tg,en]).toString('base64url');const o=p.join(bd,'admin-'+gt+'-'+lb+'-'+ts+'.enc.json');fs.writeFileSync(o,JSON.stringify({format:'agy-admin-encrypted-backup-v2',groupTag:gt,backedUpAt:new Date().toISOString(),cipher:'aes-256-gcm-scrypt-N32768',recoveryCode:code},null,2),{mode:0o600});const now=Date.now(),lim=90*86400*1000,gc={};fs.readdirSync(bd).filter(f=>f.endsWith('.enc.json')).map(f=>({f,a:p.join(bd,f),m:fs.statSync(p.join(bd,f)).mtimeMs,g:(f.match(/^admin-([0-9a-f]{8})-/)||[])[1]||'legacy'})).sort((a,b)=>b.m-a.m).forEach(x=>{const n=gc[x.g]||0;gc[x.g]=n+1;if(n>=5||(n>=1&&now-x.m>lim)){try{fs.unlinkSync(x.a);}catch(_){}}});" "$D" "$BAK_DIR" "$VARIANT" "$TS"
          fi
        done
        unset BAK_PASS
        echo "🔑 已生成 AES-256-GCM (scrypt N=32768) 口令加密备份至: $BAK_DIR"
      fi
    fi
    rm -rf "$HOME/.gemini/config/plugins/family-usage" "$HOME/.gemini/antigravity-cli/config/plugins/family-usage" "$HOME/.gemini/antigravity-ide/config/plugins/family-usage"
    rm -rf "$HOME/.gemini/antigravity/plugin_data/family-usage" "$HOME/.gemini/antigravity-cli/plugin_data/family-usage" "$HOME/.gemini/antigravity-ide/plugin_data/family-usage"
    echo "✅ 已卸载完成，重启 Antigravity 后生效。"
    ;;
  *) echo "已取消卸载。" ;;
esac