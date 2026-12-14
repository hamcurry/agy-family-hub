# AGY Family Hub · Windows 安装管理（安装 / 更新 / 修复 / 卸载）
#
# 用法：
#   双击安装包根目录的「AGY Family Hub (Windows).cmd」打开菜单；
#   也可带参数跳过菜单：install | repair | uninstall（例如 "AGY Family Hub (Windows).cmd" install）。
#
# 安全说明：
#   - 安装前只用 Node.js 内置 fs/crypto 与本脚本内置的官方公钥校验 10 个受保护文件的 Ed25519 签名，
#     不会在验签前加载安装包内的任何代码；
#   - 自动下载的便携版 Node.js 会先比对内置的官方 SHA-256 指纹；
#   - 卸载时若本机有管理员密钥，可用口令生成 AES-256-GCM 加密备份（口令两次输入、区分大小写）。

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { $Host.UI.RawUI.WindowTitle = 'AGY Family Hub 安装管理' } catch {}

# ---------------------------------------------------------------- 常量
$PkgRoot = Split-Path -Parent $PSScriptRoot
$NodeVersion = 'v22.24.0'
$PinnedNodeSha256 = @{
  'node-v22.24.0-win-x64.zip'   = '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366'
  'node-v22.24.0-win-arm64.zip' = '05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61'
}
$OfficialPubPem = "-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAaTJ7CIVRIDWEvrQzjR2Z3vIsYKnI5aSisVlVPODtoqY=
-----END PUBLIC KEY-----"
# 首次安装零模块加载前置验签：仅调用 Node 内置 fs/crypto 与上方硬编码公钥校验 10 个文件
$VerifyJs = "const fs=require('fs'),p=require('path'),c=require('crypto'),r=process.argv[1],k=process.argv[2];const s=JSON.parse(fs.readFileSync(p.join(r,'release-signature.json'),'utf8')),m=JSON.parse(fs.readFileSync(p.join(r,'plugin.json'),'utf8'));if(!s||s.version!==m.version)process.exit(2);const f=['plugin.json','README.md','assets/logo.svg','lib/core.cjs','scripts/hook.cjs','scripts/server.cjs','ui/app.html','skills/family/SKILL.md','skills/family-usage/SKILL.md','cloud/google-apps-script.gs'];const e=f.map(x=>x+':'+c.createHash('sha256').update(fs.readFileSync(p.join(r,x),'utf8').replace(/\r\n/g,'\n'),'utf8').digest('hex')).join('|');const ok=c.verify(null,Buffer.from('agy-official-release-v5.1|'+m.version+'|'+e,'utf8'),k,Buffer.from(s.signatureBase64,'base64'));process.exit(ok?0:2);"

$PluginItems = @('plugin.json', 'release-signature.json', 'mcp_config.json', 'hooks.json', 'README.md', 'README.en.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'assets', 'scripts', 'lib', 'ui', 'skills', 'cloud')
$PluginDirs = @(
  (Join-Path $env:USERPROFILE '.gemini\config\plugins\family-usage'),
  (Join-Path $env:USERPROFILE '.gemini\antigravity-cli\config\plugins\family-usage'),
  (Join-Path $env:USERPROFILE '.gemini\antigravity-ide\config\plugins\family-usage')
)
$TargetDir = $PluginDirs[0]
$DataEntries = @(
  @{ Label = 'antigravity'; Path = (Join-Path $env:USERPROFILE '.gemini\antigravity\plugin_data\family-usage') },
  @{ Label = 'antigravity-cli'; Path = (Join-Path $env:USERPROFILE '.gemini\antigravity-cli\plugin_data\family-usage') },
  @{ Label = 'antigravity-ide'; Path = (Join-Path $env:USERPROFILE '.gemini\antigravity-ide\plugin_data\family-usage') }
)
$BackupDir = Join-Path $env:USERPROFILE '.gemini\family-usage-admin-backup'

# ---------------------------------------------------------------- 界面
function Write-Rule { Write-Host ('  ' + ('═' * 48)) -ForegroundColor DarkCyan }
function Write-Header([string]$subtitle) {
  Write-Host ''
  Write-Rule
  Write-Host '    AGY Family Hub' -NoNewline -ForegroundColor Cyan
  Write-Host ' · 家庭用量面板' -NoNewline -ForegroundColor White
  if ($script:PkgVersion) { Write-Host "    v$script:PkgVersion" -ForegroundColor DarkGray } else { Write-Host '' }
  Write-Host "    $subtitle" -ForegroundColor DarkGray
  Write-Rule
  Write-Host ''
}
function Write-Step([int]$n, [int]$total, [string]$text) {
  Write-Host ("  [{0}/{1}] " -f $n, $total) -NoNewline -ForegroundColor DarkCyan
  Write-Host $text -ForegroundColor White
}
function Write-Ok([string]$text) { Write-Host "        √ $text" -ForegroundColor Green }
function Write-Note([string]$text) { Write-Host "        $text" -ForegroundColor Gray }
function Write-Caution([string]$text) { Write-Host "        ! $text" -ForegroundColor Yellow }
function Write-Fail([string]$text) { Write-Host "  × $text" -ForegroundColor Red }
function Write-Field([string]$label, [string]$value, [string]$color = 'White') {
  Write-Host ("    {0}" -f $label) -NoNewline -ForegroundColor DarkGray
  Write-Host $value -ForegroundColor $color
}
function Wait-Exit([string]$msg = '按回车键关闭窗口') { Write-Host ''; [void](Read-Host "  $msg") }

# ---------------------------------------------------------------- 工具函数
function Get-JsonVersion([string]$jsonPath) {
  if (-not (Test-Path -LiteralPath $jsonPath)) { return '' }
  try { return [string]((Get-Content -LiteralPath $jsonPath -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch { return '' }
}
function Compare-SemVer([string]$a, [string]$b) {
  try { return ([version]$a).CompareTo([version]$b) } catch { return [string]::Compare($a, $b) }
}
function Get-NodeMajor([string]$exe) {
  try {
    $v = & $exe -v 2>$null
    if ($v -match '^v(\d+)\.') { return [int]$Matches[1] }
  } catch {}
  return 0
}
# 返回 @{ Path; FromPath }；FromPath 表示来自系统 PATH，可直接以 "node" 命令启动
function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and (Test-Path -LiteralPath $cmd.Source) -and (Get-NodeMajor $cmd.Source) -ge 20) {
    return @{ Path = $cmd.Source; FromPath = $true }
  }
  foreach ($cand in @((Join-Path $env:USERPROFILE '.gemini\runtime\node\node.exe'), 'C:\Program Files\nodejs\node.exe', "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if ($cand -and (Test-Path -LiteralPath $cand) -and (Get-NodeMajor $cand) -ge 20) {
      return @{ Path = $cand; FromPath = $false }
    }
  }
  return $null
}
function Install-PortableNode {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'win-arm64' } else { 'win-x64' }
  $pkgName = "node-$NodeVersion-$arch"
  $tmpZip = Join-Path $env:TEMP "$pkgName.zip"
  $runtimeBase = Join-Path $env:USERPROFILE '.gemini\runtime'
  $extractTmp = Join-Path $runtimeBase '_extract_tmp'
  $finalNodeDir = Join-Path $runtimeBase 'node'
  if (Test-Path -LiteralPath $tmpZip) { Remove-Item -Force -LiteralPath $tmpZip }
  $ok = $false
  foreach ($url in @("https://nodejs.org/dist/$NodeVersion/$pkgName.zip", "https://npmmirror.com/mirrors/node/$NodeVersion/$pkgName.zip")) {
    Write-Note "下载 $url"
    try {
      & curl.exe --proto =https --proto-redir =https -fL --progress-bar --max-time 200 -o $tmpZip $url
      if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $tmpZip) -and ((Get-Item -LiteralPath $tmpZip).Length -gt 10000000)) { $ok = $true; break }
    } catch {}
  }
  if (-not $ok) { throw '未能下载 Node.js。请检查网络，或从 https://nodejs.org/ 安装 Node.js 20 以上版本后重试。' }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $tmpZip).Hash.ToLower()
  if ($actual -ne $PinnedNodeSha256["$pkgName.zip"]) {
    Remove-Item -Force -LiteralPath $tmpZip -ErrorAction SilentlyContinue
    throw 'Node.js 安装包的 SHA-256 指纹与内置官方值不一致，已中止。'
  }
  New-Item -ItemType Directory -Force -Path $runtimeBase | Out-Null
  if (Test-Path -LiteralPath $extractTmp) { Remove-Item -Recurse -Force -LiteralPath $extractTmp }
  Expand-Archive -LiteralPath $tmpZip -DestinationPath $extractTmp -Force
  if (Test-Path -LiteralPath $finalNodeDir) { Remove-Item -Recurse -Force -LiteralPath $finalNodeDir }
  Move-Item -LiteralPath (Join-Path $extractTmp $pkgName) -Destination $finalNodeDir
  Remove-Item -Recurse -Force -LiteralPath $extractTmp -ErrorAction SilentlyContinue
  Remove-Item -Force -LiteralPath $tmpZip -ErrorAction SilentlyContinue
  $exe = Join-Path $finalNodeDir 'node.exe'
  if (-not (Test-Path -LiteralPath $exe)) { throw 'Node.js 解压后未找到 node.exe。' }
  return @{ Path = $exe; FromPath = $false }
}
function Get-OrInstallNode {
  $n = Find-Node
  if ($n) {
    Write-Ok ("已检测到 Node.js {0}" -f (& $n.Path -v))
    return $n
  }
  Write-Note "未检测到 Node.js 20+，正在配置免安装便携版 $NodeVersion（不需要管理员权限，不修改系统 PATH）"
  $n = Install-PortableNode
  Write-Ok "便携版 Node.js 已就绪：$($n.Path)"
  return $n
}
function Test-OfficialSignature([string]$nodeExe, [string]$dir) {
  # 局部放宽错误策略：Windows PowerShell 5.1 会把重定向的 stderr 包装成错误记录
  $ErrorActionPreference = 'Continue'
  & $nodeExe -e $VerifyJs $dir $OfficialPubPem 2>$null | Out-Null
  return ($LASTEXITCODE -eq 0)
}
function Stop-PluginServer {
  try {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -match 'family-usage[\\/]+scripts[\\/]+server\.cjs' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 300
  } catch {}
}
function Set-PluginNode($node) {
  $coreJs = Join-Path $TargetDir 'lib\core.cjs'
  $mcpPath = Join-Path $TargetDir 'mcp_config.json'
  if (-not (Test-Path -LiteralPath $mcpPath)) {
    throw '缺少 mcp_config.json 配置文件，请选择「安装 / 更新」重新安装插件。'
  }
  $cmdVal = if ($node.FromPath) { 'node' } else { $node.Path.Replace('\', '/') }
  $mcpObj = Get-Content -LiteralPath $mcpPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $mcpObj -or -not $mcpObj.mcpServers -or -not $mcpObj.mcpServers.tracker) {
    throw 'mcp_config.json 结构损坏，请选择「安装 / 更新」重新安装插件。'
  }
  $mcpObj.mcpServers.tracker.command = $cmdVal
  [System.IO.File]::WriteAllText($mcpPath, ($mcpObj | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
  & $node.Path -e "const r=require(process.argv[1]).repairHooksJsonIfNeeded(process.argv[2], process.argv[3]);if(!r||r.error){console.error((r&&r.error)||'hooks repair failed');process.exit(1);}" $coreJs $TargetDir $cmdVal
  if ($LASTEXITCODE -ne 0) { throw '写入插件钩子配置 (hooks.json) 失败。' }
}
function Read-SecretLine([string]$prompt) {
  $sec = Read-Host "  $prompt" -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

# ---------------------------------------------------------------- 安装 / 更新
function Invoke-Install {
  if (-not (Test-Path -LiteralPath (Join-Path $PkgRoot 'plugin.json')) -or -not (Test-Path -LiteralPath (Join-Path $PkgRoot 'release-signature.json'))) {
    throw '安装包不完整：请先把压缩包完整解压到普通文件夹（需保留 release-signature.json），再运行本程序。'
  }
  $installed = Get-JsonVersion (Join-Path $TargetDir 'plugin.json')
  if ($installed -and (Compare-SemVer $installed $script:PkgVersion) -gt 0) {
    Write-Caution "本机已安装更新的 v$installed，继续将降级到 v$script:PkgVersion。"
    $ans = Read-Host '  确认降级吗？输入 y 继续'
    if ($ans -notmatch '^[yY]') { Write-Note '已取消。'; return }
    Write-Host ''
  }

  Write-Step 1 4 '检查 Node.js 运行环境'
  $node = Get-OrInstallNode

  Write-Step 2 4 '校验安装包官方签名'
  if (-not (Test-OfficialSignature $node.Path $PkgRoot)) {
    throw '安装包未通过官方 Ed25519 签名校验（文件可能损坏或被改动），已中止。请从官方 GitHub Releases 重新下载。'
  }
  Write-Ok '10 个受保护文件完整，官方签名有效'

  Write-Step 3 4 '复制插件文件'
  Stop-PluginServer
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  foreach ($it in $PluginItems) {
    $src = Join-Path $PkgRoot $it
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dst = Join-Path $TargetDir $it
    if ((Get-Item -LiteralPath $src).PSIsContainer) {
      New-Item -ItemType Directory -Force -Path $dst | Out-Null
      & robocopy.exe $src $dst /MIR /IS /IT /NFL /NDL /NJH /NJS /R:3 /W:1 | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "复制目录 $it 失败（robocopy 代码 $LASTEXITCODE）" }
    } else {
      Copy-Item -LiteralPath $src -Destination $dst -Force
    }
  }
  $bundled = Join-Path $TargetDir 'bundled-config.json'
  if (Test-Path -LiteralPath $bundled) { Remove-Item -Force -LiteralPath $bundled }
  Write-Ok "已安装到 $TargetDir"

  Write-Step 4 4 '配置插件运行环境'
  Set-PluginNode $node
  Write-Ok '运行环境与钩子配置完成'

  Write-Host ''
  if ($installed) { $doneText = "已从 v$installed 更新到 v$script:PkgVersion" } else { $doneText = "v$script:PkgVersion 安装完成" }
  Write-Host "  √ $doneText" -ForegroundColor Green
  Write-Host ''
  Write-Host '  下一步：重启 Antigravity，在左侧栏打开「AGY 家庭用量面板」' -ForegroundColor White
  Write-Host '    · 家庭成员：选择「我是成员 · 加入家庭组」，粘贴管理员发来的 AGYCAR-... 配对码' -ForegroundColor Gray
  Write-Host '    · 管理员：选择「我是管理员 · 创建家庭组」，按提示部署到自己的 Google Drive' -ForegroundColor Gray
}

# ---------------------------------------------------------------- 修复
function Invoke-Repair {
  if (-not (Test-Path -LiteralPath (Join-Path $TargetDir 'plugin.json'))) {
    throw '本机尚未安装插件，请先选择「安装」。'
  }
  Write-Step 1 3 '检查 Node.js 运行环境'
  $node = Get-OrInstallNode

  Write-Step 2 3 '检查已安装文件的官方签名'
  if (-not (Test-OfficialSignature $node.Path $TargetDir)) {
    throw '已安装文件未通过官方 Ed25519 签名校验（文件可能损坏或被改动），已中止修复。请选择「安装 / 更新」重新安装官方版本。'
  }
  Write-Ok '已安装文件完整，官方签名有效'

  Write-Step 3 3 '重新绑定 Node.js 并修复钩子配置'
  Stop-PluginServer
  Set-PluginNode $node
  Write-Ok '修复完成'
  Write-Host ''
  Write-Host '  √ 请重启 Antigravity 使修复生效' -ForegroundColor Green
}

# ---------------------------------------------------------------- 卸载
function Invoke-Uninstall {
  $hasAdminKey = $false
  $hasOrphanOtaKey = $false
  foreach ($entry in $DataEntries) {
    $cfgJson = Join-Path $entry.Path 'config.json'
    $entryHasAdmin = $false
    if (Test-Path -LiteralPath $cfgJson) {
      try { $c = Get-Content -LiteralPath $cfgJson -Raw -Encoding UTF8 | ConvertFrom-Json; if ($c.adminKey) { $hasAdminKey = $true; $entryHasAdmin = $true } } catch {}
    }
    if ((-not $entryHasAdmin) -and (Test-Path -LiteralPath (Join-Path $entry.Path 'ota-signing-key.json'))) { $hasOrphanOtaKey = $true }
  }

  Write-Host '  将删除以下内容：' -ForegroundColor White
  Write-Note '· 插件程序（~\.gemini\...\config\plugins\family-usage）'
  Write-Note '· 本机用量缓存与配置（~\.gemini\...\plugin_data\family-usage）'
  if ($hasAdminKey) {
    Write-Caution '本机存有家庭组管理员密钥。卸载前建议设置口令，生成 AES-256-GCM 加密备份。'
  } elseif ($hasOrphanOtaKey) {
    Write-Note '只找到 OTA 密钥，没有管理员口令，无需备份。'
  }
  Write-Host ''
  $ans = Read-Host '  确认卸载吗？输入 y 继续'
  if ($ans -notmatch '^[yY]') { Write-Note '已取消卸载。'; return }

  if ($hasAdminKey) {
    Write-Host ''
    $bakPass = Read-SecretLine '设置至少 8 位备份口令（已保存过 AGYADM2 恢复码可输入 skip 跳过）'
    if ($bakPass -ne 'skip') {
      if ($bakPass.Length -lt 8) { $bakPass = $null; throw '口令不足 8 位，已取消卸载以保护管理员密钥。' }
      $bakPass2 = Read-SecretLine '请再次输入备份口令以确认'
      if ($bakPass -cne $bakPass2) { $bakPass = $null; $bakPass2 = $null; throw '两次输入的备份口令不一致（区分大小写），已取消卸载以保护管理员密钥。' }
      $bakPass2 = $null
      $node = Find-Node
      if (-not $node) { $bakPass = $null; throw '未找到 Node.js，无法生成加密备份。请先在插件面板导出 AGYADM2 恢复码，再卸载并输入 skip。' }
      New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
      $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
      $env:AGY_UNINSTALL_PASS = $bakPass
      $bakPass = $null
      $encJs = "const fs=require('fs'),p=require('path'),c=require('crypto'),z=require('zlib'),d=process.argv[1],bd=process.argv[2],lb=process.argv[3],ts=process.argv[4],pw=process.env.AGY_UNINSTALL_PASS;const cfg=fs.existsSync(d+'/config.json')?JSON.parse(fs.readFileSync(d+'/config.json','utf8')):{};const kp=fs.existsSync(d+'/ota-signing-key.json')?JSON.parse(fs.readFileSync(d+'/ota-signing-key.json','utf8')):{};if(!cfg.adminKey)process.exit(0);const gt=c.createHash('sha256').update(String(cfg.endpointUrl||cfg.sharedDir||cfg.adminKey||'default')).digest('hex').slice(0,8);const raw=z.deflateRawSync(Buffer.from(JSON.stringify({v:3,u:cfg.endpointUrl||'',d:cfg.sharedDir||'',k:cfg.familyKey||'',a:cfg.adminKey||'',e:cfg.memberEmail||'',pk:kp.publicKeyPem||'',sk:kp.privateKeyPem||''})));const s=c.randomBytes(16),iv=c.randomBytes(12),k=c.scryptSync(pw,s,32,{N:32768,r:8,p:1,maxmem:67108864});const ci=c.createCipheriv('aes-256-gcm',k,iv),en=Buffer.concat([ci.update(raw),ci.final()]),tg=ci.getAuthTag();const code='AGYADM2-'+Buffer.concat([Buffer.from([3]),s,iv,tg,en]).toString('base64url');const o=p.join(bd,'admin-'+gt+'-'+lb+'-'+ts+'.enc.json');fs.writeFileSync(o,JSON.stringify({format:'agy-admin-encrypted-backup-v2',groupTag:gt,backedUpAt:new Date().toISOString(),cipher:'aes-256-gcm-scrypt-N32768',recoveryCode:code},null,2),{mode:0o600});const now=Date.now(),lim=90*86400*1000,gc={};fs.readdirSync(bd).filter(f=>f.endsWith('.enc.json')).map(f=>({f,a:p.join(bd,f),m:fs.statSync(p.join(bd,f)).mtimeMs,g:(f.match(/^admin-([0-9a-f]{8})-/)||[])[1]||'legacy'})).sort((a,b)=>b.m-a.m).forEach(x=>{const n=gc[x.g]||0;gc[x.g]=n+1;if(n>=5||(n>=1&&now-x.m>lim)){try{fs.unlinkSync(x.a);}catch(_){}}});"
      try {
        foreach ($entry in $DataEntries) {
          if (Test-Path -LiteralPath $entry.Path) {
            & $node.Path -e $encJs $entry.Path $BackupDir $entry.Label $ts
            if ($LASTEXITCODE -ne 0) { throw '生成加密备份失败，已中止卸载。' }
          }
        }
      } finally {
        Remove-Item Env:AGY_UNINSTALL_PASS -ErrorAction SilentlyContinue
      }
      Write-Ok "已生成加密备份（AES-256-GCM，scrypt N=32768）：$BackupDir"
    }
  }

  Stop-PluginServer
  foreach ($d in $PluginDirs) { if (Test-Path -LiteralPath $d) { Remove-Item -Recurse -Force -LiteralPath $d } }
  foreach ($entry in $DataEntries) { if (Test-Path -LiteralPath $entry.Path) { Remove-Item -Recurse -Force -LiteralPath $entry.Path } }
  Write-Host ''
  Write-Host '  √ 已卸载插件和本机缓存，重启 Antigravity 后生效' -ForegroundColor Green
}

# ---------------------------------------------------------------- 菜单
function Get-InstallState {
  $installed = Get-JsonVersion (Join-Path $TargetDir 'plugin.json')
  $hasAny = [bool]$installed
  foreach ($d in $PluginDirs) { if (Test-Path -LiteralPath $d) { $hasAny = $true } }
  foreach ($e in $DataEntries) { if (Test-Path -LiteralPath $e.Path) { $hasAny = $true } }
  return @{ Installed = $installed; HasAny = $hasAny }
}
function Show-Menu {
  $state = Get-InstallState
  $node = Find-Node
  Write-Header 'Windows 安装管理'
  if ($state.Installed) {
    $cmp = Compare-SemVer $state.Installed $script:PkgVersion
    if ($cmp -lt 0) { Write-Field '本机状态    ' "已安装 v$($state.Installed)，可更新到 v$script:PkgVersion" 'Yellow'; $installLabel = "更新到 v$script:PkgVersion" }
    elseif ($cmp -eq 0) { Write-Field '本机状态    ' "已安装 v$($state.Installed)（与安装包相同）" 'Green'; $installLabel = '重新安装' }
    else { Write-Field '本机状态    ' "已安装 v$($state.Installed)（比安装包新）" 'Cyan'; $installLabel = "降级到 v$script:PkgVersion" }
  } else {
    Write-Field '本机状态    ' '未安装' 'Gray'
    $installLabel = "安装 v$script:PkgVersion"
  }
  if ($node) { Write-Field 'Node.js     ' ("{0}" -f (& $node.Path -v)) 'Green' } else { Write-Field 'Node.js     ' '未检测到（安装时会自动配置）' 'Yellow' }
  Write-Host ''
  Write-Host '    [1] ' -NoNewline -ForegroundColor Cyan; Write-Host $installLabel
  if ($state.Installed) { Write-Host '    [2] ' -NoNewline -ForegroundColor Cyan; Write-Host '修复（重新绑定 Node.js、修复钩子配置）' }
  else { Write-Host '    [2] 修复（未安装，不可用）' -ForegroundColor DarkGray }
  if ($state.HasAny) { Write-Host '    [3] ' -NoNewline -ForegroundColor Cyan; Write-Host '卸载' }
  else { Write-Host '    [3] 卸载（未安装，不可用）' -ForegroundColor DarkGray }
  Write-Host '    [0] ' -NoNewline -ForegroundColor Cyan; Write-Host '退出'
  Write-Host ''
  while ($true) {
    $choice = (Read-Host '  请选择').Trim()
    switch ($choice) {
      '1' { return 'install' }
      '2' { if ($state.Installed) { return 'repair' } }
      '3' { if ($state.HasAny) { return 'uninstall' } }
      { $_ -in @('0', 'q', 'Q') } { return 'exit' }
    }
    Write-Host '  请输入菜单中可用的数字。' -ForegroundColor DarkGray
  }
}

# ---------------------------------------------------------------- 入口
$script:PkgVersion = Get-JsonVersion (Join-Path $PkgRoot 'plugin.json')
$action = 'menu'
if ($args.Count -gt 0) {
  switch -Regex ([string]$args[0]) {
    '^[-/]*install$' { $action = 'install' }
    '^[-/]*(repair|fix)$' { $action = 'repair' }
    '^[-/]*(uninstall|remove)$' { $action = 'uninstall' }
    default { Write-Host "  未知参数：$($args[0])。可用参数：install / repair / uninstall" -ForegroundColor Yellow; exit 2 }
  }
}

$exitCode = 0
try {
  if ($action -eq 'menu') {
    $action = Show-Menu
    if ($action -eq 'exit') { exit 0 }
    Write-Host ''
  } else {
    $titles = @{ install = '安装 / 更新'; repair = '修复'; uninstall = '卸载' }
    Write-Header $titles[$action]
  }
  switch ($action) {
    'install' { Invoke-Install }
    'repair' { Invoke-Repair }
    'uninstall' { Invoke-Uninstall }
  }
} catch {
  Write-Host ''
  Write-Fail $_.Exception.Message
  $exitCode = 1
}
Wait-Exit
exit $exitCode
