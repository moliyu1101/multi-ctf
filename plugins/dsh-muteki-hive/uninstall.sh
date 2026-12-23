#!/usr/bin/env bash
# uninstall.sh — macOS / Linux 卸载 dsh-muteki-hive
set -euo pipefail

PLUGIN="dsh-muteki-hive"
PROFILE="desktop"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PURGE_CONFIG=0

while [ $# -gt 0 ]; do
  case "$1" in
    --profile|-p)   PROFILE="$2"; shift 2 ;;
    --dsh-home)     DSH_HOME="$2"; shift 2 ;;
    --purge-config) PURGE_CONFIG=1; shift ;;
    *) printf '未知参数: %s\n' "$1" >&2; exit 3 ;;
  esac
done

PROFILE_DIR="$DSH_HOME/profiles/$PROFILE"
PLUGIN_DIR="$DSH_HOME/plugins/$PLUGIN"
PJ="$PROFILE_DIR/package.json"

if [ -f "$PJ" ]; then
  STAMP="$(date +%Y%m%d-%H%M%S)"
  BDIR="$DSH_HOME/plugin-backups/${STAMP}-muteki-hive-uninstall"
  mkdir -p "$BDIR"
  cp "$PJ" "$BDIR/profile-package.json"
  if command -v node >/dev/null 2>&1; then
    node - "$PJ" "$PLUGIN" <<'NODE'
const fs = require("node:fs");
const [file, plugin] = process.argv.slice(2);
const json = JSON.parse(fs.readFileSync(file, "utf8"));
if (json.dsh && json.dsh.profile && Array.isArray(json.dsh.profile.bundles)) {
  json.dsh.profile.bundles = json.dsh.profile.bundles.filter((b) => b !== plugin);
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n", "utf8");
}
NODE
  fi
fi

if [ "$PROFILE" = "desktop" ] && [ -d "$PROFILE_DIR" ] && command -v pnpm >/dev/null 2>&1; then
  (cd "$PROFILE_DIR" && pnpm remove "$PLUGIN") || true
fi

rm -rf "$PLUGIN_DIR"
if [ "$PURGE_CONFIG" = "1" ]; then
  rm -f "$DSH_HOME/muteki-hive.json"
fi
printf '[OK] 卸载完成，请重启 DeepSeek Harness Desktop。\n'
