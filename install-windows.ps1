$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
trap {
  Write-Host ""
  Write-Host "❌ 安装过程中遇到错误: $($_.Exception.Message)" -ForegroundColor Red
  Read-Host "按回车键退出"
  exit 1
}
Write-Host "========================================================" -ForegroundColor Cyan
Write-Host "  AGY 家庭用量面板 (agy-family-hub v5.2.0) - 安装向导" -ForegroundColor Cyan
Write-Host "========================================================" -ForegroundColor Cyan
Write-Host ""
$srcPlugin = $PSScriptRoot
if (-not (Test-Path -LiteralPath (Join-Path $srcPlugin "plugin.json")) -or -not (Test-Path -LiteralPath (Join-Path $srcPlugin "release-signature.json"))) {
  Write-Host "[提示] 请先将压缩包完整解压到普通文件夹（需保留 release-signature.json 签名文件）后再运行安装脚本。" -ForegroundColor Yellow
  Read-Host "按回车键退出"
  exit 1
}

$PinnedNodeSha256 = @{
  "node-v22.24.0-win-x64.zip" = "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366"
  "node-v22.24.0-win-arm64.zip" = "05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61"
}
function Test-NodeArchiveSha256([string]$filePath, [string]$fileName) {
  $expected = $PinnedNodeSha256[$fileName]
  if (-not $expected) { return $false }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $filePath).Hash.ToLower()
  return ($expected.ToLower() -eq $actual)
}

$foundNode = $null
$cmdNodeIsValid = $false
$portableNodeExe = Join-Path $env:USERPROFILE ".gemini\runtime\node\node.exe"
$cmdNode = Get-Command node -ErrorAction SilentlyContinue
if ($cmdNode -and (Test-Path $cmdNode.Source)) {
  try {
    $verStr = & $cmdNode.Source -v 2>$null
    if ($verStr -match "^v(\d+)\." -and [int]$Matches[1] -ge 20) {
      $foundNode = $cmdNode.Source
      $cmdNodeIsValid = $true
    }
  } catch {}
}
if (-not $foundNode) {
  foreach ($cand in @($portableNodeExe, "C:\Program Files\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if ($cand -and (Test-Path $cand)) {
      try {
        $verStr = & $cand -v 2>$null
        if ($verStr -match "^v(\d+)\." -and [int]$Matches[1] -ge 20) { $foundNode = $cand; break }
      } catch {}
    }
  }
}
if ($foundNode) {
  $v = & $foundNode -v
  Write-Host "✅ 已检测到本机 Node.js 环境 ($v): $foundNode" -ForegroundColor Green
} else {
  Write-Host "正在自动配置免权限便携版官方 Node.js LTS 运行环境..." -ForegroundColor Cyan
  $nodeVer = "v22.24.0"
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or $env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { "win-arm64" } else { "win-x64" }
  $pkgName = "node-$nodeVer-$arch"
  $officialUrl = "https://nodejs.org/dist/$nodeVer/$pkgName.zip"
  $mirrorUrl = "https://npmmirror.com/mirrors/node/$nodeVer/$pkgName.zip"
  $tmpZip = Join-Path $env:TEMP "$pkgName.zip"
  $runtimeBase = Join-Path $env:USERPROFILE ".gemini\runtime"
  $extractTmp = Join-Path $runtimeBase "_extract_tmp"
  $finalNodeDir = Join-Path $runtimeBase "node"
  $dlOk = $false
  if (Test-Path $tmpZip) { Remove-Item -Force $tmpZip }
  foreach ($dlUrl in @($officialUrl, $mirrorUrl)) {
    try {
      & curl.exe --proto =https --proto-redir =https -fL --progress-bar --max-time 200 -o $tmpZip $dlUrl
      if ($LASTEXITCODE -eq 0 -and (Test-Path $tmpZip) -and ((Get-Item $tmpZip).Length -gt 10000000)) { $dlOk = $true; break }
    } catch {}
  }
  if ($dlOk -and -not (Test-NodeArchiveSha256 $tmpZip "$pkgName.zip")) {
    Write-Host "❌ Node.js 安装包内置官方 SHA-256 指纹校验未通过，已中止自动安装。" -ForegroundColor Red
    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    $dlOk = $false
  }
  if ($dlOk) {
    New-Item -ItemType Directory -Force -Path $runtimeBase | Out-Null
    if (Test-Path $extractTmp) { Remove-Item -Recurse -Force $extractTmp }
    Expand-Archive -LiteralPath $tmpZip -DestinationPath $extractTmp -Force
    $innerDir = Join-Path $extractTmp $pkgName
    if (Test-Path $finalNodeDir) { Remove-Item -Recurse -Force $finalNodeDir }
    Move-Item -LiteralPath $innerDir -Destination $finalNodeDir
    Remove-Item -Recurse -Force $extractTmp -ErrorAction SilentlyContinue
    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    $installedExe = Join-Path $finalNodeDir "node.exe"
    if (Test-Path $installedExe) {
      $foundNode = $installedExe
      Write-Host "✅ Node.js LTS 已自动配置完成！" -ForegroundColor Green
    }
  }
  if (-not $foundNode) {
    throw "未能自动下载或校验 Node.js (v20+)，请从 https://nodejs.org/ 安装 Node.js LTS 后重新运行本脚本。"
  }
}

# 首次安装零模块加载前置验签：仅调用 Node 内置 fs/crypto 与硬编码公钥校验 10 个文件（不预先 require 待验证包内的 core.cjs）
$pubPem = "-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAaTJ7CIVRIDWEvrQzjR2Z3vIsYKnI5aSisVlVPODtoqY=
-----END PUBLIC KEY-----"
$verifyJs = "const fs=require('fs'),p=require('path'),c=require('crypto'),r=process.argv[1],k=process.argv[2];const s=JSON.parse(fs.readFileSync(p.join(r,'release-signature.json'),'utf8')),m=JSON.parse(fs.readFileSync(p.join(r,'plugin.json'),'utf8'));if(!s||s.version!==m.version)process.exit(2);const f=['plugin.json','README.md','assets/logo.svg','lib/core.cjs','scripts/hook.cjs','scripts/server.cjs','ui/app.html','skills/family/SKILL.md','skills/family-usage/SKILL.md','cloud/google-apps-script.gs'];const e=f.map(x=>x+':'+c.createHash('sha256').update(fs.readFileSync(p.join(r,x),'utf8').replace(/\r\n/g,'\n'),'utf8').digest('hex')).join('|');const ok=c.verify(null,Buffer.from('agy-official-release-v5.1|'+m.version+'|'+e,'utf8'),k,Buffer.from(s.signatureBase64,'base64'));process.exit(ok?0:2);"
& $foundNode -e $verifyJs $srcPlugin $pubPem
if ($LASTEXITCODE -ne 0) {
  throw "安装包完整性与官方 Ed25519 签名校验未通过（文件可能损坏或被改动），已中止安装！请从官方 GitHub Releases 重新下载。"
}
Write-Host "✅ 安装包 10 文件完整性与官方 Ed25519 签名核验通过" -ForegroundColor Green

$pluginsRoot = Join-Path $env:USERPROFILE ".gemini\config\plugins"
$targetDir = Join-Path $pluginsRoot "family-usage"
try {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match "family-usage[\\/]+scripts[\\/]+server\.cjs" } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Milliseconds 300
} catch {}
New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
foreach ($it in @("plugin.json","release-signature.json","mcp_config.json","hooks.json","README.md","assets","scripts","lib","ui","skills","cloud")) {
  $src = Join-Path $PSScriptRoot $it
  if (Test-Path -LiteralPath $src) {
    $dst = Join-Path $targetDir $it
    if ((Get-Item -LiteralPath $src).PSIsContainer) {
      New-Item -ItemType Directory -Force -Path $dst | Out-Null
      & robocopy.exe $src $dst /MIR /IS /IT /NFL /NDL /NJH /NJS /R:3 /W:1 | Out-Null
      if ($LASTEXITCODE -ge 8) { throw "复制目录 $it 失败 (robocopy code $LASTEXITCODE)" }
    } else {
      Copy-Item -LiteralPath $src -Destination $dst -Force
    }
  }
}
$rmBundled = Join-Path $targetDir "bundled-config.json"
if (Test-Path -LiteralPath $rmBundled) { Remove-Item -Force -LiteralPath $rmBundled }

function Bind-NodeBinaryToPlugin([string]$nodeExePath) {
  $normNode = $nodeExePath.Replace("\", "/")
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $mcpPath = Join-Path $targetDir "mcp_config.json"
  if (Test-Path $mcpPath) {
    $mcpObj = Get-Content -LiteralPath $mcpPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $mcpObj.mcpServers.tracker.command = $normNode
    [System.IO.File]::WriteAllText($mcpPath, ($mcpObj | ConvertTo-Json -Depth 6), $utf8NoBom)
  }
  $coreJs = Join-Path $targetDir "lib\core.cjs"
  & $nodeExePath -e "require(process.argv[1]).repairHooksJsonIfNeeded(process.argv[2], process.argv[3])" $coreJs $targetDir $normNode
}
if (-not $cmdNodeIsValid) { Bind-NodeBinaryToPlugin $foundNode } else { & $foundNode -e "require(process.argv[1]).repairHooksJsonIfNeeded(process.argv[2])" (Join-Path $targetDir "lib\core.cjs") $targetDir }
Write-Host "✅ 插件文件已安装并完成配置: $targetDir" -ForegroundColor Green
Write-Host ""
Write-Host "🎉 安装完成！请重启一次 Antigravity，在左侧栏打开「AGY 家庭用量面板」：" -ForegroundColor Green
Write-Host "   • 家庭组成员：选择「🔗 我是成员 · 加入家庭组」，粘贴管理员发给您的 AGYCAR-... 配对码" -ForegroundColor Cyan
Write-Host "   • 家庭组管理员：选择「🔑 我是管理员 · 创建家庭组」，配置自己的 Google Drive 云端" -ForegroundColor Cyan
Read-Host "按回车键关闭窗口"