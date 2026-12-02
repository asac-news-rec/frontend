#!/bin/sh
set -eu
umask 077
: "${COLLECT_STATE_DIR:?persistent state directory required}"
: "${COLLECT_KEY_FILE:?read-only key file required}"
: "${COLLECT_OUTPUT_DIR:?persistent output directory required}"
mkdir -p "$COLLECT_STATE_DIR" "$COLLECT_OUTPUT_DIR"
# Do not silently bypass a lock left by the original local runner during migration.
if [ -e "$COLLECT_STATE_DIR/writer.lock" ]; then
  echo 'LEGACY_WRITER_LOCK_REQUIRES_OPERATOR_CHECK' >&2
  exit 1
fi
test -r "$COLLECT_KEY_FILE"
export COLLECT_LOCK_DIR
COLLECT_LOCK_DIR=$(mktemp -d /tmp/collector-lock.XXXXXX)
export COLLECT_OUTPUT_PREFIX
COLLECT_OUTPUT_PREFIX="$COLLECT_OUTPUT_DIR/collection-$(date -u +%Y%m%dT%H%M%SZ)-$(cat /proc/sys/kernel/random/uuid)"
# Never unlink this file: flock protects the inode, not its pathname.
# Requires a POSIX filesystem (GKE persistent disk), not a GCS FUSE mount.
exec flock --exclusive --nonblock --conflict-exit-code 75 --no-fork "$COLLECT_STATE_DIR/collector.flock" node /app/scripts/logging-load/collect.mjs
