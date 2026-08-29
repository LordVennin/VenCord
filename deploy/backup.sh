#!/usr/bin/env bash
# Nightly local backup: consistent SQLite snapshot + blob tarball,
# 14-day retention. Vultr instance backups cover disk-level disasters;
# these cover "oops" moments with per-day granularity.
set -euo pipefail
DATA_DIR=/var/lib/venpoint
OUT=/var/backups/venpoint
STAMP=$(date -u +%Y%m%d-%H%M)
mkdir -p "$OUT"
sqlite3 "$DATA_DIR/api.sqlite" ".backup '$OUT/api-$STAMP.sqlite'"
gzip -f "$OUT/api-$STAMP.sqlite"
if [ -d "$DATA_DIR/blobs" ]; then
  tar czf "$OUT/blobs-$STAMP.tar.gz" -C "$DATA_DIR" blobs
fi
find "$OUT" -type f -mtime +14 -delete
