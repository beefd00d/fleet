#!/usr/bin/env bash
# Prints the log of the current run from a byte offset until the run ends.
# Exit code: 0 the run succeeded, 3 it failed. ssh itself uses 255 for a lost connection.
set -euo pipefail
# shellcheck source=bootstrap/remote/common.sh
. "$(dirname "$0")/common.sh"

RUN_FAILED=3
START_WAIT_SECONDS=180
position=$(($1 + 1))

# After a restart the service may not have started yet.
waited=0
while [ -e "$PENDING_FILE" ] && ! systemctl is-active --quiet "$UNIT"; do
  if [ "$waited" -ge "$START_WAIT_SECONDS" ]; then
    echo "The setup did not start. See: journalctl -u $UNIT" >&2
    exit "$RUN_FAILED"
  fi
  sleep 1
  waited=$((waited + 1))
done

process=$(systemctl show --property MainPID --value "$UNIT")
if [ "$process" != 0 ]; then
  tail -c "+$position" -f --pid "$process" "$LOG_FILE"
else
  tail -c "+$position" "$LOG_FILE"
fi

if [ -e "$PENDING_FILE" ]; then
  echo "=== The setup was stopped from outside before it ended, or the machine ran out of memory. See: journalctl -u $UNIT"
fi
[ "$(cat "$RESULT_FILE" 2>/dev/null)" = success ] || exit "$RUN_FAILED"
