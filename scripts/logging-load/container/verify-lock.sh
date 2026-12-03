#!/bin/sh
# Linux fixture: no production API, credentials or reader state.
set -eu
root=$(mktemp -d)
lock="$root/collector.flock"
flock -n -E 75 --no-fork "$lock" sleep 60 &
holder=$!
trap 'kill "$holder" 2>/dev/null || true' EXIT
ready=0
for i in 1 2 3 4 5; do
  if flock -n -E 75 "$lock" true; then sleep 0.1; else ready=1; break; fi
done
test "$ready" = 1
code=0
flock -n -E 75 "$lock" true || code=$?
test "$code" = 75
kill "$holder"
wait "$holder" 2>/dev/null || true
flock -n -E 75 "$lock" true
# Also test kernel release after SIGKILL.
flock -n --no-fork "$root/restart.flock" sleep 60 &
holder=$!
sleep 0.2
kill -9 "$holder"
wait "$holder" 2>/dev/null || true
flock -n -E 75 "$root/restart.flock" true
echo 'lock contention and process-death recovery passed'
