[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$pluginDirs = @(
  (Join-Path $env:USERPROFILE ".gemini\config\plugins\family-usage"),
  (Join-Path $env:USERPROFILE ".gemini\antigravity-cli\config\plugins\family-usage"),
  (Join-Path $env:USERPROFILE ".gemini\antigravity-ide\config\plugins\family-usage")
)
$dataEntries = @(
  @{ Label = "antigravity"; Path = (Join-Path $env:USERPROFILE ".gemini\antigravity\plugin_data\family-usage") },
  @{ Label = "antigravity-cli"; Path = (Join-Path $env:USERPROFILE ".gemini\antigravity-cli\plugin_data\family-usage") },
  @{ Label = "antigravity-ide"; Path = (Join-Path $env:USERPROFILE ".gemini\antigravity-ide\plugin_data\family-usage") }
)
$hasAdminKey = $false
foreach ($entry in $dataEntries) {
  $sigKey = Join-Path $entry.Path "ota-signing-key.json"
  $cfgJson = Join-Path $entry.Path "config.json"
  if (Test-Path $sigKey) { $hasAdminKey = $true }
  if (Test-Path $cfgJson) {
    try { $c = Get-Content -LiteralPath $cfgJson -Raw -Encoding UTF8 | ConvertFrom-Json; if ($c.adminKey) { $hasAdminKey = $true } } catch {}
  }
}
if ($hasAdminKey) {
  Write-Host "⚠️ 检测到本机存有家庭组管理员密钥！为防止明文落盘，卸载前可设置口令生成 AES-256-GCM 加密备份。" -ForegroundColor Yellow
}
$ans = Read-Host "确认卸载「AGY 家庭用量面板」插件吗？输入 y 确认"
if ($ans -match "^[yY]") {
  if ($hasAdminKey) {
    $secPass = Read-Host "请设置至少 8 位备份加密口令（若您已保存过 AGYADM2 恢复码无需备份，请输入 skip）" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass)
    try { $bakPass = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    if ($bakPass -ne "skip") {
      if ($bakPass.Length -lt 8) { $bakPass = $null; Write-Host "❌ 口令不足 8 位，已取消卸载以保护管理员密钥。" -ForegroundColor Red; Read-Host "按回车退出"; exit 1 }
      $secPass2 = Read-Host "请再次输入备份加密口令以确认" -AsSecureString
      $bstr2 = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPass2)
      try { $bakPass2 = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr2) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr2) }
      if ($bakPass -ne $bakPass2) { $bakPass = $null; $bakPass2 = $null; Write-Host "❌ 两次输入的备份加密口令不一致，已取消卸载以保护管理员密钥。" -ForegroundColor Red; Read-Host "按回车退出"; exit 1 }
      $bakPass2 = $null
      $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
      $nodeBin = if ($nodeCmd) { $nodeCmd.Source } else { Join-Path $env:USERPROFILE ".gemini\runtime\node\node.exe" }
      if (-not (Test-Path $nodeBin)) { Write-Host "❌ 未找到 Node 运行时执行加密备份，请先在插件内导出 AGYADM2 恢复码后再输入 skip 卸载。" -ForegroundColor Red; exit 1 }
      $bakDir = Join-Path $env:USERPROFILE ".gemini\family-usage-admin-backup"
      New-Item -ItemType Directory -Force -Path $bakDir | Out-Null
      $ts = Get-Date -Format "yyyyMMdd-HHmmss"
      $env:AGY_UNINSTALL_PASS = $bakPass
      $bakPass = $null
      $encJs = "const fs=require('fs'),p=require('path'),c=require('crypto'),z=require('zlib'),d=process.argv[1],bd=process.argv[2],lb=process.argv[3],ts=process.argv[4],pw=process.env.AGY_UNINSTALL_PASS;const cfg=fs.existsSync(d+'/config.json')?JSON.parse(fs.readFileSync(d+'/config.json','utf8')):{};const kp=fs.existsSync(d+'/ota-signing-key.json')?JSON.parse(fs.readFileSync(d+'/ota-signing-key.json','utf8')):{};if(!cfg.adminKey&&!kp.privateKeyPem)process.exit(0);const gt=c.createHash('sha256').update(String(cfg.endpointUrl||cfg.sharedDir||cfg.adminKey||'default')).digest('hex').slice(0,8);const raw=z.deflateRawSync(Buffer.from(JSON.stringify({v:3,u:cfg.endpointUrl||'',d:cfg.sharedDir||'',k:cfg.familyKey||'',a:cfg.adminKey||'',e:cfg.memberEmail||'',pk:kp.publicKeyPem||'',sk:kp.privateKeyPem||''})));const s=c.randomBytes(16),iv=c.randomBytes(12),k=c.scryptSync(pw,s,32,{N:32768,r:8,p:1,maxmem:67108864});const ci=c.createCipheriv('aes-256-gcm',k,iv),en=Buffer.concat([ci.update(raw),ci.final()]),tg=ci.getAuthTag();const code='AGYADM2-'+Buffer.concat([Buffer.from([3]),s,iv,tg,en]).toString('base64url');const o=p.join(bd,'admin-'+gt+'-'+lb+'-'+ts+'.enc.json');fs.writeFileSync(o,JSON.stringify({format:'agy-admin-encrypted-backup-v2',groupTag:gt,backedUpAt:new Date().toISOString(),cipher:'aes-256-gcm-scrypt-N32768',recoveryCode:code},null,2),{mode:0o600});const now=Date.now(),lim=90*86400*1000,gc={};fs.readdirSync(bd).filter(f=>f.endsWith('.enc.json')).map(f=>({f,a:p.join(bd,f),m:fs.statSync(p.join(bd,f)).mtimeMs,g:(f.match(/^admin-([0-9a-f]{8})-/)||[])[1]||'legacy'})).sort((a,b)=>b.m-a.m).forEach(x=>{const n=gc[x.g]||0;gc[x.g]=n+1;if(n>=5||(n>=1&&now-x.m>lim)){try{fs.unlinkSync(x.a);}catch(_){}}});"
      foreach ($entry in $dataEntries) {
        if (Test-Path $entry.Path) {
          & $nodeBin -e $encJs $entry.Path $bakDir $entry.Label $ts
          if ($LASTEXITCODE -ne 0) { Remove-Item Env:AGY_UNINSTALL_PASS -ErrorAction SilentlyContinue; Write-Host "❌ 加密备份失败，已中止卸载。" -ForegroundColor Red; exit 1 }
        }
      }
      Remove-Item Env:AGY_UNINSTALL_PASS -ErrorAction SilentlyContinue
      Write-Host "🔑 已生成 AES-256-GCM (scrypt N=32768) 口令加密备份至: $bakDir" -ForegroundColor Cyan
    }
  }
  foreach ($d in $pluginDirs) { if (Test-Path $d) { Remove-Item -Recurse -Force $d } }
  foreach ($entry in $dataEntries) { if (Test-Path $entry.Path) { Remove-Item -Recurse -Force $entry.Path } }
  Write-Host "✅ 已卸载插件目录与本地缓存，重启 Antigravity 后生效。" -ForegroundColor Green
} else {
  Write-Host "已取消卸载。"
}
Read-Host "按回车键退出"