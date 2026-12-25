# install.ps1 — 安装 / 更新 dsh-muteki-hive（Muteki Hive 协同蜂群插件）
#
# 用法示例：
#   .\install.ps1
#   .\install.ps1 -HiveUrl "https://your-hive.example.com" -HiveToken "mh_xxx" -AgentLabel "alice-dsh"
#   .\install.ps1 -Profile web
#   .\install.ps1 -DryRun
#   .\install.ps1 -Doctor
param(
  [string]$Profile = "desktop",
  [string]$DshHome = "",
  [string]$HiveUrl = "",
  [string]$HiveToken = "",
  [string]$AgentLabel = "",
  [switch]$DryRun,
  [switch]$NoBackup,
  [switch]$Doctor
)

$ErrorActionPreference = "Stop"
$Plugin = "dsh-muteki-hive"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

function Step($m) { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    [OK] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    [!]  $m" -ForegroundColor Yellow }
function Die($m)  { Write-Host "    [X]  $m" -ForegroundColor Red; exit 3 }

function Get-Sha256($path) {
  (Get-FileHash -Algorithm SHA256 -Path $path).Hash.ToLowerInvariant()
}

function Copy-TreeVerified([string]$source, [string]$destination) {
  if (Test-Path $destination) { Remove-Item -LiteralPath $destination -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $destination | Out-Null
  $sourceRoot = (Resolve-Path -LiteralPath $source).ProviderPath.TrimEnd('\')
  $files = Get-ChildItem -LiteralPath $source -Recurse -File -Force | Where-Object {
    $rel = $_.FullName.Substring($sourceRoot.Length).TrimStart('\')
    $rel -notmatch '^(test|\.git|node_modules)(\\|$)'
  }
  foreach ($file in $files) {
    $relative = $file.FullName.Substring($sourceRoot.Length).TrimStart('\')
    $target = Join-Path $destination $relative
    $parent = Split-Path -Parent $target
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item -LiteralPath $file.FullName -Destination $target -Force
    if ((Get-Sha256 $file.FullName) -ne (Get-Sha256 $target)) { Die "复制校验失败：$relative" }
  }
}

function Find-DshInstallRoots {
  $roots = @()
  if ($env:DSH_DESKTOP_INSTALL) { $roots += $env:DSH_DESKTOP_INSTALL }
  if ($env:LOCALAPPDATA) { $roots += (Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness") }
  if ($env:ProgramFiles) {
    $roots += (Join-Path $env:ProgramFiles "DeepSeek Harness")
    $roots += (Join-Path $env:ProgramFiles "deepseek")
  }
  $pf86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
  if ($pf86) {
    $roots += (Join-Path $pf86 "DeepSeek Harness")
    $roots += (Join-Path $pf86 "deepseek")
  }
  foreach ($d in @("D:", "E:", "C:")) {
    if (Test-Path "$d\Program Files (x86)\deepseek") { $roots += "$d\Program Files (x86)\deepseek" }
    if (Test-Path "$d\Program Files (x86)\DeepSeek Harness") { $roots += "$d\Program Files (x86)\DeepSeek Harness" }
    if (Test-Path "$d\Program Files\deepseek") { $roots += "$d\Program Files\deepseek" }
    if (Test-Path "$d\Program Files\DeepSeek Harness") { $roots += "$d\Program Files\DeepSeek Harness" }
  }
  try {
    Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'DeepSeek|DSH' } | ForEach-Object {
      if ($_.Path) { $roots += (Split-Path -Parent $_.Path) }
    }
  } catch {}
  return $roots | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
}

function Get-DshBundledPnpm {
  $candidates = @()
  if ($DshHome) {
    $rtHome = Join-Path $DshHome "dsh-runtimes\dsh-primary-runtime\dependencies"
    foreach ($nodeRel in @("node\bin\node.exe", "node\node.exe")) {
      $candidates += @{
        Node = Join-Path $rtHome $nodeRel
        Pnpm = @((Join-Path $rtHome "pnpm\bin\pnpm.mjs"), (Join-Path $rtHome "pnpm\bin\pnpm.cjs"))
      }
    }
  }
  foreach ($root in (Find-DshInstallRoots)) {
    $rtApp = Join-Path $root "resources\runtime\primary-runtime\dependencies"
    foreach ($nodeRel in @("node\bin\node.exe", "node\node.exe")) {
      $candidates += @{
        Node = Join-Path $rtApp $nodeRel
        Pnpm = @((Join-Path $rtApp "pnpm\bin\pnpm.mjs"), (Join-Path $rtApp "pnpm\bin\pnpm.cjs"))
      }
    }
  }
  foreach ($c in $candidates) {
    if (-not (Test-Path $c.Node)) { continue }
    foreach ($p in $c.Pnpm) {
      if (Test-Path $p) { return @{ File = $c.Node; Prefix = @($p) } }
    }
  }
  $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
  if ($pnpm) { return @{ File = $pnpm.Source; Prefix = @() } }
  foreach ($pbin in @(
    (Join-Path $env:LOCALAPPDATA "pnpm\pnpm.exe"),
    (Join-Path $env:APPDATA "npm\pnpm.cmd"),
    (Join-Path $env:USERPROFILE ".local\share\pnpm\pnpm.exe")
  )) {
    if ($pbin -and (Test-Path $pbin)) { return @{ File = $pbin; Prefix = @() } }
  }
  $corepack = Get-Command corepack -ErrorAction SilentlyContinue
  if ($corepack) { return @{ File = $corepack.Source; Prefix = @("pnpm") } }
  return $null
}

function Get-DshCommand {
  $cmd = Get-Command dsh -ErrorAction SilentlyContinue
  if ($cmd) { return @{ File = $cmd.Source; Prefix = @() } }
  if ($env:DSH_NODE_EXECUTABLE -and $env:DSH_INSTALL_DIR) {
    return @{ File = $env:DSH_NODE_EXECUTABLE; Prefix = @((Join-Path $env:DSH_INSTALL_DIR "lib\bin.js")) }
  }
  foreach ($root in (Find-DshInstallRoots)) {
    $cli = Join-Path $root "resources\runtime\cli\bin\dsh.cmd"
    if (Test-Path $cli) { return @{ File = $cli; Prefix = @() } }
  }
  Die "找不到 dsh 命令；请确认已安装 DeepSeek Harness Desktop"
}

function Ensure-ProfileBundle([string]$profileDir) {
  $pj = Join-Path $profileDir "package.json"
  if (-not (Test-Path $pj)) { Die "profile package.json 不存在：$pj" }
  $raw = [System.IO.File]::ReadAllText($pj, [System.Text.Encoding]::UTF8)
  $json = $raw | ConvertFrom-Json
  if (-not $json.dsh) { $json | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) }
  if (-not $json.dsh.profile) { $json.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) }
  $bundles = @()
  if ($json.dsh.profile.bundles) { $bundles = @($json.dsh.profile.bundles) }
  if ($bundles -notcontains $Plugin) {
    $json.dsh.profile.bundles = @($bundles + $Plugin)
    $out = $json | ConvertTo-Json -Depth 20
    [System.IO.File]::WriteAllText($pj, $out, (New-Object System.Text.UTF8Encoding($false)))
    Ok "已将 $Plugin 加入 dsh.profile.bundles"
  } else {
    Ok "$Plugin 已在 dsh.profile.bundles 中"
  }
}

function Normalize-HiveUrl([string]$raw) {
  $u = $raw.Trim().TrimEnd('/')
  $u = $u -replace '/(mcp|hive)$', ''
  return $u.TrimEnd('/')
}

function Write-HiveConfig([string]$dshHome) {
  if (-not $HiveUrl -and -not $HiveToken -and -not $AgentLabel) { return }
  $cfgPath = Join-Path $dshHome "muteki-hive.json"
  $obj = @{
    enabled = $true
    url = ""
    token = ""
    agentLabel = ""
    skills = @("web", "pwn", "rev", "crypto", "misc")
    autoInjectPrompt = $true
    timeoutMs = 30000
  }
  if (Test-Path $cfgPath) {
    try {
      $old = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
      if ($null -ne $old.enabled) { $obj.enabled = [bool]$old.enabled }
      if ($old.url) { $obj.url = [string]$old.url }
      if ($old.token) { $obj.token = [string]$old.token }
      if ($old.agentLabel) { $obj.agentLabel = [string]$old.agentLabel }
      if ($old.skills) { $obj.skills = @($old.skills) }
      if ($null -ne $old.autoInjectPrompt) { $obj.autoInjectPrompt = [bool]$old.autoInjectPrompt }
      if ($null -ne $old.autoStopOnSolved) { $obj.autoStopOnSolved = [bool]$old.autoStopOnSolved }
      if ($null -ne $old.notifyOnCandidateFlag) { $obj.notifyOnCandidateFlag = [bool]$old.notifyOnCandidateFlag }
      if ($null -ne $old.autoUploadTranscript) { $obj.autoUploadTranscript = [bool]$old.autoUploadTranscript }
      if ($old.backup) { $obj.backup = $old.backup }
      if ($old.timeoutMs) { $obj.timeoutMs = [int]$old.timeoutMs }
    } catch {}
  }
  if ($HiveUrl) { $obj.url = Normalize-HiveUrl $HiveUrl }
  if ($HiveToken) { $obj.token = $HiveToken.Trim() }
  if ($AgentLabel) { $obj.agentLabel = $AgentLabel.Trim() }

  $jsonText = ($obj | ConvertTo-Json -Depth 10) + "`n"
  [System.IO.File]::WriteAllText($cfgPath, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
  $tokenInfo = if ($obj.token) { "已配置（长度 $($obj.token.Length)）" } else { "未配置" }
  Ok "已写入配置文件：$cfgPath（url=$($obj.url), token=$tokenInfo, label=$($obj.agentLabel)）"
}

# ---- 0. 定位 DSH_HOME ----
if (-not $DshHome) {
  if ($env:DSH_HOME) { $DshHome = $env:DSH_HOME }
  elseif ($env:USERPROFILE) { $DshHome = Join-Path $env:USERPROFILE ".dsh" }
  else { Die "无法定位 DSH_HOME，请用 -DshHome 指定" }
}
$resolved = Resolve-Path -LiteralPath $DshHome -ErrorAction SilentlyContinue
if (-not $resolved) { Die "DSH_HOME 不存在：$DshHome（请先安装并启动一次 DeepSeek Harness Desktop）" }
$DshHome = $resolved.ProviderPath
$pluginDir = Join-Path $DshHome "plugins\$Plugin"
$profileDir = Join-Path $DshHome "profiles\$Profile"
if (-not (Test-Path $profileDir)) { Die "profile 不存在：$profileDir" }

# ---- 1. 只读诊断 ----
if ($Doctor) {
  Step "Muteki Hive DSH Plugin Doctor"
  $nodeExe = Get-Command node -ErrorAction SilentlyContinue
  "    Node        : " + $(if ($nodeExe) { (& node --version) } else { "未找到" })
  "    DSH_HOME    : $DshHome"
  "    Profile     : $Profile ($profileDir)"
  $pjInstalled = Join-Path $pluginDir "package.json"
  $instVer = ""
  $instClientSha = ""
  if (Test-Path $pjInstalled) {
    $instVer = (Get-Content $pjInstalled -Raw -Encoding UTF8 | ConvertFrom-Json).version
    $sha = (Get-Sha256 (Join-Path $pluginDir "index.js")).Substring(0, 12)
    $instClientSha = (Get-Sha256 (Join-Path $pluginDir "client.js")).Substring(0, 12)
    Ok "插件目录已存在：v$instVer (index.js=$sha, client.js=$instClientSha)"
  } else {
    Warn "插件目录未安装：$pluginDir"
  }
  $nmDir = Join-Path $profileDir "node_modules\$Plugin"
  $nmPj = Join-Path $nmDir "package.json"
  if (Test-Path $nmPj) {
    $nmVer = (Get-Content $nmPj -Raw -Encoding UTF8 | ConvertFrom-Json).version
    $nmClientSha = (Get-Sha256 (Join-Path $nmDir "client.js")).Substring(0, 12)
    if ($instVer -and $nmVer -eq $instVer -and $nmClientSha -eq $instClientSha) {
      Ok "运行时 node_modules 已同步：v$nmVer (client.js=$nmClientSha)"
    } else {
      Warn "运行时 node_modules 版本不一致！实际加载 v$nmVer (client.js=$nmClientSha)，源目录 v$instVer (client.js=$instClientSha)。请重新运行 install.ps1 修复！"
    }
  } else {
    Warn "运行时 node_modules 缺失：$nmDir"
  }
  $profilePj = Join-Path $profileDir "package.json"
  if (Test-Path $profilePj) {
    $pJson = Get-Content $profilePj -Raw -Encoding UTF8 | ConvertFrom-Json
    $hasDep = $null -ne $pJson.dependencies.$Plugin
    $hasBundle = @($pJson.dsh.profile.bundles) -contains $Plugin
    if ($hasDep -and $hasBundle) { Ok "Profile 注册完整（dependencies + dsh.profile.bundles）" }
    else { Warn "Profile 注册不完整：dependencies=$hasDep bundles=$hasBundle" }
  }
  $cfgPath = Join-Path $DshHome "muteki-hive.json"
  if (Test-Path $cfgPath) {
    $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $mask = if ($cfg.token -and $cfg.token.Length -gt 10) { "$($cfg.token.Substring(0,6))...$($cfg.token.Substring($cfg.token.Length-4))" } elseif ($cfg.token) { "已设置" } else { "未设置" }
    Ok "配置文件：$cfgPath (enabled=$($cfg.enabled), url=$($cfg.url), token=$mask, label=$($cfg.agentLabel))"
  } else {
    Warn "尚未创建配置文件：$cfgPath"
  }
  exit 0
}

# ---- 2. 开始安装 ----
Step "安装 $Plugin 到 $DshHome (profile=$Profile)"
$srcPj = Join-Path $ScriptDir "package.json"
if (-not (Test-Path $srcPj)) { Die "找不到源 package.json：$srcPj" }
$ver = (Get-Content $srcPj -Raw -Encoding UTF8 | ConvertFrom-Json).version
Write-Host "    源目录：$ScriptDir (v$ver)"
Write-Host "    目标目录：$pluginDir"

if ($DryRun) {
  Ok "DryRun 模式：跳过所有写入操作"
  exit 0
}

if (-not $NoBackup) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $backupDir = Join-Path $DshHome "plugin-backups\$stamp-muteki-hive"
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  if (Test-Path $pluginDir) {
    Copy-Item -LiteralPath $pluginDir -Destination (Join-Path $backupDir $Plugin) -Recurse -Force
  }
  $profilePj = Join-Path $profileDir "package.json"
  if (Test-Path $profilePj) {
    Copy-Item -LiteralPath $profilePj -Destination (Join-Path $backupDir "profile-package.json") -Force
  }
  Ok "已备份旧状态至：$backupDir"
}

Step "复制插件文件（SHA256 逐文件校验）"
Copy-TreeVerified $ScriptDir $pluginDir
Ok "已复制并校验到 $pluginDir"

Step "注册到 profile '$Profile'"
if ($Profile.ToLowerInvariant() -eq "desktop") {
  $pnpmCmd = Get-DshBundledPnpm
  if ($null -eq $pnpmCmd) { Die "找不到 pnpm（未检测到 DSH 内置 pnpm，系统 PATH 中也无 pnpm）" }
  $nmDir = Join-Path $profileDir "node_modules\$Plugin"
  if (Test-Path -LiteralPath $nmDir) {
    $nmItem = Get-Item -LiteralPath $nmDir -Force
    if (-not $nmItem.LinkType) {
      Remove-Item -LiteralPath $nmDir -Recurse -Force
    }
  }
  $pnpmArgs = @($pnpmCmd.Prefix) + @("add", "--force", "link:../../plugins/$Plugin")
  Push-Location $profileDir
  try {
    & $pnpmCmd.File @pnpmArgs
    if ($LASTEXITCODE -ne 0) {
      Warn "pnpm link 失败，尝试回退到同步复制 node_modules\$Plugin"
    }
  } finally {
    Pop-Location
  }
  # 双重校验：确保运行时实际加载的 node_modules\dsh-muteki-hive 与源目录完全一致
  $srcClient = Join-Path $pluginDir "client.js"
  $dstClient = Join-Path $nmDir "client.js"
  $inSync = (Test-Path -LiteralPath $dstClient) -and ((Get-Sha256 $srcClient) -eq (Get-Sha256 $dstClient))
  if (-not $inSync) {
    if (Test-Path -LiteralPath $nmDir) { Remove-Item -LiteralPath $nmDir -Recurse -Force }
    Copy-TreeVerified $pluginDir $nmDir
    Ok "已强制同步运行时目录：$nmDir (v$ver)"
  } else {
    Ok "运行时目录校验一致：$nmDir (v$ver)"
  }
} else {
  $dsh = Get-DshCommand
  $oldHome = $env:DSH_HOME
  $env:DSH_HOME = $DshHome
  try {
    $arguments = @($dsh.Prefix) + @("plugin", "--profile", $Profile, "add", $pluginDir)
    & $dsh.File @arguments
    if ($LASTEXITCODE -ne 0) { Die "dsh plugin add 失败（exit $LASTEXITCODE）" }
  } finally {
    if ($null -eq $oldHome) { Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue }
    else { $env:DSH_HOME = $oldHome }
  }
}
Ensure-ProfileBundle $profileDir

if ($HiveUrl -or $HiveToken -or $AgentLabel) {
  Step "写入 Hive 连接配置"
  Write-HiveConfig $DshHome
}

Write-Host ""
Ok "安装完成！请重启 DeepSeek Harness Desktop，在左侧栏点击「Muteki Hive」蜂巢图标即可使用。"
