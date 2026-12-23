#!/usr/bin/env bash
set -euo pipefail

STATE_DIR="${MUTEKI_STATE_DIR:-/opt/muteki-hive/state}"
BACKUP_DIR="${MUTEKI_BACKUP_DIR:-/opt/muteki-hive/backups}"
DB_FILE="${STATE_DIR}/muteki.sqlite"

mkdir -p "${BACKUP_DIR}"
if [[ ! -f "${DB_FILE}" ]]; then
  echo "database not found: ${DB_FILE}" >&2
  exit 1
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="${BACKUP_DIR}/muteki-${STAMP}.sqlite"
sqlite3 "${DB_FILE}" ".backup '${OUT}'"

# Keep the latest 24 snapshots.
ls -1t "${BACKUP_DIR}"/muteki-*.sqlite 2>/dev/null | tail -n +25 | xargs -r rm -f
echo "backup saved: ${OUT}"
