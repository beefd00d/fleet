#!/usr/bin/env bash
# For install.sh --logs, on the central machine.
#   logs.sh ask                 asks Fleet for its log servers and prints their addresses
#   logs.sh save <address>...   asks again, and makes the answer the settings of this machine. Only with the same addresses, which the owner saw
# Nothing of the answer stays anywhere in between, because it has the token.
set -euo pipefail
# shellcheck source=bootstrap/remote/common.sh
. "$(dirname "$0")/common.sh"

APP_DIR=/opt/fleet
TOKEN_FILE=/etc/fleet/log-write-token
# Only addresses of the tailnet, and only the port of the gateway, so that Fleet can name nothing else.
SERVER_PATTERN='http://100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}:9427'
MOST_SERVERS=2

read_servers() { sed -n 's/^server //p' <<< "$answer"; }

ask_fleet() {
  local count
  answer=$(docker compose --project-directory "$APP_DIR" exec -T web node dist/web/database.js log-delivery)
  count=$(read_servers | wc -l)
  if [ "$count" -lt 1 ] || [ "$count" -gt "$MOST_SERVERS" ] || read_servers | grep -qvxE "$SERVER_PATTERN" \
    || ! grep -qxE 'token [0-9a-f]{64}' <<< "$answer"; then
    echo "Fleet gave no log servers that can be used" >&2
    exit 1
  fi
}

umask 077
case "$1" in
  ask)
    ask_fleet
    read_servers
    ;;
  save)
    shift
    ask_fleet
    if [ "$(read_servers)" != "$(printf '%s\n' "$@")" ]; then
      echo "Fleet has other log servers now. Run this again" >&2
      exit 1
    fi
    # A list over several lines would leave its other lines behind.
    if grep -qE '^fleet_log_servers:[[:space:]]*(#.*)?$' "$ANSWERS_FILE"; then
      echo "fleet_log_servers in $ANSWERS_FILE is a list over several lines. Write it as [] and run this again" >&2
      exit 1
    fi
    sed -n 's/^token //p' <<< "$answer" > "$TOKEN_FILE.new"
    mv "$TOKEN_FILE.new" "$TOKEN_FILE"
    servers=$(read_servers | sed 's/.*/"&"/' | paste -sd, -)
    {
      sed '/^fleet_log_servers:/d; /^fleet_log_write_token_file:/d' "$ANSWERS_FILE"
      echo
      echo "fleet_log_servers: [$servers]"
      echo "fleet_log_write_token_file: $TOKEN_FILE"
    } > "$ANSWERS_FILE.new"
    mv "$ANSWERS_FILE.new" "$ANSWERS_FILE"
    ;;
  *) echo "Use ask or save" >&2; exit 1 ;;
esac
