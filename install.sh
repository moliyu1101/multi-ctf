#!/usr/bin/env bash
# install.sh — macOS / Linux 安装 dsh-muteki-hive（兼容 macOS bash 3.2）
set -euo pipefail

PLUGIN="dsh-muteki-hive"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROFILE="desktop"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
HIVE_URL=""
HIVE_TOKEN=""
AGENT_LABEL=""
DRY_RUN=0

say()  { printf '\n==> %s\n' "$*"; }
ok()   { printf '    [OK] %s\n' "$*"; }
die()  { printf '    [X]  %s\n' "$*" >&2; exit 3; }

while [ $# -gt 0 ]; do
  case "$1" in
    --profile|-p) PROFILE="$2"; shift 2 ;;
    --dsh-home)   DSH_HOME="$2"; shift 2 ;;
    --url)        HIVE_URL="$2"; shift 2 ;;
    --token)      HIVE_TOKEN="$2"; shift 2 ;;
    --label)      AGENT_LABEL="$2"; shift 2 ;;
    --dry-run|-n) DRY_RUN=1; shift ;;
    *) die "未知参数: $1" ;;
  esac
done

[ -d "$DSH_HOME" ] || die "DSH_HOME 不存在：${DSH_HOME}（请先安装并启动一次 DeepSeek Harness）"
DSH_HOME="$(cd "$DSH_HOME" && pwd)"
PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
[ -d "$PROFILE_DIR" ] || die "profile 不存在：${PROFILE_DIR}"
PLUGIN_DIR="$DSH_HOME/plugins/$PLUGIN"

find_node_bin() {
  for cand_rt in \
    "$DSH_HOME/dsh-runtimes/dsh-primary-runtime/dependencies" \
    "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies" \
    "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies" \
    "/opt/DeepSeek Harness/resources/runtime/primary-runtime/dependencies" \
    "$HOME/.local/share/DeepSeek Harness/resources/runtime/primary-runtime/dependencies"
  do
    for nbin in "$cand_rt/node/bin/node" "$cand_rt/node/node"; do
      [ -x "$nbin" ] && { printf '%s\n' "$nbin"; return 0; }
    done
  done
  command -v node 2>/dev/null || return 1
}

run_add() {
  if [ "$PROFILE" = "desktop" ]; then
    local nm_dir="$PROFILE_DIR/node_modules/$PLUGIN"
    if [ -d "$nm_dir" ] && [ ! -L "$nm_dir" ]; then
      rm -rf "$nm_dir"
    fi
    for cand_rt in \
      "$DSH_HOME/dsh-runtimes/dsh-primary-runtime/dependencies" \
      "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies" \
      "$HOME/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies" \
      "/opt/DeepSeek Harness/resources/runtime/primary-runtime/dependencies" \
      "$HOME/.local/share/DeepSeek Harness/resources/runtime/primary-runtime/dependencies"
    do
      local bn="" bp=""
      for nbin in "$cand_rt/node/bin/node" "$cand_rt/node/node"; do [ -x "$nbin" ] && bn="$nbin" && break; done
      for pbin in "$cand_rt/pnpm/bin/pnpm.mjs" "$cand_rt/pnpm/bin/pnpm.cjs"; do [ -f "$pbin" ] && bp="$pbin" && break; done
      if [ -n "$bn" ] && [ -n "$bp" ]; then
        (cd "$PROFILE_DIR" && "$bn" "$bp" add --force "link:../../plugins/$PLUGIN")
        return 0
      fi
    done
    if command -v pnpm >/dev/null 2>&1; then
      (cd "$PROFILE_DIR" && pnpm add --force "link:../../plugins/$PLUGIN")
      return 0
    fi
    die "未找到 pnpm（请确认已安装 DeepSeek Harness 或 pnpm）"
  else
    command -v dsh >/dev/null 2>&1 || die "找不到 dsh 命令"
    DSH_HOME="$DSH_HOME" dsh plugin --profile "$PROFILE" add "$PLUGIN_DIR"
  fi
}

say "安装 ${PLUGIN} 到 ${DSH_HOME} (profile=${PROFILE})"
if [ "$DRY_RUN" = "1" ]; then
  ok "DryRun 模式：跳过写入"
  exit 0
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
BDIR="$DSH_HOME/plugin-backups/${STAMP}-muteki-hive"
mkdir -p "$BDIR"
[ -d "$PLUGIN_DIR" ] && cp -R "$PLUGIN_DIR" "$BDIR/$PLUGIN"
[ -f "$PROFILE_DIR/package.json" ] && cp "$PROFILE_DIR/package.json" "$BDIR/profile-package.json"
ok "已备份旧状态至 ${BDIR}"

rm -rf "$PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR"
(cd "$SCRIPT_DIR" && tar --exclude='./test' --exclude='./.git' --exclude='./node_modules' -cf - .) | (cd "$PLUGIN_DIR" && tar -xf -)
ok "已复制插件文件至 ${PLUGIN_DIR}"

say "注册到 profile '${PROFILE}'"
run_add

NODE_BIN="$(find_node_bin)" || die "找不到 node"
"$NODE_BIN" - "$PROFILE_DIR/package.json" "$PLUGIN" <<'NODE'
const fs = require("node:fs");
const file = process.argv[2];
const plugin = process.argv[3];
const json = JSON.parse(fs.readFileSync(file, "utf8"));
json.dsh = json.dsh || {};
json.dsh.profile = json.dsh.profile || {};
const bundles = Array.isArray(json.dsh.profile.bundles) ? json.dsh.profile.bundles : [];
if (!bundles.includes(plugin)) {
  json.dsh.profile.bundles = [...bundles, plugin];
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n", "utf8");
}
NODE
ok "已确保 ${PLUGIN} 位于 dsh.profile.bundles"

if [ -n "$HIVE_URL" ] || [ -n "$HIVE_TOKEN" ] || [ -n "$AGENT_LABEL" ]; then
  "$NODE_BIN" - "$DSH_HOME/muteki-hive.json" "$HIVE_URL" "$HIVE_TOKEN" "$AGENT_LABEL" <<'NODE'
const fs = require("node:fs");
const [file, rawUrl, rawToken, rawLabel] = process.argv.slice(2);
let cfg = {
  enabled: true,
  url: "",
  token: "",
  agentLabel: "",
  skills: ["web", "pwn", "rev", "crypto", "misc"],
  autoInjectPrompt: true,
  timeoutMs: 30000,
};
try {
  if (fs.existsSync(file)) cfg = { ...cfg, ...JSON.parse(fs.readFileSync(file, "utf8")) };
} catch {}
if (rawUrl) cfg.url = rawUrl.trim().replace(/\/+$/, "").replace(/\/(mcp|hive)$/i, "").replace(/\/+$/, "");
if (rawToken) cfg.token = rawToken.trim();
if (rawLabel) cfg.agentLabel = rawLabel.trim();
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
try { fs.chmodSync(file, 0o600); } catch {}
NODE
  ok "已写入 ${DSH_HOME}/muteki-hive.json (0600)"
fi

printf '\n    [OK] 安装完成！请重启 DeepSeek Harness Desktop。\n'
