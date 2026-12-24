# uninstall.ps1 — 卸载 dsh-muteki-hive
param(
  [string]$Profile = "desktop",
  [string]$DshHome = "",
  [switch]$PurgeConfig
)

$ErrorActionPreference = "Stop"
$Plugin = "dsh-muteki-hive"

function Ok($m)   { Write-Host "    [OK] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    [!]  $m" -ForegroundColor Yellow }
function Die($m)  { Write-Host "    [X]  $m" -ForegroundColor Red; exit 3 }

function Find-DshInstallRoots {
  $roots = @()
  if ($env:DSH_DESKTOP_INSTALL) { $roots += $env:DSH_DESKTOP_INSTALL }
  if ($env:LOCALAPPDATA) { $roots += (Join-Path $env:LOCALAPPDATA "Programs\DeepSeek Harness") }
  if ($env:ProgramFiles) { $roots += (Join-Path $env:ProgramFiles "DeepSeek Harness") }
  return $roots | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
}

function Get-DshBundledPnpm {
  foreach ($root in (Find-DshInstallRoots)) {
    $rtApp = Join-Path $root "resources\runtime\primary-runtime\dependencies"
    foreach ($nodeRel in @("node\bin\node.exe", "node\node.exe")) {
      $node = Join-Path $rtApp $nodeRel
      foreach ($pRel in @("pnpm\bin\pnpm.mjs", "pnpm\bin\pnpm.cjs")) {
        $p = Join-Path $rtApp $pRel
        if ((Test-Path $node) -and (Test-Path $p)) { return @{ File = $node; Prefix = @($p) } }
      }
    }
  }
  $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
  if ($pnpm) { return @{ File = $pnpm.Source; Prefix = @() } }
  return $null
}

if (-not $DshHome) {
  if ($env:DSH_HOME) { $DshHome = $env:DSH_HOME }
  elseif ($env:USERPROFILE) { $DshHome = Join-Path $env:USERPROFILE ".dsh" }
  else { Die "无法定位 DSH_HOME" }
}
$profileDir = Join-Path $DshHome "profiles\$Profile"
$pluginDir = Join-Path $DshHome "plugins\$Plugin"
$pj = Join-Path $profileDir "package.json"

if (Test-Path $pj) {
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $backupDir = Join-Path $DshHome "plugin-backups\$stamp-muteki-hive-uninstall"
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  Copy-Item -LiteralPath $pj -Destination (Join-Path $backupDir "profile-package.json") -Force
  Ok "已备份 profile package.json 到 $backupDir"

  $json = [System.IO.File]::ReadAllText($pj, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  if ($json.dsh -and $json.dsh.profile -and $json.dsh.profile.bundles) {
    $next = @($json.dsh.profile.bundles | Where-Object { $_ -ne $Plugin })
    $json.dsh.profile.bundles = $next
    [System.IO.File]::WriteAllText($pj, ($json | ConvertTo-Json -Depth 20), (New-Object System.Text.UTF8Encoding($false)))
    Ok "已从 dsh.profile.bundles 移除 $Plugin"
  }
}

if ((Test-Path $profileDir) -and ($Profile.ToLowerInvariant() -eq "desktop")) {
  $pnpmCmd = Get-DshBundledPnpm
  if ($pnpmCmd) {
    Push-Location $profileDir
    try {
      $args = @($pnpmCmd.Prefix) + @("remove", $Plugin)
      & $pnpmCmd.File @args
    } catch {
      Warn "pnpm remove 返回异常（可忽略）：$($_.Exception.Message)"
    } finally {
      Pop-Location
    }
  }
} elseif (Test-Path $profileDir) {
  $dsh = Get-Command dsh -ErrorAction SilentlyContinue
  if ($dsh) {
    try { & $dsh.Source plugin --profile $Profile remove $Plugin } catch {}
  }
}

if (Test-Path $pluginDir) {
  Remove-Item -LiteralPath $pluginDir -Recurse -Force
  Ok "已删除插件目录：$pluginDir"
}

if ($PurgeConfig) {
  $cfgPath = Join-Path $DshHome "muteki-hive.json"
  if (Test-Path $cfgPath) {
    Remove-Item -LiteralPath $cfgPath -Force
    Ok "已删除配置文件：$cfgPath"
  }
}

Ok "卸载完成，请重启 DeepSeek Harness Desktop。"
